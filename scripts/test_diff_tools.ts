/**
 * ★★★★★ 差异对照的测试（第三十轮新增） ★★★★★
 *
 * 【这个功能验什么 —— 一句话】
 *
 *   ★★★ 「改动报告能**直接告诉用户**改了哪几个字」，
 *   而不是让用户自己对着两段文字找。
 *
 * 【★ 为什么这个功能值得单独一份测试 —— 三条】
 *
 *   ① **diff 的实现有大量「看起来对但其实错」的坑**：
 *      中文不分词、英文要分词、数字不能拆、
 *      LCS 平局怎么裁、空白要不要算 ——
 *      每一个都可能让差异**显示得对但漏掉了真改动**。
 *
 *   ② ★★★ 最危险的是**漏报**（false negative）：
 *      「模型把 0.92 改成 0.93」而 diff 没显示出来 →
 *      用户以为「数据没被动」→ 报告反而成了**帮凶**。
 *      → 这正是我们一路在消灭的「看起来对但其实错了」的**镜像版**。
 *
 *   ③ diff 的输出是**用户直接读的**（不是内部日志）——
 *      所以它的每一处措辞与标记都要经得起「用户能不能看懂」。
 *
 * 【★ 本文件重点验六件事】
 *   §1 分词：中文按字、英文按词、数字不拆
 *   §2 差异计算：改一个字能被看出来
 *   §3 ★ 数字改动不能被拆散（0.92 → 0.93 要显示成整体替换）
 *   §4 ★ 漏报防护：任何字面改动都必须出现在 ops 里
 *   §5 改动清单配对：del + ins → 一条 replace
 *   §6 报告渲染：清单在原文/改后之前，且说清楚「忽略空格差异」
 */

import {
  diffText,
  diffSummary,
  tokenizeForDiff,
  summarizeDiff,
  renderInlineDiff,
  renderOpList,
  describeDiffOp,
  DEL_MARK,
  INS_MARK,
} from '../app/src/orchestrator/diff-tools.ts'
import { splitPaper, buildChangeRecords, renderChangeReport } from '../app/src/orchestrator/paper-tools.ts'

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
// §1 分词 —— 中文按字、英文按词、数字不拆
// ═════════════════════════════════════════════════════════════

section('§1 分词规则')

{
  check(
    '★★ 汉字按字切',
    JSON.stringify(tokenizeForDiff('中文分词')) === JSON.stringify(['中', '文', '分', '词']),
    JSON.stringify(tokenizeForDiff('中文分词')),
  )

  check(
    '★★ 英文按词切',
    JSON.stringify(tokenizeForDiff('hello world')) === JSON.stringify(['hello', 'world']),
    JSON.stringify(tokenizeForDiff('hello world')),
  )

  check(
    '★★ 带连字符的英文是一个词',
    JSON.stringify(tokenizeForDiff('TM-score 提升')) === JSON.stringify(['TM-score', '提', '升']),
    JSON.stringify(tokenizeForDiff('TM-score 提升')),
  )

  check(
    '★★ 带撇号的英文是一个词',
    tokenizeForDiff("don't").length === 1,
    JSON.stringify(tokenizeForDiff("don't")),
  )

  // ★★★ 关键：数字不能被拆散
  check(
    '★★★ 小数是一个 token',
    JSON.stringify(tokenizeForDiff('0.92')) === JSON.stringify(['0.92']),
    JSON.stringify(tokenizeForDiff('0.92')),
  )
  check(
    '★★★ 百分数是一个 token',
    JSON.stringify(tokenizeForDiff('12%')) === JSON.stringify(['12%']),
    JSON.stringify(tokenizeForDiff('12%')),
  )
  check(
    '★★★ 科学计数法是一个 token',
    JSON.stringify(tokenizeForDiff('1e-4')) === JSON.stringify(['1e-4']),
    JSON.stringify(tokenizeForDiff('1e-4')),
  )
  check(
    '★★★ 千分位数字是一个 token',
    JSON.stringify(tokenizeForDiff('1,024')) === JSON.stringify(['1,024']),
    JSON.stringify(tokenizeForDiff('1,024')),
  )

  // ★ 空白**全部丢掉**（不是折叠成空格）——
  //   理由见 diff-tools.ts 文件头「必须诚实说明的处理」。
  check(
    '★★ 连续空白被丢掉（不留成空格 token）',
    tokenizeForDiff('a   b').length === 2,
    JSON.stringify(tokenizeForDiff('a   b')),
  )
  check('★★ 首尾空白被去掉', tokenizeForDiff('  a  ').length === 1)
  check('★★ 空串 → 空数组', tokenizeForDiff('').length === 0)
  check('★★ 纯空白 → 空数组', tokenizeForDiff('   \n  ').length === 0)

  // ★★★ 空白差异必须**看不出来**（否则空格会淹没真差异）
  {
    const s = diffSummary('这是一句话', '这是 一句话')
    check(
      '★★★ 只有空格差异 → 没有差异记录',
      s.ops.length === 0,
      JSON.stringify(s.ops),
    )
  }
}

