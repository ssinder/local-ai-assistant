/**
 * llama-server 客户端
 *
 * 所有实测得出的约束都固化在这里（依据 docs/benchmarks.md）：
 *
 *  1. 禁止 json_object —— 会静默把字段名改写成英文（name/age/language）
 *     → 强制使用 json_schema + strict:true
 *  2. 禁止依赖原生 tool_calls —— 小模型会把调用写进 content，tool_calls 返回 null
 *     → parseToolCall() 实现双通道解析
 *  3. max_tokens 必须留足 —— 混合思考模型会先花掉上千 token 思考
 *     → 默认 512 起
 *  4. 混合思考模型即使传 enable_thinking:false 也不生效
 *     → 自由文本场景必须用非思考型模型
 */

import type { JSONSchema } from './types'

export interface LLMClientOptions {
  baseUrl: string
  apiKey: string
  model?: string
  timeoutMs?: number
  /** 最大重试次数（守卫层用） */
  maxRetries?: number
}

export interface ChatOptions {
  system?: string
  user: string
  /** 约束解码 schema —— 结构化场景必填 */
  schema?: JSONSchema
  schemaName?: string
  temperature?: number
  maxTokens?: number
  /** 是否流式 */
  stream?: boolean
  /** 流式回调 */
  onToken?: (chunk: string) => void
}

export interface ChatResult {
  ok: boolean
  content: string
  /** 结构化输出（已 JSON.parse） */
  value?: unknown
  error?: string
  /** 思考内容长度 —— 非思考型模型应为 0 */
  reasoningLength: number
  finishReason?: string
  latencyMs: number
  usage?: { prompt?: number; completion?: number }
  /** 服务端上报的生成速度 */
  tokensPerSecond?: number
}

/** 统一处理代理：本地请求必须绕过系统代理 */
function makeOpener(): typeof fetch {
  // 在 Tauri/Rust 后端通常用 reqwest；浏览器端用 fetch。
  // 这里保留 fetch 以便前端调试，Rust 侧另有一份等价实现。
  return fetch
}

export class LLMClient {
  private opts: Required<Omit<LLMClientOptions, 'maxRetries'>> & { maxRetries: number }

  constructor(options: LLMClientOptions) {
    this.opts = {
      baseUrl: options.baseUrl.replace(/\/+$/, ''),
      apiKey: options.apiKey,
      model: options.model ?? 'local',
      timeoutMs: options.timeoutMs ?? 120_000,
      maxRetries: options.maxRetries ?? 2,
    }
  }

  private buildBody(opts: ChatOptions): Record<string, unknown> {
    const messages: { role: string; content: string }[] = []
    if (opts.system) messages.push({ role: 'system', content: opts.system })
    messages.push({ role: 'user', content: opts.user })

    const body: Record<string, unknown> = {
      model: this.opts.model,
      messages,
      temperature: opts.temperature ?? 0.2,
      // ★ 关键：混合思考模型会先花掉上千 token，默认必须给足
      max_tokens: opts.maxTokens ?? 512,
      stream: false,
    }

    if (opts.schema) {
      // ★ 关键：必须 json_schema + strict，禁止 json_object
      body.response_format = {
        type: 'json_schema',
        json_schema: {
          name: opts.schemaName ?? 'result',
          schema: opts.schema,
          strict: true,
        },
      }
    }
    return body
  }

  async chat(opts: ChatOptions): Promise<ChatResult> {
    const t0 = Date.now()
    const body = this.buildBody(opts)

    try {
      const ctrl = new AbortController()
      const timer = setTimeout(() => ctrl.abort(), this.opts.timeoutMs)
      const res = await makeOpener()(`${this.opts.baseUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.opts.apiKey}`,
        },
        body: JSON.stringify(body),
        signal: ctrl.signal,
      })
      clearTimeout(timer)

      if (!res.ok) {
        const text = await res.text().catch(() => '')
        return {
          ok: false,
          content: '',
          error: `HTTP ${res.status}: ${text.slice(0, 300)}`,
          reasoningLength: 0,
          latencyMs: Date.now() - t0,
        }
      }

      const data = await res.json()
      const choice = data.choices?.[0]
      const message = choice?.message ?? {}
      const content: string = message.content ?? ''
      const reasoningLength = (message.reasoning_content ?? '').length

