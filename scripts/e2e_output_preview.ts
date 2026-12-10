/**
 * ★★★★★ 真机 e2e：产出物回传与界面预览（第三十轮） ★★★★★
 *
 * 【这个功能验什么 —— 一句话】
 *
 *   ★★★ 「真机上，用户能不能不打开文件就看到改动」。
 *
 * 【★ 为什么必须真机 —— 三条】
 *
 *   ① ★★★ 假 LLM 的输出是**可预测**的，
 *     而真实 2B 模型的输出**有各种意外**：
 *     多余的空白、换行、Markdown 符号、模型自己加的说明文字。
 *     → 只有真机能暴露「预览会不会被模型输出搞崩」。
 *
 *   ② ★★★ 预览是**整条链路的最后一环**：
 *     Runner → outputs → 桥接层 → 预览渲染。
 *     任何一环丢东西，界面就是空的。
 *     → 真机跑一遍才是端到端证明。
 *
 *   ③ ★★★★ 最危险的形态是「产出物在，但取不到」：
 *     报告文件写得好好的，界面却什么都不显示。
 *     → 必须同时断言「文件有内容」+「outputs 里有内容」。
 *
 * 【★ 本文件验四件事】
 *   §1 真机上 outputs 真的带回了改动报告
 *   §2 报告内容与落盘文件一致
 *   §3 ★★★ 预览渲染出来的 HTML 与报告对得上
 *   §4 ★★★ 预览没有把模型输出的 HTML 当成标签（注入防护）
 */

import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { Runner } from '../app/src/orchestrator/runner.ts'
import { BUILTIN_TOOLS } from '../app/src/orchestrator/tools.ts'
import { loadScenario } from '../app/src/orchestrator/manifest-loader.ts'
import { renderOutputPreview } from '../app/src/orchestrator/output-preview.ts'
import { nodeFileIO, nodeScenarioSource } from './test_host.ts'
import { LLMClient } from '../app/src/orchestrator/llm.ts'

const SCENARIOS_ROOT = resolve(import.meta.dirname, '../app/scenarios')
// ★ 端口可覆盖 —— 与其余 e2e 脚本保持一致（E2E_PORT）
//
// ★ 为什么必须一致：
//   之前这里硬编码 8399，其余 7 个 e2e 脚本都读 `E2E_PORT`。
//   后果是「换端口跑 e2e」时这两个脚本**静默打到另一个引擎** ——
//   如果那个引擎参数不对（比如缺 --reasoning off），
//   报出来的错是「模型产生了思考内容」，与真实原因毫无关联，极难排查。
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
// §1 真机上 outputs 真的带回了改动报告
// ─────────────────────────────────────────────────────────────

section('§1 真机产出物回传')

const workdir = mkdtempSync(join(tmpdir(), 'e2e-preview-'))
const paperPath = join(workdir, 'paper.txt')
writeFileSync(paperPath, SAMPLE_PAPER, 'utf8')
const outPath = join(workdir, '润色结果.txt')
const reportPath = join(workdir, '改动报告.txt')

const scenario = await loadScenario('paper-polish', {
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
  input: { file: paperPath },
  output: { path: outPath, reportPath, docxPath: outPath },
  grantedPaths: [workdir],
  modelTier: 'small',
  // ★★★ 只点名要预览的那一个产出物
  exposeOutputs: ['change_report'],
})

const t0 = Date.now()
const res = await runner.run(scenario)
const elapsed = Date.now() - t0

check('★★ 流程成功', res.ok, res.error?.message ?? '')
console.log(`  ℹ 耗时 ${(elapsed / 1000).toFixed(1)}s`)

check('★★★ outputs 存在', !!res.outputs)
check(
  '★★★ outputs 里有 change_report',
  typeof res.outputs?.['change_report'] === 'string',
  `outputs 的键：${Object.keys(res.outputs ?? {}).join('、')}`,
)

