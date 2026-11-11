/**
 * 运行预算护栏 —— 给每一次运行套上「硬上限」
 *
 * 【为什么需要这个模块（第二十二轮新增）】
 *
 * 第一性原理：本产品面向电脑小白，且**完全离线**。
 * 离线意味着没有 API 账单作为天然刹车 —— 一次失控的运行不会「花钱」，
 * 但会**把用户的机器卡死几十分钟**，最后还交付一个半成品。
 *
 * ★★ 而当前编排层**没有任何全局上限**：
 *   - `runner.ts` 只有 `maxRetries`（单步重试次数）与
 *     `TRUNCATION_RETRY_MAX_TOKENS`（单步输出上限）——
 *     这两个都是**单步局部**的，管不住「很多步 × 每步都重试」。
 *   - 死循环只有 `guard > 1000` 一道兜底，
 *     而 1000 步在 2B 模型上意味着几十分钟 —— 用户早就放弃了。
 *
 * 【从顶级项目学到的三件事（本轮调研的直接来源）】
 *
 * ① **硬上限必须存在，且必须在每个入口显式设置**
 *    - LangGraph: `recursion_limit`（默认 25~1000，版本间还打架）
 *    - OpenAI Agents SDK: `max_turns`（默认 10）
 *    - CrewAI: `max_iter`（默认 20~25）
 *    - ★★ 调研结论（agentnative）：「这些默认值没有哪个知道你的任务是什么。
 *      在每个入口显式设置上限，把继承来的默认值当作生产环境的 bug。」
 *    → 本模块的默认值**不是**「继承来的默认值」，而是按本项目实测标定的值，
 *      并且**每个场景都可以在 manifest 里覆盖**。
 *
 * ② **撞上限要「带标签优雅退出」，不是崩溃**
 *    - Agent Native 的 stop-condition 模式：「无论哪个先耗尽，
 *      都触发一个**带标签的退出**，而不是抛异常」
 *    - ★★ 为什么这条对本项目特别重要：
 *      我们的用户在等一个结果。流程崩了 → 白等；
 *      但「因为超出预算而停止，已完成的部分仍然可用」→
 *      用户至少拿到东西，而且**知道自己为什么停**。
 *    → 本模块的错误码一律是**可读的分类**（BUDGET_TOKEN / BUDGET_STEPS /
 *      BUDGET_TOOL_CALLS / BUDGET_REPEAT_CALL），不是笼统的 "failed"。
 *
 * ③ **重复调用检测比硬上限更早发现问题**
 *    - CrewAI: 同一个工具 + 同样的参数 + 同样的结果**连续 5 次** → 停
 *    - Agent Native 的失败模式 03：「Agent 在上限内交替调用两个工具，
 *      或者用同样的参数重试同一个失败的调用 40 次 —— 在预算内，什么都没产出。
 *      **签名重复检测两次迭代就能抓到，硬上限要四十次。**」
 *    ★★ 这条与本项目高度相关：本项目的脚本步骤是**确定性的**，
 *      同一个工具 + 同样的参数 → **同样的结果** → 再调一次纯属浪费。
 *      而分支路径如果配错，可能反复走同一条路。
 *
 * 【与已有机制的关系 —— 不要重复造轮子】
 *
 *   已有：maxRetries（单步重试）、TRUNCATION_RETRY_MAX_TOKENS（单步输出上限）
 *   本模块：**跨步骤的总量**上限。
 *   → 单步上限管「一次调用别太离谱」，总量上限管「整个流程别失控」。
 *     两者是乘法关系，缺一不可。
 */

/**
 * ★★ 模型档位 —— 与 llm.ts 的 ModelTier 对齐
 *
 * ★ 档位定义从 tier.ts 统一引入（第二十六轮新增）——
 *   避免「llm.ts 一份、budget.ts 一份」各自声明档位。
 */
import { TIER_ORDER, type ModelTier } from './tier.ts'

export { TIER_ORDER, type ModelTier } from './tier.ts'

