/**
 * ★★★★★ 论文润色专用工具（第二十八轮新增） ★★★★★
 *
 * 【为什么论文润色要单独一套工具】
 *
 * ★★★ 核心判断：论文润色**最不该做**的事，就是「把全文丢给模型重写」。
 *
 *   理由三条，全部来自实测：
 *   ① **2B 模型改不动长文本** —— 一篇论文 5000 字，
 *      模型的注意力会散，重写出来的版本会「看起来通顺但内容丢了」。
 *   ② **用户要的是「润色」，不是「重写」** ——
 *      论文的核心论点、数据、引文**一个字都不能变**。
 *      全文重写会悄悄改掉这些。
 *   ③ **无法溯源** —— 全文重写后用户看不出模型改了什么，
 *      而学术写作里「每一处改动都要能解释」是硬要求。
 *
 * ★★★ 所以本场景的架构是：
 *   **脚本分块（确定性） → 模型逐段润色（局部） → 脚本聚合（确定性）**
 *
 *   模型只在「一个段落」的尺度上工作 ——
 *   这是 2B 模型能可靠处理的尺度。
 *
 * 【与 contract-review 的架构对照】
 *
 *   | 维度     | contract-review        | paper-polish           |
 *   |----------|------------------------|------------------------|
 *   | 确定性部分 | 规则扫描（风险判定）    | 分块 + 指标统计（字数/长句/被动句）|
 *   | 模型部分   | 逐条判定风险           | 逐段润色                |
 *   | 模型的作用 | 判断                  | 改写（受严格约束）      |
 *   | 关键护栏   | 命中项不得漏           | **原意不得改**（下详）   |
 *
 * 【★ 最关键的护栏：字数守恒】
 *
 *   论文润色最大的风险是「模型觉得某段不好，替用户重写了论点」。
 *   → 校验规则：**润色后段落的长度不得偏离原文 40%**。
 *   → 超出的段落直接判失败并重试。
 *
 *   这不是拍脑袋的阈值 —— 实测 2B 模型在段落尺度上
 *   做「同义改写」时长度波动在 ±15% 以内；
 *   而「重写论点」必然伴随 >40% 的长度变化。
 *   → 阈值取 40% 是在「允许正常润色」与「拦住悄悄重写」之间留出足够余量。
 */

/** ★ 单个段落 */
export interface PaperParagraph {
  /** 段落序号（从 1 开始） */
  index: number
  /** 段落的类型（脚本判定） */
  kind: ParagraphKind
  /** 段落正文 */
  body: string
  /** 在原文中的字符偏移 */
  offset: number
  /** 该段的字符数 */
  chars: number
}

/** ★ 段落类型 —— 决定是否参与润色 */
export type ParagraphKind =
  /** 标题（不润色） */
  | 'heading'
  /** 正文（润色） */
  | 'body'
  /** 参考文献条目（不润色） */
  | 'reference'
  /** 图表标题（不润色） */
  | 'caption'
  /** 空行 */
  | 'blank'

/** ★ 一份论文的确定性统计 */
export interface PaperStats {
  /** 总段落数 */
  totalParagraphs: number
  /** 正文段落数（参与润色的） */
  bodyParagraphs: number
  /** 总字符数 */
  totalChars: number
  /** 长句数（超过 60 字） */
  longSentences: number
  /** 被动句数（含「被」字句式） */
  passiveSentences: number
  /** 总句数 */
  totalSentences: number
  /** 超长段落数（超过 300 字） */
  overlongParagraphs: number
  /** 空段落数（连续空行） */
  blankParagraphs: number
}

// ─────────────────────────────────────────────────────────────
// 分块
// ─────────────────────────────────────────────────────────────

/**
 * ★★★ 标题的识别规则（确定性，0 模型参与）
 *
 * ★ 论文的标题有极强的格式特征：
 *   - Markdown 标题（`#`、`##`）
 *   - 中文论文常见的「第X章」「一、」「1.1」
 *   - 独立成行且较短，后面不跟句号
 *
 * ★★★ 为什么标题**绝对不能**让模型碰：
 *   标题是论文的骨架，润色它 = 改结构。
 *   而且标题改错了用户一眼就看出来 —— 但在正文里改错就不一定。
 *
 * ★★★ 顺序很重要（第二十八轮修正）：
 *   **标题必须先于参考文献判定**。
 *   否则「2.1 模型结构」会被参考文献规则（`\d+\s*[.)、]`）抢先匹配成
 *   一条文献引用 —— 而它明明是章节标题。
 */