// ★ 只点名一个 → 不能多带
check(
  '★★★ 没点名的产出物不在里面',
  !('polished_paper' in (res.outputs ?? {})) && !('paper_split' in (res.outputs ?? {})),
  `outputs 的键：${Object.keys(res.outputs ?? {}).join('、')}`,
)

// ─────────────────────────────────────────────────────────────
// §2 报告内容与落盘文件一致
// ─────────────────────────────────────────────────────────────

section('§2 与落盘文件一致')

{
  const fileExists = readFileSync(reportPath, 'utf8')
  check('★★★ 改动报告文件存在且非空', fileExists.length > 0)
  check(
    '★★★ outputs 里的报告与落盘文件**逐字相同**',
    String(res.outputs?.['change_report'] ?? '') === fileExists,
    `outputs 长度 ${String(res.outputs?.['change_report'] ?? '').length} vs 文件长度 ${fileExists.length}`,
  )
}

// ─────────────────────────────────────────────────────────────
// §3 ★★★ 预览渲染出来的 HTML 与报告对得上
// ─────────────────────────────────────────────────────────────

section('§3 预览渲染')

{
  const report = String(res.outputs?.['change_report'] ?? '')
  const html = renderOutputPreview({ output: 'change_report', title: '逐段改动对照' }, res.outputs)

  check('★★★ 生成了预览 HTML', html.length > 0, `报告长度 ${report.length}`)

  // ★★★ 报告里真有段落块吗？（真实模型可能一个字都没改）
  const blockCount = (report.match(/^【第 /gm) ?? []).length
  console.log(`  ℹ 报告里的段落块数：${blockCount}`)

  if (blockCount > 0) {
    check('★★★ 预览里出现了段落数', html.includes(`${blockCount} 段有改动`), html.slice(0, 200))
    check('★★★ 预览标题是配置的文字', html.includes('逐段改动对照'))

    // ★★★ 预览里的每一行都应来自报告 —— 不能凭空多出内容
    const firstBlock = /【第 \d+ 段】[^\n]*/.exec(report)
    check(
      '★★★ 预览含第一个段落块的首行',
      !!firstBlock && html.includes(firstBlock[0].replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')),
      firstBlock?.[0] ?? '',
    )

    // ★ 改动清单必须在预览里（这是第三十轮新增的核心价值）
    check(
      '★★★ 预览含「改了什么」清单',
      html.includes('改了什么'),
      html.slice(0, 300),
    )
  } else {
    console.log('  ℹ 本次真实模型未产生任何字面改动 → 预览为空是**正确**行为')
    check('★★★ 无改动时预览为空串', html === '', html.slice(0, 200))
  }
}

// ─────────────────────────────────────────────────────────────
// §4 ★★★ 注入防护：模型输出里的 HTML 不能变成标签
// ─────────────────────────────────────────────────────────────

section('§4 注入防护')

{
  const evil = renderOutputPreview(
    { output: 'change_report', title: '逐段改动对照' },
    {
      change_report:
        '══════ 论文润色改动报告 ══════\n\n【第 1 段】语言润色\n  原文：<img src=x onerror=alert(1)>\n  改后：<script>alert(2)</script>\n',
    },
  )

  check('★★★ <script> 没变成真标签', !evil.includes('<script>'), evil.slice(0, 300))
  // ★★★ 注意：这里断言的是「没有**未转义**的标签」，
  //   而不是「文本里没有 onerror」——
  //   转义后的 `&lt;img src=x onerror=alert(1)&gt;` 里 onerror 仍是**文本**，
  //   它不会变成属性，是安全的。
  //   → 断言写成「没有未转义的 `<img`」才准确。
  check('★★★ <img 没变成真标签', !evil.includes('<img'), evil.slice(0, 300))
  check('★★★ 但内容仍在（转义后可见）', evil.includes('&lt;script&gt;'))
  check(
    '★★★ 转义后 onerror 仍只是文本（不是属性）',
    evil.includes('&lt;img src=x onerror=alert(1)&gt;'),
    evil.slice(0, 300),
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
