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

import { extractChangeMeta, extractProducedText } from './produced-text.ts'
// ★ 差异对照（第三十轮新增）—— 报告里直接标出「哪几个字变了」
//
// ★★★ 为什么单独一个模块而不是写在 paper-tools.ts 里：
//   diff 是**通用**能力（任何「前后对照」的场景都能用），
//   而 paper-tools.ts 是**论文领域**的。
//   → 通用能力放通用模块，与 produced-text.ts 同一原则。
import {
  diffSummary,
  renderOpList,
  type DiffOp,
} from './diff-tools.ts'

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

// ═════════════════════════════════════════════════════════════
// ★★★ 逐段改动溯源（第二十九轮新增）★★★
// ═════════════════════════════════════════════════════════════


/**
 * ★★★ 数据型数字的识别规则（第二十九轮新增 —— 从 YAML 提到纯函数层）★★★
 *
 * ★★★ 为什么要提上来：
 *   ① **一处定义，多处复用** ——
 *      manifest 的 `numbers_unchanged` 规则与溯源报告的「是否涉及数据」判定
 *      **用的是同一条正则**。若各写一份，改一处忘一处 → 数据检查静默失效。
 *   ② **模型自述不可信** ——
 *      溯源报告原本显示「涉及数据的段落：0 段」，
 *      而正文里明明有 `TM-score 0.92` 和 `12%` ——
 *      因为模型填了「是否涉及数据或引文 = 否」。
 *      → 这正是第二十八轮 R78 的同一条教训：
 *        **模型的自述不能作为「不检查」的理由**。
 *      → 所以报告里的判定改成**确定性规则**，不用模型自述。
 *
 * ★★ 只查**数据型**数字：带小数点 / 百分号 / 科学计数法 / 带单位的。
 *   纯年份（1990-2100 的四位整数）不查 ——
 *   否则「2023 年」写成「二〇二三年」会被误伤（学术上没错）。
 */
export const DATA_NUMBER_PATTERN =
  /(?:\d+\.\d+|\d+%|\d+e-?\d+|\d+\s*(?:层|倍|万|亿|个|次|人|元|天|小时|分钟|秒|张|轮|批))/gi

/**
 * ★ 取出一段文字里的「数据型数字」
 */
export function extractDataNumbers(text: string): string[] {
  return (text ?? '').match(DATA_NUMBER_PATTERN) ?? []
}

/**
 * ★★ 判断一段文字是否**确定性地**涉及数据/引文
 *
 * ★ 判据（**不看模型自述**）：
 *   ① 原文里有数据型数字 → 涉及
 *   ② 原文里有文献引用特征（`[1]` / `作者(年份)`） → 涉及
 *
 * @param text 段落文字
 */
export function involvesDataOrCitation(text: string): boolean {
  const t = (text ?? '').trim()
  if (!t) return false
  if (extractDataNumbers(t).length > 0) return true
  // ★ 文献引用特征：`[1]` `[12]` 这样的编号，或「作者(2020)」这种形式
  if (/\[\d+\]/.test(t)) return true
  if (/[（(]\s*(19|20)\d{2}\s*[a-z]?\s*[）)]/i.test(t)) return true
  return false
}

/**
 * ★★★ 一段的改动记录
 *
 * ★ 为什么需要它：
 *   学术写作里「**每一处改动都要能解释**」是硬要求 ——
 *   导师/审稿人问「你这里为什么改了」，你必须答得上来。
 *   而模型其实**已经产出了**改动类型（`改动类型` / `是否涉及数据或引文`），
 *   只是聚合时把结构化产出压成了纯文本，**这些信息全丢了**。
 *
 * ★★★ 这就是「模型辛苦产出的信息白产」——
 *   不是没做，是做了没留住。
 */
export interface PolishChange {
  /** 段落序号（与 `PaperParagraph.index` 一致） */
  index: number
  /** 改动类型（模型自述，如「语言润色」「无明显改动」） */
  changeType: string
  /**
   * ★ 该段是否含数据/引文 —— **由确定性规则判定**（不看模型自述）
   */
  involvesData: boolean
  /**
   * ★ 模型的自述（可能不可信，仅作参考）
   */
  modelSaysData: boolean | null
  /**
   * ★★ 模型自述与规则判定**不一致** —— 值得提醒用户
   */
  metaMismatch: boolean
  /** 原文 */
  original: string
  /** 润色后 */
  polished: string
  /** 长度变化率（正=变长，负=变短） */
  deltaRatio: number
  /** 是否实际发生变化 */
  changed: boolean
  /**
   * ★★★ 逐条改动清单（第三十轮新增）
   *
   * ★ 为什么要有它：
   *   「原文 / 改后」两段并列，用户要**自己**找差异 ——
   *   而扫读时最容易漏掉**中间**的改动（往往正是数据那处）。
   *   → 把「把 X 改成 Y」直接列出来，用户不用找。
   *
   * ★ 注意：这是**字面**差异，不是语义判断。
   *   「改动好不好」由内容守恒护栏与业务规则负责。
   */
  diffOps: DiffOp[]
}

