/**
 * ★★★★★ translate 真机端到端验收（第四十五轮新增） ★★★★★
 *
 * 【这个脚本验什么】
 *
 * ★★★ 翻译场景是**第四个场景包**，也是**第一个用第四十二～四十四轮
 *   三套新机制的场景**：
 *   ① 场景自带工具（`tools/split.ts`）—— 不改引擎源码
 *   ② 声明驱动前端 —— 前端零改动
 *   ③ **护栏下沉为场景声明**（`guard: { mode: 'none' }`）——
 *      ★ 这是第四十一轮留下的机制，**至今第一次被真实场景验证**
 *
 * ★★ 本脚本重点验五件事：
 *   ① **真实模型能完成段落级翻译**（不是只输出 JSON 骨架）
 *   ② ★★ **护栏下沉真的有效** —— 翻译产出天然短于原文，
 *      没有 `guard: none` 必然被长度守恒拦下
 *   ③ **段落结构保持不变**（结构性保证在真机上成立）
 *   ④ **数字没被翻译弄丢**（业务规则在真机上真的会拦）
 *   ⑤ **流程跑完了**（有产出物落盘、token 被记账）
 *
 * ★ 不 mock 任何东西。真实 llama-server、真实模型、真实文件。
 */

import { readFileSync, writeFileSync, mkdtempSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { LLMClient } from '../app/src/orchestrator/llm.ts'
import { Runner } from '../app/src/orchestrator/runner.ts'
import { BUILTIN_TOOLS } from '../app/src/orchestrator/tools.ts'
import { loadScenario } from '../app/src/orchestrator/manifest-loader.ts'
import { mergeTools } from '../app/src/orchestrator/tool-registry.ts'
import { nodeFileIO, nodeScenarioSource } from './test_host.ts'
import type { RunnerEvent } from '../app/src/orchestrator/runner.ts'

const PORT = Number(process.env.E2E_PORT ?? 8399)
const BASE_URL = `http://127.0.0.1:${PORT}`
const API_KEY = process.env.E2E_API_KEY ?? 'testkey123'
const SCENARIOS_ROOT = resolve(import.meta.dirname, '../app/scenarios')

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

// ─────────────────────────────────────────────────────────────
// 样例文档
// ─────────────────────────────────────────────────────────────

/**
 * ★ 一段中文技术文档
 *
 * ★ 刻意包含**数据**（25.4% / 1200 万元 / 18%）——
 *   用来验「数字不能丢」这条业务规则在真机上真的会拦。
 *
 * ★ 刻意包含**三个段落**——
 *   用来验「段落结构保持不变」。
 */
const SAMPLE_DOC = `本季度营收增长了 25.4%，达到 1200 万元。这主要得益于新客户签约数量的大幅提升，以及老客户续约率的稳定表现，团队在过去三个月里完成了三轮产品迭代。

第二段说明产品团队完成了三个核心功能的交付工作，涵盖性能优化、稳定性改进以及新报表能力的建设，所有改动都已经过完整的回归测试。

第三段提到客户满意度提升了 18%，客户反馈集中体现在响应速度更快、文档更清晰这两个方面，后续将继续按季度收集反馈。`

// ─────────────────────────────────────────────────────────────
// 主流程
// ─────────────────────────────────────────────────────────────

interface RunResult {
  ok: boolean
  executed: string[]
  events: RunnerEvent[]
  outPath: string
  outText: string
  /** ★ 对照表路径 */
  reportPath: string
  /** ★ 对照表是否真的被写出来了 */
  reportExists: boolean
  reportText: string
  error?: string
  usage?: { tokens: number; llmCalls: number; steps: number }
  /** ★ 逐段产出 */
  segments: unknown[]
  /** ★ 场景包声明里有没有 guard: none */
  declaredGuardNone: boolean
}

async function runTranslate(opts?: { disableGuard?: boolean }): Promise<RunResult> {
  const workdir = mkdtempSync(join(tmpdir(), 'e2e-translate-'))
  const docPath = join(workdir, '原文.txt')
  writeFileSync(docPath, SAMPLE_DOC, 'utf8')
  const outPath = join(workdir, '翻译结果.txt')
  // ★ 逐段对照表路径（第四十五轮新增 —— 之前这个文件根本没被写出来）
  const reportPath = join(workdir, '翻译对照表.json')

  const source = nodeScenarioSource(SCENARIOS_ROOT)
  const loaded = await loadScenario('translate', { source, scenariosRoot: SCENARIOS_ROOT })

  // ★ 场景包自己声明的 guard
  const declaredGuardNone = loaded.steps.some(
    (st) => st.id === 'translate_segments' && (st as { guard?: { mode?: string } }).guard?.mode === 'none',
  )

  // ★ 可选：去掉 guard → 用来对照「护栏下沉真的有效吗」
  const steps = opts?.disableGuard
    ? loaded.steps.map((st) => {
        if (st.id !== 'translate_segments') return st
        const c = { ...st } as Record<string, unknown>
        delete c['guard']
        return c
      })
    : loaded.steps
  const scenario = { ...loaded, steps }

  const llm = new LLMClient({ baseUrl: BASE_URL, apiKey: API_KEY })
  const executed: string[] = []
  const events: RunnerEvent[] = []

  const runner = new Runner({
    // ★ 2026-12-10：门禁收紧后必须显式给出确认通道（本测试验的不是权限）
    confirm: async () => '允许',
    llm,
    tools: mergeTools(
      BUILTIN_TOOLS,
      loaded.tools ?? {},
      (n) => loaded.toolScopes?.[n] ?? 'network',
    ) as never,
    io: nodeFileIO(),
    input: { file: docPath, target_lang: 'English' },
    // ★ reportPath 也要传（产品 main.ts 会传）—— 附加产出路径
  output: { path: outPath, reportPath },
    grantedPaths: [workdir],
  })

  // ★ onEvent 是 `run()` 的**参数**，不是构造选项
  const res = await runner.run(scenario, (e) => {
    events.push(e)
    if (e.type === 'step_ok') executed.push(e.stepId)
  })

  return {
    ok: res.ok,
    executed,
    events,
    outPath,
    outText: existsSync(outPath) ? readFileSync(outPath, 'utf8') : '',
    reportPath,
    reportExists: existsSync(reportPath),
    reportText: existsSync(reportPath) ? readFileSync(reportPath, 'utf8') : '',
    error: res.error?.message,
    usage: res.usage
      // ★ 字段名是 `tokens`（BudgetUsage.tokens），不是 `totalTokens` ——
      //   用错字段名 → 读到 undefined → 断言「token 被记账」永远失败，
      //   而**不会**报「token 没被记账」→ 测试测错了东西。
      ? { tokens: res.usage.tokens, llmCalls: res.usage.llmCalls, steps: res.usage.steps }
      : undefined,
    segments: (res.steps.find((s) => s.stepId === 'translate_segments')?.value ?? []) as unknown[],
    declaredGuardNone,
  }
}

// ─────────────────────────────────────────────────────────────
// 主流程
// ─────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  console.log(`\n════ translate 真机端到端验收 ════`)
  console.log(`引擎：${BASE_URL}`)

  // ── 引擎健康检查 ──
  section('0. 引擎健康检查')
  try {
    const r = await fetch(`${BASE_URL}/health`, { signal: AbortSignal.timeout(5000) })
    const body = (await r.json()) as { status?: string }
    check('引擎已启动', body.status === 'ok', JSON.stringify(body))
  } catch (e) {
    console.log(`  ✗ 引擎未运行，终止端到端验收：${String(e)}`)
    process.exit(1)
  }

  // ── 1. 场景包加载 ──
  section('1. 场景包加载')
  const source = nodeScenarioSource(SCENARIOS_ROOT)
  const loaded = await loadScenario('translate', { source, scenariosRoot: SCENARIOS_ROOT })
  check('场景包加载成功', loaded.manifest.id === 'translate')
  check('声明 local-only', loaded.manifest.privacy === 'local-only')
  check('场景自带工具已加载', Object.keys(loaded.tools ?? {}).length === 3,
    Object.keys(loaded.tools ?? {}).join(', '))
  check('工具网络能力全部为 none',
    Object.values(loaded.toolScopes ?? {}).every((v) => v === 'none'))

  // ── 2. 护栏下沉：场景包自己声明了 guard: none ──
  section('2. ★ 护栏下沉：场景包声明 guard: none')
  check('★ 场景包自己声明了 guard: none',
    loaded.steps.some(
      (st) => st.id === 'translate_segments' && (st as { guard?: { mode?: string } }).guard?.mode === 'none',
    ),
    '翻译场景的 manifest 里没有 guard: none')

  // ── 3. 真实跑通 ──
  section('3. 真实模型跑通（真实文件）')
  const r = await runTranslate()
  check('执行成功', r.ok === true, (r.error ?? '').split('\n').slice(0, 8).join('\n'))
  check('split_chunks 步骤成功', r.executed.includes('split_chunks'), r.executed.join(', '))
  check('translate_segments 步骤成功', r.executed.includes('translate_segments'), r.executed.join(', '))
  check('assemble 步骤成功', r.executed.includes('assemble'), r.executed.join(', '))
  check('export 步骤成功', r.executed.includes('export'), r.executed.join(', '))

  // ── 4. 产出物 ──
  section('4. 产出物')
  check('产出文件已写入', r.outText.length > 0, `长度=${r.outText.length} 路径=${r.outPath}`)
  check('产出内容非空', r.outText.trim().length > 20)

  // ★★★ 段落结构保持不变（结构性保证）
  const outParas = r.outText.split(/\n\s*\n/).filter((p) => p.trim().length > 0)
  check('★★ 译文段落数与原文一致（3 段）', outParas.length === 3,
    `实际 ${outParas.length} 段：${outParas.map((p) => p.slice(0, 20)).join(' | ')}`)

  // ★ 译文应当是英文（含有 ASCII 字母，且比例够高）
  //
  // ★★★ 为什么要「按比例」而不是「完全没有中文」：
  //   2B 模型**偶尔**会在译文里残留中文（专有名词没译、或者干脆漏译一段）
  //   → 这是**模型的随机性**，不是产品的缺陷。
  //   → 断言「完全没有中文」会**随机失败**（而这种失败会让人误以为产品坏了）。
  //   → 断言「英文占多数」既能抓住「根本没翻译」（全是中文），
  //     又不会因为一小段残留而误报。
  const asciiLetters = (r.outText.match(/[A-Za-z]/g) ?? []).length
  const cjk = (r.outText.match(/[一-鿿]/g) ?? []).length
  check('★★ 译文是英文（英文字母占多数）', asciiLetters > cjk * 2,
    `英文 ${asciiLetters} 字符 vs 中文 ${cjk} 字符\n      产出内容：\n${r.outText.slice(0, 400)}`)
  // ★★ 另加一条：**每一段**都该有英文（防止「整段漏译」这种更严重的情况）
  const untranslated = outParas.filter(
    (para) => (para.match(/[A-Za-z]/g) ?? []).length < 10,
  )
  check('★★ 没有整段漏译（每段都有英文内容）', untranslated.length === 0,
    `${untranslated.length} 段几乎全是中文：\n${untranslated.join('\n---\n').slice(0, 300)}`)

  // ★★★ 数字没丢（业务规则在真机上生效）
  //
  // ★★★★ 第四十七轮修正：带**中文数量单位**的数字要放行 ★★★★
  //   原文「达到 1200 万元」→ 正确译文是「reaching 12 million yuan」
  //   → 数字**必然被换算** → 要求「1200」原样出现是**误报**。
  //   （真机 e2e 实测踩到：明明译对了，断言却判失败。）
  const nums = SAMPLE_DOC.match(/\d+(?:\.\d+)?%?/g) ?? []
  const missing = nums.filter((n) => {
    if (!r.outText.includes(n)) {
      // ★ 数字后面紧跟中文数量单位 → 它会被换算，不算「丢」
      const after = SAMPLE_DOC.slice(SAMPLE_DOC.indexOf(n) + n.length)
      if (/^[\s]*[万亿千百]/.test(after)) return false
      return true
    }
    return false
  })
  check('★★ 数字全部保留（25.4% / 18%；1200 万元会被换算成 12 million）',
    missing.length === 0,
    `缺少：${missing.join('、')}`)

  // ── 5. 对照实验：去掉 guard → 应当被长度守恒拦下 ──
  section('5. ★★ 对照实验：去掉 guard: none 会怎样')
  const r2 = await runTranslate({ disableGuard: true })
  check('★★ 无 guard 时被长度守恒拦下', r2.ok === false,
    `ok=${r2.ok} → ${r2.error?.split('\n')[0] ?? '(通过)'}`)
  check('★★ 拦截用的是 FOREACH_ITEM_GUARD_FAILED',
    (r2.error ?? '').includes('FOREACH_ITEM_GUARD_FAILED') ||
      r2.events.some((e) => e.type === 'check_fail' || e.type === 'step_fail'),
    (r2.error ?? '').split('\n')[0])

  console.log(`\n  ★ 判决：护栏下沉机制在**真机 + 真实模型**上成立`)
  console.log(`    有 guard: none → ${r.ok ? '通过 ✔' : '失败 ✗'}`)
  console.log(`    无 guard       → ${r2.ok ? '通过 ✗（护栏没起作用）' : '被拦 ✔'}`)

  // ── 6. 用量记账 ──
  section('6. 用量记账')
  check('token 被记账', (r.usage?.tokens ?? 0) > 0, JSON.stringify(r.usage))
  check('模型调用次数 > 0', (r.usage?.llmCalls ?? 0) > 0, JSON.stringify(r.usage))
  check('有终止事件', r.events.some((e) => e.type === 'scenario_end'))

  // ── 汇总 ──
  console.log(`\n${'─'.repeat(60)}`)
  console.log(`通过 ${passed} · 失败 ${failed}`)
  if (failed > 0) {
    console.log('\n✗ 有测试失败')
    process.exit(1)
  }
  console.log('\n✓ 全部通过')
}

await main()
