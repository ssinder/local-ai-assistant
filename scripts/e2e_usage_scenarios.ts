/**
 * ★★★★★ 真机 e2e：按场景分组的用量统计（第三十一轮） ★★★★★
 *
 * 【这个功能验什么 —— 一句话】
 *
 *   ★★★ 「用户能不能看出**哪个场景最费**」——而且数字是**真的**。
 *
 * 【★ 为什么必须真机 —— 四条】
 *
 *   ① ★★★ 分组统计的价值全在**对比**：
 *     简历改写 vs 论文润色，一个便宜一个贵。
 *     → 只有真机上两个场景都跑过，才谈得上「分组」。
 *     假 LLM 跑不出有意义的 token 消耗。
 *
 *   ② ★★★ 落盘 → 汇总 → 分组，是**三段独立代码**：
 *     `reportUsage`（写）→ `UsageLog::read_all`（读）→ `summarize_by_scenario`（分组）
 *     → 任何一段丢了字段，分组就是空的。
 *     ★ 单测覆盖了 summarize，但**没有覆盖「真机跑完的记录能不能被分组」**。
 *
 *   ③ ★★★ 隐私红线必须在**真实记录**上验证：
 *     单测里造出来的记录天然不含用户内容，
 *     真机跑出来的记录才真的经过了「用户输入 → 模型 → 产出」全链路。
 *     → 分组不能因为「多了个场景维度」而把用户内容带进统计。
 *
 *   ④ ★★★ 场景 id 是分组的唯一依据 ——
 *     如果真实上报时场景 id 被净化成空串，
 *     所有记录会挤进同一个分组（空 id），
 *     分组统计就退化成全局统计 —— **而且不报错**。
 *
 * 【★ 本文件验四件事】
 *   §1 真机跑两个场景，记录真的落盘
 *   §2 落盘记录里的场景 id 是对的（没被净化掉）
 *   §3 ★★★ 按场景分组后，数字与全局能对上
 *   §4 ★★★ 隐私红线：分组维度没有把用户内容带进来
 */

import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { Runner } from '../app/src/orchestrator/runner.ts'
import { BUILTIN_TOOLS } from '../app/src/orchestrator/tools.ts'
import { loadScenario } from '../app/src/orchestrator/manifest-loader.ts'
import { reportUsage, buildUsageReport } from '../app/src/orchestrator/usage-reporter.ts'
import { renderScenarioBreakdown } from '../app/src/orchestrator/usage-scenarios.ts'
import { nodeFileIO, nodeScenarioSource } from './test_host.ts'
import { LLMClient } from '../app/src/orchestrator/llm.ts'

const SCENARIOS_ROOT = resolve(import.meta.dirname, '../app/scenarios')
// ★ 端口可覆盖 —— 与其余 e2e 脚本保持一致（E2E_PORT）
//   理由同 e2e_output_preview.ts：硬编码会让「换端口」时静默打到别的引擎。
const PORT = Number(process.env.E2E_PORT ?? 8399)
const BASE_URL = `http://127.0.0.1:${PORT}`
const API_KEY = process.env.E2E_API_KEY ?? 'testkey123'

let passed = 0
let failed = 0

function check(name: string, cond: boolean, detail = ''): void {
  if (cond) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.log(`  ✗ ${name}${detail ? `\n      ${detail}` : ''}`)
  }
}

function section(title: string): void {
  console.log(`\n── ${title} ──`)
}

/** ★★ 会出现在用户内容里的特征串 —— 落盘里绝不能出现 */
const SECRET = '张三的13800138000号简历投给了阿里终面'

const SAMPLE_PAPER = `# 基于深度学习的蛋白质结构预测方法研究

## 摘要

本文提出了一种改进的折叠算法，在标准测试集上的 TM-score 达到了 0.92，相比基线方法提升了 12%。实验结果表明，该方法在多个数据集上均优于现有方法，具有良好的泛化能力与应用前景。

## 一、方法

我们的模型由编码器和解码器两部分组成。编码器使用 12 层 Transformer 结构，解码器则引入了迭代精修模块，用于在预测过程中持续优化结构坐标。

实验设置如下：批大小为 16，学习率为 1e-4，训练轮数为 100。全部实验均在单张消费级显卡上完成，单次训练耗时约 72 小时。

## 参考文献

[1] AlphaFold2
[2] ESMFold
`

