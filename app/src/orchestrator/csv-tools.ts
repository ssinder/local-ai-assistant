/**
 * ★★★★★ .csv 解析器（第五十轮新增）★★★★★
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【为什么需要它】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★ 「表格分析」是场景清单里的第 9 项，而 CSV 是它最自然的输入。
 *   → 用户手里最常见的「表格」就是 CSV（Excel 另存为）。
 *
 * ★★★★ 但 CSV **不能当纯文本读** —— 三个真实的坑：
 *
 *   ① **结构被破坏**
 *      `姓名,城市,备注` + `张三,"北京,朝阳"` ← 第二个字段里有逗号
 *      → 当纯文本按行切 → 字段错位 → **每列的数据都串了**
 *
 *   ② **编码是乱码**
 *      Excel 在中文 Windows 上另存为 CSV 默认是 **GBK**，
 *      而我们按 UTF-8 读 → 中文全是 `����`。
 *      → 这与 `.docx` 的「ZIP 当文本读会静默损坏」是**同一族**问题。
 *
 *   ③ **下游按「正文」处理**
 *      护栏、预检、内容守恒检查全都假设输入是**连续文本**，
 *      而 CSV 是**二维结构** → 产出天然短于输入 → 被守恒护栏误拦。
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【输出什么：一个「既是文本又是结构」的形态】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★ 关键设计决策：CSV 解析结果**同时**提供两种视图：
 *
 *   - `text`   —— **扁平文本**（每行用「列名: 值」拼）→ 喂给模型
 *   - `rows`   —— **结构化行** → 给「表格分析」场景做统计用
 *
 * ★★ 为什么两都要：
 *   模型需要**看**内容（自然语言），但表格分析场景需要**算**（求和/计数）。
 *   → 只给一种，另一半需求就落空了。
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【★★★ 纯函数层：不做任何 IO】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★ 与 `docx-tools.ts` 同构：
 *   输入**字节数组**，输出解析结果；IO 在 `tools.ts` 里。
 *   → 可以在没有文件系统的环境里测试。
 */

// ─────────────────────────────────────────────────────────────
// 类型
// ─────────────────────────────────────────────────────────────

/** CSV 的一行 */
export interface CsvRow {
  /** 列名 → 值（第一行作列名） */
  cells: Record<string, string>
  /** 原始行数组（列名对不上时用这个） */
  values: string[]
  /** 行号（从 1 开始，含表头行） */
  line: number
}

/** CSV 解析结果 */
export interface CsvTable {
  /** 列名（第一行） */
  columns: string[]
  /** 数据行 */
  rows: CsvRow[]
  /** ★ 扁平文本 —— 喂给模型看 */
  text: string
  /** ★ 解析过程中的问题（不抛错，但要如实报告） */
  warnings: string[]
  /** 分隔符（自动探测的结果） */
  delimiter: string
}

// ─────────────────────────────────────────────────────────────
// 编码探测
// ─────────────────────────────────────────────────────────────

/**
 * ★★★ 探测字节流是不是 **GBK**（Excel 中文 Windows 的默认 CSV 编码）
 *
 * ★★★ 为什么必须做（真实世界的坑）：
 *   Excel 在中文 Windows 上「另存为 CSV」默认用 **GBK**，
 *   而我们按 UTF-8 读 → 中文全部变成 `����`。
 *   → 用户看到一份全是乱码的表格，而系统**不报错**。
 *
 * ★★ 判据（**结构性的**，不靠猜）：
 *   ① UTF-8 BOM（EF BB BF）→ 一定是 UTF-8
 *   ② 严格 UTF-8 解码**成功** → 是 UTF-8
 *      （GBK 字节序列几乎不可能恰好也是合法 UTF-8）
 *   ③ 否则 → 当作 GBK（用 `TextDecoder('gbk')` 解）
 *
 * ★★ 为什么用「严格 UTF-8 解码失败」而不是「看有没有高位字节」：
 *   后者会把「纯 ASCII 的 UTF-8 文件」误判成 GBK ——
 *   虽然 ASCII 在两种编码下结果一样，但**判据不精确**就是隐患。
 */