/**
 * ★★★ 按档位的预算预设（第二十六轮新增）
 *
 * ★★★ 第一性原理：为什么预算必须分档
 *
 *   预算衡量的是「一次运行能烧多少 token」。
 *   而 token 消耗的**决定因素**是模型档位 ——
 *   同一个场景、同样的输入：
 *     - 0.8B（tiny）：输出短、表达简略 → 每次调用 800~1500 tokens
 *     - 2B（small）：输出中等             → 每次调用 2000~3000 tokens
 *     - 9B（large）：输出详尽、思考更长   → 每次调用可能是 2B 的 5 倍
 *
 *   ★★ 原来的单一值 120000 是**按 2B 标定**的：
 *     - 对 9B 太松  → 一次失控的运行能烧掉 12 万 token，
 *       在 8GB 机器上就是几分钟的卡死，用户直接关掉软件。
 *     - 对 0.8B 太紧 → 而 0.8B 本身每步输出就短，
 *       合同精查路径几乎必然在输出截断处失败（maxTokens=768），
 *       预算就算够也跑不完 —— 撞的是**另一个**上限。
 *
 *   → 一套预设在所有档位上都「够用但不失控」。
 *
 * ★★ 各档位总预算的标定依据：
 *   合同精查路径实测（2B）：4 次 LLM 调用 ≈ 8k~12k tokens。
 *   → small 档给 120000 ≈ 10 次完整流程的量级，留足重试余量。
 *   → tiny 档输出更短但**重试更频繁**（小模型更容易触发校验失败），
 *     给 60k：既够跑完精查路径（~6k），又留了 10 倍余量。
 *   → medium/large 档单次调用贵，给 240000/360000：
 *     既能覆盖 9B 的 5 倍单次消耗，也能在失控时及时止损。
 *
 * ★★ maxSteps 也分档的理由：
 *   小模型更容易「校验失败 → 重试 → 再校验」，
 *   同一个逻辑步骤会消耗更多次尝试 →
 *   tiny 档反而需要**更小**的步骤上限（14），
 *   否则「反复重试」会伪装成「正常运行」。
 */
export const TIER_BUDGET_PRESETS: Record<ModelTier, Required<BudgetOptions>> = {
  // 0.8B：输出短、易触发校验失败 → 预算收紧，步骤上限更小
  tiny: {
    totalTokenBudget: 60_000,
    maxSteps: 14,
    maxToolCalls: 40,
    maxRepeatCalls: 3,
    perToolCallCap: 10,
  },
  // 2B：本项目的基准档，120000 是原始默认值
  small: {
    totalTokenBudget: 120_000,
    maxSteps: 20,
    maxToolCalls: 40,
    maxRepeatCalls: 3,
    perToolCallCap: 10,
  },
  // 4B
  medium: {
    totalTokenBudget: 240_000,
    maxSteps: 20,
    maxToolCalls: 40,
    maxRepeatCalls: 3,
    perToolCallCap: 10,
  },
  // 9B：单次调用最贵 → 需要更大的总预算，但要靠 maxSteps 防止失控
  large: {
    totalTokenBudget: 360_000,
    maxSteps: 24,
    maxToolCalls: 40,
    maxRepeatCalls: 3,
    perToolCallCap: 10,
  },
}

/**
 * ★★★ 解析本次运行实际生效的预算
 *
 * ★★★ 优先级链（从高到低）：
 *
 *   1. 调用方显式传入      （`options.budget`）
 *   2. 场景 manifest 声明  （`scenario.budget`）
 *   3. ★ 模型档位预设      （`TIER_BUDGET_PRESETS[tier]`）
 *   4. 引擎默认            （`DEFAULT_BUDGET`）
 *
 * ★★★ 为什么档位预设排在 manifest **之后**：
 *   场景作者比引擎更了解这个场景要烧多少 token。
 *   引擎只应该在「场景没说」时给出与设备匹配的兜底。
 *   —— 这与 preflight / sanity 的优先级规则一致。
 *
 * ★★★ 为什么档位预设排在引擎默认**之前**：
 *   引擎默认是**按 small（2B）标定**的，
 *   在 9B 机器上它太松（失控），在 0.8B 机器上它太紧（跑不完）。
 *   → 档位预设是「按设备调整」，引擎默认是「按基准档标定」。
 *   两者不是一回事。
 *
 * @param options 调用方传入的预算（可空）
 * @param scenarioBudget 场景 manifest 里的 budget 段（可空）
 * @param tier 当前模型档位（缺省 small —— 与 LLMClient 的缺省一致）
 */