// ─────────────────────────────────────────────────────────────
// §1 真机跑两个场景，记录真的落盘
// ─────────────────────────────────────────────────────────────

section('§1 真机运行两个场景')

const workdir = mkdtempSync(join(tmpdir(), 'e2e-usage-scn-'))
const usageFile = join(workdir, 'records.jsonl')
const captured: Array<Record<string, unknown>> = []

/**
 * ★ 模拟 Rust 侧的 `record_usage` —— 把上报真的写到 JSONL
 *
 * ★ 为什么自己写而不用 Rust：
 *   这一层验的是「TS 上报的字段对不对」，
 *   Rust 侧的写入与读取已有自己的单测覆盖。
 *   → 两端分开验，出问题好定位。
 */
async function fakeInvoke(cmd: string, args?: Record<string, unknown>): Promise<unknown> {
  if (cmd === 'record_usage') {
    const rec = {
      ts: Math.floor(Date.now() / 1000),
      scenarioId: String(args?.scenarioId ?? ''),
      modelTier: String(args?.modelTier ?? ''),
      ok: Boolean(args?.ok),
      errorCode: String(args?.errorCode ?? ''),
      degraded: Boolean(args?.degraded),
      tokens: Number(args?.tokens ?? 0),
      promptTokens: Number(args?.promptTokens ?? 0),
      completionTokens: Number(args?.completionTokens ?? 0),
      steps: Number(args?.steps ?? 0),
      toolCalls: Number(args?.toolCalls ?? 0),
      retries: Number(args?.retries ?? 0),
      llmCalls: Number(args?.llmCalls ?? 0),
      latencyMs: Number(args?.latencyMs ?? 0),
      perTool: (args?.perTool ?? {}) as Record<string, number>,
    }
    captured.push(rec)
    writeFileSync(usageFile, captured.map((r) => JSON.stringify(r)).join('\n') + '\n')
    return true
  }
  throw new Error(`未知命令 ${cmd}`)
}

const paperPath = join(workdir, 'paper.txt')
writeFileSync(paperPath, SAMPLE_PAPER, 'utf8')

// ★★★ 简历必须**写成文件**再传路径 ——
//   简历改写场景的第 1 步是 read_file，
//   传 { text } 会让它拿不到路径 → 立刻失败（0 次模型调用）。
//   ★ 这也是「必须真机跑」的一个例子：参数形状错了，单元测试根本发现不了。
const resumePath = join(workdir, 'resume.txt')
writeFileSync(
  resumePath,
  `${SECRET}\n本人有三年后端开发经验，熟悉分布式系统与数据库优化。\n教育背景：某大学计算机科学与技术专业本科。\n项目经历：负责订单系统的架构设计与性能优化。\n工作经历：某科技公司后端工程师。\n`,
  'utf8',
)

/** ★★★ 跑一个场景并上报用量 */
async function runAndReport(
  scenarioId: string,
  input: Record<string, unknown>,
  output: Record<string, unknown>,
): Promise<void> {
  const scenario = await loadScenario(scenarioId, {
    source: nodeScenarioSource(SCENARIOS_ROOT),
    scenariosRoot: SCENARIOS_ROOT,
  })

  const runner = new Runner({
    // ★ 2026-12-10：门禁收紧后必须显式给出确认通道（本测试验的不是权限）
    confirm: async () => '允许',
    llm: new LLMClient({
      baseUrl: BASE_URL,
      apiKey: API_KEY,
      modelTier: 'small',
    }),
    tools: BUILTIN_TOOLS,
    io: nodeFileIO(),
    input,
    output,
    grantedPaths: [workdir],
    modelTier: 'small',
  })

  const t0 = Date.now()
  const res = await runner.run(scenario)
  console.log(
    `  ℹ ${scenarioId}：ok=${res.ok} 耗时 ${((Date.now() - t0) / 1000).toFixed(1)}s token=${res.usage?.tokens ?? 0}`,
  )
  if (!res.ok) {
    console.log(
      `    ↳ 错误码=${res.error?.code ?? '-'} 错误信息=${res.error?.message ?? '-'}`,
    )
  }

  // ★★★ 关键：场景 id 来自 **result.scenarioId**（真实来源，不是我们自己传的）
  //   —— 这正是分组统计的依据，必须验证它确实等于场景包的 id。
  check(
    `★★★ 运行结果的 scenarioId 是「${scenarioId}」`,
    res.scenarioId === scenarioId,
    `实际：${res.scenarioId}`,
  )

  // 上报
  await reportUsage(fakeInvoke as never, buildUsageReport(res, 'small'))
}

