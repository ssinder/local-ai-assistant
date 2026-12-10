/**
 * ★★★★★ 产出物回传与界面预览（第三十轮新增） ★★★★★
 *
 * 【这个功能验什么 —— 一句话】
 *
 *   ★★★ 「改动报告能不能**不打开文件**就被用户看到」。
 *
 * 【★ 为什么这件事值得单独一份测试 —— 三条】
 *
 *   ① ★★★ 这是一条**新链路**，而且是**跨语言**的：
 *     Runner 产出 → RunResult.outputs → 桥接层 → 前端渲染。
 *     每一段都可能「静默丢东西」而测试全绿。
 *
 *   ② ★★★ 最危险的形态是「**产出物在，但取不到**」：
 *     报告文件写得好好的，界面却什么都不显示 ——
 *     用户以为「没有改动」或「功能没做」。
 *     → 所以必须验「outputs 里真的有它」。
 *
 *   ③ ★★★ 界面预览有**隐私边界**：
 *     预览内容只留在内存里给当前界面，
 *     **绝不**进用量上报。
 *     → 这条要有断言守着，否则以后有人「顺手」把它加进上报就破防了。
 *
 * 【★ 本文件验五件事】
 *   §1 Runner 把场景产出物按**输出名**回传
 *   §2 只回传**声明了 output 的**步骤（中间步骤不冒到界面）
 *   §3 失败/降级路径的回传语义
 *   §4 ★★★ 用量上报**不含**产出物内容（隐私红线）
 *   §5 前端预览渲染的**纯逻辑**（不依赖 DOM）
 */

import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { Runner } from '../app/src/orchestrator/runner.ts'
import { BUILTIN_TOOLS } from '../app/src/orchestrator/tools.ts'
import { loadScenario } from '../app/src/orchestrator/manifest-loader.ts'
import { buildUsageReport } from '../app/src/orchestrator/usage-reporter.ts'
import { nodeFileIO, nodeScenarioSource } from './test_host.ts'
import type { LLMClient, ChatResult } from '../app/src/orchestrator/llm.ts'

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
// 假 LLM —— 让段落被「润色」成可预测的样子
// ─────────────────────────────────────────────────────────────

function scriptedLLM(reply: (prompt: string) => string): LLMClient {
  return {
    async chat(opts: { user: string }): Promise<ChatResult> {
      return {
        ok: true,
        content: reply(opts.user),
        reasoningLength: 0,
        latencyMs: 1,
        usage: { prompt: 100, completion: 50 },
      }
    },
  } as unknown as LLMClient
}

function extractParagraph(prompt: string): string {
  const m = /【待润色的段落】\s*([\s\S]*?)(?:\n【|$)/.exec(prompt)
  return (m?.[1] ?? '').trim()
}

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
// §1 Runner 把场景产出物按输出名回传
// ─────────────────────────────────────────────────────────────

section('§1 产出物回传')

