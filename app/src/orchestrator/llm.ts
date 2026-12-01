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
  /**
   * ★★★ 是否流式（第四十轮接线）
   *
   * 默认 **true** —— 流式不影响结果，只影响「用户等多久才看到第一个字」。
   * ★ 只有两种情况该关掉：
   *   ① 宿主没有实现流式（Node 测试/e2e）—— 此时自动回退，不需显式关
   *   ② 调试时想看完整响应体
   */
  stream?: boolean
  /**
   * ★★★ 流式回调 —— 每收到一块增量文本就调一次（第四十轮接线）
   *
   * ## 这是「普通设备流畅」的关键一环
   *
   * 论文场景逐段处理（30 段 = 30 次调用），单段最坏 ~14.5s。
   * ★ 没有这个回调，用户盯着静止的界面 14 秒 → 以为卡死 → 去点关闭。
   * ★ 有了它，首 token 在 0.3–1.5s 内到达，用户立刻看到「模型在写」。
   */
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
  /**
   * ★★★★ 失败类别（第四十轮新增）—— **结构化信号，不是文案**
   *
   * ## 为什么必须结构化
   *
   * 上层（runner.ts）需要区分两种**用户处置方式完全不同**的失败：
   *   - `transport` → 模型服务本身出错（连不上 / 超时 / HTTP 5xx）
   *     → 用户该做的是「检查引擎是否启动」「等一会儿再试」
   *   - `output` → 模型**有响应**，但内容不合格（截断 / 空 / JSON 坏 / 校验不过）
   *     → 用户该做的是「缩短输入」「换更大的模型」
   *
   * ★★ 如果靠**匹配错误文案**来区分，就会踩本项目反复踩的坑：
   *   文案随 llama.cpp / reqwest 版本变化 → 判定悄悄失效，
   *   而失效的表现是「错误码归类错了」，**没有任何测试会变红**。
   *   → 所以这里由**知道真相的那一层**（llm.ts）打标，
   *     上层只读标，不猜。
   */
  errorKind?: ChatErrorKind
  /** 思考内容长度 —— 非思考型模型应为 0 */
  reasoningLength: number
  finishReason?: string
  latencyMs: number
  usage?: { prompt?: number; completion?: number }
  /** 服务端上报的生成速度 */
  tokensPerSecond?: number
}

/**
 * ★ 失败类别
 *
 * - `transport`：请求本身失败（连不上、超时、HTTP 错误、解析不了响应）
 * - `output`：模型有响应，但产出不可用（截断、空内容、JSON 不合法）
 */
export type ChatErrorKind = 'transport' | 'output'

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
      // ★★★★ 第四十轮修正：超时口径**统一到 transport**
      //
      //   改前有三处不一致：
      //     llm.ts 自己的 opts.timeoutMs  → 120s（且**没人设置它**）
      //     transport.timeoutMs          → 120s（且**没人消费它**）
      //     Rust 侧 reqwest timeout      → 180s
      //
      //   → `transport.timeoutMs` 是个「声明了但没人用」的字段，
      //     而真正生效的 Rust 侧是 180s。
      //   → 前端按 120s 判超时、Rust 还在等 —— 用户看到超时，
      //     但引擎那边其实还在跑。
      //
      //   现在：**transport 的超时是唯一真相源**；
      //   没有 transport 时（Node 测试 / Web 预览）才用 120s 兜底。
      timeoutMs:
        options.timeoutMs ??
        options.transport?.timeoutMs ??
        120_000,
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
      //
      // ★★★★ 第四十轮：**优先走流式**，失败自动回退到非流式。
      const wantStream = opts.stream !== false && !!opts.onToken
      const transport = this.opts.transport

      let data: unknown
      if (wantStream && transport?.postStream) {
        try {
          data = await transport.postStream(body, opts.onToken!)
        } catch (e) {
          // ★★★ 流式失败**不致命** —— 回退到非流式重发一次。
          //   理由：流式多一层 SSE 解析，出错面更大；
          //         绝不能因为流式坏了就让功能整个不可用。
          // ★ 注意：这会造成一次重复推理（浪费 token），
          //   但「浪费一次」远好过「拿不到结果」。
          const fallbackErr = e as Error
          // ★ 只有「流式专属」的错误才回退；
          //   认证失败、引擎未运行这类错误重发也没用，直接失败。
          if (!isRetryableStreamError(fallbackErr)) {
            throw fallbackErr
          }
          data = await (transport
            ? transport.post(body)
            : this.fetchDirect(body))
        }
      } else {
        data = transport
          ? await transport.post(body)
          : await this.fetchDirect(body)
      }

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
        // ★ 思考内容 = **配置问题**（模型/启动参数），不是「内容不合格」
        result.errorKind = 'output'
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
        // ★ 空内容 = 模型**没产出可用东西** → output 类
        result.errorKind = 'output'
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
        // ★ 截断 = 模型**有响应但没说完** → output 类
        result.errorKind = 'output'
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
        const effective = opts.maxTokens ?? TIER_DEFAULTS[this.opts.modelTier].maxTokens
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
          // ★ JSON 不合法 = **有响应但格式不对** → output 类
          result.errorKind = 'output'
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
        // ★ 请求本身失败（连不上 / 超时 / HTTP 错误 / 响应解析不了）
        //   → transport 类。这是「模型服务出错」与「内容不合格」的分界线。
        errorKind: 'transport',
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
 * ★★ 判断「流式失败」是否值得回退到非流式重试
 *
 * ## 为什么要分类
 *
 * 流式路径比非流式多两层风险：
 *   ① SSE 分帧解析（`\n\n` 边界、`data:` 前缀、`[DONE]` 哨兵）
 *   ② 长连接中途断开
 *
 * ★ 但**不是所有失败都值得重试** ——
 *   「引擎未运行」「401 鉴权失败」这类错误重发一次的结果完全一样，
 *   只是白白多等 180 秒（超时上限）。
 *
 * ## 分类依据
 *
 * | 错误 | 回退？ | 理由 |
 * |---|---|---|
 * | 网络中断 / 连接重置 / 流式解析失败 | ✅ | 非流式可能成功 |
 * | 引擎未运行 | ❌ | 重发同样跑不起来 |
 * | 401 鉴权失败 | ❌ | key 不对，重发没用 |
 * | 模型未加载 | ❌ | 同上 |
 *
 * ★ 判定原则：**「重发有可能成功」才回退**。
 *   拿不准就**不回退** —— 回退的成本是浪费一次推理 + 一次等待。
 */
function isRetryableStreamError(err: Error): boolean {
  const msg = (err?.message ?? '').toLowerCase()
  // 明确不可重试的错误
  const fatal = [
    '引擎未运行',
    '401',
    '鉴权',
    'api key',
    '未启动',
    '不是本机地址',
  ]
  if (fatal.some((k) => msg.includes(k))) {
    return false
  }
  // 其余（网络类、解析类）都值得试一次非流式
  return true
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
