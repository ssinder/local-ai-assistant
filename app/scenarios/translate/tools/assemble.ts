/**
 * ★ 翻译场景的组装工具 —— 把逐段译文拼成完整结果 + 对照表
 *
 * ★ 为什么要**脚本**做（而不是让模型输出整篇）：
 *   → 「段落顺序没变」「段落数没变」「原文都在」是**结构性保证**，
 *     而不是「指望模型听话」。
 *   → 与论文润色的 `assemble_paper` 同一个思路。
 */

/** 一段原文 */
interface Chunk {
  index: number
  text: string
  chars: number
}

/** 一段译文 */
interface Translated {
  译文?: string
  translation?: string
}

/** ★ 从译文对象里取出译文文本（兼容两种字段名） */
function textOf(t: Translated | undefined): string {
  if (!t || typeof t !== 'object') return ''
  const v = t['译文'] ?? t['translation'] ?? ''
  return typeof v === 'string' ? v.trim() : ''
}

/**
 * ★ 把逐段译文拼成完整译文
 *
 * @param chunks     原文段落
 * @param translated 逐段译文（顺序与 chunks 一致）
 * @returns 完整译文文本
 */
export function assembleTranslation(
  chunks: Chunk[],
  translated: Translated[],
): string {
  if (!Array.isArray(chunks)) return ''
  const list = Array.isArray(translated) ? translated : []

  const parts: string[] = []
  chunks.forEach((c, i) => {
    const t = textOf(list[i])
    // ★ 缺译文时**保留原文位置**（用占位标记），
    //   而不是静默跳过 —— 静默跳过 = 用户以为全文都译了。
    parts.push(t || `（第 ${c.index} 段未译出）`)
  })
  return parts.join('\n\n')
}

/**
 * ★ 逐段对照表
 *
 * @param chunks     原文段落
 * @param translated 逐段译文
 */
export function buildComparison(
  chunks: Chunk[],
  translated: Translated[],
): { segments: Array<{ 序号: number; 原文: string; 译文: string; 字符数: number }>; 总段数: number } {
  if (!Array.isArray(chunks)) return { segments: [], 总段数: 0 }
  const list = Array.isArray(translated) ? translated : []
  const segments = chunks.map((c, i) => ({
    序号: c.index,
    原文: c.text,
    译文: textOf(list[i]),
    字符数: c.chars,
  }))
  return { segments, 总段数: segments.length }
}

/**
 * ★ 工具形态 —— 与平台的 ScriptTool 契约一致
 *
 * ★★★★ 必须返回**纯字符串**，不能返回 `{ text: ... }` ★★★★
 *
 *   ★★★ 真机实测踩到的坑：
 *     第一次我返回 `{ text: '...' }` → 产出文件里是
 *     `{"text":"本季度营收增长..."}` —— 一段 **JSON** 而不是译文。
 *     → 原因：manifest 里 `content: "{{steps.assemble.value}}"`
 *       是**整串就是一个占位符** → 模板引擎会 `stringify()` 整个值，
 *       对象就被序列化成了 JSON。
 *     → 而 `assemblePaperTool`（平台的同类工具）返回的是**纯字符串**
 *       → 所以同一份契约下，论文场景正常、翻译场景不正常。
 *
 *   ★ 判据：**看同类工具怎么返回**，不要自己发明形态。
 *   ★ 这次的教训也印证了「测试与产品必须用同一个实现」——
 *     单测只断言了 `assembleTranslation()` 这个纯函数，
 *     没断言「产出文件里是纯文本」→ 真机才暴露。
 */
export const assembleTranslationTool = async (
  args: Record<string, unknown>,
): Promise<unknown> => {
  const chunks = (args['chunks'] ?? []) as Chunk[]
  const translated = (args['translated'] ?? []) as Translated[]
  return assembleTranslation(chunks, translated)
}

/** ★ 工具形态 —— 对照表 */
export const buildComparisonTool = async (
  args: Record<string, unknown>,
): Promise<unknown> => {
  const chunks = (args['chunks'] ?? []) as Chunk[]
  const translated = (args['translated'] ?? []) as Translated[]
  return buildComparison(chunks, translated)
}