export function resolveBudget(
  options?: BudgetOptions | null,
  scenarioBudget?: BudgetOptions | null,
  tier: ModelTier = 'small',
): Required<BudgetOptions> {
  const preset = TIER_BUDGET_PRESETS[tier] ?? TIER_BUDGET_PRESETS.small
  // ★★★ 合并顺序至关重要（第二十六轮写测试时抓到的真实缺陷）：
  //
  //   ★ 错误写法：{ ...preset, ...DEFAULT_BUDGET, ... }
  //     → DEFAULT_BUDGET 在**后面**，会把 preset 的每个字段都覆盖掉
  //     → 档位分档完全没生效（tiny 档拿到的仍是 120000）
  //     → 这正是「定义了但没接线」的形态：代码看起来做了分档，实际没有。
  //
  //   ★ 正确写法：DEFAULT_BUDGET 在**最底层**，preset 覆盖它。
  //   → 层次是「引擎兜底 → 档位调整 → 场景声明 → 调用方显式」
  return {
    ...DEFAULT_BUDGET,
    ...preset,
    ...(scenarioBudget ?? {}),
    ...(options ?? {}),
  }
}

/**
 * 预算配置
 *
 * ★ 默认值的标定依据（来自本项目实测，见 docs/benchmarks.md）：
 *
 *   - maxSteps: 20
 *     当前两个场景包分别是 4 步（resume-rewrite）和 9 步（contract-review），
 *     且 branch 会跳过一段 → 实际执行 6~7 步。
 *     20 留了 2~3 倍余量，同时把「branch 配错导致的死循环」从
 *     1000 步（几十分钟）压到 20 步（几十秒）。
 *
 *   - totalTokenBudget: 120000
 *     ★★ 第二十六轮修正：这个值只对 **small（2B）** 档成立。
 *     其余档位见 `TIER_BUDGET_PRESETS`。
 *     合同精查路径单次实测约 8k~12k tokens（4 次 LLM 调用 × ~2.5k）。
 *     120k ≈ 10 次完整流程的量级 —— 足够跑完带重试的正常流程，
 *     又能在「上下文膨胀 / 工具调用扇出」失控时及时止损。
 *
 *   - maxToolCalls: 40
 *     脚本步骤是确定性的，正常流程一个场景用不到 10 次。
 *
 *   - maxRepeatCalls: 3
 *     CrewAI 用 5，本项目取更紧的 3 ——
 *     因为本项目的脚本步骤是纯函数，同一个工具 + 同样的参数
 *     第三次还在调，就一定是配错了（分支路径写重复 / 参数模板写错）。
 *
 *   - perToolCallCap: 10
 *     单个工具在一次运行里最多调 10 次。
 */
export interface BudgetOptions {
  /**
   * ★★★ 单次运行的 token 总预算（输入 + 输出）
   *
   * 语义：**总预算**，不是单步预算。
   * 超了就停，并返回明确的 `BUDGET_TOKEN_EXCEEDED` 错误。
   */
  totalTokenBudget?: number

  /**
   * ★★★ 单次运行的步骤总数上限
   *
   * 覆盖「分支配错 → 反复走同一条路」这类死循环。
   * 注意：branch 的互斥路径会让**声明步数 > 实际执行步数**，
   * 所以这个上限针对的是**实际执行**的步骤数。
   */
  maxSteps?: number

  /**
   * ★★★ 单次运行的脚本工具调用总数上限
   */
  maxToolCalls?: number

