/**
 * 失败画像 —— 把「失败」分类，决定该重试还是该放弃
 *
 * 【为什么需要这个模块（第二十二轮新增）】
 *
 * ★★★ 当前编排层的重试逻辑是**一刀切**的：
 *   runner.ts 的 `runLLM` 里，任何失败都走同一条路：
 *   「回灌错误原因 → 再问一次」，最多 2 次。
 *
 * ★★ 而不同失败**重试的价值完全不同**：
 *
 *   ┌ 失败类型              │ 重试有用吗 │ 原因
 *   ├───────────────────────┼────────────┼─────────────────────────
 *   │ 输出被截断             │ ✅ 有用     │ 提高 token 上限就可能过
 *   │ 内容没通过校验         │ ✅ 有用     │ 回灌错误让模型改
 *   │ JSON 解析失败          │ ✅ 有用     │ 模型格式跑偏，重来一次常能纠正
 *   │ 思考内容溢出           │ ❌ 无用     │ 是**配置**问题（模型/参数），
 *   │                       │            │ 重试 100 次也是同样的结果
 *   │ HTTP 500 / 连接失败    │ ✅ 有用     │ 瞬时故障，退避后重试
 *   │ 引擎没起来（连接拒绝）  │ ❌ 无用     │ 重试只是让用户多等
 *   └───────────────────────┴────────────┴─────────────────────────
 *
 * ★★★ 这正是 Temporal 的核心做法：
 *   「Activities 按**失败画像**分组，各自独立的 Retry Policy，
 *     而不是一条共享策略 —— **配置错误应该 fail fast 而不是烧掉重试次数**。」
 *
 * ★★ 为什么这条对本项目特别重要：
 *   本地模型推理一次要几秒到几十秒（2B 模型在轻薄本上更慢）。
 *   「明知不会成功还重试 2 次」= **让用户白等 1~2 分钟**，
 *   而最后还是同一个错误。
 *   → 对电脑小白来说，这是「软件很卡」的最主要来源。
 *
 * 【判定方式的设计原则】
 *
 * ★ 优先用**结构化信号**（`finishReason`），其次才用错误文本匹配。
 *   → 因为文本匹配脆：llama.cpp 换版本就可能改文案。
 *   → 结构化信号稳定：`finish_reason === 'length'` 就是长度截断。
 *
 * ★ 文本匹配只作为**兜底**，且匹配的模式来自实测错误文案，
 *   全部小写比较，避免大小写漏判。
 */

/** 失败画像 */
export type FailureProfile =
  /** ★ 输出被截断（finish_reason === 'length'）—— 值得重试，但要提高 token 上限 */
  | 'truncated'
  /** ★ 内容没通过校验（schema / 业务规则 / 合理性）—— 值得重试，回灌错误 */
  | 'validation'
  /** ★ 瞬时故障（HTTP 5xx / 连接重置）—— 值得重试，但需要退避 */
  | 'transient'
  /** ★ 配置错误（模型参数错 / 引擎没起来 / 服务端 4xx）—— 重试无用，应立即失败 */
  | 'config'
  /** ★ 未知错误 —— 按瞬时处理（保守：多试一次总比直接放弃好） */
  | 'unknown'

/**
 * 判定结果
 */
export interface FailureClassification {
  profile: FailureProfile
  /** ★ 该不该重试 */
  retryable: boolean
  /** ★ 退避毫秒数（0 = 立即重试） */
  backoffMs: number
  /** ★ 人话解释 —— 会进事件流给用户看 */
  reason: string
}

/**
 * ★★ 指数退避基数
 *
 * ★ 依据（Agent Spend Guardrails 的实测建议）：
 *   「Retry cap（最多 3 次）+ 指数退避（200ms → 400ms → 800ms）」
 *
 * ★ 为什么从 200ms 起步而不是 1s：
 *   本地模型单次推理要几秒到几十秒，
 *   退避 200/400/800ms 对**总耗时**的影响可以忽略，
 *   但对「服务端刚重启」「模型刚加载完」这类瞬时故障足够。
 *   → 退避的主要价值是**别在引擎还没起来时连打三枪**。
 */
const BACKOFF_BASE_MS = 200

/** ★ 退避上限 —— 不超过 2s（相对单次推理耗时可忽略） */
const BACKOFF_MAX_MS = 2000

/**
 * ★★★★ 超时判定 —— **唯一真相源**（第四十轮新增）
 *
 * ★ 为什么必须抽出来：
 *   「这次失败是不是超时」这个判断，在项目里**至少有两处**要用：
 *     ① `classifyFailure` —— 决定要不要退避重试
 *     ② `runner.ts` 的最终错误码 —— 超时要给 `TIMEOUT` 而不是 `LLM_ERROR`
 *   两处各写一份正则 → 迟早漂移
 *   （漂移的后果：一个超时被标成「模型调用出错」，
 *     而「模型调用出错」的建议是「检查模型服务」——
 *     但超时真正的成因是「机器太慢 / 输入太长」，建议完全不同。）
 *
 * ★ 判定依据（全部小写匹配，覆盖中英文与 Rust 侧的文案）：
 *   - `timeout` / `timed out` —— reqwest 与浏览器 fetch 的标准措辞
 *   - `aborted` —— AbortController 主动中止（前端超时也会走这条路）
 *   - `超时` —— Rust 侧的中文提示
 */
export function isTimeoutError(err: string | undefined | null): boolean {
  const lower = (err ?? '').toLowerCase()
  if (lower.includes('timeout') || lower.includes('timed out')) return true
  if (lower.includes('aborted')) return true
  if (lower.includes('超时')) return true
  return false
}

