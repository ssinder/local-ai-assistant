/**
 * 共享工具 —— sanity.ts 与 preflight.ts 共用
 *
 * ★ 为什么要单独抽一个文件：
 *   `preflight.ts` 需要 `effectiveLength` 与 `collectStrings`，
 *   而它们原本定义在 `sanity.ts` 里。
 *   若 preflight 直接 import sanity，会形成单向依赖（没问题），
 *   但如果以后 sanity 也要用 preflight 的东西就会成环。
 *   → 把「纯粹的取值统计工具」独立出来，两边都依赖它，天然无环。
 */

/** 取值的「有效长度」—— 空白与占位符按 0 算 */
export function effectiveLength(v: unknown): number {
  if (v === null || v === undefined) return 0
  if (typeof v === 'string') {
    const t = v.trim()
    if (t.length === 0) return 0
    return isPlaceholderValue(t) ? 0 : t.length
  }
  if (typeof v === 'number' || typeof v === 'boolean') return 1
  if (Array.isArray(v)) {
    return v.reduce<number>((sum, item) => sum + effectiveLength(item), 0)
  }
  if (typeof v === 'object') {
    return Object.values(v as Record<string, unknown>).reduce<number>(
      (sum, item) => sum + effectiveLength(item),
      0,
    )
  }
  return 0
}

/**
 * 占位符判定 —— 与 sanity.ts 的词表保持一致
 *
 * ★ 这里独立定义而不是 import，是为了让本文件成为**零依赖**的纯工具层。
 *   两处词表必须同步修改 —— 已由测试断言守护
 *   （见 scripts/test_validation_layers.ts 的「两处词表一致」用例）。
 */
const PLACEHOLDER_PATTERNS: RegExp[] = [
  /^待补充$/,
  /^待完善$/,
  /^待填写$/,
  /^暂无$/,
  /^暂未$/,
  /^不详$/,
  /^未知$/,
  /^未填写$/,
  /^无内容$/,
  /^没有$/,
  /^无$/,
  /^n\/?a$/i,
  /^na$/i,
  /^none$/i,
  /^null$/i,
  /^undefined$/i,
  /^tbd$/i,
  /^x{3,10}$/i,
  /^待定$/,
  /^placeholder$/i,
  /^example$/i,
  /^示例$/,
  /^样例$/,
  /^测试$/,
  /^test$/i,
  /^\s*[-–—]\s*$/,
  /^\.{3,}$/,
]

/**
 * ★★ 占位符的长度上限 —— 16 字
 *
 * 第十八轮实测踩出来的坑：
 *   词表里的 `/^xxx+$/i` 会匹配**任意长度**的 x 串，
 *   于是 `effectiveLength('x'.repeat(2000))` 返回 0 ——
 *   一段 2000 字的正文被当成了「占位符」。
 *
 *   后果很严重：比例检查会把正常输出误判成「只有原文的 0%」，
 *   而后**每一次**长度检查都会失准。
 *
 *   语义上的修正：**占位符按定义就是短的**。
 *   「待补充」「N/A」「暂无」都是 3-4 字。
 *   超过 16 字的文本不可能是占位符 —— 那是正文。
 */
const PLACEHOLDER_MAX_LEN = 16

export function isPlaceholderValue(s: string): boolean {
  const t = s.trim()
  if (t.length === 0) return true
  if (t.length > PLACEHOLDER_MAX_LEN) return false
  return PLACEHOLDER_PATTERNS.some((re) => re.test(t))
}

/** 收集值里的所有字符串 */
export function collectStrings(v: unknown, out: string[] = []): string[] {
  if (typeof v === 'string') out.push(v)
  else if (Array.isArray(v)) v.forEach((x) => collectStrings(x, out))
  else if (v && typeof v === 'object') {
    Object.values(v as Record<string, unknown>).forEach((x) => collectStrings(x, out))
  }
  return out
}