  /**
   * ★★ 同一个「工具 + 参数」连续重复调用的次数上限
   *
   * 超过 → `BUDGET_REPEAT_CALL`。
   * ★ 依据：CrewAI 的 `MAX_REPEATED_TOOL_CALLS = 5`，
   *   本项目取更紧的 3（脚本步骤是纯函数，重复即浪费）。
   */
  maxRepeatCalls?: number

  /**
   * ★ 单个工具在一次运行里的调用次数上限
   */
  perToolCallCap?: number
}

/** 预算默认值 —— 标定依据见 BudgetOptions 的注释 */
export const DEFAULT_BUDGET: Required<BudgetOptions> = {
  totalTokenBudget: 120_000,
  maxSteps: 20,
  maxToolCalls: 40,
  maxRepeatCalls: 3,
  perToolCallCap: 10,
}

/**
 * ★★ 预算命中时的错误码 —— 全部是**可读的分类**，不是笼统的 "failed"
 *
 * ★ 为什么用「分类」而不是「一个错」：
 *   用户看到「步骤 deep_review 失败」完全不知道发生了什么；
 *   看到「本次运行超出 token 预算（已用 123456 / 120000）」，
 *   立刻知道是「文件太长」而不是「软件坏了」——
 *   而这两种情况给用户的建议完全不同。
 */
export type BudgetErrorCode =
  | 'BUDGET_TOKEN_EXCEEDED'
  | 'BUDGET_STEPS_EXCEEDED'
  | 'BUDGET_TOOL_CALLS_EXCEEDED'
  | 'BUDGET_REPEAT_CALL'
  | 'BUDGET_TOOL_CAP_EXCEEDED'

/** 预算命中时的结果 */
export interface BudgetViolation {
  code: BudgetErrorCode
  /** 给用户看的完整说明 —— 要能让人自己判断该怎么办 */
  message: string
  /** 触发时的用量快照 */
  usage: BudgetUsage
}

/**
 * ★ 运行用量快照 —— 可观测性的数据源
 *
 * ★★ 为什么要计量（对齐 FinOps guardrails 的 metrics 清单）：
 *   - cost per completed task（本项目无 API 账单 → 用 token 数代替）
 *   - budget-hit rate（命中率 —— 若某个场景经常撞顶，说明它的预算配错了）
 *   - retries per task (p50, p95)
 *   - steps per task
 *   - tool-call 分布
 *
 * ★★ 没有这些数字，「预算」就只是一句口号：
 *   配高了 = 白白浪费用户的电费与等待；
 *   配低了 = 正常流程跑不完。
 *   → 必须能测量，才能调参。
 */
export interface BudgetUsage {
  /** 已消耗 token（输入 + 输出） */
  tokens: number
  /** 输入 token */
  promptTokens: number
  /** 输出 token */
  completionTokens: number
  /** 实际执行的步骤数 */
  steps: number
  /** 脚本工具调用总次数 */
  toolCalls: number
  /** 重试总次数 */
  retries: number
  /** 模型调用总次数 */
  llmCalls: number
  /** 每个工具的调用次数 */
  perTool: Record<string, number>
}

/**
 * 预算守卫 —— 一次运行一个实例
 *
 * ★ 设计要点：**只读不改** —— 它不参与流程决策，
 *   只回答「还能不能继续」。
 *   这样它可以独立测试（假 LLM 构造超预算场景），
 *   且不会让流程控制逻辑变得不可读。
 */
export class BudgetGuard {
  private readonly opts: Required<BudgetOptions>
  private readonly usage: BudgetUsage = {
    tokens: 0,
    promptTokens: 0,
    completionTokens: 0,
    steps: 0,
    toolCalls: 0,
    retries: 0,
    llmCalls: 0,
    perTool: {},
  }