// ═════════════════════════════════════════════════════════════
// §2 差异计算 —— 改一个字能被看出来
// ═════════════════════════════════════════════════════════════

section('§2 差异计算')

{
  const segs = diffText('本文提出了一种方法', '本文提出了两个方法')
  const s = summarizeDiff(segs)
  check('★★ 有差异被识别出来', s.ops.length > 0)
  check(
    '★★★ 差异是「一种 → 两个」',
    s.ops.some((o) => o.from.includes('一种') && o.to.includes('两个')),
    JSON.stringify(s.ops),
  )
  check(
    '★★ 统计的删除/新增字数 > 0',
    s.deletedChars > 0 && s.insertedChars > 0,
    `del=${s.deletedChars} ins=${s.insertedChars}`,
  )
}

{
  // ★ 相同文本 → 无差异
  const s = summarizeDiff(diffText('完全一样的文本', '完全一样的文本'))
  check('★★ 相同文本 → 没有差异', s.ops.length === 0, JSON.stringify(s.ops))
  check('★★ 相同文本 → 删除 0 字', s.deletedChars === 0)
}

{
  // ★ 只加了一句话
  const s = diffSummary('原文一句话', '原文一句话，并补充了一些说明。')
  check('★★ 只增不删时 kind=insert', s.ops.some((o) => o.kind === 'insert'))
  check('★★ 只增不删时没有删除', s.deletedChars === 0)
}

{
  // ★ 只删了一段
  const s = diffSummary('原文一句话，还有些补充。', '原文一句话。')
  check('★★ 只删不增时 kind=delete', s.ops.some((o) => o.kind === 'delete'))
  check('★★ 只删不增时没有新增', s.insertedChars === 0)
}

// ═════════════════════════════════════════════════════════════
// §3 ★★★ 数字改动不能被拆散
// ═════════════════════════════════════════════════════════════

section('§3 数字改动的呈现')

{
  const s = summarizeDiff(diffText('TM-score 达到了 0.92', 'TM-score 达到了 0.93'))
  check(
    '★★★ 数字改动显示成**整体替换**（不是拆成「9→3」）',
    s.ops.some((o) => o.from.includes('0.92') && o.to.includes('0.93')),
    JSON.stringify(s.ops),
  )
  check(
    '★★★ 替换的改动只有一处',
    s.ops.length === 1,
    `实际 ${s.ops.length} 处：${JSON.stringify(s.ops)}`,
  )
}

{
  const s = summarizeDiff(diffText('提升了 12%', '提升了 13%'))
  check(
    '★★★ 百分数改动也是整体替换',
    s.ops.some((o) => o.from.includes('12%') && o.to.includes('13%')),
    JSON.stringify(s.ops),
  )
}

{
  // ★★ 关键场景：数据被改但长度一样（长度守恒护栏抓不到的那类）
  const s = summarizeDiff(
    diffText('实验设置如下：批大小为 16，学习率为 1e-4，训练轮数为 100。',
             '实验设置如下：批大小为 16，学习率为 1e-3，训练轮数为 100。'),
  )
  check(
    '★★★ 学习率被改（1e-4 → 1e-3）能被看出来',
    s.ops.some((o) => o.from.includes('1e-4') && o.to.includes('1e-3')),
    JSON.stringify(s.ops),
  )
  check(
    '★★★ 只有一处改动（其它数字没被误报）',
    s.ops.length === 1,
    `实际 ${s.ops.length} 处：${JSON.stringify(s.ops)}`,
  )
}