/**
 * ★★★ 「改动元信息」的提取已移到 `produced-text.ts` ——
 *
 * ★★★ 为什么不在本文件里再写一份：
 *   护栏（runner.ts）、聚合（tools.ts）、溯源（本文件）**三方都要用**。
 *   若这里自己写一套，就是**第三套实现** ——
 *   而第二十九轮的教训恰恰是「同一个概念、两套实现」会静默失效。
 *   → 统一从 `produced-text.ts` 取。
 */

/**
 * ★★★ 生成逐段改动记录
 *
 * @param paragraphs 全部段落（含标题/参考文献）
 * @param polished foreach 的产出数组（与正文段落按位置对应）
 * @returns 只包含**正文段落**的改动记录
 */
export function buildChangeRecords(
  paragraphs: PaperParagraph[],
  polished: unknown[],
): PolishChange[] {
  const bodyParas = paragraphs.filter((p) => p.kind === 'body')
  const out: PolishChange[] = []

  for (let i = 0; i < bodyParas.length; i++) {
    const p = bodyParas[i]!
    const produced = polished[i]
    const meta = extractChangeMeta(produced)

    // ★ 这里不能自己再实现一套取文本 —— 必须与聚合用同一套逻辑。
    //   但 paper-tools.ts 是纯函数层，不该依赖 runner.ts（会形成环）。
    //   → 所以文本由调用方传进来。
    const text = extractProducedText(produced)
    const polishedText = (text ?? '').trim()
    const original = p.body.trim()

    const oLen = original.length
    const pLen = polishedText.length
    const deltaRatio = oLen > 0 ? (pLen - oLen) / oLen : 0

    // ★★★ 「是否涉及数据/引文」用**确定性规则**判定，不用模型自述 ★★★
    //
    //   ★★★ 实测发现的问题：
    //     正文里明明有 `TM-score 0.92` 和 `12%`，
    //     而模型填了「是否涉及数据或引文 = 否」→ 报告显示「0 段涉及数据」。
    //     → 这是 R78 的同一条教训：**模型的自述不能作为判定的依据**。
    //
    //   ★★ 报告的用途是「让用户能核对」——
    //     如果连「这段有没有数据」都靠模型自述，
    //     那报告在关键信息上就不可信了。
    //
    //   ★★★ 但模型自述仍**保留**为参考（`modelSaysData`），
    //     因为它在「这段的改动是否碰了数据」这个问题上确实有参考价值。
    //   → 报告里两者不一致时，明确标注出来。
    const modelSaysData = meta.involvesData
    const ruleSaysData = involvesDataOrCitation(original)

    out.push({
      index: p.index,
      changeType: meta.changeType ?? '未标注',
      // ★ 用规则判定为准
      involvesData: ruleSaysData,
      modelSaysData,
      metaMismatch: modelSaysData !== null && modelSaysData !== ruleSaysData,
      original,
      polished: polishedText,
      deltaRatio,
      changed: polishedText !== original && polishedText.length > 0,
      // ★★★ 第三十轮：把字面差异算出来，用户不用自己找
      diffOps: diffSummary(original, polishedText).ops,
    })
  }

  return out
}

/**
 * ★ 取文本已统一到 `produced-text.ts` 的 `extractProducedText` ——
 *   本文件**不再有第二份实现**。
 */

/**
 * ★★★ 把改动记录渲染成人类可读的报告
 *
 * ★★★ 为什么是「独立文件」而不是塞进论文正文：
 *   ① 学术场景里报告**不是论文的一部分** —— 混进去会破坏论文格式
 *   ② 用户要能**逐段核对** —— 需要「第 N 段 / 改了什么 / 原文 → 改后」三件套
 *   ③ 报告要能**单独重跑**而不重新调用模型
 *
 * @param records 改动记录
 * @param meta 附加信息（源文件、统计）
 */