  /**
   * ★★ 重复调用检测用的调用历史
   *
   * 存的是每次工具调用的**指纹**（工具名 + 规范化后的参数）。
   *
   * ★ 为什么用「连续」而不是「累计」：
   *   同一个工具在流程的不同位置合法地调用两次是正常的
   *   （比如先 read 再 read 同一文件确认）。
   *   只有**连续**重复才说明出了问题。
   *
   * ★★★ 为什么用「历史数组」而不是「计数器 + 上次键」：
   *   早期实现把计数放在 `checkToolCall` 里改 ——
   *   那让「检查」这个函数有了**副作用**，
   *   于是「检查两次但只调用一次」会让计数虚增。
   *   → 副作用的检查函数迟早会咬人。
   *   → 改成：`checkToolCall` **只读**历史，`recordToolCall` 才写历史。
   *     纯函数才可独立推理。
   */
  private readonly callHistory: string[] = []

  /**
   * ★★ 上一次模型调用的实际 token 消耗 —— 用于预估下一次
   *
   * ★ 为什么用「实测值」而不是 `maxTokens`：
   *   见 `checkBeforeLLMCall` 的注释 ——
   *   maxTokens 是上限不是实际值，拿它预估会让预算形同虚设。
   */
  private lastCallTokens = 0
  /** 是否已有可用于预估的历史（第一次调用没有） */
  private hasEstimate = false

  constructor(options: BudgetOptions = {}) {
    this.opts = { ...DEFAULT_BUDGET, ...options }
  }

  /** 当前用量快照（拷贝，避免外部改到内部状态） */
  getUsage(): BudgetUsage {
    return {
      ...this.usage,
      perTool: { ...this.usage.perTool },
    }
  }

  /** ★ 是否已超总 token 预算 —— 用于「发请求之前先看一眼」 */
  get tokensRemaining(): number {
    return Math.max(0, this.opts.totalTokenBudget - this.usage.tokens)
  }

  /**
   * ★★★ 记账：记录一次模型调用的 token 用量
   *
   * @param usage 服务端上报的 usage（可能缺字段）
   */
  recordLLMCall(usage?: { prompt?: number; completion?: number }): void {
    this.usage.llmCalls += 1
    const p = usage?.prompt ?? 0
    const c = usage?.completion ?? 0
    this.usage.promptTokens += p
    this.usage.completionTokens += c
    this.usage.tokens += p + c
    // ★★ 记下这次的单次消耗 —— 用于**预估下一次**的消耗
    this.lastCallTokens = p + c
    this.hasEstimate = true
  }

  /**
   * ★★★★ 检查「这次模型调用能不能发」（第二十二轮新增）
   *
   * ★★★ 为什么需要「预估」而不只是「检查已用量」：
   *   只检查「已用 >= 预算」的话，一次调用就可能**跨过**预算线 ——
   *   已用 800、预算 900、再发一次 400 token 的调用 → 总共 1200，超了 33%。
   *   → 而那 400 token 已经在小模型上跑了十几秒，用户白等。
   *
   *   → 必须在**发请求之前**判断「这次会不会超」。
   *
   * ★★★ 预估用什么：
   *   **上一次调用的实际消耗**。
   *
   *   ★ 为什么不用 `maxTokens`（输出上限）：
   *     maxTokens 是**上限**不是**实际值** ——
   *     拿它当预估会导致「每次都不许发」：
   *     默认档位 maxTokens=1024，而预算 900 → 一次都不让跑。
   *     → 用上限预估 = 预算失去意义。
   *
   *   ★ 为什么不用 prompt 长度估算：
   *     prompt 每步都不同，且估算不准；
   *     而「上一次实际消耗」是**实测值**，最接近真相。
   *     第一次调用没有历史 → 放行（此时还没有任何消耗，不存在超预算风险）。
   *
   * @param stepId 步骤 id（报错用）
   */
  checkBeforeLLMCall(stepId: string): BudgetViolation | null {
    const budget = this.opts.totalTokenBudget

    // ① 已经超了 → 一定不能发
    if (this.usage.tokens >= budget) {
      return this.tokenViolation(stepId)
    }

    // ② 还没超，但**预计这次会超** → 也不要发
    //
    //   ★ 这是本方法的核心：宁可少做一步，也别让用户等一个必然超预算的结果。
    if (this.hasEstimate) {
      const projected = this.usage.tokens + this.lastCallTokens
      if (projected > budget) {
        return {
          code: 'BUDGET_TOKEN_EXCEEDED',
          message:
            `本次运行接近 token 预算上限（已用 ${this.usage.tokens} / ${budget}），` +
            `预计再调用一次会达到 ${projected}，已在步骤「${stepId}」之前停止。\n` +
            `  → 常见原因：输入文件太长，或模型反复重试。\n` +
            `  → 建议：换一个更短的文件，或用更快的模型档位。`,
          usage: this.getUsage(),
        }
      }
    }

    return null
  }

