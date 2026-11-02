/**
 * ★ schema → prompt 渲染器
 *
 * 【为什么需要这个模块】
 *
 * 实测发现（llama.cpp b12038，docs/benchmarks.md §7.9）：
 * `response_format: {type: "json_schema"}` 只把 schema 翻译成 GBNF 语法约束，
 * 而 `common/json-schema-to-grammar.cpp` 里 **"description" 出现 0 次**。
 * 也就是说：
 *
 *   - schema 里的字段名 → 会进 GBNF，作为 JSON key 约束输出结构  ✅
 *   - schema 里的 description → **永远不会进入模型上下文**       ❌
 *
 * 证据：带 2000+ token schema 的请求，llama-server 日志显示
 *      `prompt eval time = 425.55 ms / 13 tokens` —— 模型只看到 13 个 token，
 *      schema 的描述文字一个字都没进去。
 *
 * 后果：小模型完全看不懂字段语义，导致「学校」数组里混进「专业、学历」，
 *      「项目名称」漏抽，「职责描述」张冠李戴。JSON 层面完全合法，语义完全错位。
 *
 * 【本模块的职责】
 * 把 schema 里写的 description **渲染进 prompt**，让模型真正看见字段语义。
 * schema 仍是唯一事实来源 —— 写 schema 的开发者不需要在两个地方维护同一份语义。
 *
 * 【实测效果】
 * 2B 模型 / 简历抽取 / 12 个字段逐字段精确断言：
 *   仅 schema（description 失效）：9/12 字段全对
 *   注入 description 后          ：11/12 字段全对
 * 同时验证：GBNF 语法约束本身无害（加约束与不加约束结果一致），
 *           所以 schema 约束可以照常使用，只是不再依赖它传语义。
 */

import type { JSONSchema } from './types'

/** JSON 输出指令 —— 追加到 prompt 末尾，靠近生成位置 */
const JSON_ONLY_HINT =
  '只输出 JSON 对象，第一个字符是 {，最后一个字符是 }。不要解释文字、不要 Markdown 代码块。'

/** 类型 → 给模型看的中文类型名 */
function typeLabel(spec: Record<string, unknown>): string {
  const t = spec.type
  if (t === 'array') {
    const items = spec.items as Record<string, unknown> | undefined
    const inner = items?.type === 'string' ? '字符串' : (items?.type ? String(items.type) : '任意')
    return `${inner}数组`
  }
  if (t === 'string') return '字符串'
  if (t === 'number' || t === 'integer') return '数字'
  if (t === 'boolean') return '布尔值'
  return '任意'
}

/** 结构性约束摘要 —— 这些是 GBNF 真的会强制执行的部分，写出来让模型有数 */
function constraintNote(spec: Record<string, unknown>): string {
  const notes: string[] = []
  if (typeof spec.maxItems === 'number') notes.push(`最多 ${spec.maxItems} 项`)
  if (typeof spec.minItems === 'number') notes.push(`至少 ${spec.minItems} 项`)
  if (typeof spec.maxLength === 'number') notes.push(`最长 ${spec.maxLength} 字`)
  if (typeof spec.minLength === 'number') notes.push(`最短 ${spec.minLength} 字`)
  if (Array.isArray(spec.enum) && spec.enum.length > 0) {
    notes.push(`只能取：${spec.enum.map((v) => String(v)).join(' / ')}`)
  }
  // ★ 数组的 enum 定义在 items 里 —— 必须单独取，否则 GBNF 的硬约束
  //   模型看不到（实测：模型会输出「本科」以外的自由文本，被 GBNF 直接拒掉）
  const items = spec.items as Record<string, unknown> | undefined
  if (items && Array.isArray(items.enum) && items.enum.length > 0) {
    notes.push(`每项只能取：${items.enum.map((v) => String(v)).join(' / ')}`)
  }
  return notes.length > 0 ? `（${notes.join('，')}）` : ''
}

/**
 * 把 schema 的 properties 渲染成给模型看的字段说明表。
 *
 * 渲染结果形如：
 *   - 姓名（字符串）
 *   - 所在城市（字符串）：简历中明确写出的城市名，例如「上海市浦东新区」。…
 *   - 学校（字符串数组，最多 5 项）：就读的学校名称数组。…
 */
export function renderFieldNotes(schema: JSONSchema): string {
  const props = schema.properties ?? {}
  const required = new Set(schema.required ?? [])
  const lines: string[] = []

  for (const [name, rawSpec] of Object.entries(props)) {
    const spec = rawSpec as Record<string, unknown>
    const desc = typeof spec.description === 'string' ? spec.description.trim() : ''
    const label = typeLabel(spec)
    const constraint = constraintNote(spec)
    const reqMark = required.has(name) ? '' : '（可选）'

    let line = `- ${name}（${label}${constraint}）${reqMark}`
    if (desc) line += `：${desc}`
    lines.push(line)
  }

  return lines.join('\n')
}

/**
 * 生成结构化输出的完整 prompt 骨架。
 *
 * 设计原则（针对小模型优化，与实测一一对应）：
 *  1. 规则要少而明确 —— 实测变体 G（规则更多更复杂）反而让 0.8B/2B 退化
 *     （毕业时间被清空、教育时间段混入工作时间）
 *  2. 字段说明表放在规则之后 —— 靠近生成位置，模型更容易照着填
 *  3. 不重复原文 —— 重复会挤占 ctx，且让模型倾向「复制整段」而非「抽取字段」
 */
export function buildStructuredPrompt(params: {
  /** 任务角色描述 */
  task: string
  /** 原始输入 */
  input: string
  /** 约束解码 schema */
  schema: JSONSchema
  /** 额外规则（数量控制在 6 条以内） */
  rules?: string[]
}): string {
  const { task, input, schema, rules = [] } = params
  const parts: string[] = []

  parts.push(task)
  parts.push('')
  parts.push('原始内容：')
  parts.push('---')
  parts.push(input)
  parts.push('---')
  parts.push('')

  if (rules.length > 0) {
    parts.push('规则：')
    rules.forEach((r, i) => parts.push(`${i + 1}. ${r}`))
    parts.push('')
  }

  parts.push('字段说明（每个字段填什么）：')
  parts.push(renderFieldNotes(schema))
  parts.push('')
  parts.push(JSON_ONLY_HINT)

  return parts.join('\n')
}

/**
 * 把已有 prompt 与字段说明表合并。
 *
 * 用于「模板里已经写好 prompt，但又想补上 schema 说明」的场景 ——
 * 字段说明表追加在末尾，靠近生成位置。
 *
 * ★ 幂等：若原 prompt 已经带了 JSON 输出指令，不再重复追加。
 *   实测小模型对重复指令敏感（变体 G：规则越多越复杂，表现反而越差）。
 */
export function appendFieldNotes(prompt: string, schema: JSONSchema): string {
  const notes = renderFieldNotes(schema)
  if (!notes) return prompt

  const alreadyHasHint = prompt.includes('第一个字符是')
  const tail = alreadyHasHint ? '' : `\n\n${JSON_ONLY_HINT}`
  return `${prompt}\n\n字段说明（每个字段填什么）：\n${notes}${tail}`
}

/**
 * 判断 schema 是否存在「必须告诉模型」的语义信息。
 * 没有 description 的 schema 不需要注入（省 token）。
 */
export function hasSemanticNotes(schema: JSONSchema): boolean {
  return Object.values(schema.properties ?? {}).some(
    (spec) => typeof (spec as Record<string, unknown>).description === 'string' &&
      ((spec as Record<string, unknown>).description as string).trim().length > 0,
  )
}
