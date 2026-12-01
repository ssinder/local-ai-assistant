/**
 * ★ 表格分析场景自带的工具 —— 把 CSV 变成「可分析的文本 + 精确统计」
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【★ 为什么统计要由程序算，而不是让模型算】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★★ 本项目的核心教训（第四十六轮实测）：
 *   「JSON 格式合法但字段语义错位」是小模型最常见的失败。
 *   → 同理，**让模型求和、算平均值**是**必然**会错的。
 *
 * ★★ 2B 模型算 25000 + 20000 + 35000 —— 算错是常态。
 *   → 而「程序算出来的统计」是**确定性**的。
 *   → 所以：**程序算数，模型解读**。
 *     模型只负责「这些数字说明了什么」（它的强项），
 *     不负责「这些数字是多少」（它的弱项）。
 *
 * ★★ 这与项目一贯立场一致：
 *   「代码自己制造的状态，不要交给启发式去猜 —— **知道事实就直接用事实**」。
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【为什么这个工具是「场景自带」而不是平台工具】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★ 「把表格变成可分析文本」是**表格分析特有的语义** ——
 *   平台工具表里大半是领域专用，硬编码在引擎里
 *   → 每加一个场景特有能力都要改引擎源码。
 *   → 场景包自带工具后，**不用改引擎**。
 */

// ═══════════════════════════════════════════════════════════════════
// 【★ 为什么解析逻辑复用引擎层】
// ═══════════════════════════════════════════════════════════════════
//
// ★★★★ 第四十七轮审计的核心结论：「同一份语义只能有一个真相源」。
//   → CSV 的解析（引号转义 / 编码探测 / 分隔符）**必须**复用引擎层那份，
//     否则场景里再写一遍 → 必然漂移
//     （而漂移**不会让任何测试变红** —— 前端读到 undefined → 显示 NaN）。
//   → 所以这里 import，不复制。
import {
  decodeCsvBytes,
  parseCsv,
} from '../../../src/orchestrator/csv-tools.ts'
import type { ScriptToolContext } from '../../../src/orchestrator/runner.ts'
// ★ 共享的数字规则库（第三十八轮）—— 与其它场景同一份实现
import { findExtraNumbersSmart } from '../../../src/orchestrator/numbers.ts'

// ─────────────────────────────────────────────────────────────
// 类型
// ─────────────────────────────────────────────────────────────

/** 一列的统计结果 */
export interface ColumnStat {
  column: string
  /** 非空值的个数 */
  count: number
  /** 是不是数值列 */
  numeric: boolean
  /** 数值列才有 */
  sum?: number
  min?: number
  max?: number
  avg?: number
  /** 数值列里最常见的值（众数） */
  topValue?: string
  /** 非空值的个数（分母） */
  filled: number
}

/** 表格分析结果 */
export interface TableAnalysis {
  /** 行数 */
  rowCount: number
  /** 列数 */
  columnCount: number
  /** 列名 */
  columns: string[]
  /** 每列的统计 */
  stats: ColumnStat[]
  /** 给模型看的表格文本 */
  tableText: string
  /** 给模型看的统计文本 */
  statsText: string
  /** 数据里值得注意的地方 */
  notices: string[]
}

// ─────────────────────────────────────────────────────────────
// 核心分析
// ─────────────────────────────────────────────────────────────

/**
 * ★★★ 分析一份表格 ★★★
 *
 * @param table 解析好的表格（来自 csv-tools.ts 的 parseCsv）
 */
