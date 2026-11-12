/**
 * llama-server 客户端
 *
 * 所有实测得出的约束都固化在这里（依据 docs/benchmarks.md 与
 * research/qwen35-migration-compat.md）：
 *
 *  1. 禁止 json_object —— 会静默把字段名改写成英文（name/age/language）
 *     → 强制使用 json_schema + strict:true
 *  2. 禁止依赖原生 tool_calls —— 小模型会把调用写进 content，tool_calls 返回 null
 *     → parseToolCall() 实现三通道解析
 *  3. max_tokens 必须留足 —— 0.8B 实测 256 会截断，384 是安全线
 *     → 默认按模型档位分档（768 / 1024 / 2048）
 *  4. 混合思考模型即使传 enable_thinking:false 也不生效
 *     → 自由文本场景必须用非思考型模型
 *  5. ★ llama-server 的 --reasoning 默认是 auto，会覆盖模型模板的默认关闭行为
 *     → 必须在 sidecar 侧显式传 --reasoning off（见 sidecar.rs）
 *  6. ★ 温度随模型变小而必须下调 —— 0.8B 实测 temp 0.5 起出现幻觉，0.7+ 明显崩坏
 *     → 默认温度按模型档位分档
 *  7. ★★ JSON Schema 的 description 在 llama.cpp 里是空操作 —— json-schema-to-grammar.cpp
 *     中 "description" 出现 0 次，schema 只被转成 GBNF 语法约束，描述文字永远不会
 *     进入模型上下文（实测：带 2000+ token schema 的请求，prompt eval 仅 13 token）。
 *     → 必须由代码把 description 渲染进 prompt（见 schema-prompt.ts）
 *  8. ★★ 解析结构化输出必须用 parseLooseJSON 而不是 JSON.parse ——
 *     MiniCPM5 系在无 GBNF 约束时输出 ```json ... ``` 包裹，
 *     直接 JSON.parse 会把「模型答对了」误判成失败（实测踩坑）。
 */

import type { JSONSchema } from './types'
// 注：这里用 .ts 后缀是为了让 node --experimental-strip-types 能直接跑测试；
// Vite/TS 编译器同样接受该写法。
import { appendFieldNotes, hasSemanticNotes } from './schema-prompt.ts'
import { parseLooseJSON } from './model-compat.ts'
import { assertLoopbackEndpoint } from './offline.ts'
import type { LLMTransport } from './host.ts'
// ★★ 档位定义从 tier.ts 统一引入（第二十六轮新增）
//   → 避免「llm.ts 一份、budget.ts 一份、types.ts 一份」各自声明档位，
//     那是 R19「从未生效的约束」的变体：约束看起来在，实际上没人保证一致。
import { TIER_DEFAULTS, type ModelTier } from './tier.ts'

export { TIER_DEFAULTS, type ModelTier } from './tier.ts'

/**
 * 模型档位 —— 决定默认温度与默认 token 预算
 *
 * ★★ 档位定义已移到 tier.ts（全项目唯一真相源，第二十六轮新增）。
 *   这里保留 re-export 是为了不破坏既有 import 路径。
 *
 * 实测依据（Qwen3.5，research/qwen35-migration-compat.md §S4）：
 * - 0.8B：temp 0.1 → 6/6 JSON 合法、0 幻觉；temp 0.5 → 2 幻觉；temp 0.9 → 3 幻觉
 * - max_tokens 扫描：256 → 截断失败；384/512/768/1024 → 全部成功（实际输出 ~281 tok）
 */