// ═════════════════════════════════════════════════════════════
// §4 ★★★ 漏报防护 —— 任何字面改动都必须出现在 ops 里
// ═════════════════════════════════════════════════════════════

section('§4 漏报防护（diff 最大的风险）')

{
  // ★★★ 穷举一组改动：逐个位置改一个字，必须都被发现
  const base = '本文提出了一种改进的折叠算法，在标准测试集上表现良好。'
  const chars = [...base]
  let missed = 0
  let checked = 0
  for (let i = 0; i < chars.length; i++) {
    const mutated = chars.slice()
    // 改成一个明显不同的字
    mutated[i] = mutated[i] === '改' ? '修' : '改'
    const after = mutated.join('')
    if (after === base) continue
    checked++
    const s = summarizeDiff(diffText(base, after))
    if (s.ops.length === 0) missed++
  }
  check(
    `★★★ 逐字改动全部被发现（试了 ${checked} 处，漏了 ${missed} 处）`,
    missed === 0,
    `漏报 ${missed} 处`,
  )
}

{
  // ★ 插入一个字符也要被发现
  const s = summarizeDiff(diffText('ABC', 'ABXC'))
  check('★★★ 中间插入一个字符能被发现', s.ops.length > 0 && s.insertedChars > 0)
}

{
  // ★ 末尾插入
  const s = summarizeDiff(diffText('ABC', 'ABCD'))
  check('★★★ 末尾插入能被发现', s.ops.length > 0)
}

{
  // ★ 长文本里改一个字（剥前缀/后缀后的中间部分）
  const long = '这是一段很长的中文文本，用来验证差异算法在长文本上的表现，它应该能准确定位到那一处改动。'
  const long2 = long.replace('准确定位', '精确锁定')
  const s = diffSummary(long, long2)
  check(
    '★★★ 长文本中间的一处改动能被准确定位（合并成一条）',
    s.ops.length === 1 && s.ops[0]!.from.includes('准确') && s.ops[0]!.to.includes('精确'),
    JSON.stringify(s.ops),
  )
}

// ═════════════════════════════════════════════════════════════
// §5 改动清单配对与措辞
// ═════════════════════════════════════════════════════════════

section('§5 改动清单配对与措辞')

{
  const s = summarizeDiff(diffText('达到了', '达到'))
  check(
    '★★ 「删掉一个字」配成 delete',
    s.ops.some((o) => o.kind === 'delete' && o.from.includes('了')),
    JSON.stringify(s.ops),
  )
  check(
    '★★ delete 的措辞是「删掉」',
    describeDiffOp(s.ops[0]!).includes('删掉'),
    describeDiffOp(s.ops[0]!),
  )

  const r = summarizeDiff(diffText('一种', '两个'))
  check(
    '★★ 「改一个字」配成 replace',
    r.ops.some((o) => o.kind === 'replace' && o.from === '一种' && o.to === '两个'),
    JSON.stringify(r.ops),
  )
  check(
    '★★ replace 的措辞是「把…改成…」',
    describeDiffOp(r.ops[0]!).includes('改成'),
    describeDiffOp(r.ops[0]!),
  )

  const i = diffSummary('甲乙', '甲新乙')
  check(
    '★★ 中文按字切：中间加一个字是 insert',
    i.ops.some((o) => o.kind === 'insert' && o.to.includes('新')),
    JSON.stringify(i.ops),
  )
  check(
    '★★ insert 的措辞是「加上」',
    describeDiffOp(i.ops[0]!).includes('加上'),
    describeDiffOp(i.ops[0]!),
  )

  // ★★ 英文按词切 → 「加一个字母」是**整词替换**，不是插入
  //
  //   ★ 这不是缺陷，是**分词规则**的直接后果：
  //     英文一个词一个 token，所以 AB → AXB 是「AB 变成 AXB」。
  //   ★ 为什么要这样：
  //     若按字母切，英文长词会被拆成一堆单字母，
  //     差异噪音会淹没真问题，且报告读起来像乱码。
  //   ★ 中文没有词边界，所以汉字按字切 ——
  //     这也意味着**中文的粒度比英文细**。
  const w = diffSummary('AB', 'AXB')
  check(
    '★★ 英文按词切：加一个字母是整词替换',
    w.ops.some((o) => o.kind === 'replace' && o.from === 'AB' && o.to === 'AXB'),
    JSON.stringify(w.ops),
  )
}

