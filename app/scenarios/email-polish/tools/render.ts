/**
 * ★ 邮件润色场景的渲染工具 —— 排版成最终文件
 *
 * ★★ 为什么由程序排版：
 *   ① 引擎模板**不支持循环/条件** → 列表（改动说明）只能程序拼
 *   ② 模型自己拼会漏条目、编号乱
 *   → 与「程序保证结构、模型负责内容」一致。
 */

/**
 * ★ 排版成 Markdown
 *
 * @param subject 用户填的主题（可空）
 * @param email   装回结构后的完整邮件
 * @param changes 改动说明（模型给的）
 */
export function renderEmailMarkdown(
  subject: string,
  email: string,
  changes: string[],
): string {
  const lines: string[] = []
  const sub = String(subject ?? '').trim()

  if (sub) {
    lines.push(`主题：${sub}`)
    lines.push('')
  }

  lines.push('---')
  lines.push('')
  lines.push(String(email ?? '').trim())
  lines.push('')

  const list = (changes ?? []).map((c) => String(c ?? '').trim()).filter(Boolean)
  if (list.length > 0) {
    lines.push('---')
    lines.push('')
    lines.push('**改了什么**')
    lines.push('')
    for (const c of list) lines.push(`- ${c}`)
    lines.push('')
  }

  return lines.join('\n')
}

/** ★ 渲染工具 */
export const renderEmailTool = async (
  args: Record<string, unknown>,
): Promise<unknown> => {
  const subject = String(args['subject'] ?? '')
  const email = String(args['email'] ?? '')
  const rawChanges = args['changes']
  const changes = Array.isArray(rawChanges) ? rawChanges : []
  return renderEmailMarkdown(subject, email, changes)
}
