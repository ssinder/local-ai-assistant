/**
 * ★★★★★ 逐段改动溯源报告的测试（第二十九轮新增） ★★★★★
 *
 * 【★ 为什么这个功能值得单独一份测试】
 *
 * ★★★ 学术场景里「**每一处改动都要能解释**」是硬要求：
 *   导师/审稿人问「你这里为什么改了」，你必须答得上来。
 *   而在实现这个功能之前，用户拿到的是**一整篇润色后的论文** ——
 *   「哪一段改了什么」只能靠逐字对比人工找。
 *
 * ★★★ 而模型**其实已经产出了**改动信息
 *   （`改动类型` / `是否涉及数据或引文`）——
 *   只是在聚合时被压成了纯文本，**白产了**。
 *   → 这个功能的意义就是**把白产的信息留住**。
 *
 * 【★ 本文件重点验五件事】
 *   ① 提取文本的逻辑与护栏/聚合**完全一致**（一份定义，三处复用）
 *   ② 报告只含**正文段落**（标题/参考文献没被润色，不该出现在报告里）
 *   ③ 报告能**逐段对照**（原文 + 改后 + 改动类型 + 字数变化）
 *   ④ 「是否涉及数据」用**确定性规则**判定，不采信模型自述
 *   ⑤ 模型自述与规则**不一致时必须说出来**
 */

import { strict as assert } from 'node:assert'
import { resolve } from 'node:path'

import {
  splitPaper,
  buildChangeRecords,
  renderChangeReport,
  extractDataNumbers,
  involvesDataOrCitation,
  type PaperParagraph,
} from '../app/src/orchestrator/paper-tools.ts'
import { extractProducedText, extractChangeMeta } from '../app/src/orchestrator/produced-text.ts'
import { compileRuleForTest } from '../app/src/orchestrator/manifest-loader.ts'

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

// ═════════════════════════════════════════════════════════════
// §1 共享的取文本逻辑 —— 护栏 / 聚合 / 溯源三方必须一致
// ═════════════════════════════════════════════════════════════

section('§1 共享的取文本逻辑')

{
  // ★★ 论文润色的真实产出形态
  const produced = {
    润色后正文: '这是润色后的正文',
    改动类型: '语言润色',
    是否涉及数据或引文: '否',
  }
  check(
    '★★ 结构化产出能取到正文',
    extractProducedText(produced) === '这是润色后的正文',
  )
  check(
    '★★ 能取到改动类型',
    extractChangeMeta(produced).changeType === '语言润色',
  )
  check(
    '★★ 能取到「是否涉及数据」',
    extractChangeMeta(produced).involvesData === false,
  )

  // ★★★ 关键回归：不能「取第一个字符串」
  const tricky = { 改动类型: '措辞调整', 润色后正文: '真正的正文' }
  check(
    '★★★ 多个字符串字段时取的是「文本类」字段，不是第一个',
    extractProducedText(tricky) === '真正的正文',
    `实际：${String(extractProducedText(tricky))}`,
  )

  // ★★ 取不到时返回 null（不是空字符串）
  check('★★ 取不到文本 → null', extractProducedText({ a: 1, b: 2 }) === null)
  check('★★ 字符串本身 → 原样', extractProducedText('abc') === 'abc')
}

// ═════════════════════════════════════════════════════════════
// §2 确定性数据判定 —— 不采信模型自述
// ═════════════════════════════════════════════════════════════

section('§2 确定性数据判定')

