/**
 * ★★★★★ 产出物预览渲染（第三十轮） ★★★★★
 *
 * 【这个功能验什么 —— 一句话】
 *
 *   ★★★ 「改动报告能不能**不打开文件**就被用户看到，而且看到的是**对的**」。
 *
 * 【★ 为什么值得单独一份测试 —— 四条】
 *
 *   ① ★★★ 这是**整条链路的最后一环**：
 *     Runner 产出 → outputs → 桥接层 → **预览渲染**。
 *     前面全对、最后一环错了 = 用户什么都没看到，
 *     而流程「成功」、文件也在、界面一片正常。
 *     → 这是最典型的「看起来对但其实错了」。
 *
 *   ② ★★★ 预览逻辑曾经写在 main.ts 里 —— **测不了**（依赖 DOM）。
 *     抽成纯函数模块后才有了这份测试。
 *     → 「抽出来」这件事本身就是为了可测。
 *
 *   ③ ★★★★ 报告内容是**模型生成的** → 必须转义：
 *     模型如果输出 `<script>` 或 `&`，不转义就是注入。
 *     → 这条要有断言守着。
 *
 *   ④ ★★★ 「拆块」是**格式契约**：
 *     生成端写「【第 N 段】」，预览端认这个标记。
 *     两端不同步 → 界面什么都不显示（静默失败）。
 *     → 这条要有断言守着。
 *
 * 【★ 本文件验五件事】
 *   §1 拆块 —— 报告被正确切成段落块
 *   §2 过滤 —— 汇总统计块不算「改动段落」
 *   §3 渲染 —— HTML 结构正确、内容正确、转义正确
 *   §4 边界 —— 没有产出物 / 空内容 / 没配预览 → 空串
 *   §5 ★★★ 端到端一致 —— 预览内容与落盘文件内容对得上
 */

import {
  renderOutputPreview,
  splitReportBlocks,
  pickChangedBlocks,
  escapeHtml,
} from '../app/src/orchestrator/output-preview.ts'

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
// 样例报告 —— 结构与 paper-tools.ts 的 renderChangeReport 一致
// ─────────────────────────────────────────────────────────────

const SAMPLE_REPORT = `══════ 论文润色改动报告 ══════

源文件：/tmp/paper.txt
正文段落：5 段
实际改动：3 段，未改动：2 段
总字数：1250 → 1240（-10，-1%）
涉及数据/引文的段落：2 段（这些段落的数据与引文已原样保留）
文字改动：共 4 处

⚠ 注意：有 1 段模型自称「不涉及数据」，但原文里确实有数字或引文（第 1 段）。
  → 这些段落的数据仍然被**逐个核对过**，未被改动 —— 规则不采信模型的自述。

── 逐段改动明细 ──

【第 1 段】语言润色 · 含数据/引文（已原样保留） · 模型曾自称「不涉及数据」，已按原文核对
  字数：120 → 118（-2%）
  改了什么（共 2 处）：
    1. 删掉「了」
    2. 把「相比」改成「相较于」
  原文：
    本文提出了一种改进的折叠算法，在标准测试集上的 TM-score 达到了 0.92，相比基线方法提升了 12%。
  改后：
    本文提出了一种改进的折叠算法，在标准测试集上的 TM-score 达到 0.92，相较于基线方法提升了 12%。

【第 2 段】结构调整 · 含数据/引文（已原样保留）
  字数：200 → 205（+3%）
  改了什么（共 2 处）：
    1. 把「12 层」改成「十二层」
    2. 插入「的」
  原文：
    我们的模型由编码器和解码器两部分组成，使用 12 层 Transformer 结构。
  改后：
    我们的模型由编码器和解码器的两部分组成，使用 12 层 Transformer 结构。

【第 3 段】语言润色
  字数：150 → 150（0%）
  改了什么：只有空格/排版上的细微差别，文字本身没变。
  原文：
    批大小为 16，学习率为 1e-4，训练轮数为 100。
  改后：
    批大小为 16，学习率为 1e-4，训练轮数为 100。

── 说明 ──
  · 上面列出的是**逐字对照**的结果：只标出真正被增删的字词。
  · 对照时**忽略空格差异**（中文论文里空格极不统一，
    否则满屏都是没意义的空格改动，反而会盖住真正的文字改动）。
  · 改动**好不好**不由这份报告判断 —— 那由两道校验负责：
    ① 长度守恒（润色后长度偏离原文 40% 以上会被拦下重试）
    ② 数据不变（原文里的数据型数字必须原样出现）
  · 含数据/引文的段落，其数字与引文都经过逐个核对，未被改动。
`