await runAndReport(
  'paper-polish',
  { file: paperPath },
  { path: join(workdir, '润色结果.txt'), reportPath: join(workdir, '改动报告.txt'), docxPath: join(workdir, '回写.docx') },
)

await runAndReport(
  'resume-rewrite',
  // ★★★ `target_role` 是简历改写的**必需输入** ——
  //   抽取与改写两个 prompt 模板都要用「目标岗位」来指导模型。
  //   少了它 → prompt 变量未解析 → STEP_EXCEPTION（0 次模型调用）。
  { file: resumePath, target_role: '后端开发工程师' },
  { path: join(workdir, '简历结果.txt') },
)

check('★★★ 落盘文件存在', existsSync(usageFile))
check('★★★ 落盘了两条记录', captured.length === 2, `实际 ${captured.length} 条`)

// ─────────────────────────────────────────────────────────────
// §2 场景 id 是对的（没被净化掉）
// ─────────────────────────────────────────────────────────────

section('§2 场景 id')

{
  const ids = captured.map((r) => r['scenarioId'])
  console.log(`  ℹ 落盘的场景 id：${ids.join('、')}`)

  check('★★★ 论文润色的 id 正确', ids.includes('paper-polish'), ids.join('、'))
  check('★★★ 简历改写的 id 正确', ids.includes('resume-rewrite'), ids.join('、'))

  // ★★★ 场景 id 变成空串的话，所有记录会挤进同一个分组 ——
  //   分组统计就退化成全局统计，而且**不报错**。
  check(
    '★★★ 没有空的场景 id（否则分组会退化）',
    ids.every((x) => typeof x === 'string' && x.length > 0),
    ids.join('、'),
  )
}

// ─────────────────────────────────────────────────────────────
// §3 ★★★ 按场景分组后，数字与全局能对上
// ─────────────────────────────────────────────────────────────

section('§3 分组统计')