export function decodeCsvBytes(bytes: Uint8Array): {
  text: string
  encoding: 'utf-8' | 'utf-8-bom' | 'gbk'
} {
  // ① UTF-8 BOM
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    const text = new TextDecoder('utf-8').decode(bytes.subarray(3))
    return { text, encoding: 'utf-8-bom' }
  }

  // ② 严格 UTF-8 解码
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    return { text, encoding: 'utf-8' }
  } catch {
    // ③ 不是合法 UTF-8 → 按 GBK 解
    try {
      const text = new TextDecoder('gbk').decode(bytes)
      return { text, encoding: 'gbk' }
    } catch {
      // ★ 连 GBK 都解不了 → 退回宽松 UTF-8（会产生替换字符，但至少不崩）
      const text = new TextDecoder('utf-8').decode(bytes)
      return { text, encoding: 'utf-8' }
    }
  }
}

// ─────────────────────────────────────────────────────────────
// 分隔符探测
// ─────────────────────────────────────────────────────────────

/**
 * ★ 探测分隔符（逗号 / 制表符 / 分号）
 *
 * ★★ 判据：看**第一行**里哪个候选出现的次数最多。
 *   → 只看第一行（表头）—— 数据的列数可能与表头不一致，
 *     用全文件统计会被异常行带偏。
 */
export function detectDelimiter(text: string): string {
  const firstLine = text.split(/\r?\n/, 1)[0] ?? ''
  const candidates = [',', '\t', ';']
  let best = ','
  let bestCount = 0
  for (const c of candidates) {
    let count = 0
    let inQuotes = false
    for (let i = 0; i < firstLine.length; i++) {
      const ch = firstLine[i]!
      if (ch === '"') inQuotes = !inQuotes
      else if (ch === c && !inQuotes) count++
    }
    if (count > bestCount) {
      best = c
      bestCount = count
    }
  }
  return best
}

// ─────────────────────────────────────────────────────────────
// 核心解析
// ─────────────────────────────────────────────────────────────

/**
 * ★★★ 解析 CSV 文本 → 结构化表格
 *
 * ★★ 关键：真正的 CSV 解析器要处理**带引号的字段**：
 *   - 引号内的分隔符**不是**分隔符（`"北京,朝阳"` 是一个字段）
 *   - `""` 表示一个字面的双引号
 *   - 引号可以跨行（`"第一行\n第二行"` 是一个字段）
 *
 * ★ 这不是过度设计 —— Excel 导出的 CSV **大量**使用引号。
 */
export function parseCsv(input: string, delimiter?: string): CsvTable {
  const warnings: string[] = []
  const src = input ?? ''
  const sep = delimiter ?? detectDelimiter(src)

  // ── 状态机切分 ──────────────────────────────────
  const rowsRaw: string[][] = []
  let field = ''
  let row: string[] = []
  let inQuotes = false

  for (let i = 0; i < src.length; i++) {
    const ch = src[i]!

    if (inQuotes) {
      if (ch === '"') {
        // ★ 双引号转义："" → 字面的一个双引号
        if (src[i + 1] === '"') {
          field += '"'
          i++
        } else {
          inQuotes = false
        }
      } else {
        field += ch
      }
      continue
    }

    if (ch === '"') {
      inQuotes = true
      continue
    }
    if (ch === sep) {
      row.push(field)
      field = ''
      continue
    }
    if (ch === '\n') {
      row.push(field)
      rowsRaw.push(row)
      row = []
      field = ''
      continue
    }
    if (ch === '\r') {
      // ★ Windows 换行 → 跳过（\n 会在下一轮处理）
      continue
    }
    field += ch
  }

  // 收尾
  if (field.length > 0 || row.length > 0) {
    row.push(field)
    rowsRaw.push(row)
  }

  // ── 去掉完全空白的行 ────────────────────────────
  const nonEmpty = rowsRaw.filter((r) => r.some((c) => c.trim().length > 0))

  if (nonEmpty.length === 0) {
    return {
      columns: [],
      rows: [],
      text: '',
      warnings: ['文件里没有可用的数据行'],
      delimiter: sep,
    }
  }

  // ── 第一行作列名 ────────────────────────────────
  const columns = nonEmpty[0]!.map((c, i) => {
    const t = c.trim()
    return t.length > 0 ? t : `列${i + 1}`
  })

  // ── 剩下的作数据行 ──────────────────────────────
  const rows: CsvRow[] = []
  for (let r = 1; r < nonEmpty.length; r++) {
    const vals = nonEmpty[r]!
    const cells: Record<string, string> = {}
    for (let c = 0; c < columns.length; c++) {
      cells[columns[c]!] = vals[c] ?? ''
    }
    // ★ 列数对不上 → 如实报告（不静默丢数据）
    if (vals.length !== columns.length) {
      warnings.push(
        `第 ${r + 1} 行有 ${vals.length} 个值，表头有 ${columns.length} 列 —— 多出来的值已保留在「原始值」里`,
      )
    }
    rows.push({ cells, values: vals, line: r + 1 })
  }

  // ── 扁平文本（喂给模型）─────────────────────────
  const text = flattenTable(columns, rows)

  return { columns, rows, text, warnings, delimiter: sep }
}