  /** token 超预算的违规说明（统一格式） */
  private tokenViolation(stepId: string): BudgetViolation {
    return {
      code: 'BUDGET_TOKEN_EXCEEDED',
      message:
        `本次运行超过 token 预算（已用 ${this.usage.tokens} / ${this.opts.totalTokenBudget}），` +
        `已在步骤「${stepId}」之前停止。\n` +
        `  → 常见原因：输入文件太长，或模型反复重试。\n` +
        `  → 建议：换一个更短的文件，或用更快的模型档位。`,
      usage: this.getUsage(),
    }
  }

  /** ★ 记账：记录一次重试 */
  recordRetry(): void {
    this.usage.retries += 1
  }

  /**
   * ★★★ 检查「下一步是否允许执行」
   *
   * ★★★ 为什么在**执行之前**检查，而不是执行之后：
   *   预算超了之后再检查，等于「多做了一步才说超了」——
   *   那一步可能又花了 5000 tokens 和 30 秒。
   *   → 必须在花钱之前拦。
   *
   * @param stepId 即将执行的步骤 id（用于报错信息）
   * @returns null = 允许执行；非 null = 已超预算，应立即停止
   */
  checkBeforeStep(stepId: string): BudgetViolation | null {
    if (this.usage.steps >= this.opts.maxSteps) {
      return {
        code: 'BUDGET_STEPS_EXCEEDED',
        message:
          `本次运行超过步骤上限（已执行 ${this.usage.steps} / ${this.opts.maxSteps} 步），` +
          `已在步骤「${stepId}」之前停止。\n` +
          `  → 常见原因：分支条件写反了，导致同一条路径被反复执行。`,
        usage: this.getUsage(),
      }
    }
    if (this.usage.tokens >= this.opts.totalTokenBudget) {
      return {
        code: 'BUDGET_TOKEN_EXCEEDED',
        message:
          `本次运行超过 token 预算（已用 ${this.usage.tokens} / ${this.opts.totalTokenBudget}），` +
          `已在步骤「${stepId}」之前停止。\n` +
          `  → 常见原因：输入文件太长，或模型反复重试。\n` +
          `  → 建议：换一个更短的文件，或用更快的模型档位。`,
        usage: this.getUsage(),
      }
    }
    return null
  }