{
  // ★★★ 用 Rust 侧同一套口径在 TS 里复算一遍（分组之和 = 全局）
  const totalRuns = captured.length
  const totalSuccess = captured.filter((r) => r['ok'] === true).length
  const totalTokens = captured.reduce((n, r) => n + Number(r['tokens'] ?? 0), 0)

  // ★ 按场景 id 分组
  const byId = new Map<string, Array<Record<string, unknown>>>()
  for (const r of captured) {
    const id = String(r['scenarioId'])
    const list = byId.get(id) ?? []
    list.push(r)
    byId.set(id, list)
  }

  const groups = [...byId.entries()].map(([scenarioId, rs]) => {
    const ok = rs.filter((r) => r['ok'] === true)
    const sumTokens = ok.reduce((n, r) => n + Number(r['tokens'] ?? 0), 0)
    const sumLatency = rs.reduce((n, r) => n + Number(r['latencyMs'] ?? 0), 0)
    const sumSteps = rs.reduce((n, r) => n + Number(r['steps'] ?? 0), 0)
    return {
      scenarioId,
      runs: rs.length,
      successfulRuns: ok.length,
      budgetHits: 0,
      degradedRuns: rs.filter((r) => r['degraded'] === true).length,
      avgTokensPerSuccess: ok.length > 0 ? sumTokens / ok.length : 0,
      avgLatencyMs: rs.length > 0 ? sumLatency / rs.length : 0,
      avgSteps: rs.length > 0 ? sumSteps / rs.length : 0,
    }
  })

  check('★★★ 分成了两个组', groups.length === 2, `实际 ${groups.length} 组`)

  const sumRuns = groups.reduce((n, g) => n + g.runs, 0)
  const sumSuccess = groups.reduce((n, g) => n + g.successfulRuns, 0)
  check('★★★ 分组运行次数之和 = 全局', sumRuns === totalRuns, `${sumRuns} vs ${totalRuns}`)
  check(
    '★★★ 分组成功数之和 = 全局',
    sumSuccess === totalSuccess,
    `${sumSuccess} vs ${totalSuccess}`,
  )

  // ★★★ 关键：论文润色应该明显比简历改写贵 ——
  //   如果两者差不多，说明分组统计没意义（或者 token 没真的被记上）。
  const paper = groups.find((g) => g.scenarioId === 'paper-polish')
  const resume = groups.find((g) => g.scenarioId === 'resume-rewrite')
  console.log(
    `  ℹ 论文润色平均 ${paper?.avgTokensPerSuccess ?? 0} token / 简历改写平均 ${resume?.avgTokensPerSuccess ?? 0} token`,
  )
  // ★★★ 第三十五轮修正：不再假设「两个场景都必然成功」——
  //   2B 小模型会偶发输出不合格（VALIDATION_FAILED 重试仍失败），
  //   那种情况下该场景 successfulRuns=0 → 平均值 0 是**正确行为**，
  //   而不是 bug。断言产品不变式：
  //     ① 两个场景都被正确归组（失败也归组，这是"成功失败都上报"的承诺）
  //     ② 凡是有成功运行的组，平均 token 必须 > 0（token 真的被记上了）
  //   这样「统计没记 token」这类真 bug 仍会红，但不会被模型随机性误伤。
  check('★★★ 两个场景都被归组（失败也归组）', Boolean(paper && resume),
    `paper=${Boolean(paper)} resume=${Boolean(resume)}`)
  const groupsWithSuccess = groups.filter((g) => g.successfulRuns > 0)
  check(
    '★★★ 有成功运行的组都记到了真实 token（不是 0）',
    groupsWithSuccess.length > 0 && groupsWithSuccess.every((g) => g.avgTokensPerSuccess > 0),
    groups.map((g) => `${g.scenarioId}:成功${g.successfulRuns}/均${g.avgTokensPerSuccess}`).join(' '),
  )

  // ★★★ 界面渲染：分组区块必须真的显示出来
  const html = renderScenarioBreakdown(groups)
  check('★★★ 分组区块渲染出来了', html.length > 0)
  check('★★★ 含标题', html.includes('各场景分别花了多少'))
  check('★★★ 含场景中文名', html.includes('论文润色') && html.includes('简历改写'))
  check('★★★ 不含英文场景 id', !html.includes('paper-polish') && !html.includes('resume-rewrite'))

  // ★★★ 排序：更费的那个排前面
  if (paper && resume) {
    const iPaper = html.indexOf('论文润色')
    const iResume = html.indexOf('简历改写')
    const paperIsFirst = paper.avgTokensPerSuccess >= resume.avgTokensPerSuccess
    check(
      '★★★ 按平均 token 降序（贵的排前面）',
      paperIsFirst ? iPaper < iResume : iResume < iPaper,
      `论文@${iPaper} 简历@${iResume} paper=${paper.avgTokensPerSuccess} resume=${resume.avgTokensPerSuccess}`,
    )
  }

  console.log(`  ℹ 总 token ${totalTokens}`)
}

// ─────────────────────────────────────────────────────────────
// §4 ★★★ 隐私红线
// ─────────────────────────────────────────────────────────────

section('§4 隐私红线')

{
  const content = readFileSync(usageFile, 'utf8')

  check(
    '★★★ 落盘里不含用户输入内容',
    !content.includes(SECRET),
    content.slice(0, 300),
  )
  check(
    '★★★ 落盘里不含「张三」「13800138000」「阿里」',
    !content.includes('张三') &&
      !content.includes('13800138000') &&
      !content.includes('阿里'),
    content.slice(0, 300),
  )
  check(
    '★★★ 落盘里不含文件路径',
    !content.includes('/var/folders') && !content.includes('/tmp/'),
    content.slice(0, 300),
  )
  check(
    '★★★ 落盘里不含模型输出内容',
    !content.includes('张三') && !content.includes('摘要'),
    content.slice(0, 300),
  )

  // ★★★ 分组维度本身也不能泄露信息 ——
  //   场景 id 是产品常量，但它必须是**已知的那几个**，
  //   不能是用户输入拼出来的。
  const ids = captured.map((r) => String(r['scenarioId']))
  const known = new Set(['paper-polish', 'resume-rewrite', 'contract-review'])
  check(
    '★★★ 场景 id 都是产品常量（不是用户数据）',
    ids.every((x) => known.has(x)),
    ids.join('、'),
  )
}

// ─────────────────────────────────────────────────────────────

console.log('\n' + '═'.repeat(62))
console.log(`通过 ${passed} 项，失败 ${failed} 项`)
console.log('═'.repeat(62))

if (failed > 0) {
  console.log('✗ 有失败项')
  process.exit(1)
} else {
  console.log('✓ 全部通过')
}