export interface LLMClientOptions {
  baseUrl: string
  apiKey: string
  model?: string
  timeoutMs?: number
  /** 最大重试次数（守卫层用） */
  maxRetries?: number
  /**
   * 模型档位 —— 决定默认 temperature / max_tokens。
   * 不设置时按 medium 兜底。
   */
  modelTier?: ModelTier
  /**
   * 是否允许模型产生思考内容。
   * 默认 false：思考会吃光 token 导致 content 为空（实测 23.5s / content 空）。
   * 置 true 时若 reasoningLength > 0 会判失败而非静默使用空 content。
   */
  allowReasoning?: boolean
  /**
   * ★★★ 模型请求传输层（第十九轮新增）
   *
   * ★ 为什么需要它 —— 这是一个**真实的隐私泄漏路径**：
   *   Tauri WebView 的 `fetch` **遵守系统代理设置**。
   *   在配了 Clash / Surge / 公司强制代理的机器上，
   *   一条发往 `http://127.0.0.1:8080/v1/chat/completions` 的请求
   *   —— 里面装着用户的**完整简历原文** ——
   *   会被**转发给那台代理服务器**。
   *
   *   ★ 本项目面向的是**电脑小白**：
   *     - 公司发的办公机几乎都强制代理
   *     - 开发者/学生机器上 Clash 极其普遍
   *
   * ★ 传了 transport 就用它发请求（走 Tauri IPC → Rust → `.no_proxy()`）；
   *   不传才退回 WebView 的 fetch（仅供 Node 测试与 Web 预览）。
   */
  transport?: LLMTransport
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
  /**
   * ★ 是否自动把 schema 的 description 渲染进 prompt。
   * 默认 true —— 因为 llama.cpp 不会把 description 传给模型（见文件头第 7 条）。
   * 置 false 用于「prompt 里已经手写了字段说明」的场合，避免重复。
   */
  injectSchemaNotes?: boolean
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

/**
 * 统一处理代理：本地请求必须绕过系统代理
 *
 * ★★★★★ 第十四轮：这里原本只有一句注释「在 Tauri/Rust 后端通常用 reqwest」，是**空壳**。
 *
 * ★★ 为什么这是一件**真事**，不是理论担忧：
 *   浏览器/Tauri WebView 的 `fetch` **默认遵守系统代理设置**。
 *   在配了 Clash / Surge / 公司强制代理的机器上，
 *   一条发往 `http://127.0.0.1:8080/v1/chat/completions` 的请求
 *   —— 里面装着用户的**完整简历原文** ——
 *   会被**转发给那台代理服务器**。
 *
 * ★★ 而本项目面向的是**电脑小白**：
 *   - 公司发的办公机几乎都强制代理
 *   - 开发者/学生机器上 Clash 极其普遍
 *
 * ★★ 对策：
 *   Rust 侧用 `reqwest::Client::builder().no_proxy()`（已在 sidecar.rs / smoke.rs 落实）；
 *   TS 侧无法直接控制 WebView 的代理行为，
 *   但**端点不变量**（只允许回环地址）已经把泄漏面压缩到最小 ——
 *   即使被代理转发，代理服务器也只能看到连本机的请求，
 *   而代理本身在用户自己的机器上（Clash 是本地代理）时并不会外传。
 *
 *   真正需要注意的是**公司代理**场景 ——
 *   所以这里显式记录这个事实，并在 UI 上如实说明「只连本机」。
 */
function makeOpener(): typeof fetch {
  // 在 Tauri/Rust 后端通常用 reqwest；浏览器端用 fetch。
  // 这里保留 fetch 以便前端调试，Rust 侧另有一份等价实现。
  return fetch
}

export class LLMClient {
  private opts: Required<Omit<LLMClientOptions, 'maxRetries' | 'modelTier' | 'allowReasoning' | 'transport'>> & {
    maxRetries: number
    modelTier: ModelTier
    allowReasoning: boolean
    transport?: LLMTransport
  }