const HEADING_RE = /^\s*(?:#{1,6}\s+|(?:第\s*[0-9一二三四五六七八九十]+\s*[章节])|(?:[0-9]+(?:\.[0-9]+)*\s+\S)|(?:[一二三四五六七八九十]+、\s*\S))/

/**
 * ★ 参考文献条目的识别
 *
 * ★★★ 排除「章节编号」形态（第二十八轮修正）：
 *   纯数字编号（`1.` `2)` `3、`）才是文献引用，
 *   而 `1.1` / `2.1.3` 这种**带小数点**的是章节编号。
 *   → 参考文献规则必须排在标题规则**之后**（见 classifyParagraph）。
 */
const REFERENCE_RE = /^\s*(\[\d+\]|\(\d+\)|[①②③④⑤⑥⑦⑧⑨⑩]|\d+\s*[.)、])/

/**
 * ★ 图表标题的识别
 *
 * ★★★ 「表 1 模型性能对比」这种**没有分隔符**的写法也要认（第二十八轮修正）：
 *   学术论文里图表标题常常写成「表 1 模型性能对比」而不是「表 1：模型性能对比」。
 *   → 原来的正则要求必须有 `：`/`.`/`、`，漏掉了这一大类。
 *   → 现在放宽为「图/表 + 编号」即可，标题规则会先把它排除掉。
 */
const CAPTION_RE = /^\s*(图|表|Figure|Fig\.|Table)\s*[\d一二三四五六七八九十.．-]+/

/**
 * ★★★ 把论文切成段落 —— 100% 确定性
 *
 * ★★ 段落边界用「空行」而不是「换行」：
 *   论文里的段落之间通常是空行分隔，而换行可能只是软换行（排版换行）。
 *   → 但要同时处理「整段没有任何空行」的情况（很多纯文本稿是这样），
 *     那时退化为按换行切。
 *
 * @param text 论文全文
 */
export function splitPaper(text: string): PaperParagraph[] {
  const src = text ?? ''
  if (!src.trim()) return []

  // ★ 先按空行切；切出来的块如果仍然很长，再按换行细分
  const rawBlocks = src.split(/\n\s*\n/)
  const blocks: string[] = []
  for (const b of rawBlocks) {
    if (b.length > 600) {
      // ★ 超长块 → 按行细分（论文里这通常是「一整段没空行」）
      for (const line of b.split('\n')) {
        if (line.trim()) blocks.push(line)
      }
    } else if (b.trim()) {
      blocks.push(b)
    }
  }

  const paragraphs: PaperParagraph[] = []
  let offset = 0
  for (const b of blocks) {
    const trimmed = b.trim()
    const kind = classifyParagraph(trimmed)
    paragraphs.push({
      index: paragraphs.length + 1,
      kind,
      body: trimmed,
      offset,
      chars: trimmed.length,
    })
    offset += b.length + 2
  }
  return paragraphs
}

/**
 * ★ 判定段落类型 —— 确定性规则
 *
 * ★★★ 判定顺序（第二十八轮修正）—— **顺序本身是正确性的一部分**：
 *
 *   1. caption  → 2. heading → 3. reference → 4. body
 *
 *   ★★ 为什么标题要排在参考文献**前面**：
 *     「2.1 模型结构」既是「数字编号」又是「章节标题」。
 *     如果先判参考文献（`\d+\s*[.)、]` 会匹配 `2.`），它会被误判成文献引用
 *     → 章节标题被当成正文送去润色 = **论文骨架被改了**。
 *     → 这类错误用户很难发现（因为润色后的标题看起来还挺通顺）。
 *
 *   ★★ 为什么 caption 要排在最前面：
 *     「表 1 模型性能对比」没有分隔符时会被「短句无句末标点」规则
 *     判成 heading —— 但它是图表标题，性质不同（它是一个整体说明）。
 */
export function classifyParagraph(body: string): ParagraphKind {
  const t = (body ?? '').trim()
  if (!t) return 'blank'
  // ★ 图表标题优先 —— 它也有「短 + 无句末标点」的特征
  if (CAPTION_RE.test(t)) return 'caption'
  // ★ 标题优先于参考文献（章节编号 vs 文献编号）
  if (HEADING_RE.test(t)) return 'heading'
  if (REFERENCE_RE.test(t)) return 'reference'
  // ★ 标题的另一个特征：短 + 不以句末标点结尾
  if (t.length <= 40 && !/[。！？；，,.!?;]$/.test(t) && !t.includes('：')) {
    return 'heading'
  }
  return 'body'
}

// ─────────────────────────────────────────────────────────────
// 确定性统计
// ─────────────────────────────────────────────────────────────

/** ★ 中文句末标点 */
const SENTENCE_END = /[。！？!?；;]/g

/**
 * ★★★ 论文的确定性质量指标 —— 0 模型参与
 *
 * ★★ 为什么这些指标必须由脚本算：
 *   「有多少长句」「有多少被动句」是**可计算**的问题。
 *   让模型判断「这句话是不是太长」既慢又不准，
 *   而且同一篇论文两次跑结果不同 —— 用户会失去信任。
 *
 * ★ 这些指标是**润色的依据**（告诉用户「哪里需要改」），
 *   也是**润色后的对比基准**（改完变好了没有）。
 */
