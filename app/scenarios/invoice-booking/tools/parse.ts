/**
 * ★ 票据录入场景自带的工具 —— 解析票据 + 算汇总
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【★ 为什么解析是「场景自带」】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★ 「一张票据里有哪些字段」是**票据场景特有的语义** ——
 *   别的场景里「金额：123」只是一行普通文本。
 *   → 进平台工具表 = 把票据语义污染到所有场景。
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【★★★ 关键设计：金额由**程序**算，不由模型算】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★★ 2B 模型求和**必然**出错 —— 这是本项目的核心教训
 *   （第四十一轮实测：模型层 1 个误选）。
 *   → 所以：
 *     ① **程序**从票据原文里**抽金额**（确定性）
 *     ② **程序**算汇总（确定性）
 *     ③ **模型**只做「分类」（把每张票归到哪个科目）—— 那是判断，不是计算
 *
 * ★★ 这与「程序算数，模型解读」是同一条原则，
 *   但这里更进一步：**连"抽"都是程序做的**，
 *   因为票据的字段模式是固定的（金额/日期/商户/科目）。
 */

/** 一张票据 */
export interface Invoice {
  /** 文件名（哪张票） */
  source: string
  /** 商户/开票方 */
  vendor: string
  /** 金额（程序算出来的，精确） */
  amount: number
  /** 原始金额文本（模型看到的，避免二次解析出错） */
  amountText: string
  /** 日期（原文里的） */
  date: string
  /** 建议科目（模型填的） */
  category: string
  /** 摘要（模型填的） */
  note: string
}

/** 汇总结果 */
export interface BookingSummary {
  /** 每张票 */
  invoices: Invoice[]
  /** 按科目汇总（程序算） */
  byCategory: Array<{ category: string; count: number; total: number }>
  /** 总金额（程序算） */
  total: number
  /** 总张数 */
  count: number
  /** 没能识别出金额的票（要如实报告） */
  problems: string[]
}

// ─────────────────────────────────────────────────────────────
// 票据字段抽取（★ 程序做）
// ─────────────────────────────────────────────────────────────

/** ★ 金额字段的标签（各种票据的写法） */
const AMOUNT_LABELS = [
  '金额', '合计', '小计', '总额', '价税合计', '应付金额', '实付', '支付金额', '价格',
]
/** ★ 日期字段的标签 */
const DATE_LABELS = ['日期', '开票日期', '交易日期', '付款日期', '时间', 'Date']
/** ★ 商户字段的标签 */
const VENDOR_LABELS = ['商户', '商家', '开票方', '销售方', '收款方', '单位', '公司', '门店', '店名']

/**
 * ★ 从一段票据文本里抽出「商户 / 金额 / 日期」
 *
 * @param text   票据原文
 * @param source 文件名（用于报告哪张票有问题）
 */