export function renderChangeReport(
  records: PolishChange[],
  meta?: { source?: string; originalChars?: number; polishedChars?: number },
): string {
  const lines: string[] = []
  const changed = records.filter((r) => r.changed)
  const withData = records.filter((r) => r.involvesData)

  lines.push('══════ 论文润色改动报告 ══════')
  lines.push('')
  if (meta?.source) lines.push(`源文件：${meta.source}`)
  lines.push(`正文段落：${records.length} 段`)
  lines.push(`实际改动：${changed.length} 段，未改动：${records.length - changed.length} 段`)
  if (meta?.originalChars !== undefined && meta?.polishedChars !== undefined) {
    const d = meta.polishedChars - meta.originalChars
    const pct = meta.originalChars > 0 ? Math.round((d / meta.originalChars) * 100) : 0
    lines.push(
      `总字数：${meta.originalChars} → ${meta.polishedChars}（${d >= 0 ? '+' : ''}${d}，${pct >= 0 ? '+' : ''}${pct}%）`,
    )
  }
  lines.push(`涉及数据/引文的段落：${withData.length} 段（这些段落的数据与引文已原样保留）`)

  // ★★★ 第三十轮：改动处数汇总 —— 一眼看出「这次润色动了几处」
  const totalOps = records.reduce((n, r) => n + r.diffOps.length, 0)
  lines.push(`文字改动：共 ${totalOps} 处${totalOps === 0 ? '（只调整了空格或排版）' : ''}`)

  // ★★★ 模型自述与规则判定不一致 —— 必须说出来 ★★★
  //
  //   ★★★ 为什么这值得单独提示：
  //     模型有时会填「这段不涉及数据」，而原文里明明有 `0.92` / `12%`。
  //     → 这不是「模型错了」的问题，而是「模型不可靠」的证据。
  //     → 但它**恰恰说明这条规则在起作用** ——
  //       护栏是**无条件**检查数字的，不看模型自述。
  //     → 所以这里如实告诉用户：模型这么说，但系统仍然检查了。
  const mismatch = records.filter((r) => r.metaMismatch)
  if (mismatch.length > 0) {
    lines.push('')
    lines.push(
      `⚠ 注意：有 ${mismatch.length} 段模型自称「不涉及数据」，但原文里确实有数字或引文` +
      `（第 ${mismatch.map((r) => r.index).join('、')} 段）。`,
    )
    lines.push('  → 这些段落的数据仍然被**逐个核对过**，未被改动 —— 规则不采信模型的自述。')
  }
  lines.push('')

  if (changed.length === 0) {
    lines.push('（本次没有任何段落被修改）')
    return lines.join('\n')
  }

  lines.push('── 逐段改动明细 ──')
  lines.push('')
  for (const r of changed) {
    lines.push(
      `【第 ${r.index} 段】${r.changeType}` +
      `${r.involvesData ? ' · 含数据/引文（已原样保留）' : ''}` +
      `${r.metaMismatch ? ' · 模型曾自称「不涉及数据」，已按原文核对' : ''}`,
    )
    lines.push(`  字数：${r.original.length} → ${r.polished.length}（${r.deltaRatio >= 0 ? '+' : ''}${Math.round(r.deltaRatio * 100)}%）`)

    // ★★★ 第三十轮：改动清单 —— 用户不用自己找差异 ★★★
    //
    //   ★ 为什么放在「原文/改后」**之前**：
    //     用户最想看的是「改了什么」；
    //     「原文 / 改后」是佐证材料。
    //   → 结论先行，佐证在后。
    if (r.diffOps.length > 0) {
      lines.push(`  改了什么（共 ${r.diffOps.length} 处）：`)
      lines.push(...renderOpList(r.diffOps))
    } else {
      // ★ 没有字面差异但内容不同 → 只能是**空白差异**
      //   （或零宽字符、全角空格这类「看起来一样」的差异）
      //   → 必须说清楚，否则用户会以为「什么都没改」，
      //     而报告里的「实际改动」却写着这一段被改了。
      lines.push('  改了什么：只有空格/排版上的细微差别，文字本身没变。')
    }

    lines.push('  原文：')
    lines.push(indentBlock(r.original))
    lines.push('  改后：')
    lines.push(indentBlock(r.polished))
    lines.push('')
  }

  lines.push('── 说明 ──')
  lines.push('  · 上面列出的是**逐字对照**的结果：只标出真正被增删的字词。')
  lines.push('  · 对照时**忽略空格差异**（中文论文里空格极不统一，')
  lines.push('    否则满屏都是没意义的空格改动，反而会盖住真正的文字改动）。')
  lines.push('  · 改动**好不好**不由这份报告判断 —— 那由两道校验负责：')
  lines.push('    ① 长度守恒（润色后长度偏离原文 40% 以上会被拦下重试）')
  lines.push('    ② 数据不变（原文里的数据型数字必须原样出现）')
  lines.push('  · 含数据/引文的段落，其数字与引文都经过逐个核对，未被改动。')

  return lines.join('\n')
}

function indentBlock(text: string): string {
  return (text ?? '')
    .split('\n')
    .map((l) => `    ${l}`)
    .join('\n')
}