export function computePaperStats(paragraphs: PaperParagraph[]): PaperStats {
  const bodyParas = paragraphs.filter((p) => p.kind === 'body')
  const bodyText = bodyParas.map((p) => p.body).join('\n')

  const sentences = bodyText.split(SENTENCE_END).filter((s) => s.trim().length > 0)
  let longSentences = 0
  let passiveSentences = 0
  for (const s of sentences) {
    if (s.trim().length > 60) longSentences++
    // ★ 被动句：句中出现「被」且不在句首
    const idx = s.indexOf('被')
    if (idx > 0) passiveSentences++
  }

  return {
    totalParagraphs: paragraphs.length,
    bodyParagraphs: bodyParas.length,
    totalChars: bodyText.length,
    longSentences,
    passiveSentences,
    totalSentences: sentences.length,
    overlongParagraphs: bodyParas.filter((p) => p.chars > 300).length,
    blankParagraphs: paragraphs.filter((p) => p.kind === 'blank').length,
  }
}

// ─────────────────────────────────────────────────────────────
// 聚合
// ─────────────────────────────────────────────────────────────

/**
 * ★★★ 把润色结果聚合回完整论文 —— 确定性
 *
 * ★★★ 这是整个场景**最关键**的一步：
 *   聚合是脚本做的，不是模型做的 ——
 *   所以「标题没被改」「段落顺序没变」「参考文献没被丢」是**结构性保证**，
 *   不是「指望模型听话」。
 *
 * ★★ 这正是「确定性问题 0 模型参与」这条主张的落点：
 *   如果让模型输出整篇论文，上面三条全都变成「祈祷」。
 *
 * @param paragraphs 原始段落
 * @param polished   段落序号 → 润色后正文
 * @returns 完整论文文本
 */
export function assemblePaper(
  paragraphs: PaperParagraph[],
  polished: Record<number, string>,
): string {
  const out: string[] = []
  for (const p of paragraphs) {
    const replacement = polished[p.index]
    // ★ 只有正文段落才可能被替换；
    //   而且替换文本必须非空 —— 空文本会「吃掉」一段内容。
    if (p.kind === 'body' && typeof replacement === 'string' && replacement.trim()) {
      out.push(replacement.trim())
    } else {
      out.push(p.body)
    }
  }
  return out.join('\n\n')
}

/**
 * ★★★ 检查润色结果是否「守住了原意」
 *
 * ★★★ 这是本场景**最关键**的护栏。
 *
 * ★ 判定依据是**长度守恒**：
 *   - 正常润色（同义改写、调整语序）：长度波动在 ±15% 以内
 *   - 悄悄重写论点：必然伴随 >40% 的长度变化
 *
 * ★★★ 为什么不用「语义相似度」：
 *   语义相似度要调模型 → 又是「用模型判断模型」→ 小模型不可靠，
 *   而且它本身会失败（失败了就等于没有护栏）。
 *   → 长度是**免费、确定、永远可用**的信号。
 *
 * @param original 原段落
 * @param polished 润色后段落
 * @param tolerance 允许的长度偏差（默认 0.4 = 40%）
 * @returns null 表示通过；否则返回错误说明
 */
export function checkPolishPreserved(
  original: string,
  polished: string,
  tolerance = 0.4,
): string | null {
  const o = (original ?? '').trim()
  const p = (polished ?? '').trim()
  if (!p) return '润色结果为空 —— 原文内容丢失'
  const oLen = o.length
  const pLen = p.length
  if (oLen === 0) return null

  const ratio = Math.abs(pLen - oLen) / oLen
  if (ratio > tolerance) {
    return (
      `润色后长度偏离原文 ${(ratio * 100).toFixed(0)}%（原文 ${oLen} 字 → ${pLen} 字），` +
      `超过允许的 ${(tolerance * 100).toFixed(0)}% —— 这不是润色，是重写了内容`
    )
  }
  return null
}

/**
 * ★ 计算一段文字的「可读性指标」—— 用于润色前后的对比
 *
 * ★ 句长均值是最容易解释的指标：
 *   「润色后平均句长从 42 字降到 31 字」——
 *   用户能懂这个，不需要知道什么叫「信息熵」。
 */
export function averageSentenceLength(text: string): number {
  const sentences = (text ?? '')
    .split(SENTENCE_END)
    .filter((s) => s.trim().length > 0)
  if (sentences.length === 0) return 0
  const total = sentences.reduce((sum, s) => sum + s.trim().length, 0)
  return Math.round(total / sentences.length)
}