export function parseInvoice(text: string, source: string): {
  vendor: string
  amount: number | null
  amountText: string
  date: string
  problems: string[]
} {
  const problems: string[] = []
  const lines = String(text ?? '').split('\n').map((l) => l.trim())

  // ── 金额：找「标签 + 数字」的行 ─────────────────────
  let amount: number | null = null
  let amountText = ''
  for (const line of lines) {
    for (const label of AMOUNT_LABELS) {
      const idx = line.indexOf(label)
      if (idx < 0) continue
      const after = line.slice(idx + label.length)
      // ★ 数字：允许千分位、货币符号、负号
      const m = after.match(/(-?[\d,]+(?:\.\d{1,2})?)\s*(?:元|¥|RMB|CNY)?/)
      if (m) {
        const num = Number(m[1]!.replace(/,/g, ''))
        if (Number.isFinite(num)) {
          amount = num
          amountText = m[1]!
          break
        }
      }
    }
    if (amount !== null) break
  }

  // ★ 兜底：整段里找**最大的**数字（票据上最大的那个通常就是金额）
  //
  // ★★★★ 但必须**排除编号类长数字**（实测踩到）：
  //   发票上有「纳税人识别号：91310000MA1FL1234X」这种编号 ——
  //   它是**一长串数字**，而且**远大于金额**
  //   （20 位 vs 几百元）→ 直接取最大值 → **把编号当成了金额**！
  //   → 汇总会离谱到千万级 → 报账直接出错。
  //   → ★ 判据：**位数 ≤ 8** 的才算候选金额
  //     （金额很少超过 1 亿；编号、税号、订单号都很长）。
  if (amount === null) {
    const all = String(text ?? '').match(/\d+(?:\.\d{1,2})?/g) ?? []
    // ★★ 排除「编号类」的数字 —— 两道判据：
    //   ① **带编号标签**的数字（发票号/税号/账号/单号…）
    //      → 判据：该数字**前面 8 个字以内**有编号类标签
    //   ② **位数过长**的数字（≥ 9 位）
    //      → 纳税人识别号是 15/18/20 位，账号也长
    const ID_LABELS = [
      '纳税人识别号', '税号', '纳税人识别', '识别号', '发票号', '票据号', '号码',
      '编号', '单号', '订单号', '流水号', '账号', '卡号', '密码区', '校验码',
    ]
    const nums = all
      .map((n) => {
        // ★ 找这个数字在原文里的位置 → 看它前面有没有编号类标签
        const at = String(text ?? '').indexOf(n)
        const before = at >= 0 ? String(text ?? '').slice(Math.max(0, at - 12), at) : ''
        const hasIdLabel = ID_LABELS.some((l) => before.includes(l))
        return { text: n, value: Number(n), hasIdLabel }
      })
      .filter((n) => Number.isFinite(n.value) && n.value > 0)
      .filter((n) => !n.hasIdLabel)
      // ★ 排除过长数字（税号/账号）
      .filter((n) => n.text.replace(/\D/g, '').length <= 8)
    if (nums.length > 0) {
      const pick = nums.reduce((a, b) => (b.value > a.value ? b : a))
      amount = pick.value
      amountText = pick.text
      problems.push(
        `「${source}」里没找到「金额」字段，按文中最大的数字（${amount}）当金额 —— 请核对。`,
      )
    }
  }

  if (amount === null) {
    problems.push(`「${source}」里没找到金额 —— 这一张没法录入。`)
  }

  // ── 日期 ────────────────────────────────────────────
  let date = ''
  for (const line of lines) {
    for (const label of DATE_LABELS) {
      const idx = line.indexOf(label)
      if (idx < 0) continue
      const after = line.slice(idx + label.length)
      // ★ 日期形态：2024-03-01 / 2024/03/01 / 2024年3月1日
      const m = after.match(/(\d{4})\s*[-/年]\s*(\d{1,2})\s*[-/月]\s*(\d{1,2})/)
      if (m) {
        date = `${m[1]}-${m[2]!.padStart(2, '0')}-${m[3]!.padStart(2, '0')}`
        break
      }
    }
    if (date) break
  }

  // ── 商户 ────────────────────────────────────────────
  let vendor = ''
  for (const line of lines) {
    for (const label of VENDOR_LABELS) {
      const idx = line.indexOf(label)
      if (idx < 0) continue
      const after = line.slice(idx + label.length).replace(/^[:：]\s*/, '').trim()
      if (after.length > 0 && after.length <= 40) {
        vendor = after
        break
      }
    }
    if (vendor) break
  }

  return { vendor, amount, amountText, date, problems }
}

// ─────────────────────────────────────────────────────────────
// 汇总（★ 程序算）
// ─────────────────────────────────────────────────────────────

/**
 * ★ 按科目汇总（程序算，精确）
 */
export function summarizeByCategory(
  invoices: Invoice[],
): Array<{ category: string; count: number; total: number }> {
  const map = new Map<string, { count: number; total: number }>()
  for (const inv of invoices) {
    const cat = (inv.category ?? '').trim() || '未分类'
    const cur = map.get(cat) ?? { count: 0, total: 0 }
    cur.count += 1
    cur.total += inv.amount
    map.set(cat, cur)
  }
  // ★ 金额保留 2 位（浮点累加会有误差，如 0.1+0.2=0.30000000000000004）
  return [...map.entries()]
    .map(([category, v]) => ({
      category,
      count: v.count,
      total: Math.round(v.total * 100) / 100,
    }))
    .sort((a, b) => b.total - a.total)
}

/**
 * ★ 算全部票的总额（程序算，精确）
 */
export function totalAmount(invoices: Invoice[]): number {
  const sum = invoices.reduce((a, inv) => a + inv.amount, 0)
  return Math.round(sum * 100) / 100
}

// ─────────────────────────────────────────────────────────────
// 渲染
// ─────────────────────────────────────────────────────────────

/**
 * ★ 把汇总渲染成 Markdown 表格
 *
 * ★★ 为什么由程序渲染：
 *   金额必须精确 → 表格里的数字**不能**由模型写。
 *   模型只填「科目」与「摘要」两列 → 程序拼表格。
 */
