/**
 * ★★★★★ 长文摘要场景的行为测试（第五十轮新增）★★★★★
 *
 * ★★ 重点验「分级合并」这条**新框架边界**：
 *   切分 → 分组 → 逐组合并 → 总纲
 *   → 每层输入长度都受控 → 2B 处理得了。
 *
 * ★★ 核心纪律（第四十一轮）：
 *   「程序保证结构，模型负责表达」——
 *   分组、编号、排版全是**程序**的活（可测）；
 *   综合、总纲是**模型**的活（靠 e2e 验）。
 */

import {
  splitForSummary,
} from '../app/scenarios/summarize/tools/split.ts'
import {
  groupSummaries,
  renderGroupInput,
  renderFinalInput,
  renderSummaryMarkdown,
  renderPartsText,
} from '../app/scenarios/summarize/tools/assemble.ts'
import { loadScenario } from '../app/src/orchestrator/manifest-loader.ts'
import { nodeScenarioSource } from './test_host.ts'
import { resolve } from 'node:path'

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
  console.log(`\n\x1b[1m${title}\x1b[0m`)
}

const DOC = `# 第一章 背景

本项目要降低客服成本。2024 年第三季度调研了 37 家企业。

# 第二章 问题

知识分散在三个地方，新人平均要 12 天才能独立应答。

# 第三章 方案

采用 2B 量化模型，在 8GB 机器上能跑。包含六个场景。

# 第四章 计划

分三个阶段，第一阶段 6 周。总预算 48 万元。
`

