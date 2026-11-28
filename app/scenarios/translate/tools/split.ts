/**
 * ★ 翻译场景自带的工具 —— 把长文切成**可翻译的段落**
 *
 * ★ 为什么要场景自带（而不是进平台工具表）：
 *   「按什么粒度切」是**翻译场景特有的语义** ——
 *   平台工具表里 7/9 个是领域专用，硬编码在引擎里
 *   → 每加一个场景特有能力都要改引擎源码。
 *   → 场景包自带工具后，**不用改引擎**。
 *
 * ★ 切分规则（翻译场景特有）：
 *   ① 按**空行**切（段落边界）—— 段落是翻译的语义单元
 *   ② 过短的段落（<20 字）并入上一段 —— 独立翻译一句标题没有意义，
 *      而且会让「产出短于原文」的比例失真
 *   ③ 超长段落（>1200 字）按**句子**再切 —— 2B 模型一次处理不了太长的一段
 */

/** 切分结果的一段 */
export interface TranslateChunk {
  index: number
  text: string
  /** 原始字符数（界面要显示「第几段 / 共多少字」） */
  chars: number
}

/**
 * ★ 把长文切成段落
 *
 * @param text      原文
 * @param maxChars  单段最大字符数（超出按句子再切）
 * @param minChars  段落的最小字符数（过短的并入上一段）
 */
export function splitForTranslate(
  text: string,
  maxChars = 1200,
  minChars = 20,
): TranslateChunk[] {
  const paragraphs = String(text ?? '')
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter((p) => p.length > 0)

  // ① 过长段落按句子再切
  const expanded: string[] = []
  for (const p of paragraphs) {
    if (p.length <= maxChars) {
      expanded.push(p)
      continue
    }
    // ★ 中英文标点都算句末
    const sentences = p.split(/(?<=[。！？；.!?;])\s*/).filter((s) => s.trim().length > 0)
    let buf = ''
    for (const s of sentences) {
      if (buf.length + s.length > maxChars && buf.length > 0) {
        expanded.push(buf.trim())
        buf = s
      } else {
        buf += s
      }
      // ★★ 单句本身就超长（没有句号的长串）→ 按字符硬切
      //   否则会出现「一段 601 字」—— 超了 maxChars 还没切开。
      while (buf.length > maxChars) {
        expanded.push(buf.slice(0, maxChars))
        buf = buf.slice(maxChars)
      }
    }
    if (buf.trim().length > 0) expanded.push(buf.trim())
  }

  // ② 过短段落并入上一段
  //
  // ★★★ 关键：只合并**碎片**，不合并**正常段落** ★★★
  //
  //   第一版写成「只要 < minChars 就并入上一段」——
  //   → 结果三个正常但简短的段落（「第一段。」「第二段。」「第三段。」）
  //     被合成了一段 → **段落结构没了**。
  //
  //   → 而「保留段落结构」恰恰是翻译场景的**核心承诺**。
  //
  //   ★ 正确判据：**碎片** = 「短到单独翻译没有意义」的片段，
  //     通常是标题、图注、列表项；
  //     而「第一段。」这种**成句的短段落**是合法的翻译单元。
  //   → 判据用「**是不是成句**」：以句末标点结尾 = 成句 = 独立成段。
  const merged: string[] = []
  for (const p of expanded) {
    const prev = merged[merged.length - 1]
    // ★ 碎片判据：短 **且** 不是成句（不以句末标点结尾）
    const isFragment = p.length < minChars && !/[。！？!?…\.]$/.test(p)
    if (prev !== undefined && isFragment) {
      merged[merged.length - 1] = `${prev}\n${p}`
    } else {
      merged.push(p)
    }
  }

  return merged.map((t, i) => ({ index: i + 1, text: t, chars: t.length }))
}

/** ★ 工具形态 —— 与平台的 ScriptTool 契约一致 */
export const splitForTranslateTool = async (
  args: Record<string, unknown>,
): Promise<unknown> => {
  const text = String(args['text'] ?? '')
  const chunks = splitForTranslate(
    text,
    typeof args['maxChars'] === 'number' ? args['maxChars'] : undefined,
    typeof args['minChars'] === 'number' ? args['minChars'] : undefined,
  )
  return {
    chunks,
    count: chunks.length,
    totalChars: chunks.reduce((n, c) => n + c.chars, 0),
  }
}
