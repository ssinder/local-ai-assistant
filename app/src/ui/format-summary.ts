/**
 * ★★★★★ 文件格式摘要（第五十轮新增）★★★★★
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【为什么需要它】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★ 实测发现的真实体验缺陷：
 *   用户点「选择文件」前**不知道支持什么** →
 *   选了不支持的格式 → 才看到「不支持 .xxx 格式」→ 白忙一场。
 *   ★ 而系统文件选择对话框通常只显示少数几个类型
 *   （Windows 侧原来硬编码成 txt/md/text/docx）
 *   → 用户根本不知道自己的文件在不在列表里。
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【★★ 为什么必须从 `accept` 自动派生】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★★ 若让场景作者手写「支持 Word、PDF、文本」：
 *   → 加了 `.pdf` 忘了改文案 → **用户被误导**
 *   → 而 `accept` 已经是唯一真相源（第四十七轮审计结论）
 *   → 这里从 `accept` 派生 → **永远一致**。
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【判据：界面要回答**用户**的问题】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★ 用户的问题是「**我的文件能不能用**」，不是「它是什么格式」→
 *   → 按「家族」归类，而不是罗列扩展名：
 *     · 文档 → 「Word / PDF / 文本」
 *     · 表格 → 「CSV 表格」
 *     · 代码 → 「代码文件（.py .js .ts 等 18 种）」
 *
 * ★★ 为什么代码类不全部罗列：
 *   code-explain 有 18 种扩展名 → 全列出来是一大串噪音 → 用户扫不到重点。
 *   → 只列前几个做例子 + 标明总数。
 */

/** ★ 代码类扩展名（用户一眼认得是代码） */
const CODE_EXTS = new Set([
  'py', 'js', 'jsx', 'ts', 'tsx', 'java', 'c', 'cpp', 'h', 'go', 'rs', 'rb',
  'php', 'sh', 'sql', 'kt', 'swift', 'scala',
])

/** ★ 文档类扩展名 */
const DOC_EXTS = new Set(['txt', 'md', 'text', 'docx', 'doc', 'pdf', 'rtf', 'odt'])

/** ★ 表格类扩展名 */
const SHEET_EXTS = new Set(['csv', 'xlsx', 'xls', 'tsv'])

/**
 * ★ 把扩展名列表变成**用户能懂的一句话**
 *
 * @param accept 场景声明的 `accept`（如 `['.txt', '.md', '.docx']`）
 */
export function formatSummary(accept: string[]): string {
  const exts = (accept ?? [])
    .map((e) => String(e ?? '').replace(/^\./, '').trim().toLowerCase())
    .filter(Boolean)

  if (exts.length === 0) return ''

  const code = exts.filter((e) => CODE_EXTS.has(e))
  const doc = exts.filter((e) => DOC_EXTS.has(e))
  const sheet = exts.filter((e) => SHEET_EXTS.has(e))
  const other = exts.filter(
    (e) => !CODE_EXTS.has(e) && !DOC_EXTS.has(e) && !SHEET_EXTS.has(e),
  )

  const parts: string[] = []

  if (doc.length > 0) {
    const names = doc.map((e) => {
      if (e === 'docx' || e === 'doc') return 'Word'
      if (e === 'pdf') return 'PDF'
      if (e === 'txt' || e === 'text' || e === 'md') return '文本'
      return `.${e}`
    })
    // ★ 去重（txt/text/md 都映射成「文本」）但保持顺序
    parts.push([...new Set(names)].join(' / '))
  }

  if (sheet.length > 0) {
    parts.push(
      [...new Set(sheet.map((e) => (e === 'csv' ? 'CSV 表格' : `.${e}`)))].join(' / '),
    )
  }

  if (code.length > 0) {
    // ★ 格式多 → 只列前 4 个做例子 + 标明总数（罗列 18 个是噪音）
    const shown = code.slice(0, 4).map((e) => `.${e}`).join(' ')
    parts.push(
      code.length > 4
        ? `代码文件（${shown} 等 ${code.length} 种）`
        : `代码文件（${shown}）`,
    )
  }

  if (other.length > 0) {
    parts.push(other.map((e) => `.${e}`).join(' '))
  }

  return parts.length > 0 ? parts.join('，') : exts.map((e) => `.${e}`).join(' ')
}