export function analyzeTable(table: {
  columns: string[]
  rows: Array<{ cells: Record<string, string>; values: string[]; line: number }>
}): TableAnalysis {
  const notices: string[] = []
  const stats: ColumnStat[] = []

  for (const col of table.columns) {
    const raw = table.rows.map((r) => (r.cells[col] ?? '').trim())
    const filled = raw.filter((v) => v.length > 0)
    const nums: number[] = []
    for (const v of filled) {
      // ★ 支持千分位与货币符号
      const n = Number(v.replace(/[,$，¥€%\s]/g, ''))
      if (Number.isFinite(n)) nums.push(n)
    }
    // ★ 数值列判据：**至少 70% 的非空值能解析成数字**
    //   → 100% 太严（真实数据常有空值/「N/A」）
    //   → 「能解析出一个数字」太松（文本列里混个数字也算）
    const numeric = filled.length > 0 && nums.length / filled.length >= 0.7

    const stat: ColumnStat = {
      column: col,
      count: filled.length,
      filled: filled.length,
      numeric,
    }

    if (numeric && nums.length > 0) {
      const sum = nums.reduce((a, b) => a + b, 0)
      stat.sum = round(sum)
      stat.min = Math.min(...nums)
      stat.max = Math.max(...nums)
      stat.avg = round(sum / nums.length)
    }

    // ★ 众数（文本列也有用 —— 「哪个值最常见」是常见问题）
    const freq = new Map<string, number>()
    for (const v of filled) freq.set(v, (freq.get(v) ?? 0) + 1)
    let top: string | undefined
    let topN = 0
    for (const [v, n] of freq) {
      if (n > topN) {
        top = v
        topN = n
      }
    }
    if (top !== undefined) stat.topValue = top

    stats.push(stat)

    // ★ 数据质量问题 → 如实报告（不静默）
    if (filled.length < table.rows.length) {
      notices.push(
        `「${col}」列有 ${table.rows.length - filled.length} 个空值`,
      )
    }
  }

  // ★★★ 重复行检测 —— 按**关键列**判，不按整行字节 ★★★
  //
  // ★★★ 为什么不用「整行完全相同」（实测踩到）：
  //   第一版用 `JSON.stringify(r.values)` 做键 →
  //   → 用户重复导入一条数据、但**备注改了**（如「数据待补」vs 正常备注）
  //   → 字节不同 → **检不出重复** → 而业务上它**就是重复**。
  //   → 用户看到「没重复」，却拿到一份有重复行的表。
  //
  // ★★ 正确判据：**除「备注类列」外，所有列都相同** → 视为重复。
  //   → 备注列是**描述性**的（每行可能不同），
  //     而其余列通常是**标识+数值**（重复即异常）。
  //   → 而「哪些是描述性列」由**数据自己**决定：
  //     文本列里**取值几乎都不同**的 → 描述性列（排除）
  //     文本列里**取值高度重复**的 → 参与判重
  const dupGroups = findDuplicateRows(table)
  if (dupGroups.length > 0) {
    const desc = dupGroups
      .map((g) => `第 ${g.lines.join('、')} 行`)
      .join('；')
    notices.push(`有 ${dupGroups.length} 组内容重复（${desc}）`)
  }

  const tableText = renderTableText(table.columns, table.rows)
  const statsText = renderStatsText(stats)

  return {
    rowCount: table.rows.length,
    columnCount: table.columns.length,
    columns: table.columns,
    stats,
    tableText,
    statsText,
    notices,
  }
}

/**
 * ★★★ 找出「实质重复」的行组 ★★★
 *
 * ★★ 判据：
 *   ① 先排除**描述性文本列**（取值几乎都不同 → 备注类）
 *   ② 剩下所有列的值都相同 → 视为一组重复
 *
 * ★★ 为什么「描述性列」由数据决定：
 *   场景作者不知道用户的数据里哪列是备注；
 *   而数据自己能看出来（一列文本取值几乎不重复 → 它是描述性的）。
 */
function findDuplicateRows(table: {
  columns: string[]
  rows: Array<{ values: string[] }>
}): Array<{ lines: number[] }> {
  if (table.rows.length < 2) return []
  const columns = table.columns

  // ① 找描述性列：文本列里「不同取值数 / 非空数」接近 1 → 描述性
  const descriptive = new Set<string>()
  for (let ci = 0; ci < columns.length; ci++) {
    const vals = table.rows
      .map((r) => (r.values[ci] ?? '').trim())
      .filter((v) => v.length > 0)
    if (vals.length === 0) continue
    const distinct = new Set(vals).size
    // ★ 数值列（≥70% 能解析成数字）不算描述性
    const numeric =
      vals.filter((v) =>
        Number.isFinite(Number(v.replace(/[,$，¥€%\s]/g, ''))),
      ).length / vals.length >= 0.7
    if (numeric) continue
    // ★ 取值几乎都不同 → 描述性列（备注）
    if (distinct / vals.length >= 0.9) descriptive.add(columns[ci]!)
  }

  // ② 用剩下的列做键
  const keyIdx: number[] = []
  for (let ci = 0; ci < columns.length; ci++) {
    if (!descriptive.has(columns[ci]!)) keyIdx.push(ci)
  }
  if (keyIdx.length === 0) return []

  const groups = new Map<string, number[]>()
  table.rows.forEach((r, i) => {
    const key = keyIdx.map((ci) => (r.values[ci] ?? '').trim()).join('\u0001')
    const arr = groups.get(key)
    if (arr) arr.push(i + 1)
    else groups.set(key, [i + 1])
  })

  // ★ 返回结构统一成 `{ lines }`（与调用处的 `g.lines` 对齐）
  return [...groups.values()]
    .filter((lines) => lines.length > 1)
    .map((lines) => ({ lines }))
}