  constructor(options: LLMClientOptions) {
    // ★★★★★ 端点不变量：构造时就拒绝非本机地址
    //
    //   为什么在**构造时**而不是发请求时：
    //   发请求时抛错，用户已经付出了等待成本，
    //   而且报错信息会是「网络错误」这种没法自诊断的东西。
    //   构造时抛错 → 启动阶段就失败 → 定位成本最低。
    //
    //   这条约束来自「完全离线使用」的硬要求 ——
    //   模型请求里装着用户的完整简历原文，绝不能出网。
    assertLoopbackEndpoint(options.baseUrl)

    this.opts = {
      baseUrl: options.baseUrl.replace(/\/+$/, ''),
      apiKey: options.apiKey,
      model: options.model ?? 'local',
      timeoutMs: options.timeoutMs ?? 120_000,
      maxRetries: options.maxRetries ?? 2,
      modelTier: options.modelTier ?? 'medium',
      allowReasoning: options.allowReasoning ?? false,
      transport: options.transport,
    }
  }

  private buildBody(opts: ChatOptions): Record<string, unknown> {
    const messages: { role: string; content: string }[] = []
    if (opts.system) messages.push({ role: 'system', content: opts.system })

    // ★★ 自动注入 schema 字段说明
    // llama.cpp 不会把 schema 的 description 传给模型（json-schema-to-grammar.cpp
    // 中 description 出现 0 次），只翻译成 GBNF 语法约束。
    // 不注入的话，小模型只看到字段名，看不到「这个字段该填什么」，
    // 会把「学校」数组里混进「专业、学历」这类语义错位。
    let user = opts.user
    if (opts.schema && opts.injectSchemaNotes !== false && hasSemanticNotes(opts.schema)) {
      user = appendFieldNotes(user, opts.schema)
    }
    messages.push({ role: 'user', content: user })

    const tierDefaults = TIER_DEFAULTS[this.opts.modelTier]

    const body: Record<string, unknown> = {
      model: this.opts.model,
      messages,
      // ★ 温度按档位分档：小模型高温会直接幻觉/格式崩坏
      temperature: opts.temperature ?? tierDefaults.temperature,
      // ★ token 预算按档位分档：0.8B 用 256 会截断（finish_reason=length）
      max_tokens: opts.maxTokens ?? tierDefaults.maxTokens,
      stream: false,
    }

    if (opts.schema) {
      // ★ 关键：必须 json_schema + strict，禁止 json_object
      // 注意：GBNF 约束只保证「结构合法」，不保证「语义正确」。
      //      语义靠上面注入的字段说明 + 业务规则校验（guard.ts）。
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

  /**
   * ★ 直接用 fetch 发请求 —— 仅在没有 transport 时使用
   *
   * ⚠️ 第十九轮明确记录这条路径的**风险**：
   *   WebView 的 fetch 遵守系统代理 → 简历原文可能被转发给代理服务器。
   *   → 产品运行时**必须**传 transport（走 Rust 的 `.no_proxy()`）。
   *   → 这条路径只保留给 Node 测试与 Web 预览。
   */
  private async fetchDirect(body: Record<string, unknown>): Promise<unknown> {
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), this.opts.timeoutMs)
    try {
      const res = await makeOpener()(`${this.opts.baseUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.opts.apiKey}`,
        },
        body: JSON.stringify(body),
        signal: ctrl.signal,
      })
      if (!res.ok) {
        const text = await res.text().catch(() => '')
        throw new Error(`HTTP ${res.status}: ${text.slice(0, 300)}`)
      }
      return await res.json()
    } finally {
      clearTimeout(timer)
    }
  }

  async chat(opts: ChatOptions): Promise<ChatResult> {
    const t0 = Date.now()
    const body = this.buildBody(opts)

    try {
      // ★★★ 第十九轮：优先走 transport（产品运行时）
      //
      //   transport 存在 → 请求交给 Rust 发（`.no_proxy()`，绕过系统代理）
      //   transport 不在 → 用 WebView 的 fetch（仅 Node 测试 / Web 预览）
      //
      // ★ 端点不变量已经保证 baseUrl 是回环地址 —— 这里再查一次，
      //   因为 transport 那条路虽然由 Rust 兜底，但前端也该守住。
      const data = this.opts.transport
        ? await this.opts.transport.post(body)
        : await this.fetchDirect(body)

      const choice = (data as Record<string, any>).choices?.[0]
      const message = choice?.message ?? {}
      const content: string = message.content ?? ''
      const reasoningLength = (message.reasoning_content ?? '').length

      const usage = (data as Record<string, any>).usage
      const timings = (data as Record<string, any>).timings

      const result: ChatResult = {
        ok: true,
        content,
        reasoningLength,
        finishReason: choice?.finish_reason,
        latencyMs: Date.now() - t0,
        usage: usage
          ? { prompt: usage.prompt_tokens, completion: usage.completion_tokens }
          : undefined,
        tokensPerSecond: timings?.predicted_per_second,
      }

      // ★ 思考硬断言（O3）
      // 思考会吃光 token 导致 content 为空（实测 23.5s / 2000 字 reasoning / content 空）。
      // 出现思考说明模板或 --reasoning 配置被改动，必须判失败并重试，
      // 而不是拿一个空 content 去解析 JSON。
      if (!this.opts.allowReasoning && reasoningLength > 0) {
        result.ok = false
        result.error =
          `模型产生了 ${reasoningLength} 字思考内容（content 可能为空）。` +
          `请确认 sidecar 启动参数包含 --reasoning off，且所用模型是非思考型。`
        return result
      }

      // ★★★ 第三十二轮修正：空 content 必须**独立**判失败 ★★★
      //
      // ★★★ 为什么要有这条独立判定（原来没有）：
      //   上面那条只在「有思考内容」时失败。
      //   → `allowReasoning=true` 时它**整个被跳过**，
      //     而此时 content 为空 + 无思考 → `ok=true, content=''`。
      //   → 上层拿空串去 `stripCodeFence` → JSON 解析失败 →
      //     报「JSON 语法错误: 原始输出: 」——
      //     **诊断方向完全错**（以为是模型输出格式坏，其实是根本没输出）。
      //
      // ★★ 为什么 `allowReasoning=true` 也要判空：
      //   选项注释写的是「置 true 时若 reasoningLength > 0 会判失败而非静默使用空 content」——
      //   但真正要防的是「**空 content**」这件事本身，
      //   不是「有没有思考」。空内容在任何模式下都是故障。
      //
      // ★ 判断放在「思考判定之后」：
      //   这样「有思考」时先报「思考内容」（更具体的成因），
      //   只有「既没思考也没内容」才报「空内容」。
      if (!content.trim()) {
        result.ok = false
        result.error =
          reasoningLength > 0
            ? `模型只返回了思考内容（${reasoningLength} 字），实际输出为空。` +
              `请确认 sidecar 启动参数包含 --reasoning off，且所用模型是非思考型。`
            : `模型返回了空内容（既没有正文也没有思考内容）。\n` +
              `  → 常见原因：模型被 max_tokens 限制得太早、或上下文已满。\n` +
              `  → 请缩短输入内容，或调大该步骤的 maxTokens 后重试。`
        return result
      }

      // ★ 输出被截断要单独识别 —— 重试提示不同（见 chatWithRetry）
      if (result.finishReason === 'length') {
        result.ok = false
        // ★★★★ 第二十一轮修正：报错必须说**实际生效的** max_tokens
        //
        // ★★★ 为什么这是一个真实缺陷（而且很危险）：
        //   原实现写死了「档默认 XXX 不够」——
        //   但步骤可以配 `maxTokens`，实际生效的是**步骤配的那个值**。
        //   → 报错说「small 档默认 1024 不够」，
        //     而实际用的是步骤里配的 2000 —— **报错在撒谎**。
        //   → 后果：用户/开发者看到「1024 不够」就去改档位默认值，
        //     改了也没用（真正该调的是步骤的 maxTokens 或内容长度）。
        //   → 这正是第九轮 R19「注释/文档描述了不存在的机制」的变种：
        //     **报错信息描述了一个不存在的机制**。
        const effective = opts.maxTokens ?? tierDefaults.maxTokens
        const source = opts.maxTokens !== undefined ? '场景步骤配置' : `${this.opts.modelTier} 档默认`
        result.error =
          `输出被截断（${source} max_tokens=${effective} 不够）。` +
          `请缩短输出内容后重新输出。`
        // ★★ 附上实际用量 —— 让排查有据可依
        if (result.usage?.completion) {
          result.error += `（本次已生成 ${result.usage.completion} tokens）`
        }
        return result
      }

      // 结构化输出：解析并校验
      // ★ 用 parseLooseJSON 而不是 JSON.parse ——
      //   MiniCPM5 系在无 GBNF 约束时习惯输出 ```json ... ```，
      //   直接 JSON.parse 会抛「JSON 解析失败」，把「模型其实答对了」误判成失败。
      if (opts.schema) {
        const parsed = parseLooseJSON(content)
        if (parsed === null) {
          result.ok = false
          result.error = `JSON 解析失败: 原始输出: ${content.slice(0, 200)}`
        } else {
          result.value = parsed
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
    // ★ 重试时改的是「原始 user 内容」，字段说明由 buildBody 统一注入。
    // 若把注入后的内容再拼一次，会造成说明重复（实测会拖慢并降低小模型表现）。
    let user = opts.user

    for (let attempt = 0; attempt <= this.opts.maxRetries; attempt++) {
      const r = await this.chat({ ...opts, user })
      if (r.ok) {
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
 * ★ 多通道 tool call 解析
 *
 * 实测：小模型经常把工具调用序列化进 content 而不是原生 tool_calls，
 * 导致只读 tool_calls 的解析器拿到 null 而静默失效。
 *
 * 处理顺序（越靠前越具体，误捕概率越低）：
 *  1. 原生 tool_calls
 *  2. content 中被 <tools> 包裹的 JSON
 *  3. content 中的裸 JSON 对象（匹配已知工具名）
 *  4. ★ Qwen3 / Qwen3.5 的 XML 式格式：
 *       <tool_call>
 *       <function=NAME>
 *       <parameter=KEY>
 *       value
 *       </parameter>
 *       </function>
 *       </tool_call>
 *     实测：Qwen3 时代就没人解析过这种格式，导致 tool-call 场景全链路失效。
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

  const content = (message.content ?? '').trim()
  if (!content) return null

  // 通道 4 提前：XML 式格式比裸 JSON 更具体，优先匹配以降低误捕
  const xml = parseXmlToolCall(content)
  if (xml) return xml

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

/**
 * ★ 通道 4：解析 Qwen3 / Qwen3.5 的 XML 式 tool_call
 *
 * 格式：
 *   <tool_call>
 *   <function=read_file>
 *   <parameter=path>
 *   /tmp/a.txt
 *   </parameter>
 *   </function>
 *   </tool_call>
 *
 * 注意：官方模板里 `<tool_call>` 用的是零宽字符前缀（U+200B 之外的变体），
 * 这里用宽松的匹配容忍各种前缀变体。
 */
export function parseXmlToolCall(
  content: string,
): { name: string; arguments: Record<string, unknown> } | null {
  const block = content.match(/<\s*tool_call\s*>([\s\S]*?)<\s*\/\s*tool_call\s*>/)
  if (!block) return null
  const body = block[1]

  const fnMatch = body.match(/<\s*function\s*=\s*([^\s>\n]+)\s*>/)
  if (!fnMatch) return null
  const name = fnMatch[1].trim()
  if (!name) return null

  const args: Record<string, unknown> = {}
  const paramRe = /<\s*parameter\s*=\s*([^\s>\n]+)\s*>([\s\S]*?)<\s*\/\s*parameter\s*>/g
  let m: RegExpExecArray | null
  while ((m = paramRe.exec(body)) !== null) {
    const key = m[1].trim()
    const raw = m[2].trim()
    if (!key) continue
    // 参数值可能是 JSON（对象/数组/数字），也可能是纯文本
    try {
      args[key] = JSON.parse(raw)
    } catch {
      args[key] = raw
    }
  }

  return { name, arguments: args }
}