/**
 * ★★★ 失败画像分类器
 *
 * @param opts.err 错误文案
 * @param opts.finishReason 服务端上报的 finish_reason（结构化，优先用）
 * @param opts.attempt 当前是第几次尝试（0 = 第一次）
 */
export function classifyFailure(opts: {
  err?: string
  finishReason?: string
  attempt?: number
}): FailureClassification {
  const { err = '', finishReason, attempt = 0 } = opts

  // ① ★★★ 结构化信号优先：截断
  //
  //   `finish_reason === 'length'` 是唯一可靠、无歧义的截断信号。
  //   → 走这条分支时**不看错误文案**。
  if (finishReason === 'length') {
    return {
      profile: 'truncated',
      retryable: true,
      backoffMs: 0,
      reason: '输出被截断',
    }
  }

  // ② 瞬时故障 —— HTTP 5xx / 连接问题
  //
  //   注意顺序：**先判 config 再判 transient**，
  //   因为「HTTP 400」和「HTTP 500」的错误文案里都可能有 "HTTP"。
  const lower = err.toLowerCase()

  // ★ 配置错误 —— 重试无用
  //
  //   `HTTP 4xx`：请求本身有问题（参数、schema、路径不对），
  //   再发一次还是同样的 4xx。
  if (/http 4\d\d/.test(lower)) {
    return {
      profile: 'config',
      retryable: false,
      backoffMs: 0,
      reason: '请求参数被服务端拒绝（4xx），重试不会有不同结果',
    }
  }

  // ★ 引擎没起来 —— 最常见的「配置错误」形态
  //
  //   本地部署的典型失败：llama-server 没启动 / 端口不对 / 还在加载模型。
  //   用户看到的是「连接失败」「ECONNREFUSED」「fetch failed」。
  //   → 重试 2 次 = 让用户多等 1~2 分钟，然后还是同样的错。
  if (
    lower.includes('econnrefused') ||
    lower.includes('fetch failed') ||
    lower.includes('connection refused') ||
    lower.includes('connect econnrefused') ||
    lower.includes('failed to fetch') ||
    lower.includes('network error') ||
    lower.includes('load failed')
  ) {
    return {
      profile: 'config',
      retryable: false,
      backoffMs: 0,
      reason: '连不上本地模型服务（引擎未启动或端口不对），重试无用',
    }
  }

  // ★ 思考内容溢出 —— 已在 llm.ts 判失败，属配置问题
  //
  //   「模型产生了 N 字思考内容」→ 是 sidecar 启动参数 / 模型类型的问题，
  //   重试只会再产生一次思考内容。
  if (err.includes('思考内容')) {
    return {
      profile: 'config',
      retryable: false,
      backoffMs: 0,
      reason: '模型产生了思考内容（sidecar 参数或模型类型不对），重试无用',
    }
  }

  // ★ HTTP 5xx —— 服务端瞬时故障，值得退避重试
  if (/http 5\d\d/.test(lower)) {
    return {
      profile: 'transient',
      retryable: true,
      backoffMs: backoffFor(attempt),
      reason: '服务端临时故障',
    }
  }

  // ★ 超时 —— 瞬时（模型加载中 / 机器慢），值得退避重试
  //   ★★ 复用 `isTimeoutError` —— 与 runner 的错误码判定同源（见该函数注释）
  if (isTimeoutError(err)) {
    return {
      profile: 'transient',
      retryable: true,
      backoffMs: backoffFor(attempt),
      reason: '请求超时',
    }
  }

  // ★ JSON 解析失败 —— 模型格式跑偏，重试常能纠正
  //
  //   ★ 为什么这类归为 validation 而不是 transient：
  //     它的处理方式与「内容没通过校验」相同 —— 回灌错误让模型改。
  if (err.includes('JSON 解析失败')) {
    return {
      profile: 'validation',
      retryable: true,
      backoffMs: 0,
      reason: '模型输出的不是合法 JSON',
    }
  }

  // ★ 内容没通过校验 —— guardStructured / sanity 的失败
  //
  //   这些错误文案来自 guard.ts 与 sanity.ts，
  //   但**不靠文案匹配** —— runner 里校验失败走的是另一条代码路径
  //   （guarded.ok === false），根本不会进这个函数。
  //   → 这里的文案匹配只是兜底。
  if (
    err.includes('校验未通过') ||
    err.includes('不符合') ||
    err.includes('缺少必填') ||
    err.includes('不在允许') ||
    err.includes('合理性')
  ) {
    return {
      profile: 'validation',
      retryable: true,
      backoffMs: 0,
      reason: '内容没通过校验',
    }
  }

  // ③ 兜底：未知错误 → 当作瞬时处理
  //
  //   ★ 为什么保守地重试而不是直接失败：
  //     未知错误里有一部分是瞬时的。
  //     多试一次的代价（几秒）小于「本来能成功却直接放弃」的代价。
  return {
    profile: 'unknown',
    retryable: true,
    backoffMs: backoffFor(attempt),
    reason: '未识别的错误',
  }
}

/**
 * ★ 指数退避计算：200ms → 400ms → 800ms → 1600ms（上限 2s）
 */
export function backoffFor(attempt: number): number {
  const v = BACKOFF_BASE_MS * Math.pow(2, Math.max(0, attempt))
  return Math.min(BACKOFF_MAX_MS, v)
}

/**
 * ★★★ 睡眠 —— 退避用
 *
 * ★ 为什么要抽出来：测试里要能**替换**它，
 *   否则「退避 200ms」会让每个测试多花几百毫秒。
 *   → 通过参数注入，测试时传 noop。
 */
export type Sleeper = (ms: number) => Promise<void>

export const realSleep: Sleeper = (ms) =>
  new Promise((resolve) => setTimeout(resolve, ms))
