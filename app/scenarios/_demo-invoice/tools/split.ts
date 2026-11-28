/**
 * ★ 演示：场景自带的工具（第四十二轮平台化验证）
 *
 * ★ 场景作者把自己的领域逻辑放在场景包里，
 *   **不用改引擎源码**。
 */

/** 从一段文本里按行拆成条目 */
export function splitLines(text: string): string[] {
  return String(text ?? '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0)
}

/** 工具形态：与平台的 ScriptTool 契约一致 */
export const splitLinesTool = async (args: Record<string, unknown>): Promise<unknown> => {
  const text = String(args['text'] ?? '')
  return { lines: splitLines(text), count: splitLines(text).length }
}