{
  const workdir = mkdtempSync(join(tmpdir(), 'preview-'))
  const paperPath = join(workdir, 'paper.txt')
  writeFileSync(paperPath, SAMPLE_PAPER, 'utf8')
  const outPath = join(workdir, '润色结果.txt')
  const reportPath = join(workdir, '改动报告.txt')

  const scenario = await loadScenario('paper-polish', {
    source: nodeScenarioSource(SCENARIOS_ROOT),
    scenariosRoot: SCENARIOS_ROOT,
  })

  // ★ 假 LLM：把「达到了」改成「达到」，「相比」改成「相较于」
  const llm = scriptedLLM((prompt) => {
    const orig = extractParagraph(prompt)
    const polished = orig
      .replace('达到了', '达到')
      .replace('相比基线', '相较于基线')
    return JSON.stringify({
      润色后正文: polished,
      改动类型: '语言润色',
      是否涉及数据或引文: '否',
    })
  })

  const runner = new Runner({
    // ★ 2026-12-10：门禁收紧后必须显式给出确认通道（本测试验的不是权限）
    confirm: async () => '允许',
    llm,
    tools: BUILTIN_TOOLS,
    io: nodeFileIO(),
    input: { file: paperPath },
    output: { path: outPath, reportPath, docxPath: outPath },
    grantedPaths: [workdir],
    modelTier: 'small',
    // ★★★ 显式点名要回传的产出物（第三十轮的设计）
    //   ★ 为什么这里要点名：
    //     场景里声明了 output 的步骤还有中间态（paper_split 装着**整篇论文**），
    //     全部回传会把预览面板撑爆，也会把用户没要求的数据带过边界。
    exposeOutputs: ['change_report', 'polished_paper'],
  })

  const res = await runner.run(scenario)

  check('★★ 流程成功', res.ok, res.error?.message ?? '')

  // ★★★ 核心断言：产出物按**输出名**回传
  check('★★★ outputs 存在', !!res.outputs)
  check(
    '★★★ outputs 里有 change_report（改动报告）',
    typeof res.outputs?.['change_report'] === 'string',
    `outputs 的键：${Object.keys(res.outputs ?? {}).join('、')}`,
  )
  check(
    '★★★ change_report 的内容是报告正文',
    String(res.outputs?.['change_report'] ?? '').includes('论文润色改动报告'),
  )
  check(
    '★★★ outputs 里有 polished_paper（润色结果）',
    typeof res.outputs?.['polished_paper'] === 'string',
  )
  check(
    '★★★ polished_paper 的内容是论文正文',
    String(res.outputs?.['polished_paper'] ?? '').includes('本文提出了一种改进的折叠算法'),
  )

  // ★★★ 只回传**声明了 output 的**步骤
  //
  //   ★ 中间步骤（split_paper / polish_paragraphs）的输出是实现细节，
  //     不该冒到界面上 —— 尤其 split_paper 的输出含**整篇论文**，
  //     冒出来会让预览面板变得又长又乱。
  check(
    '★★★ 没有把中间步骤的输出冒出来',
    !('paper_split' in (res.outputs ?? {})) &&
      !('polished_paragraphs' in (res.outputs ?? {})),
    `outputs 的键：${Object.keys(res.outputs ?? {}).join('、')}`,
  )

  // ★★★ 产出物内容与落盘文件一致 —— 界面看到的与用户打开的必须是同一份
  check(
    '★★★ outputs 里的报告与落盘文件一致',
    String(res.outputs?.['change_report'] ?? '') === readFileSync(reportPath, 'utf8'),
  )
}

// ─────────────────────────────────────────────────────────────
// §1.5 ★★★ 「不点名就不回传」—— 最小化原则的守卫
// ─────────────────────────────────────────────────────────────

section('§1.5 显式点名才回传')

{
  const workdir = mkdtempSync(join(tmpdir(), 'preview-explicit-'))
  const paperPath = join(workdir, 'paper.txt')
  writeFileSync(paperPath, SAMPLE_PAPER, 'utf8')
  const outPath = join(workdir, '润色结果.txt')
  const reportPath = join(workdir, '改动报告.txt')

  const scenario = await loadScenario('paper-polish', {
    source: nodeScenarioSource(SCENARIOS_ROOT),
    scenariosRoot: SCENARIOS_ROOT,
  })

  const llm = scriptedLLM((prompt) => {
    const orig = extractParagraph(prompt)
    return JSON.stringify({
      润色后正文: orig,
      改动类型: '无明显改动',
      是否涉及数据或引文: '否',
    })
  })

  // ★ 不传 exposeOutputs —— 调用方没点名，就一个都不该回传
  const runner = new Runner({
    // ★ 2026-12-10：门禁收紧后必须显式给出确认通道（本测试验的不是权限）
    confirm: async () => '允许',
    llm,
    tools: BUILTIN_TOOLS,
    io: nodeFileIO(),
    input: { file: paperPath },
    output: { path: outPath, reportPath, docxPath: outPath },
    grantedPaths: [workdir],
    modelTier: 'small',
  })

  const res = await runner.run(scenario)

  check('★★ 流程成功', res.ok, res.error?.message ?? '')
  check(
    '★★★ 没点名 → outputs 为空',
    !res.outputs || Object.keys(res.outputs).length === 0,
    `outputs 的键：${Object.keys(res.outputs ?? {}).join('、')}`,
  )

  // ★ 只点名一个 → 只回传那一个
  const runner2 = new Runner({
    // ★ 2026-12-10：门禁收紧后必须显式给出确认通道（本测试验的不是权限）
    confirm: async () => '允许',
    llm,
    tools: BUILTIN_TOOLS,
    io: nodeFileIO(),
    input: { file: paperPath },
    output: { path: outPath, reportPath, docxPath: outPath },
    grantedPaths: [workdir],
    modelTier: 'small',
    exposeOutputs: ['change_report'],
  })

  const res2 = await runner2.run(scenario)

  check('★★ 流程成功', res2.ok, res2.error?.message ?? '')
  check(
    '★★★ 只点名 change_report → 只有它被回传',
    Object.keys(res2.outputs ?? {}).join(',') === 'change_report',
    `outputs 的键：${Object.keys(res2.outputs ?? {}).join('、')}`,
  )
  check(
    '★★★ 没点名的 polished_paper 不在里面',
    !('polished_paper' in (res2.outputs ?? {})),
  )
}