export function renderBookingMarkdown(summary: BookingSummary): string {
  const lines: string[] = []
  lines.push('# 票据录入汇总')
  lines.push('')
  lines.push(
    `共 ${summary.count} 张票据，合计 **${summary.total} 元**。`,
  )
  lines.push('')

  // ── 明细 ──
  lines.push('## 明细')
  lines.push('')
  lines.push('| 商户 | 日期 | 金额 | 科目 | 摘要 |')
  lines.push('| --- | --- | --- | --- | --- |')
  for (const inv of summary.invoices) {
    lines.push(
      `| ${cell(inv.vendor || '—')} | ${cell(inv.date || '—')} | ${inv.amount} | ` +
        `${cell(inv.category || '未分类')} | ${cell(inv.note || '')} |`,
    )
  }
  lines.push('')

  // ── 按科目汇总 ──
  if (summary.byCategory.length > 0) {
    lines.push('## 按科目汇总')
    lines.push('')
    lines.push('| 科目 | 张数 | 金额 |')
    lines.push('| --- | --- | --- |')
    for (const c of summary.byCategory) {
      lines.push(`| ${cell(c.category)} | ${c.count} | ${c.total} |`)
    }
    lines.push('')
  }

  // ── 问题（如实报告）──
  if (summary.problems.length > 0) {
    lines.push('## 需要你核对')
    lines.push('')
    for (const p of summary.problems) lines.push(`- ${p}`)
    lines.push('')
  }

  return lines.join('\n')
}