/**
 * ★ 把表格拍平成给模型看的文本
 *
 * ★★ 形态选择：**每行一行**，格式 `列名: 值` 用「，」连接。
 *   → 模型能看出「这一行有哪些字段、值是什么」，
 *     而不是面对一堆逗号自己去数列。
 *
 * ★★ 为什么不用 Markdown 表格：
 *   字段内容里可能有 `|`（如「张三|高级工程师」）→ 表格会破。
 *   → 而且字段里的换行会让 Markdown 表格错行。
 */
export function flattenTable(columns: string[], rows: CsvRow[]): string {
  const lines: string[] = []
  lines.push(`表格共 ${rows.length} 行，${columns.length} 列。列名：${columns.join('、')}。`)
  for (const r of rows) {
    const parts: string[] = []
    for (const c of columns) {
      const v = (r.cells[c] ?? '').replace(/\s+/g, ' ').trim()
      if (v.length > 0) parts.push(`${c}：${v}`)
    }
    lines.push(parts.length > 0 ? parts.join('，') : '（空行）')
  }
  return lines.join('\n')
}

/**
 * ★★★ 把表格转成 Markdown —— 给「表格分析」场景做**结构化输出**用 ★★★
 *
 * ★★ 与 `flattenTable` 的分工：
 *   - `flattenTable` → 喂给**模型**（自然语言，好懂）
 *   - `toMarkdown`  → 喂给**程序**（结构明确，可解析）
 *
 * ★★ 为什么要单独一个：
 *   模型的 schema 输出是 JSON → 让它自己组织表格字段容易错位；
 *   而**程序算出来的表格**（列名 + 统计）是确定的。
 */
export function toMarkdown(table: CsvTable): string {
  const head = `| ${table.columns.join(' | ')} |`
  const sep = `| ${table.columns.map(() => '---').join(' | ')} |`
  const body = table.rows
    .map((r) => `| ${table.columns.map((c) => escapeCell(r.cells[c] ?? '')).join(' | ')} |`)
    .join('\n')
  return [head, sep, body].join('\n')
}

/** ★ Markdown 单元格转义（竖线与换行会破表格） */
function escapeCell(v: string): string {
  return (v ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ')
}

/**
 * ★★★ 数值列统计 —— 给「表格分析」场景用 ★★★
 *
 * ★★ 判据：某一列**至少 70% 的值能解析成数字** → 算它是数值列。
 *   → 不能要求 100%（真实数据常有空值/「N/A」）。
 *   → 不能只看「能不能解析」（单个数字也可能混在文本列里）。
 */
export function numericStats(
  table: CsvTable,
): Array<{ column: string; count: number; sum: number; min: number; max: number; avg: number }> {
  const out: Array<{
    column: string
    count: number
    sum: number
    min: number
    max: number
    avg: number
  }> = []

  for (const col of table.columns) {
    const nums: number[] = []
    let nonEmpty = 0
    for (const r of table.rows) {
      const raw = (r.cells[col] ?? '').trim()
      if (raw.length === 0) continue
      nonEmpty++
      // ★ 支持千分位与百分号
      const cleaned = raw.replace(/[,$，¥€%\s]/g, '')
      const n = Number(cleaned)
      if (Number.isFinite(n)) nums.push(n)
    }
    if (nonEmpty === 0) continue
    if (nums.length / nonEmpty < 0.7) continue

    const sum = nums.reduce((a, b) => a + b, 0)
    out.push({
      column: col,
      count: nums.length,
      sum,
      min: Math.min(...nums),
      max: Math.max(...nums),
      avg: nums.length > 0 ? sum / nums.length : 0,
    })
  }
  return out
}
