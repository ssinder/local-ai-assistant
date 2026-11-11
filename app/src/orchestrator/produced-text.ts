/**
 * ★★★★★ 「步骤产出里哪个是文本」—— 唯一答案（第二十九轮新增）★★★★★
 *
 * 【★ 为什么要有这个文件】
 *
 * ★★★ 第二十九轮真机实测抓出了两个**真实缺陷**，
 *   而它们的**根因是同一个**：
 *
 *   「这个产出对应的文本是什么」这个问题，在代码里有**两个不同的答案**：
 *     - 护栏 `checkItemPreserved()`：只认字符串 → 遇到结构化产出直接 return null
 *     - 聚合 `assemblePaperTool()`：只认字符串 → 遇到结构化产出直接 continue
 *
 *   → 护栏**一次都没真正拦过东西**；
 *   → 聚合把**所有**润色结果丢掉，产出全是原文，流程却报成功。
 *
 * ★★★ 而这个「答案」还有第三个人需要知道：
 *   **溯源报告**（第二十九轮新增）也要从结构化产出里取文本。
 *   → 如果它自己再写一份，就成了第三套实现。
 *
 * ★★★ 所以：**一处定义，多方复用**。
 *
 * 【★ 为什么放在独立文件里，而不是留在 runner.ts】
 *
 *   `runner.ts` 是**编排层**（依赖 LLM、文件系统、事件流）；
 *   `paper-tools.ts` 是**纯函数层**（0 IO，可脱离文件系统测试）。
 *
 *   若 `paper-tools.ts` 从 `runner.ts` 取这个函数 →
 *   纯函数层被拖进整个编排层，破坏分层，
 *   而且会形成 `runner.ts ↔ tools.ts ↔ paper-tools.ts ↔ runner.ts` 的**循环依赖**。
 *
 *   → 抽到这个**零依赖**的模块里，两边都能干净地引用它。
 */

/**
 * ★★★ 常见的中文/英文文本字段名
 *
 * ★★ 顺序**有讲究** —— 越具体的排前面：
 *   「润色后正文」比「正文」具体；
 *   「text」比「content」更常用。
 *
 * ★★★ 为什么不能「取第一个字符串」：
 *   字段顺序不该决定语义。
 *   例：`{改动类型: '措辞', 润色后正文: '真正的正文'}`
 *   —— 取第一个会拿到 `'措辞'`，那是**改动类型**不是正文。
 */
export const COMMON_TEXT_FIELDS: readonly string[] = [
  '润色后正文',
  '改写后正文',
  '正文',
  '内容',
  '文本',
  '结果',
  '改写结果',
  '润色结果',
  'text',
  'content',
  'body',
  'output',
  'result',
]

/**
 * ★★★ 从「步骤产出」里提取正文文本
 *
 * 提取顺序：
 *   ① 显式指定的字段名（调用方最清楚自己要什么）
 *   ② 常见文本字段名
 *   ③ 对象里**唯一**的字符串值
 *   ④ 本身就是字符串
 *
 * @param produced 步骤产出（字符串 / 结构化对象 / 其他）
 * @param producedTextField 场景指定的文本字段名（可选）
 * @returns 提取到的文本；提取不到返回 `null`
 *
 * ★★★ 返回 `null`（而不是空字符串）是有意的：
 *   「没有文本」和「有一段空文本」是**不同的状态** ——
 *   前者说明产出格式不对，后者说明模型返回了空内容。
 *   两者需要不同的错误提示。
 */
export function extractProducedText(
  produced: unknown,
  producedTextField?: string,
): string | null {
  // ④ 本身就是字符串
  if (typeof produced === 'string') return produced
  if (!produced || typeof produced !== 'object' || Array.isArray(produced)) return null

  const obj = produced as Record<string, unknown>

  // ① 显式指定
  if (producedTextField) {
    const v = obj[producedTextField]
    if (typeof v === 'string') return v
  }

  // ② 常见文本字段名
  for (const key of COMMON_TEXT_FIELDS) {
    const v = obj[key]
    if (typeof v === 'string' && v.trim().length > 0) return v
  }

  // ③ 唯一的字符串值
  const stringValues = Object.values(obj).filter(
    (v): v is string => typeof v === 'string' && v.trim().length > 0,
  )
  if (stringValues.length === 1) return stringValues[0]!

  return null
}

/**
 * ★★★ 提取「改动元信息」—— 改动类型 / 是否涉及数据
 *
 * ★★ 为什么与 `extractProducedText` 分开：
 *   文本只有一个，但元信息可能有多个（改动类型、是否涉及数据、是否保留术语…）。
 *   → 合成一个函数会让返回类型变成「一堆可选字段的联合体」，反而更难用。
 *
 * @param produced 步骤产出
 * @returns 取不到的字段为 `null`（**不编造** —— 没标注就说没标注）
 */
export function extractChangeMeta(produced: unknown): {
  changeType: string | null
  involvesData: boolean | null
} {
  if (!produced || typeof produced !== 'object' || Array.isArray(produced)) {
    return { changeType: null, involvesData: null }
  }
  const obj = produced as Record<string, unknown>

  // ★ 改动类型：按候选字段名依次找
  let changeType: string | null = null
  for (const key of ['改动类型', 'changeType', '修改类型', '调整类型']) {
    const v = obj[key]
    if (typeof v === 'string' && v.trim()) {
      changeType = v.trim()
      break
    }
  }

  // ★ 是否涉及数据：值可能是「是/否」也可能是 true/false
  let involvesData: boolean | null = null
  for (const key of ['是否涉及数据或引文', 'involvesData', '涉及数据']) {
    const v = obj[key]
    if (typeof v === 'boolean') {
      involvesData = v
      break
    }
    if (typeof v === 'string') {
      const t = v.trim()
      if (t === '是' || t === 'yes' || t === 'true') {
        involvesData = true
        break
      }
      if (t === '否' || t === 'no' || t === 'false') {
        involvesData = false
        break
      }
    }
  }

  return { changeType, involvesData }
}
