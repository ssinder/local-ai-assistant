/**
 * ★★★★★ 论文润色的**宿主封装**（第二十八轮新增） ★★★★★
 *
 * 【为什么这个文件被废弃了 —— 一条真实的设计教训】
 *
 * ★★★ 最初的版本长这样：
 *   - `paper-tools.ts`          —— 纯函数（分块 / 统计 / 聚合 / 校验）
 *   - `paper-tool-adapters.ts`  —— 宿主封装（把纯函数包成 ScriptTool）
 *   - `tools.ts`                —— import 上面那个，注册进 BUILTIN_TOOLS
 *
 *   ★★★ 结果形成了**循环依赖**：
 *     `paper-tool-adapters.ts` → `tools.ts`（要用 readFileTool）
 *     `tools.ts` → `paper-tool-adapters.ts`（要注册 splitPaperTool）
 *
 *   → ESM 的循环依赖在**加载期**不一定炸，但它是定时炸弹：
 *     一旦将来有人在 adapters 里用到了 tools.ts 的**顶层常量**，
 *     就会拿到 `undefined`（TDZ）—— 而且测试全绿。
 *
 * ★★★ 修法（对齐既有约定）：
 *   合同工具（第二十一轮）的结构是：
 *     - `contract-tools.ts` —— 纯函数层
 *     - `splitContractTool` / `scanContractRulesTool` —— **宿主封装直接放在 tools.ts**
 *   → 宿主封装在 tools.ts 里，它当然能用同文件的 readFileTool，**零循环依赖**。
 *
 * ★★★ 教训（值得写进规约）：
 *   「宿主封装放独立文件」听起来更干净，但它只有在**不依赖 tools.ts** 时才成立。
 *   一旦它要复用 tools.ts 里的工具，就必然成环。
 *   → 正确判断依据是**依赖方向**，不是「看起来更整齐」。
 *
 * 【本文件现在的职责】
 *
 *   保留下来，只放**与宿主无关的纯逻辑**：
 *   - `describePaperStats()` —— 把统计结果变成人话（给前端显示）
 *   - `mergePolishResults()`  —— 合并多段润色结果（给聚合工具用）
 *
 *   宿主封装（splitPaperTool / assemblePaperTool）在 tools.ts 里。
 */

/**
 * ★ 把论文统计结果变成**人话** —— 给前端显示用
 *
 * ★★★ 为什么需要这个：
 *   `PaperStats` 里的 `longSentences: 12` 对用户来说没有意义。
 *   而「你的论文有 12 个句子偏长」才有意义。
 *   → 面向小白的产品，**数字必须被翻译成判断**。
 *
 * ★★★ 为什么放在这里而不是 tools.ts：
 *   它是纯函数（不碰 IO、不碰宿主），符合「纯函数层」的定位。
 */
export function describePaperStats(stats: {
  bodyParagraphs: number
  totalChars: number
  longSentences: number
  passiveSentences: number
  totalSentences: number
  overlongParagraphs: number
}): string[] {
  const notes: string[] = []

  if (stats.bodyParagraphs === 0) {
    return ['没有识别到正文段落']
  }

  if (stats.totalSentences > 0) {
    const longRatio = stats.longSentences / stats.totalSentences
    if (longRatio >= 0.3) {
      notes.push(
        `有 ${stats.longSentences} 个句子偏长（占 ${(longRatio * 100).toFixed(0)}%），` +
          `这些句子读起来会比较吃力，润色时会重点处理`,
      )
    }
  }

  if (stats.passiveSentences > 0) {
    const passiveRatio = stats.passiveSentences / Math.max(1, stats.totalSentences)
    if (passiveRatio >= 0.25) {
      notes.push(
        `有 ${stats.passiveSentences} 处「被」字句式（占 ${(passiveRatio * 100).toFixed(0)}%），` +
          `改成主动语态会更有力`,
      )
    }
  }

  if (stats.overlongParagraphs > 0) {
    notes.push(
      `有 ${stats.overlongParagraphs} 个段落超过 300 字，` +
        `学术写作里通常建议拆成几段`,
    )
  }

  if (notes.length === 0) {
    notes.push('整体结构比较规整，没有发现明显需要调整的地方')
  }

  return notes
}

/**
 * ★ 合并多段润色结果 —— 给聚合工具用
 *
 * ★★★ 为什么需要「合并」这一步，而不是直接用模型返回的映射：
 *   模型返回的是 `{ "3": "润色后的第三段", "7": "润色后的第七段" }` ——
 *   键是**段落序号**，而段落序号来自脚本的分块结果。
 *   模型可能：
 *     - 漏掉某个序号（那段就没被润色）
 *     - 给出不存在的序号（凭空多一段）
 *     - 把序号写成非数字
 *
 *   ★★ 所以合并必须**以脚本的分块结果为准**：
 *     遍历原文的段落，只接受**确实存在**的序号。
 *   → 这样「模型凭空多出来的段」自动被丢弃，「漏掉的段」自动保留原文。
 *
 * @param paragraphs 原始段落（脚本分块结果）
 * @param polished   模型返回的「序号 → 润色后正文」映射
 * @returns 合并后的映射（键仍是段落序号）
 */
export function mergePolishResults(
  paragraphs: Array<{ index: number; kind: string }>,
  polished: Record<string, unknown>,
): Record<number, string> {
  const validIndexes = new Set(
    paragraphs.filter((p) => p.kind === 'body').map((p) => p.index),
  )

  const out: Record<number, string> = {}
  for (const [k, v] of Object.entries(polished ?? {})) {
    const idx = Number(k)
    if (!Number.isFinite(idx)) continue
    // ★ 只接受确实存在的正文段落序号 —— 模型凭空给的序号被丢弃
    if (!validIndexes.has(idx)) continue
    if (typeof v !== 'string') continue
    const text = v.trim()
    if (!text) continue
    out[idx] = text
  }
  return out
}