// ─────────────────────────────────────────────────────────────
// §1 拆块
// ─────────────────────────────────────────────────────────────

section('§1 拆块')

{
  const blocks = splitReportBlocks(SAMPLE_REPORT)

  check('★★★ 至少切出 4 块（汇总 + 3 段）', blocks.length >= 4, `实际 ${blocks.length} 块`)
  check(
    '★★★ 第一块是汇总统计（不是段落块）',
    !blocks[0][0].startsWith('【第 '),
    `第一块首行：${blocks[0][0]}`,
  )
  check(
    '★★★ 段落块以「【第 」开头',
    blocks[1][0].startsWith('【第 '),
    `第二块首行：${blocks[1][0]}`,
  )
  check(
    '★★★ 段落块首行含段号与改动类型',
    blocks[1][0].includes('【第 1 段】') && blocks[1][0].includes('语言润色'),
    blocks[1][0],
  )
  check(
    '★★★ 段落块首行带「含数据/引文」标记',
    blocks[1][0].includes('含数据/引文'),
    blocks[1][0],
  )
  check(
    '★★★ 每个段落块都包含原文与改后',
    blocks.slice(1).every((b) => b.some((l) => l.includes('原文：')) && b.some((l) => l.includes('改后：'))),
  )
  check(
    '★★★ 段落明细部分能完整还原（不丢行）',
    blocks
      .slice(1) // ★ 跳过第一块（汇总统计）
      .flat()
      .join('\n')
      .replace(/\n+/g, '\n')
      .trim() ===
      SAMPLE_REPORT.slice(
        SAMPLE_REPORT.indexOf('【第 1 段】'),
        SAMPLE_REPORT.indexOf('── 说明 ──'),
      )
        .replace(/\n+/g, '\n')
        .trim(),
  )
  check(
    '★★★ 「── 说明 ──」被截断（它是报告结尾，不是段落内容）',
    !blocks.flat().some((l) => l.includes('── 说明 ──')),
    blocks.flat().filter((l) => l.includes('说明')).join(' / '),
  )
  check(
    '★★★ 报告结尾的说明文字没混进最后一个段落块',
    !blocks[blocks.length - 1]!.some((l) => l.includes('忽略空格差异')),
  )
}

// ─────────────────────────────────────────────────────────────
// §2 过滤
// ─────────────────────────────────────────────────────────────

section('§2 过滤')

{
  const changed = pickChangedBlocks(SAMPLE_REPORT)

  check('★★★ 挑出 3 个改动段落块', changed.length === 3, `实际 ${changed.length}`)
  check(
    '★★★ 汇总统计块被排除',
    !changed.some((b) => b[0].includes('段落总数')),
  )
  check(
    '★★★ 段号顺序正确',
    changed[0][0].includes('第 1 段') &&
      changed[1][0].includes('第 2 段') &&
      changed[2][0].includes('第 3 段'),
  )

  // ★ 边界：没有段落块的报告
  const noBlocks = pickChangedBlocks('论文润色改动报告\n段落总数：0  实际改动：0\n')
  check('★★★ 没有段落块时返回空数组', noBlocks.length === 0)
}

// ─────────────────────────────────────────────────────────────
// §3 渲染
// ─────────────────────────────────────────────────────────────

section('§3 渲染')

{
  const html = renderOutputPreview(
    { output: 'change_report', title: '逐段改动对照' },
    { change_report: SAMPLE_REPORT },
  )

  check('★★★ 生成了 HTML', html.length > 0)
  check('★★★ 用了 details/summary 可折叠', html.includes('<details') && html.includes('<summary>'))
  check('★★★ 默认可展开', html.includes('open'))
  check('★★★ 标题带段落数', html.includes('3 段有改动'))
  check('★★★ 标题用了配置里的文字', html.includes('逐段改动对照'))
  check('★★★ 含改动清单内容', html.includes('删掉「了」'))
  check('★★★ 含第 2 段的改动', html.includes('把「12 层」改成「十二层」'))
  check('★★★ 含第 3 段的说明', html.includes('只有空格/排版上的细微差别'))
  check('★★★ 汇总统计没进预览', !html.includes('实际改动：3 段'))
  check('★★★ 模型自述不一致的提示在预览里', html.includes('模型曾自称'))

  // ★★★ 只预览前 3 段 —— 恰好是全部 3 段，所以不显示「还有 N 段」
  check('★★★ 段数刚好时不显示「还有 N 段」', !html.includes('还有'))

  // ★★★ 转义：模型输出里的 HTML 不能变成真标签
  const evil = renderOutputPreview(
    { output: 'change_report', title: '逐段改动对照' },
    {
      change_report:
        '论文润色改动报告\n\n【第 1 段】测试\n  原文：<script>alert(1)</script>\n  改后：a & b\n',
    },
  )
  check('★★★ <script> 被转义', !evil.includes('<script>'), evil.slice(0, 200))
  check('★★★ 转义后仍含原文字', evil.includes('&lt;script&gt;'))
  check('★★★ & 被转义', evil.includes('a &amp; b'))

  check('★★★ escapeHtml 转义引号', escapeHtml('a"b') === 'a&quot;b')
}

