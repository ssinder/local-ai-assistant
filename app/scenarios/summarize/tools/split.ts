/**
 * ★ 摘要场景自带的工具 —— 把长文切成**可摘要的块**
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【★ 为什么场景自带（而不是进平台工具表）】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★ 「按什么粒度切」是**摘要场景特有的语义** ——
 *   平台工具表里大半是领域专用，硬编码在引擎里
 *   → 每加一个场景特有能力都要改引擎源码。
 *   → 场景包自带工具后，**不用改引擎**（第四十二轮的机制）。
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【★ 与 translate 场景的切分有何不同】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★ 关键差异：**摘要要照顾「结构」** ——
 *   翻译按「空行」切（段落是翻译的语义单元），
 *   而摘要要**尽量让每块包含完整的一段论述** ——
 *   → 切在半句话中间，摘要出来就是残句。
 *   → 所以摘要的切分要**优先在段落边界切**，其次才在句子边界切。
 *
 * ★★ 这就是「同一件事、不同场景有不同语义」的典型 ——
 *   两个场景都要切块，但**判据不一样** → 所以是两个工具，不是一个通用工具。
 */

// ─────────────────────────────────────────────────────────────
// 类型
// ─────────────────────────────────────────────────────────────

/** 摘要场景切出的一块 */
export interface SummaryChunk {
  /** 序号（从 1 开始） */
  index: number
  /** 这一块的正文 */
  text: string
  /** 字符数 */
  chars: number
  /** ★ 原文里这一块的大致位置（0~1），用于产出里标注「出自第几部分」 */
  position: number
}

/** 切分结果 */
export interface SummarySplit {
  chunks: SummaryChunk[]
  /** 原文总字数 */
  totalChars: number
  /** ★ 原文的结构线索（标题行），帮模型理解「这是第几章」 */
  headings: string[]
}

// ─────────────────────────────────────────────────────────────
// 核心切分
// ─────────────────────────────────────────────────────────────

/**
 * ★ 把长文切成适合摘要的块
 *
 * @param text      原文
 * @param maxChars  单块最大字符数
 * @param minChars  单块的最小字符数（太短的并入上一块）
 */
export function splitForSummary(
  text: string,
  maxChars = 2000,
  minChars = 100,
): SummarySplit {
  const src = (text ?? '').replace(/\r\n/g, '\n').trim()
  if (!src) {
    return { chunks: [], totalChars: 0, headings: [] }
  }

  // ── 1. 抽出「标题行」作为结构线索 ────────────────────
  // ★★ 为什么值得做：
  //   摘要要合并多块 → 模型需要知道「这些块分别讲什么」
  //   → 标题是最强的结构信号。
  // ★ 判据：短行 + 不以句末标点结尾 + 前后有空行
  const lines = src.split('\n')
  const headings: string[] = []
  for (const raw of lines) {
    const t = raw.trim()
    if (t.length === 0 || t.length > 40) continue
    if (/[。！？.!?；;,，]$/.test(t)) continue
    // ★ Markdown 标题（# / ##）或独立成行的短句
    if (/^#{1,6}\s+/.test(t)) {
      headings.push(t.replace(/^#{1,6}\s+/, '').trim())
    }
  }

  // ── 2. 先按「空行」分成段落 ──────────────────────────
  const paragraphs = src
    .split(/\n\s*\n/)
    .map((p) => p.replace(/\s+/g, ' ').trim())
    .filter((p) => p.length > 0)

  // ── 3. 段落聚合成块（不超 maxChars）─────────────────
  const chunks: SummaryChunk[] = []
  let buf: string[] = []
  let bufLen = 0

  const flush = () => {
    if (buf.length === 0) return
    const t = buf.join('\n\n')
    chunks.push({
      index: chunks.length + 1,
      text: t,
      chars: t.length,
      position: 0, // 下面统一算
    })
    buf = []
    bufLen = 0
  }

  for (const para of paragraphs) {
    // ★ 太长的段落 → 先按句子切开（2B 一次处理不了太长的一块）
    const pieces =
      para.length > maxChars ? splitBySentence(para, maxChars) : [para]

    for (const piece of pieces) {
      if (bufLen + piece.length > maxChars && bufLen > 0) {
        flush()
      }
      // ★ 太短的块并入上一块（避免碎片块，摘要出来没意义）
      if (bufLen > 0 && bufLen < minChars && bufLen + piece.length <= maxChars) {
        buf.push(piece)
        bufLen += piece.length + 2
        continue
      }
      buf.push(piece)
      bufLen += piece.length + 2
    }
  }
  flush()

  // ── 4. 算每块的位置（0~1）───────────────────────────
  const total = chunks.reduce((a, c) => a + c.chars, 0)
  let acc = 0
  for (const c of chunks) {
    c.position = total > 0 ? Math.round((acc / total) * 100) / 100 : 0
    acc += c.chars
  }

  return { chunks, totalChars: src.length, headings: headings.slice(0, 40) }
}

/** ★ 按句末标点切（中文 + 英文） */
function splitBySentence(para: string, maxChars: number): string[] {
  const out: string[] = []
  let cur = ''
  // ★ 中文句末：。！？；  英文：.!?;
  for (const ch of para) {
    cur += ch
    if (/[。！？；.!?;]/.test(ch) && cur.length >= maxChars * 0.5) {
      out.push(cur.trim())
      cur = ''
    }
  }
  if (cur.trim().length > 0) out.push(cur.trim())
  return out.filter((s) => s.length > 0)
}

// ─────────────────────────────────────────────────────────────
// 工具形态
// ─────────────────────────────────────────────────────────────

/**
 * ★ 工具形态 —— 与平台的 ScriptTool 契约一致
 *
 * ★ 入参是**已经读好的文本**（引擎的 read_file 已经处理了格式与编码）→
 *   这里只做切分。
 *   → 与 translate 的 split 工具同构。
 */
export const splitForSummaryTool = async (
  args: Record<string, unknown>,
): Promise<unknown> => {
  const text = String(args['text'] ?? '')
  const maxChars = Number(args['maxChars'] ?? 2000)
  const minChars = Number(args['minChars'] ?? 100)
  return splitForSummary(text, maxChars, minChars)
}