{
  // ★ 行内渲染的标记
  const inline = renderInlineDiff('达到了', '达到')
  check(
    '★★ 行内渲染用成对的可见标记',
    inline.includes(DEL_MARK) && inline.includes('-]'),
    inline,
  )
  check(
    '★★ 行内渲染不含 ANSI 控制字符',
    !inline.includes('\u001b'),
    JSON.stringify(inline),
  )
}

{
  // ★ 列表渲染
  const s = summarizeDiff(diffText('一种方法', '两个方法'))
  const lines = renderOpList(s.ops)
  check('★★ 清单每行一条', lines.length === s.ops.length, `lines=${lines.length} ops=${s.ops.length}`)
  check('★★ 清单带序号', /^\s+1\./.test(lines[0] ?? ''), lines[0] ?? '')
}

{
  // ★ 超过上限时收尾
  const many = Array.from({ length: 12 }, (_, i) => ({ kind: 'replace' as const, from: `a${i}`, to: `b${i}` }))
  const lines = renderOpList(many, 5)
  check('★★ 超过上限只列 5 条', lines.filter((l) => /^\s+\d+\./.test(l)).length === 5)
  check('★★ 超过上限给出「另有 N 处」', lines.some((l) => l.includes('另有 7 处')), lines.join('\n'))
}

// ═════════════════════════════════════════════════════════════
// §6 报告渲染 —— 清单在原文/改后之前，且说清楚忽略空格
// ═════════════════════════════════════════════════════════════

section('§6 报告渲染')

const PAPER = `# 标题

## 摘要

本文提出了一种改进的折叠算法，在标准测试集上的 TM-score 达到了 0.92，相比基线方法提升了 12%。
`

{
  const paras = splitPaper(PAPER)
  const polished = [
    {
      润色后正文: '本文提出了一种改进的折叠算法，在标准测试集上的 TM-score 达到 0.92，相较于基线方法提升了 12%。',
      改动类型: '语言润色',
      是否涉及数据或引文: '否',
    },
  ]
  const records = buildChangeRecords(paras, polished)
  const report = renderChangeReport(records, { originalChars: 60, polishedChars: 58 })

  check('★★ 报告有改动处数汇总', report.includes('文字改动：共'))
  check('★★★ 报告列出了「改了什么」', report.includes('改了什么'))
  check(
    '★★★ 报告写出了具体的替换（把…改成…）',
    /把「[^」]+」改成「[^」]+」/.test(report),
    report.slice(0, 600),
  )

  // ★★★ 关键：清单必须在「原文 / 改后」**之前** ——
  //   用户最想看的是「改了什么」，原文/改后是佐证。
  const iOps = report.indexOf('改了什么')
  const iOrig = report.indexOf('原文：')
  check('★★★ 改动清单在原文之前', iOps >= 0 && iOrig >= 0 && iOps < iOrig, `清单@${iOps} 原文@${iOrig}`)

  check('★★ 报告说明忽略空格差异', report.includes('忽略空格差异'))
  check('★★ 报告说明「好不好」由校验负责', report.includes('长度守恒') && report.includes('数据不变'))
}

{
  // ★ 只有空格差异时，必须说清楚（而不是「什么都没改」）
  const paras = splitPaper('这是一段足够长的正文内容，用来触发报告的逐段改动明细部分，确保渲染逻辑被完整执行。')
  const body = paras.find((p) => p.kind === 'body')!.body
  const records = buildChangeRecords(paras, [
    { 润色后正文: body.replace(/，/g, '， '), 改动类型: '标点规范' },
  ])
  const report = renderChangeReport(records)
  check(
    '★★★ 只有空格差异时明确说明「文字本身没变」',
    report.includes('文字本身没变'),
    report.slice(0, 800),
  )
}