/** ★ Markdown 单元格转义 */
function cell(v: string): string {
  return String(v ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ')
}

// ─────────────────────────────────────────────────────────────
// 工具形态
// ─────────────────────────────────────────────────────────────

/**
 * ★ 解析票据文件（工具）
 *
 * ★ 入参：文件路径列表（换行分隔 —— 与界面的存储方式一致）
 * ★★ **工具自己读文件**（与 table-analyze 同构）：
 *   汇总需要**结构化**的票据，而 `read_file` 返回的是给模型看的文本
 *   → 解析在场景里做（票据语义是场景特有的）。
 */
export const parseInvoicesTool = async (
  args: Record<string, unknown>,
  ctx: { io?: { readBinary?: (p: string) => Promise<Uint8Array> } },
): Promise<unknown> => {
  const raw = String(args['paths'] ?? '')
  const paths = raw
    .split('\n')
    .map((p) => p.trim())
    .filter(Boolean)

  if (paths.length === 0) {
    throw new Error(
      '没有选择任何票据文件。\n' +
        '  → 请先「选择文件」，可以一次选多个。',
    )
  }

  const invoices: Invoice[] = []
  const problems: string[] = []

  for (const path of paths) {
    const name = path.split(/[\\/]/).pop() ?? path
    let text = ''
    try {
      if (ctx.io?.readBinary) {
        const bytes = await ctx.io.readBinary(path)
        text = new TextDecoder('utf-8').decode(bytes)
      } else {
        text = ''
      }
    } catch (e) {
      problems.push(`「${name}」读不出来：${(e as Error)?.message ?? '未知错误'}`)
      continue
    }

    const parsed = parseInvoice(text, name)
    problems.push(...parsed.problems)

    if (parsed.amount === null) {
      // ★ 金额都没识别出来 → 这张票**不入账**（而不是记成 0）
      //   （记成 0 会让汇总看起来对，实际少了一张 → 危险）
      continue
    }

    invoices.push({
      source: name,
      vendor: parsed.vendor,
      amount: parsed.amount,
      amountText: parsed.amountText,
      date: parsed.date,
      category: '',
      note: '',
    })
  }

  if (invoices.length === 0) {
    throw new Error(
      '这些票据里都没能读出金额 —— 一张也没法录入。\n' +
        '  → 请确认文件里确实有金额（有些票据是图片，那需要 OCR）。',
    )
  }

  return {
    invoices,
    total: totalAmount(invoices),
    count: invoices.length,
    problems,
  }
}

/**
 * ★ 汇总工具（★ 金额全部由程序算）
 */
export const summarizeInvoicesTool = async (
  args: Record<string, unknown>,
): Promise<unknown> => {
  const raw = args['invoices']
  const list = Array.isArray(raw) ? raw : []
  if (list.length === 0) {
    throw new Error('没有可汇总的票据。')
  }
  const invoices: Invoice[] = list.map((item, i) => {
    const o = (item ?? {}) as Record<string, unknown>
    return {
      source: String(o['source'] ?? `票据${i + 1}`),
      vendor: String(o['vendor'] ?? ''),
      amount: Number(o['amount'] ?? 0),
      amountText: String(o['amountText'] ?? ''),
      date: String(o['date'] ?? ''),
      category: String(o['category'] ?? ''),
      note: String(o['note'] ?? ''),
    }
  })
  const problems = Array.isArray(args['problems'])
    ? (args['problems'] as unknown[]).map((p) => String(p))
    : []

  return {
    invoices,
    byCategory: summarizeByCategory(invoices),
    total: totalAmount(invoices),
    count: invoices.length,
    problems,
    markdown: renderBookingMarkdown({
      invoices,
      byCategory: summarizeByCategory(invoices),
      total: totalAmount(invoices),
      count: invoices.length,
      problems,
    }),
  }
}

/**
 * ★ 生成给模型看的**票据清单**（可读文本，不是 JSON）
 *
 * ★★ 为什么要有这一步：
 *   ① 引擎的模板**不支持循环** → 清单得程序拼
 *   ② 引擎对数组变量会 `JSON.stringify` → 模型看到 JSON 而不是可读文本
 *      （第三十五轮在邮件场景踩过）
 *   → 统一由工具拼成可读文本，模板只引用那个字符串。
 *
 * ★★ 清单里**包含金额** —— 因为模型要判断科目，
 *   而金额是分类的**重要线索**（餐饮 vs 办公用品）。
 *   → 但模型**不许改**它（业务规则盯着）。
 */
export function renderInvoiceList(invoices: Invoice[]): string {
  const lines: string[] = []
  lines.push('（每张票据一条，序号请照抄）')
  lines.push('')
  invoices.forEach((inv, i) => {
    const parts = [`${i + 1}.`]
    if (inv.vendor) parts.push(`商户：${inv.vendor}`)
    if (inv.date) parts.push(`日期：${inv.date}`)
    parts.push(`金额：${inv.amount}`)
    if (inv.source) parts.push(`（来自 ${inv.source}）`)
    lines.push(parts.join('　'))
  })
  return lines.join('\n')
}

/**
 * ★ 把模型的分类结果**合并回**票据（按序号）
 *
 * ★★ 为什么要「按序号合并」而不是让模型直接返回整个数组：
 *   模型返回的是「分类 + 摘要」，
 *   而金额、商户、日期**必须**是程序抽的那份（不许模型碰）。
 *   → 合并 = 程序的票据 + 模型的分类 → 金额不可能被改。
 */
export function mergeCategories(
  invoices: Invoice[],
  categories: Array<{ 序号?: number; 科目?: string; 摘要?: string }>,
): Invoice[] {
  const byIndex = new Map<number, { 科目?: string; 摘要?: string }>()
  for (const c of categories ?? []) {
    if (!c || typeof c !== 'object') continue
    const idx = Number(c['序号'])
    if (!Number.isFinite(idx)) continue
    byIndex.set(idx, c)
  }
  return invoices.map((inv, i) => {
    const c = byIndex.get(i + 1)
    if (!c) return inv
    return {
      ...inv,
      category: String(c['科目'] ?? '').trim(),
      note: String(c['摘要'] ?? '').trim(),
    }
  })
}

/**
 * ★ 渲染票据清单的工具
 */
export const renderInvoiceListTool = async (
  args: Record<string, unknown>,
): Promise<unknown> => {
  const raw = args['invoices']
  const list = Array.isArray(raw) ? raw : []
  const invoices: Invoice[] = list.map((item, i) => {
    const o = (item ?? {}) as Record<string, unknown>
    return {
      source: String(o['source'] ?? `票据${i + 1}`),
      vendor: String(o['vendor'] ?? ''),
      amount: Number(o['amount'] ?? 0),
      amountText: String(o['amountText'] ?? ''),
      date: String(o['date'] ?? ''),
      category: String(o['category'] ?? ''),
      note: String(o['note'] ?? ''),
    }
  })
  return renderInvoiceList(invoices)
}

/**
 * ★ 合并分类的工具
 */
export const mergeCategoriesTool = async (
  args: Record<string, unknown>,
): Promise<unknown> => {
  const rawInv = args['invoices']
  const list = Array.isArray(rawInv) ? rawInv : []
  const invoices: Invoice[] = list.map((item, i) => {
    const o = (item ?? {}) as Record<string, unknown>
    return {
      source: String(o['source'] ?? `票据${i + 1}`),
      vendor: String(o['vendor'] ?? ''),
      amount: Number(o['amount'] ?? 0),
      amountText: String(o['amountText'] ?? ''),
      date: String(o['date'] ?? ''),
      category: String(o['category'] ?? ''),
      note: String(o['note'] ?? ''),
    }
  })
  const rawCats = args['categories']
  const cats = Array.isArray(rawCats)
    ? (rawCats as Array<{ 序号?: number; 科目?: string; 摘要?: string }>)
    : []
  return mergeCategories(invoices, cats)
}