/** ★ 保留 2 位小数（去掉多余的浮点噪声） */
function round(n: number): number {
  return Math.round(n * 100) / 100
}

/**
 * ★ 表格文本 —— 给模型看的
 *
 * ★★ 形态：每行 `列名：值` 用「，」连接。
 *   → 模型能看出「这一行有哪些字段、值是什么」。
 * ★★ 与 `csv-tools.ts::flattenTable` 同形 —— 但那一份在引擎层，
 *   这里要**带上列统计**的上下文，所以自己渲染一次。
 */
function renderTableText(
  columns: string[],
  rows: Array<{ cells: Record<string, string> }>,
): string {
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
 * ★ 统计文本 —— 给模型看的
 *
 * ★★ 关键：**明确标注「这些是程序算的精确值」**，
 *   模型就不需要自己去算（它的弱项）。
 */
function renderStatsText(stats: ColumnStat[]): string {
  const lines: string[] = []
  for (const s of stats) {
    if (s.numeric) {
      lines.push(
        `「${s.column}」：数值列，${s.count} 个有效值，最小 ${s.min}，最大 ${s.max}，` +
          `合计 ${s.sum}，平均 ${s.avg}${s.topValue ? `，最常见的值是「${s.topValue}」` : ''}`,
      )
    } else {
      lines.push(
        `「${s.column}」：文本列，${s.count} 个非空值` +
          `${s.topValue ? `，最常见的值是「${s.topValue}」` : ''}`,
      )
    }
  }
  if (lines.length === 0) return '（没有可统计的列）'
  return lines.join('\n')
}

// ─────────────────────────────────────────────────────────────
// 工具形态
// ─────────────────────────────────────────────────────────────

/**
 * ★ 工具形态 —— 与平台的 ScriptTool 契约一致
 *
 * ★★★★ 为什么**自己读文件**，而不是接 `read_file` 的输出：
 *   `read_file` 对 CSV 返回的是**扁平文本**（`列名：值，列名：值`）——
 *   那是给**模型**看的形态，**结构已经丢了**（行的边界、列的对应关系）。
 *   → 而统计需要**结构化**的表。
 *   → 两条路：
 *     ① 让 `read_file` 返回结构 → 但它对所有场景都是「返回文本」，
 *        改它会影响其他场景（且文本才是通用契约）。
 *     ② 场景工具自己读 → **只影响这个场景**，语义完全可控。
 *   ★★ 判据：「这个能力是场景特有的，就该在场景里做」——
 *     与「工具注册表两级化」是同一条纪律。
 *
 * ★★ 但**解析逻辑必须复用引擎层的那一份**（`csv-tools.ts`）——
 *   否则就是「同一份语义两份实现」→ 必然漂移
 *   （第四十七轮审计的核心结论）。
 *   → 这里 import 引擎层的 `parseCsv` / `decodeCsvBytes`。
 */
export const analyzeTableTool = async (
  args: Record<string, unknown>,
  ctx: ScriptToolContext,
): Promise<unknown> => {
  const path = String(args['path'] ?? '')

  if (!ctx.io.readBinary) {
    throw new Error(
      '当前环境不支持读取 CSV 文件。\n' +
      '  → 这个功能需要应用的完整版本（命令行预览版不支持二进制文件）。',
    )
  }

  const abs = path
  const bytes = await ctx.io.readBinary(abs)
  const { text: decoded } = decodeCsvBytes(bytes)
  const table = parseCsv(decoded)

  if (table.rows.length === 0) {
    throw new Error(
      `这个表格里没有数据行: ${abs}\n` +
      `  → 请确认 CSV 第一行是列名，后面至少有一行数据。\n` +
      `  → 如果是 Excel 另存的，请选「CSV UTF-8（逗号分隔）」而不是「CSV（逗号分隔）」。`,
    )
  }

  const result = analyzeTable(table)

  // ★★★ 数据问题通过进度回报（不静默吞掉）★★★
  if (result.notices.length > 0) {
    ctx.onProgress?.(
      `表格有些地方要注意：${result.notices.join('；')}`,
      '分析会继续，但这些地方可能影响结论',
    )
  }

  return result
}

/**
 * ★★★ 清理分析结果：剔除含「表格里没有的数字」的条目 ★★★
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【★ 为什么是「剔除」而不是「阻断」】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★★ 真机 e2e 连续抓到的真缺陷：
 *   模型**偶发**（约 20~30%）在结论里编一个数字（如「年收入 15000」）
 *   → 硬规则拦下 → 重试 → 模型又编 → 重试耗尽 → **整个分析失败**
 *   → ★★ 而**统计（程序算的）完全正确**（合计、均值、极值都对）
 *   → 用户只想看个分析，却什么都没拿到。
 *
 * ★★ 判据：
 *   违规的是**模型的一两句话**，不是**程序算的统计**
 *   → 正确做法是**剔除违规内容、保留正确部分**
 *   → 并**如实告知用户剔了什么**（不能悄悄删）
 *
 * ★★ 这与项目既有立场一致：「部分成功 ≠ 失败」（第二十六轮）。
 */
export const sanitizeAnalysisTool = async (
  args: Record<string, unknown>,
): Promise<unknown> => {
  const raw = args['analysis']
  const analysis = (raw ?? {}) as {
    结论?: string
    发现?: string[]
    注意?: string[]
  }
  const stats = (args['stats'] ?? {}) as {
    tableText?: string
    statsText?: string
    byCategory?: unknown[]
  }

  // ★ 允许来源 = 原始表格 + 程序算好的统计
  const allowed = [stats?.tableText ?? '', stats?.statsText ?? '', JSON.stringify(stats ?? {})].join(' ')

  const removed: string[] = []
  const kept: string[] = []

  // ★ 逐条检查「发现」
  const findings = Array.isArray(analysis['发现']) ? analysis['发现'] : []
  for (const f of findings) {
    const text = String(f ?? '').trim()
    if (!text) continue
    const extra = findExtraNumbersSmart(allowed, text)
    if (extra.length > 0) {
      // ★ 剔除这条，**并记录**（如实告知）
      removed.push(`${text}（其中的 ${extra.join('、')} 在表格里找不到）`)
      continue
    }
    kept.push(text)
  }

  // ★ 结论也检查（结论里如果编了数字，同样剔除）
  let conclusion = String(analysis['结论'] ?? '').trim()
  if (conclusion) {
    const extra = findExtraNumbersSmart(allowed, conclusion)
    if (extra.length > 0) {
      removed.push(`结论：${conclusion}（其中的 ${extra.join('、')} 在表格里找不到）`)
      conclusion = ''
    }
  }

  const notes = Array.isArray(analysis['注意']) ? analysis['注意'] : []

  return {
    analysis: {
      结论: conclusion,
      发现: kept,
      注意: notes,
    },
    removed,
    // ★★ 有多少条被剔除 → 界面可以提示
    removedCount: removed.length,
  }
}

/**
 * ★ 把清理后的分析渲染成 Markdown
 *
 * ★★ 为什么需要（第三十八轮）：
 *   模板**不支持条件**（`{{#if}}`）→ 「有被剔除的内容时才显示那一节」做不到
 *   → 而且被剔除的内容**必须如实展示**给用户 → 由工具拼。
 */
export const renderAnalysisTool = async (
  args: Record<string, unknown>,
): Promise<unknown> => {
  const clean = (args['clean'] ?? {}) as {
    analysis?: { 结论?: string; 发现?: string[]; 注意?: string[] }
    removed?: string[]
  }
  const stats = (args['stats'] ?? {}) as {
    statsText?: string
    tableText?: string
  }

  const a = clean.analysis ?? {}
  const lines: string[] = []
  lines.push('# 表格分析')
  lines.push('')

  const conclusion = String(a['结论'] ?? '').trim()
  if (conclusion) {
    lines.push('**结论**')
    lines.push('')
    lines.push(conclusion)
    lines.push('')
  }

  const findings = Array.isArray(a['发现']) ? a['发现'] : []
  if (findings.length > 0) {
    lines.push('## 发现')
    lines.push('')
    for (const f of findings) {
      const t = String(f ?? '').trim()
      if (t) lines.push(`- ${t}`)
    }
    lines.push('')
  }

  const notes = Array.isArray(a['注意']) ? a['注意'] : []
  if (notes.length > 0) {
    lines.push('## 注意')
    lines.push('')
    for (const n of notes) {
      const t = String(n ?? '').trim()
      if (t) lines.push(`- ${t}`)
    }
    lines.push('')
  }

  // ★★ 被剔除的内容**如实告知**（不能悄悄删）
  const removed = Array.isArray(clean.removed) ? clean.removed : []
  if (removed.length > 0) {
    lines.push('## 以下内容与表格对不上，已剔除')
    lines.push('')
    for (const r of removed) {
      const t = String(r ?? '').trim()
      if (t) lines.push(`- ${t}`)
    }
    lines.push('')
  }

  lines.push('---')
  lines.push('')
  if (stats?.statsText) {
    lines.push('## 程序算好的统计')
    lines.push('')
    lines.push(stats.statsText)
    lines.push('')
  }
  if (stats?.tableText) {
    lines.push('## 原始表格')
    lines.push('')
    lines.push(stats.tableText)
    lines.push('')
  }

  return lines.join('\n')
}