// ═════════════════════════════════════════════════════════════
// §7 ★★★★★ 真机实测发现的中文单字碎片缺陷（第三十轮）
// ═════════════════════════════════════════════════════════════

section('§7 中文单字碎片（真机实测发现的缺陷）')

{
  // ★★★ 这段用例是**真机跑出来的**，不是想出来的。
  //
  //   2B 模型把「两部分**组**成」改成「两部分**构**成」，
  //   diff 报出来的是「把「组」改成「构」」——
  //   ★★★ 这在中文里根本读不通：「组」不是独立词。
  //   → 真实改动是「**组成**」→「**构成**」。
  //
  //   ★★★ 这类缺陷只有真机能暴露：
  //   假 LLM 的输出太规整，凑不出这种「差一个字」的改写。
  const orig =
    '我们的模型由编码器和解码器两部分组成。编码器使用 12 层 Transformer 结构，解码器则引入了迭代精修模块，用于在预测过程中持续优化结构坐标。'
  const after =
    '本模型架构由编码器和解码器两部分构成。编码器采用 12 层 Transformer 结构，而解码器则嵌入了迭代精修模块，旨在预测过程中持续优化结构坐标。'

  const ops = diffSummary(orig, after).ops
  const descs = ops.map(describeDiffOp)

  check(
    '★★★ 「组成」→「构成」被识别为整词替换（不是单字）',
    descs.includes('把「组成」改成「构成」'),
    descs.join(' / '),
  )
  check(
    '★★★ 「使用」→「采用」被识别为整词替换',
    descs.includes('把「使用」改成「采用」'),
    descs.join(' / '),
  )
  check(
    '★★★ 「引入」→「嵌入」被识别为整词替换',
    descs.includes('把「引入」改成「嵌入」'),
    descs.join(' / '),
  )
  check(
    '★★★ 「用于」→「旨在」被识别为整词替换',
    descs.includes('把「用于」改成「旨在」'),
    descs.join(' / '),
  )

  check(
    '★★★ 没有任何单字替换（单字在中文里不是独立词）',
    !ops.some((o) => o.kind === 'replace' && o.from.length === 1 && o.to.length === 1),
    descs.join(' / '),
  )

  check(
    '★★★ 纯插入仍被说成「加上」而不是「把 X 改成 XY」',
    ops.some((o) => o.kind === 'insert' && o.to === '而'),
    descs.join(' / '),
  )

  // ★★★ 扩展后的两侧必须在原文/改后里**真的存在** ——
  //   这是「宁可碎，不可错」纪律的硬性保证。
  const noSpaceOrig = orig.replace(/\s+/g, '')
  const noSpaceAfter = after.replace(/\s+/g, '')
  check(
    '★★★ 每条替换的「from」都能在原文里找到',
    ops
      .filter((o) => o.kind === 'replace')
      .every((o) => noSpaceOrig.includes(o.from.replace(/\s+/g, ''))),
    ops.map((o) => `${o.from}->${o.to}`).join(' / '),
  )
  check(
    '★★★ 每条替换的「to」都能在改后里找到',
    ops
      .filter((o) => o.kind === 'replace')
      .every((o) => noSpaceAfter.includes(o.to.replace(/\s+/g, ''))),
    ops.map((o) => `${o.from}->${o.to}`).join(' / '),
  )
}

{
  // ★★★ 扩展**不能**把描述拉长到掩盖真正的改动
  const orig = '实验设置如下：批大小为 16，学习率为 1e-4，训练轮数为 100。'
  const after = '实验设置如下：Batch size 设置为 16，学习率为 1e-4，训练轮数为 100。'
  const descs = diffSummary(orig, after).ops.map(describeDiffOp)

  check(
    '★★★ 「批大小」→「Batch size 设置为」没被拉长到含「为」',
    !descs.some((d) => d.includes('批大小为')),
    descs.join(' / '),
  )
  check(
    '★★★ 「批大小」的替换仍然可读',
    descs.some((d) => d.includes('「批大小」')),
    descs.join(' / '),
  )
}