{
  check('★★ 0.92 是数据型数字', extractDataNumbers('TM-score 0.92').includes('0.92'))
  check('★★ 12% 是数据型数字', extractDataNumbers('提升了 12%').includes('12%'))
  check('★★ 1e-4 是数据型数字', extractDataNumbers('学习率 1e-4').includes('1e-4'))
  check('★★ 12 层 是数据型数字', extractDataNumbers('12 层 Transformer').includes('12 层'))
  check(
    '★★ 纯年份不算数据型数字（否则「2023 年」会被误伤）',
    extractDataNumbers('发表于 2023 年').length === 0,
    `实际：${JSON.stringify(extractDataNumbers('发表于 2023 年'))}`,
  )

  check('★★ 含 0.92 的段落 → 涉及数据', involvesDataOrCitation('TM-score 达到 0.92'))
  check('★★ 含 [1] 的段落 → 涉及引文', involvesDataOrCitation('如前所述 [1]'))
  check(
    '★★ 含 (2020) 的段落 → 涉及引文',
    involvesDataOrCitation('Smith (2020) 指出'),
  )
  check(
    '★★ 纯文字段落 → 不涉及数据',
    !involvesDataOrCitation('这是一段没有任何数据和引用的普通文字。'),
  )

  // ★★★ 正则带 g 标志时 lastIndex 有状态 —— 连续调用必须都对
  const t = 'a 0.92 b 12% c 0.85'
  const first = extractDataNumbers(t)
  const second = extractDataNumbers(t)
  check(
    '★★★ 连续调用结果一致（正则 lastIndex 状态没污染）',
    JSON.stringify(first) === JSON.stringify(second),
    `${JSON.stringify(first)} vs ${JSON.stringify(second)}`,
  )
}

// ═════════════════════════════════════════════════════════════
// §3 业务规则能复用共享定义
// ═════════════════════════════════════════════════════════════

section('§3 业务规则复用共享定义')

{
  // ★★ 模拟 manifest 里的 numbers_unchanged 规则
  const rule = compileRuleForTest(
    'numbers_unchanged',
    `(value, ctx) => {
      const v = value || {};
      const polished = String(v['润色后正文'] || '').trim();
      const upstream = (ctx && ctx.upstream) || {};
      const para = upstream['paragraph'];
      if (!para || typeof para !== 'object') return null;
      const original = String(para['body'] || '').trim();
      if (!original || !polished) return null;
      const orig = extractDataNumbers(original);
      const after = extractDataNumbers(polished);
      const missing = orig.filter((n) => !after.includes(n));
      if (missing.length > 0) return '数据被改了: ' + missing.join('、');
      return null;
    }`,
  )

  const ctx = {
    upstream: { paragraph: { body: 'TM-score 达到 0.92，提升 12%' } },
  }
  check(
    '★★ 规则能调用注入的 extractDataNumbers（未改数据 → 通过）',
    rule.check({ 润色后正文: 'TM-score 达到 0.92，提升 12%' }, ctx) === null,
  )
  const bad = rule.check({ 润色后正文: 'TM-score 达到 0.95，提升 12%' }, ctx)
  check(
    '★★★ 规则能调用注入的 extractDataNumbers（改了数据 → 拦下）',
    typeof bad === 'string' && bad.includes('0.92'),
    String(bad),
  )
}

// ═════════════════════════════════════════════════════════════
// §4 改动记录 —— 只含正文，逐段可对照
// ═════════════════════════════════════════════════════════════

section('§4 改动记录')

const PAPER = `# 基于深度学习的蛋白质结构预测方法研究

## 摘要

本文提出了一种改进的折叠算法，在标准测试集上的 TM-score 达到了 0.92，相比基线方法提升了 12%。

## 一、方法

我们的模型由编码器和解码器两部分组成。编码器使用 12 层 Transformer 结构。

## 参考文献

[1] AlphaFold2
`

let paras: PaperParagraph[] = []
let records = []