async function main(): Promise<void> {
  // ══════════════════════════════════════════════════════
  // §1 切分
  // ══════════════════════════════════════════════════════
  section('§1 切分')

  {
    const r = splitForSummary(DOC, 120, 30)
    check('切出多块', r.chunks.length >= 2, `实际 ${r.chunks.length} 块`)
    check('★ 每块不超上限', r.chunks.every((c) => c.chars <= 120 * 1.2), `最大 ${Math.max(...r.chunks.map((c) => c.chars))}`)
    check('★ 标题被抽成结构线索', r.headings.length >= 3, `实际 ${r.headings.length}：${r.headings.join('、')}`)
    check('★ 标题去掉 Markdown 标记', !r.headings.some((h) => h.startsWith('#')), `实际：${r.headings.join('、')}`)
    check('总字数正确', r.totalChars === DOC.trim().length, `实际 ${r.totalChars}`)
    check('★ 每块有位置（0~1）', r.chunks.every((c) => c.position >= 0 && c.position <= 1))
    check(
      '★ 位置递增',
      r.chunks.every((c, i) => i === 0 || c.position >= r.chunks[i - 1]!.position),
    )
    check('★ 序号连续', r.chunks.every((c, i) => c.index === i + 1))
  }

  {
    check('空文本不崩', splitForSummary('', 100, 10).chunks.length === 0)
    check('只有空白不崩', splitForSummary('   \n\n  ', 100, 10).chunks.length === 0)
    check(
      '★ 超长段落被按句子切开（2B 处理不了太长的一段）',
      splitForSummary('句子一。'.repeat(300), 200, 20).chunks.length >= 2,
    )
  }

  {
    // ★ 过短的块并入上一块（碎片块摘要出来没意义）
    const manyShort = '短。\n\n' + Array.from({ length: 10 }, (_, i) => `第${i}段内容比较短。`).join('\n\n')
    const r = splitForSummary(manyShort, 1000, 30)
    check(
      '★ 没有产生大量碎片块',
      r.chunks.length < 6,
      `实际 ${r.chunks.length} 块：${r.chunks.map((c) => c.chars).join(',')}`,
    )
  }

  // ══════════════════════════════════════════════════════
  // §2 分组（★ 新边界）
  // ══════════════════════════════════════════════════════
  section('§2 分组')

  {
    const parts = Array.from({ length: 7 }, (_, i) => ({
      index: i + 1,
      summary: `第 ${i + 1} 部分的概要内容`,
    }))
    const groups = groupSummaries(parts, 3)
    check('分组成功', groups.length === 3, `实际 ${groups.length} 组`)
    check('★ 组大小不超过上限', groups.every((g) => g.members.length <= 3))
    check(
      '★ 所有块都在某组里（不漏）',
      groups.reduce((a, g) => a + g.members.length, 0) === 7,
    )
    check('★ 组序号连续', groups.every((g, i) => g.index === i + 1))
    check(
      '★ 组的输入含每一部分',
      groups.every((g) => g.members.every((m) => renderGroupInput(g).includes(m.summary))),
    )
    check(
      '★ 组的输入是**可读文本**（不是 JSON）',
      !renderGroupInput(groups[0]!).startsWith('['),
      `实际：${renderGroupInput(groups[0]!).slice(0, 60)}`,
    )
  }

  {
    check('空数组不崩', groupSummaries([], 3).length === 0)
    check('单块不崩', groupSummaries([{ index: 1, summary: 'x' }], 3).length === 1)
    check(
      '★ 上限为 0 时按 1 处理（不崩）',
      groupSummaries([{ index: 1, summary: 'a' }, { index: 2, summary: 'b' }], 0).length === 2,
    )
    check(
      '★ 空的 summary 被过滤掉（不占组）',
      groupSummaries([{ index: 1, summary: '  ' }, { index: 2, summary: '有内容' }], 3).length === 1,
    )
  }

  {
    // ★ 关键：分组让**每层输入变短**
    const parts = Array.from({ length: 12 }, (_, i) => ({
      index: i + 1,
      summary: `内容 ${i} `.repeat(50),
    }))
    const fine = groupSummaries(parts, 3)
    const coarse = groupSummaries(parts, 12)
    check(
      '★ 分组越细 → 单组输入越短',
      renderGroupInput(fine[0]!).length < renderGroupInput(coarse[0]!).length,
    )
    check('★ 覆盖的块数相同', fine.reduce((a, g) => a + g.members.length, 0) === coarse.reduce((a, g) => a + g.members.length, 0))
  }

  {
    // ★ 最终输入是**可读文本**
    const text = renderFinalInput([
      { index: 1, summary: '第一大部分讲了什么' },
      { index: 2, summary: '第二大部分讲了什么' },
    ])
    check('★ 最终输入含每一部分', text.includes('第一大部分') && text.includes('第二大部分'))
    check('★ 最终输入不是 JSON', !text.startsWith('['))
    check('空数组不崩', renderFinalInput([]) === '')
  }

  // ══════════════════════════════════════════════════════
  // §3 Markdown 排版
  // ══════════════════════════════════════════════════════
  section('§3 Markdown 排版')

  {
    const md = renderSummaryMarkdown(
      { 总纲: '总纲内容', 要点: ['一', '二'], 提到的事实: ['48 万元'] },
      { chunkCount: 5, totalChars: 1000 },
    )
    check('含总纲节', md.includes('**总纲**') && md.includes('总纲内容'))
    check('★ 要点是列表', md.includes('- 一') && md.includes('- 二'))
    check('★ 事实单独成节', md.includes('## 提到的具体事实'))
    check('★ 页脚有来源信息', md.includes('5 个部分') && md.includes('1000 字'))
    check(
      '★ 缺项不留空节',
      !renderSummaryMarkdown({ 总纲: 'x' }).includes('## 要点'),
    )
    check(
      '★ 空项不留空条目',
      !renderSummaryMarkdown({ 要点: ['  ', ''] }).includes('- '),
    )
  }

  {
    const text = renderPartsText([
      { index: 1, summary: '第一部分内容' },
      { index: 2, summary: '  ' },
      { index: 3, summary: '第三部分内容' },
    ])
    check('★ 空摘要被跳过', !text.includes('【第 2 部分】'))
    check('★ 编号正确', text.includes('【第 1 部分】') && text.includes('【第 3 部分】'))
  }

  // ══════════════════════════════════════════════════════
  // §4 场景包声明
  // ══════════════════════════════════════════════════════
  section('§4 场景包声明')
  {
    const source = nodeScenarioSource(SCENARIOS_ROOT)
    const loaded = await loadScenario('summarize', {
      source,
      scenariosRoot: SCENARIOS_ROOT,
    })
    check('场景加载成功', loaded.manifest.id === 'summarize')
    check(
      '★ 接受 PDF（长文摘要最常见的输入）',
      (loaded.manifest.inputs?.[0]?.accept ?? []).includes('.pdf'),
    )
    check(
      '★ 有两级 foreach（逐块 + 逐组合并）',
      loaded.steps.filter((s) => s.type === 'foreach').length === 2,
    )
    check(
      '★ 两个 foreach 都显式关闭了守恒护栏',
      loaded.steps
        .filter((s) => s.type === 'foreach')
        .every((s) => (s as { guard?: { mode?: string } }).guard?.mode === 'none'),
    )
    check(
      '★ 有业务规则（数字必须来自原文）',
      loaded.steps.some(
        (s) => s.type === 'llm' && (s.businessRules?.length ?? 0) > 0,
      ),
    )
    check(
      '★ 声明了会话投影（可指代各部分）',
      loaded.manifest.session?.from === 'chunk_summaries',
    )
    check(
      '★ 量词是「部分」（不是默认的「段」）',
      loaded.manifest.session?.unitNoun === '部分',
    )
  }

  // ══════════════════════════════════════════════════════
  // §5 判决性实验
  // ══════════════════════════════════════════════════════
  section('§5 判决性实验')
  {
    // ★ 破坏判据：分组上限设成极大 → 退化成「不分级」
    const parts = Array.from({ length: 9 }, (_, i) => ({
      index: i + 1,
      summary: `内容 ${i} `.repeat(30),
    }))
    const graded = groupSummaries(parts, 3)
    const flat = groupSummaries(parts, 999)
    check(
      '反向验证：分级确实把输入拆小了',
      renderGroupInput(graded[0]!).length < renderGroupInput(flat[0]!).length,
    )
    check(
      '反向验证：分级后组数更多（每组更小）',
      graded.length > flat.length,
      `分级 ${graded.length}｜不分级 ${flat.length}`,
    )

    // ★ 破坏判据：把「结构」交给模型（让模型自己拼 Markdown）→ 会漏条目
    //   这里验的是「程序渲染」比「模型拼」可靠：
    const modelStyle = '要点：\n' + ['一', '二'].map((p) => `- ${p}`).join('\n')
    const programStyle = renderSummaryMarkdown({ 要点: ['一', '二'] })
    check(
      '反向验证：程序渲染保证条目**都在**（模型可能漏）',
      programStyle.includes('- 一') && programStyle.includes('- 二') &&
        programStyle.includes('## 要点'),
    )
    void modelStyle
  }

  console.log(`\n${'─'.repeat(60)}`)
  console.log(`通过 ${passed} 项，失败 ${failed} 项`)
  console.log('─'.repeat(60))
  if (failed > 0) process.exit(1)
}

main().catch((e) => {
  console.error('测试崩溃：', e)
  process.exit(1)
})