  /**
   * ★★★ 检查「这个工具还能不能调」
   *
   * ★★ 纯函数 —— **不修改任何内部状态**。
   *   调用历史只在 `recordToolCall` 里写。
   *   → 同一个参数检查两次不会让计数虚增。
   *
   * @param tool 工具名
   * @param args 调用参数（用于重复检测）
   * @returns null = 允许调用；非 null = 应当拒绝
   */
  checkToolCall(tool: string, args: Record<string, unknown>): BudgetViolation | null {
    // ① 单工具调用上限
    const used = this.usage.perTool[tool] ?? 0
    if (used >= this.opts.perToolCallCap) {
      return {
        code: 'BUDGET_TOOL_CAP_EXCEEDED',
        message:
          `工具「${tool}」在本次运行中已被调用 ${used} 次` +
          `（上限 ${this.opts.perToolCallCap} 次），已停止。\n` +
          `  → 常见原因：场景配置里同一个工具被写进了多个会重复执行的分支。`,
        usage: this.getUsage(),
      }
    }

    // ② 工具调用总数上限
    if (this.usage.toolCalls >= this.opts.maxToolCalls) {
      return {
        code: 'BUDGET_TOOL_CALLS_EXCEEDED',
        message:
          `本次运行的工具调用次数超过上限（已用 ${this.usage.toolCalls} / ${this.opts.maxToolCalls}），` +
          `已停止。`,
        usage: this.getUsage(),
      }
    }

    // ③ 重复调用检测 —— ★ 同一工具 + 同一参数连续重复
    //
    //   ★★★ 这里算的是「**加上这次**之后会连续几次」。
    //     判定基于历史 + 当前这次，而不是只看历史 ——
    //     所以历史里有 3 次连续时，第 4 次调用就要被拦。
    const key = signature(tool, args)
    let consecutive = 1
    for (let i = this.callHistory.length - 1; i >= 0; i--) {
      if (this.callHistory[i] !== key) break
      consecutive++
    }
    if (consecutive > this.opts.maxRepeatCalls) {
      return {
        code: 'BUDGET_REPEAT_CALL',
        message:
          `工具「${tool}」用**完全相同的参数**连续调用了 ${consecutive} 次` +
          `（上限 ${this.opts.maxRepeatCalls} 次），已停止。\n` +
          `  → 相同参数对确定性工具只会得到相同结果，再调一次纯属浪费。\n` +
          `  → 常见原因：分支条件写反了，或者步骤参数模板写错了。`,
        usage: this.getUsage(),
      }
    }

    return null
  }

  /**
   * ★ 记账：一次工具调用通过检查后调用它
   *
   * ★ 这里是**唯一**写调用历史的地方 ——
   *   保持 `checkToolCall` 是纯函数。
   */
  recordToolCall(tool: string, args?: Record<string, unknown>): void {
    this.usage.toolCalls += 1
    this.usage.perTool[tool] = (this.usage.perTool[tool] ?? 0) + 1
    if (args) this.callHistory.push(signature(tool, args))
  }

  /**
   * ★ 记账：一个步骤开始执行
   */
  recordStep(): void {
    this.usage.steps += 1
  }

  /**
   * ★ 验证配置合法性 —— 在运行开始前就报错
   *
   * ★ 为什么要在运行前验：
   *   一个 `maxSteps: 0` 的配置会让流程一步都跑不了，
   *   而错误发生在「第一步就撞上限」时，用户看到的是
   *   「超出步骤上限」而不是「配置写错了」——
   *   后者才是真正该修的东西。
   */
  validate(): string | null {
    const checks: Array<[string, number]> = [
      ['totalTokenBudget', this.opts.totalTokenBudget],
      ['maxSteps', this.opts.maxSteps],
      ['maxToolCalls', this.opts.maxToolCalls],
      ['maxRepeatCalls', this.opts.maxRepeatCalls],
      ['perToolCallCap', this.opts.perToolCallCap],
    ]
    for (const [name, v] of checks) {
      if (!Number.isFinite(v) || v <= 0) {
        return `预算配置「${name}」必须是正数，当前值 ${v}`
      }
    }
    return null
  }
}

/**
 * ★★ 调用签名 —— 重复检测的指纹
 *
 * ★ 为什么用「规范化后的 JSON」而不是 `JSON.stringify(args)`：
 *   `{a: 1, b: 2}` 与 `{b: 2, a: 1}` 是**同一组参数**，
 *   但 `JSON.stringify` 会给出不同的字符串 → 漏检。
 *   → 必须按键排序后序列化。
 *
 * ★ 为什么用「稳定序列化」而不是直接 JSON.stringify：
 *   值里可能有嵌套对象/数组，同样需要稳定的键序。
 */
function signature(tool: string, args: Record<string, unknown>): string {
  return `${tool}::${stableStringify(args)}`
}

/** 稳定序列化 —— 键排序，递归 */
function stableStringify(v: unknown): string {
  if (v === null || v === undefined) return String(v)
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`
  if (typeof v === 'object') {
    const keys = Object.keys(v as Record<string, unknown>).sort()
    return `{${keys
      .map((k) => `${JSON.stringify(k)}:${stableStringify((v as Record<string, unknown>)[k])}`)
      .join(',')}}`
  }
  return JSON.stringify(v)
}