      const result: ChatResult = {
        ok: true,
        content,
        reasoningLength,
        finishReason: choice?.finish_reason,
        latencyMs: Date.now() - t0,
        usage: data.usage
          ? { prompt: data.usage.prompt_tokens, completion: data.usage.completion_tokens }
          : undefined,
        tokensPerSecond: data.timings?.predicted_per_second,
      }

      // 结构化输出：解析并校验
      if (opts.schema) {
        try {
          result.value = JSON.parse(content)
        } catch (e) {
          result.ok = false
          result.error = `JSON 解析失败: ${(e as Error).message}; 原始输出: ${content.slice(0, 200)}`
        }
      }
      return result
    } catch (e) {
      return {
        ok: false,
        content: '',
        error: (e as Error).message,
        reasoningLength: 0,
        latencyMs: Date.now() - t0,
      }
    }
  }

  /**
   * 带重试的调用：失败后按 schema 约束重试，最多 maxRetries 次
   * 每次重试在 user 消息后追加上一次失败的原因，帮助模型纠正
   */
  async chatWithRetry(opts: ChatOptions): Promise<ChatResult> {
    let last: ChatResult | null = null
    let user = opts.user

    for (let attempt = 0; attempt <= this.opts.maxRetries; attempt++) {
      const r = await this.chat({ ...opts, user })
      if (r.ok) {
        r.usage = r.usage
        return r
      }
      last = r
      // 把失败原因回灌，让模型知道上次错在哪
      user = `${opts.user}\n\n【上一次输出有误，请修正】\n${r.error}\n请严格按要求的 JSON 结构重新输出。`
    }
    return last!
  }
}

/**
 * ★ 双通道 tool call 解析
 *
 * 实测：小模型经常把工具调用序列化进 content 而不是原生 tool_calls，
 * 导致只读 tool_calls 的解析器拿到 null 而静默失效。
 *
 * 处理顺序：
 *  1. 原生 tool_calls
 *  2. content 中被 <tools> 包裹的 JSON
 *  3. content 中的裸 JSON 对象（匹配已知工具名）
 */
export function parseToolCall(
  message: { tool_calls?: unknown; content?: string },
  knownToolNames: string[] = [],
): { name: string; arguments: Record<string, unknown> } | null {
  // 通道 1：原生 tool_calls
  const tc = message.tool_calls
  if (Array.isArray(tc) && tc.length > 0) {
    const first = tc[0] as { function?: { name?: string; arguments?: string | object } }
    const fn = first?.function
    if (fn?.name) {
      let args: Record<string, unknown> = {}
      if (typeof fn.arguments === 'string') {
        try { args = JSON.parse(fn.arguments) } catch { args = {} }
      } else if (fn.arguments && typeof fn.arguments === 'object') {
        args = fn.arguments as Record<string, unknown>
      }
      return { name: fn.name, arguments: args }
    }
  }

  // 通道 2 & 3：content 回退
  const content = (message.content ?? '').trim()
  if (!content) return null

  const candidates: string[] = []
  // 剥离 <tools>...</tools> 包裹
  const wrapped = content.match(/<tools>([\s\S]*?)<\/tools>/)
  if (wrapped) candidates.push(wrapped[1].trim())
  candidates.push(content)

  for (const cand of candidates) {
    try {
      const obj = JSON.parse(cand)
      if (obj && typeof obj === 'object' && typeof obj.name === 'string') {
        const args = (obj.arguments ?? obj.args ?? obj.parameters ?? {}) as Record<string, unknown>
        return { name: obj.name, arguments: args }
      }
    } catch {
      // 不是纯 JSON，尝试提取第一个 JSON 对象
      const m = cand.match(/\{[^{}]*"name"\s*:\s*"[^"]+"[\s\S]*?\}/)
      if (m) {
        try {
          const obj = JSON.parse(m[0])
          if (obj && typeof obj.name === 'string') {
            const args = (obj.arguments ?? obj.args ?? obj.parameters ?? {}) as Record<string, unknown>
            return { name: obj.name, arguments: args }
          }
        } catch { /* 继续下一个候选 */ }
      }
    }
  }

  // 通道 3 补充：内容里直接出现已知工具名 + JSON
  if (knownToolNames.length > 0) {
    for (const name of knownToolNames) {
      const idx = content.indexOf(name)
      if (idx >= 0) {
        const m = content.slice(idx).match(/\{[\s\S]*\}/)
        if (m) {
          try {
            const args = JSON.parse(m[0])
            return { name, arguments: args }
          } catch { /* 忽略 */ }
        }
      }
    }
  }

  return null
}