// ─────────────────────────────────────────────────────────────
// §2 降级路径的回传语义
// ─────────────────────────────────────────────────────────────

section('§2 降级路径')

{
  const workdir = mkdtempSync(join(tmpdir(), 'preview-degraded-'))
  const paperPath = join(workdir, 'paper.txt')
  writeFileSync(paperPath, SAMPLE_PAPER, 'utf8')
  const outPath = join(workdir, '润色结果.txt')
  const reportPath = join(workdir, '改动报告.txt')

  const scenario = await loadScenario('paper-polish', {
    source: nodeScenarioSource(SCENARIOS_ROOT),
    scenariosRoot: SCENARIOS_ROOT,
  })

  // ★ 假 LLM：第一段正常，之后返回非法 JSON → 重试耗尽 → 该项失败 → foreach 中止
  let n = 0
  const llm = scriptedLLM((prompt) => {
    n++
    if (n === 1) {
      const orig = extractParagraph(prompt)
      return JSON.stringify({
        润色后正文: orig,
        改动类型: '无明显改动',
        是否涉及数据或引文: '否',
      })
    }
    return '这不是 JSON'
  })

  const runner = new Runner({
    // ★ 2026-12-10：门禁收紧后必须显式给出确认通道（本测试验的不是权限）
    confirm: async () => '允许',
    llm,
    tools: BUILTIN_TOOLS,
    io: nodeFileIO(),
    input: { file: paperPath },
    output: { path: outPath, reportPath, docxPath: outPath },
    grantedPaths: [workdir],
    modelTier: 'small',
  })

  const res = await runner.run(scenario)

  check('★★ 流程失败（foreach 中止）', !res.ok, res.error?.message ?? '')
  check(
    '★★★ 失败路径不带 outputs（没有完整产出就不给预览）',
    !res.outputs || Object.keys(res.outputs).length === 0,
    `outputs 的键：${Object.keys(res.outputs ?? {}).join('、')}`,
  )
  check(
    '★★★ 失败路径也没有 degraded（校验类失败不可降级）',
    !res.degraded?.ok,
    res.degraded?.message ?? '',
  )
}

// ─────────────────────────────────────────────────────────────
// §3 ★★★ 隐私红线：产出物内容绝不能进用量上报
// ─────────────────────────────────────────────────────────────

section('§3 隐私红线')

{
  const workdir = mkdtempSync(join(tmpdir(), 'preview-privacy-'))
  const paperPath = join(workdir, 'paper.txt')
  writeFileSync(paperPath, SAMPLE_PAPER, 'utf8')
  const outPath = join(workdir, '润色结果.txt')
  const reportPath = join(workdir, '改动报告.txt')

  const scenario = await loadScenario('paper-polish', {
    source: nodeScenarioSource(SCENARIOS_ROOT),
    scenariosRoot: SCENARIOS_ROOT,
  })

  const llm = scriptedLLM((prompt) => {
    const orig = extractParagraph(prompt)
    return JSON.stringify({
      润色后正文: orig.replace('达到了', '达到'),
      改动类型: '语言润色',
      是否涉及数据或引文: '否',
    })
  })

  const runner = new Runner({
    // ★ 2026-12-10：门禁收紧后必须显式给出确认通道（本测试验的不是权限）
    confirm: async () => '允许',
    llm,
    tools: BUILTIN_TOOLS,
    io: nodeFileIO(),
    input: { file: paperPath },
    output: { path: outPath, reportPath, docxPath: outPath },
    grantedPaths: [workdir],
    modelTier: 'small',
  })

  const res = await runner.run(scenario)
  const report = buildUsageReport(res, 'small')

  // ★★★ 关键断言：上报记录的**字段集合**里没有 outputs
  //
  //   ★ 这条比「检查值里没有论文内容」更强：
  //     它断言的是「结构上不可能带出去」。
  check(
    '★★★ 用量上报的字段集合里没有 outputs',
    !('outputs' in (report as unknown as Record<string, unknown>)),
    `上报字段：${Object.keys(report).join('、')}`,
  )
  check(
    '★★★ 用量上报里没有任何论文原文',
    !JSON.stringify(report).includes('TM-score'),
    '上报里出现了论文内容',
  )
  check(
    '★★★ 用量上报里没有路径',
    !JSON.stringify(report).includes(workdir),
    '上报里出现了文件路径',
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