// ═════════════════════════════════════════════════════════════
section('§8 改动描述必须字面为真（第三十三轮真机验收发现的缺陷）')

{
  // ★★★★ 第三十三轮真机跑出来的缺陷 ★★★★
  //
  //   真机润色论文后，改动溯源报告里出现了这几条：
  //     1. 把「，」改成「；实验结果表明，该方法在」
  //     2. 把「的实验结果表明，该方法」改成「，相」
  //     3. 把「和计」改成「与计」
  //
  //   ★★★ 没有一条是字面事实：
  //     ①② 描述的「改后」确实在改后文本里，但**不在被替换的那个位置** ——
  //          它横跨了整块语序调整。把「搬运」说成「替换」是误导。
  //     ③ 「和计」在原文里确实相邻（「和计**算效率**」），
  //        但它是**跨词碎片** —— 中文里没有「和计」这个词。
  //        真实改动只是「和」→「与」。
  //
  // ★★★ 旧逻辑为什么放行：
  //   安全条件只校验「整串在原文/改后里**存在**」——
  //   而这三条都**碰巧存在**。「存在」是必要条件，不是充分条件。

  // ── ① 语序调整：不能报成「把 A 改成 B」 ──
  {
    const orig =
      '框架，在多个公开基准数据集上的实验结果表明，该方法相较于现有主流方法在预测精度上提升。'
    const after =
      '框架；实验结果表明，该方法在多个公开基准数据集上，相较于现有主流方法在预测精度上提升。'
    const descs = diffSummary(orig, after).ops.map(describeDiffOp)

    check(
      '★★★ 语序调整不会报成「把 X 改成 Y」（位置不一致）',
      !descs.some((d) => d.includes('改成「；实验结果表明')),
      descs.join(' / '),
    )
    check(
      '★★★ 语序调整仍然被如实报告（没被静默丢掉）',
      descs.length > 0,
      descs.join(' / '),
    )
    // ★ 降级后的措辞必须是「删掉/加上」——那两条永远是字面事实
    const allLiteral = diffSummary(orig, after).ops.every((o) => {
      if (o.kind === 'replace') return false
      if (o.kind === 'delete') return orig.replace(/\s+/g, '').includes(o.from.replace(/\s+/g, ''))
      return after.replace(/\s+/g, '').includes(o.to.replace(/\s+/g, ''))
    })
    check(
      '★★★ 降级后的每条描述都是字面事实（原文/改后里真的有那串）',
      allLiteral,
      descs.join(' / '),
    )
  }

  // ── ② 虚词改动不扩展（避免「和计」这种跨词碎片）──
  {
    const orig = '在预测精度和计算效率两个维度上均获得提升。'
    const after = '在预测精度与计算效率两个维度上均获得提升。'
    const ops = diffSummary(orig, after).ops
    const descs = ops.map(describeDiffOp)

    check(
      '★★★ 连词改动不被扩展成跨词碎片（没有「和计」）',
      !descs.some((d) => d.includes('和计')),
      descs.join(' / '),
    )
    check(
      '★★★ 连词改动仍然被如实报告（「和」→「与」）',
      descs.some((d) => d.includes('「和」') && d.includes('「与」')),
      descs.join(' / '),
    )
  }

  // ── ③ 反向：经典扩展案例不能被这次修复破坏 ──
  {
    const descs = diffSummary('该模块由两部分组成。', '该模块由两部分构成。').ops.map(describeDiffOp)
    check(
      '★★★ 「组成」→「构成」仍然可读（扩展未被误伤）',
      descs.some((d) => d.includes('「组成」') && d.includes('「构成」')),
      descs.join(' / '),
    )
  }

  // ── ④ 反向：普通词替换不受影响 ──
  {
    const descs = diffSummary('模型的效果显著提升。', '模型的效果明显提升。').ops.map(describeDiffOp)
    check(
      '★★★ 「显著」→「明显」仍然报成替换',
      descs.some((d) => d.includes('「显著」') && d.includes('「明显」')),
      descs.join(' / '),
    )
  }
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