{
  paras = splitPaper(PAPER)
  const bodyParas = paras.filter((p) => p.kind === 'body')
  check('★★ 解析出 2 个正文段落', bodyParas.length === 2, `实际 ${bodyParas.length}`)

  // 模拟 foreach 的产出：结构化对象
  const polished = [
    {
      润色后正文: '本文提出了一种改进的折叠算法，在标准测试集上的 TM-score 达到 0.92，相较于基线方法提升了 12%。',
      改动类型: '语言润色',
      是否涉及数据或引文: '否', // ★★ 模型说「否」，但原文里明明有 0.92 和 12%
    },
    {
      润色后正文: '本模型由编码器与解码器两个模块构成。编码器采用 12 层 Transformer 结构。',
      改动类型: '语句精简',
      是否涉及数据或引文: '否',
    },
  ]

  records = buildChangeRecords(paras, polished)

  check('★★ 记录条数 = 正文段落数', records.length === 2)
  check('★★★ 报告不含标题（标题没被润色）', !records.some((r) => r.original.includes('基于深度学习')))
  check('★★★ 报告不含参考文献（没被润色）', !records.some((r) => r.original.includes('AlphaFold2')))
  check('★★★ 第一段确实被改过', records[0]!.changed)
  check('★★ 改动类型被留住了', records[0]!.changeType === '语言润色', records[0]!.changeType)
  check('★★ 第二段改动类型也对', records[1]!.changeType === '语句精简')
  check('★★ 字数变化率算对了', Math.abs(records[0]!.deltaRatio) < 0.2)

  // ★★★ 关键：涉及数据的判定**不看模型自述**
  check(
    '★★★ 第一段含 0.92 与 12% → 规则判定「涉及数据」',
    records[0]!.involvesData === true,
    `实际 ${records[0]!.involvesData}`,
  )
  check(
    '★★★ 模型自述是「否」→ 不一致被标记出来',
    records[0]!.metaMismatch === true,
    `modelSaysData=${String(records[0]!.modelSaysData)}`,
  )
  check(
    '★★★ 模型自述被保留为参考',
    records[0]!.modelSaysData === false,
  )
}

// ═════════════════════════════════════════════════════════════
// §5 报告渲染 —— 用户能逐段核对
// ═════════════════════════════════════════════════════════════

section('§5 报告渲染')

{
  const report = renderChangeReport(records, {
    source: '/tmp/论文.txt',
    originalChars: 100,
    polishedChars: 98,
  })

  check('★★ 报告有标题', report.includes('论文润色改动报告'))
  check('★★ 报告有源文件', report.includes('/tmp/论文.txt'))
  check('★★ 报告有段落统计', report.includes('正文段落：2 段'))
  check('★★ 报告说明改了几段', report.includes('实际改动：2 段'))
  check('★★★ 报告列出每段的改动类型', report.includes('语言润色') && report.includes('语句精简'))
  check('★★★ 报告同时给出原文与改后', report.includes('原文：') && report.includes('改后：'))
  check('★★★ 报告标注了含数据的段落', report.includes('含数据/引文'))
  check(
    '★★★ 报告说明了模型自述与实际不一致',
    report.includes('模型自称') || report.includes('不涉及数据'),
  )
  check('★★★ 报告告诉用户数据仍被核对过', report.includes('核对'))

  // ★★ 没改动时也要有可读的输出
  const noChange = buildChangeRecords(paras, [
    { 润色后正文: paras.filter((p) => p.kind === 'body')[0]!.body, 改动类型: '无明显改动' },
    { 润色后正文: paras.filter((p) => p.kind === 'body')[1]!.body, 改动类型: '无明显改动' },
  ])
  const r2 = renderChangeReport(noChange)
  check('★★ 没有改动时说明「没有任何段落被修改」', r2.includes('没有任何段落被修改'))
  check('★★ 没有改动时不给逐段明细', !r2.includes('原文：'))
}

// ═════════════════════════════════════════════════════════════

console.log('\n' + '═'.repeat(62))
console.log(`通过 ${passed} 项，失败 ${failed} 项`)
console.log('═'.repeat(62))

if (failed > 0) {
  console.log('✗ 有失败项')
  process.exit(1)
} else {
  console.log('✓ 全部通过')
}