// ─────────────────────────────────────────────────────────────
// §4 边界
// ─────────────────────────────────────────────────────────────

section('§4 边界')

{
  check('★★★ 没配预览 → 空串', renderOutputPreview(undefined, { change_report: 'x' }) === '')
  check('★★★ 没有 outputs → 空串', renderOutputPreview({ output: 'change_report', title: 't' }, undefined) === '')
  check(
    '★★★ outputs 里没有这个键 → 空串',
    renderOutputPreview({ output: 'change_report', title: 't' }, { other: 'x' }) === '',
  )
  check(
    '★★★ 产出物是空串 → 空串',
    renderOutputPreview({ output: 'change_report', title: 't' }, { change_report: '' }) === '',
  )
  check(
    '★★★ 产出物是空白 → 空串',
    renderOutputPreview({ output: 'change_report', title: 't' }, { change_report: '   \n  ' }) === '',
  )
  check(
    '★★★ 产出物不是字符串 → 空串',
    renderOutputPreview({ output: 'change_report', title: 't' }, { change_report: { a: 1 } }) === '',
  )
  check(
    '★★★ 报告里没有段落块 → 空串',
    renderOutputPreview({ output: 'change_report', title: 't' }, { change_report: '只是一个标题\n没有段落' }) === '',
  )

  // ★★★ 超过 3 段时要提示「还有 N 段」
  const many = ['论文润色改动报告']
  for (let i = 1; i <= 6; i++) {
    many.push('', `【第 ${i} 段】第${i}段`, '  改动类型：语言润色', `  原文：第${i}段原文`, `  改后：第${i}段改后`)
  }
  const manyHtml = renderOutputPreview(
    { output: 'change_report', title: '逐段改动对照' },
    { change_report: many.join('\n') },
  )
  check('★★★ 超过 3 段时提示「还有 3 段的改动」', manyHtml.includes('还有 3 段的改动'), manyHtml.slice(0, 300))
  check('★★★ 标题里的总数是 6', manyHtml.includes('6 段有改动'))
  check(
    '★★★ 只渲染前 3 个块（不渲染第 4~6 段）',
    !manyHtml.includes('第4段原文') && !manyHtml.includes('第5段原文') && !manyHtml.includes('第6段原文'),
  )

  // ★ 每块超过 12 行要提示截断
  const longBlock = ['论文润色改动报告', '', '【第 1 段】长段']
  for (let i = 0; i < 20; i++) longBlock.push(`  第 ${i + 1} 行内容`)
  const longHtml = renderOutputPreview(
    { output: 'change_report', title: '逐段改动对照' },
    { change_report: longBlock.join('\n') },
  )
  check('★★★ 超长块提示「本段其余内容见文件」', longHtml.includes('本段其余内容见文件'))
}

// ─────────────────────────────────────────────────────────────
// §5 ★★★ 端到端一致：预览内容与落盘文件对得上
// ─────────────────────────────────────────────────────────────

section('§5 端到端一致')

{
  const fs = await import('node:fs')
  const os = await import('node:os')
  const path = await import('node:path')

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'preview-e2e-'))
  const reportPath = path.join(dir, '改动报告.txt')
  fs.writeFileSync(reportPath, SAMPLE_REPORT, 'utf8')
  const fileContent = fs.readFileSync(reportPath, 'utf8')

  const html = renderOutputPreview(
    { output: 'change_report', title: '逐段改动对照' },
    { change_report: fileContent },
  )

  check('★★★ 预览用的是落盘文件的内容', html.includes('删掉「了」'))
  check(
    '★★★ 预览里的段落数与文件里的一致',
    html.includes(`${pickChangedBlocks(fileContent).length} 段有改动`),
  )
  check('★★★ 文件里的每段改动都能在预览里找到（前三段）', pickChangedBlocks(fileContent).slice(0, 3).every((b) => html.includes(b[0])))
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
