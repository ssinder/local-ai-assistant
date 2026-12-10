/**
 * 编排执行器 —— 把场景包的声明式步骤真正跑起来
 *
 * 【设计立场：为什么模型不参与流程控制】
 *
 * 第一性原理：这个产品要给**电脑小白**用。小白最怕的是「它有时候会乱来」。
 * 而让模型决定下一步该做什么，恰恰是「乱来」的最大来源。
 *
 * 所以流程完全由 manifest 声明：
 *   - script 步骤 → 确定性工具（读文件、写文件、正则抽取…）
 *   - llm 步骤   → 约束解码 + 四层守卫，失败就重试，重试仍失败就报错
 *   - branch 步骤 → 基于**上一步的结构化输出**做确定判断
 *
 * 模型唯一被允许「自由」的地方是它负责的那一步的**内容**，
 * 而非**流程**。这是整个方案可靠性的来源。
 *
 * 【失败处理的三条铁律】
 *
 *   ① 校验不通过 → 回灌错误原因重试（最多 N 次），错误信息要具体到字段
 *   ② 重试耗尽   → 返回明确错误，**绝不返回「部分成功」的空壳**
 *   ③ 脚本步骤失败 → 立刻中止（脚本是确定性的，失败就是真失败）
 *
 * 【上游上下文】
 *
 * 业务规则需要跨步骤校验（"改写后工作经历条数 == 抽取出的条数"），
 * 所以每一步执行时都要把上游步骤的输出组装成 ctx.upstream 传进去。
 * 这是「空值传播塌陷检测」能工作的前提 ——
 * 它需要拿 raw_text（步骤 1 的输出）去对照步骤 2 的结果。
 */

import {
  guardStructured,
  issuesToPrompt,
  type ValidationIssue,
} from './guard.ts'
import { checkSanity, type SanityOptions } from './sanity.ts'
import {
  acceptArtifact,
  auditConsistency,
  checkCapability,
  preflightInput,
  preflightParams,
  type AcceptanceOptions,
  type PreflightOptions,
} from './preflight.ts'
import { parseLooseJSON, stripCodeFence } from './model-compat.ts'
// ★ 第三十九轮：复读退化检测（模型卡住重复输出 → 截断 → JSON 坏）
import {
  detectRepetition,
  repetitionRetryHint,
  repairRepeatedArrayItems,
} from './repetition.ts'
import { BudgetGuard, resolveBudget, type BudgetOptions, type BudgetUsage } from './budget.ts'
import {
  classifyFailure,
  isTimeoutError,
  realSleep,
  type FailureClassification,
  type Sleeper,
} from './failure-profile.ts'
import type { LLMClient } from './llm.ts'
import { exceedsCeiling, type ModelTier } from './tier.ts'
import { isBudgetErrorCode as sharedIsBudgetErrorCode } from './error-codes.ts'
import { extractProducedText as sharedExtractProducedText } from './produced-text.ts'
import { looksLikeFilePath } from './paths.ts'
import type { FileIO } from './host.ts'
import type {
  BackendKind,
  BranchStep,
  ForEachStep,
  LLMStep,
  RunResult,
  ScriptStep,
  StepResult,
} from './types'
import type {
  LoadedForEachStep,
  LoadedLLMStep,
  LoadedScenario,
  LoadedStep,
  TemplateVars,
} from './manifest-loader.ts'
import { renderTemplate } from './manifest-loader.ts'
import {
  listStepRefNames,
  pickRefField,
  resolveStepRef,
  resolveStepRefBase,
} from './step-ref.ts'

// ─────────────────────────────────────────────────────────────
// 常量
// ─────────────────────────────────────────────────────────────

/**
 * ★★★★ 截断重试时的 token 上限（第二十一轮新增）
 *
 * ★ 为什么要有上限：
 *   截断重试会按比例提高 max_tokens，但 ctx_size 是有限资源 ——
 *   在 8GB 机器上把 max_tokens 拉到 8192 会让 prompt+output 逼近 ctx 上限，
 *   反而触发「上下文不够」这类更隐蔽的失败。
 *
 * ★ 4096 的依据：
 *   本项目的默认 ctx 是 8192（见 §5.2 硬件分档）；
 *   prompt 通常占 1000~2000 tokens，
 *   4096 的输出预算 + 2000 的输入 = 6096 < 8192，留了余量。
 */
const TRUNCATION_RETRY_MAX_TOKENS = 4096

/**
 * ★★★ 默认失败画像策略（第二十二轮新增）
 *
 * ★ 为什么是「函数」而不是「对象 + switch」：
 *   策略对象让「重试判定」成为一个**可替换**的单元，
 *   测试可以注入自定义策略来验证「策略真的被调用了」。
 *
 * ★ 详细设计见 failure-profile.ts。
 */
const DEFAULT_FAILURE_POLICY: FailurePolicy = {
  classify: (opts) => classifyFailure(opts),
}

// ─────────────────────────────────────────────────────────────
// 类型
// ─────────────────────────────────────────────────────────────

/**
 * 脚本工具注册表 —— 确定性能力的提供方
 *
 * 键名与 manifest 里的 `tool:` 对应。
 * 实现在 Rust 侧（app/src-tauri/src/），这里只定义契约。
 */
export interface ScriptTool {
  (args: Record<string, unknown>, ctx: ScriptToolContext): Promise<unknown>
}

export interface ScriptToolContext {
  /** 已授权目录 */
  grantedPaths: string[]
  /**
   * ★★★ 文件 IO 宿主（第十九轮新增）—— **必填**
   *
   * ★ 为什么必填而不用「缺省退回 node:fs」：
   *   那会留下一条「产品运行时不小心用了 node:fs」的路径 ——
   *   而 node:fs 在 Tauri WebView 里**根本不存在**，
   *   会在**运行时**炸（白屏 / 步骤失败），而不是构建时炸。
   *   → 必填 = 每个调用方必须显式表态用哪个宿主。
   */
  io: FileIO
  /** 需要用户确认 */
  confirm?: (question: string, options: string[]) => Promise<string>
  onProgress?: (msg: string, detail?: string) => void
  /** ★★ 输入预检配置（第十八轮新增）—— 传给读文件类工具做内容检查 */
  preflight?: PreflightOptions
}

export interface RunnerOptions {
  /** LLM 客户端（结构化步骤用） */
  llm: LLMClient
  /** 脚本工具注册表 */
  tools: Record<string, ScriptTool>
  /**
   * ★★★ 文件 IO 宿主（第十九轮新增）—— **必填**
   *
   * ★ 与 `ScriptToolContext.io` 同一个对象 —— Runner 只是把它透传给工具。
   *   必填的理由见 ScriptToolContext 的注释。
   */
  io: FileIO
  /** 运行时输入（对应 {{input.xxx}}） */
  input?: Record<string, unknown>
  /** 输出参数（对应 {{output.xxx}}） */
  output?: Record<string, unknown>
  /** 权限 */
  grantedPaths?: string[]
  confirm?: (question: string, options: string[]) => Promise<string>
  /**
   * ★★★ 2026-12-10：没有确认回调时，**默认拒绝**需要权限的步骤 ★★★
   *
   * ★ 为什么加这个开关（而不是直接「没回调就放行」）：
   *   原实现是 `if (step.requiresPermission && this.opts.confirm)` ——
   *   **没有确认回调时直接跳过门禁**。这意味着：谁忘了传 confirm，
   *   写文件就**静默发生**，用户完全不知情。
   *   → 真机测试同时暴露了另一面：产品传了 confirm，但它在 WKWebView 里永久悬空。
   *   → 两件事一起修：**没有确认通道就明确失败**，测试要放行必须**显式**声明。
   */
  allowUnconfirmedPermission?: boolean
  onProgress?: (msg: string, detail?: string) => void
  /** 单个 LLM 步骤的最大重试次数 */
  maxRetries?: number
  /**
   * ★★★ 要回传到 `RunResult.outputs` 的**输出名**（第三十轮新增）
   *
   * ★★★ 为什么必须由调用方点名，而不是「全部回传」：
   *   场景里声明了 output 的步骤既有**面向用户的产出物**，
   *   也有**流程内部的中间态**（如 `paper_split` —— 它装着整篇论文）。
   *   → 全部回传会把大量用户没要求的数据带过边界，
   *     还会让预览面板被整篇论文撑爆。
   *
   * ★★ 「哪些要展示」是**展示层**的关切，不是场景包的关切：
   *   场景包负责产出数据，界面负责决定展示什么。
   *   → 显式点名 = 最小化原则。
   *
   * ★ 不传 = 不回传任何产出物（保持旧行为）。
   */
  exposeOutputs?: string[]

  /**
   * ★★★★★ 只处理**第 N 个单元**（第五十轮新增）★★★★★
   *
   * ★★★ 这是让「再改一下第二段」**真的能执行**的机制：
   *   会话层已经能定位到「第 2 段」（`session-context.ts`），
   *   但**定位 ≠ 执行** —— 用户以为改好了，其实什么都没发生。
   *
   * ★★ 语义：
   *   设了它 → 场景里**指定的 foreach 步骤**只处理第 N 项，
   *   其他项**沿用上一次的产出**（不重跑，省 token），
   *   最后把第 N 项的新产出**替换**进结果。
   *
   * ★★ 判据（为什么由会话层传、而不是场景自己决定）：
   *   「用户指的是第几项」是**运行时的事实**，
   *   而「哪个步骤负责处理单元」是**场景声明的**（`session.replayStep`）。
   *   → 两者分开，各自负责自己那部分。
   */
  onlyUnit?: {
    /** 序号（从 1 开始） */
    ordinal: number
    /** 负责处理单元的 foreach 步骤 id */
    stepId: string
    /**
     * ★ 上一次该步骤的产出（用来**沿用**未重跑的那几项）
     *
     * ★★ 为什么必须由调用方提供：
     *   「沿用旧产出」这件事，引擎自己**不知道**上一轮跑成了什么样
     *   （Runner 是无状态的，每次 run 都是新的）。
     *   → 会话层持有上一轮结果 → 由它传进来。
     */
    previous?: unknown
  }

  // ── 第十八轮新增：可配置的校验环节 ──────────────────────
  //
  // ★ 设计原则：**默认值是「开」**。
  //   这些校验存在的意义就是拦错误结果，
  //   默认关掉等于让整个机制形同虚设 ——
  //   而「定义了但不接线」正是 `readAfterWrite` 的前车之鉴。
  //
  //   需要关闭时按场景显式关掉，并说明理由。

  /** ★ 输入预检配置 —— 缺省对所有「读文件类」步骤生效 */
  preflight?: PreflightOptions
  /** ★ 关闭输入预检 */
  disablePreflight?: boolean
  /** ★ 结果合理性校验配置 */
  sanity?: SanityOptions
  /** ★ 关闭结果合理性校验 */
  disableSanity?: boolean
  /** ★ 关闭跨步骤全局一致性审计 */
  disableAudit?: boolean
  /** ★ 产出物验收配置 */
  acceptance?: AcceptanceOptions
  /** ★ 关闭产出物验收 */
  disableAcceptance?: boolean

  // ── 第二十二轮新增：运行预算与失败画像 ──────────────────
  //
  // ★ 为什么单列一节：
  //   第十八轮的校验是「拦错误结果」，第二十二轮的预算是「拦失控运行」。
  //   前者管质量，后者管**成本与时间**——
  //   对离线产品来说，后者同样致命：一次失控的运行会把用户的机器卡死。

  /**
   * ★★★ 运行预算配置（第二十二轮新增）
   *
   * ★ 优先级：调用方传入 > 场景 manifest 的 `budget:` 段 > 引擎默认值。
   *   与 preflight / sanity 的优先级规则一致。
   */
  budget?: BudgetOptions

  /**
   * ★★★ 当前使用的模型档位（第二十六轮新增）
   *
   * ★★ 为什么必须显式传进来，而不是让 Runner 去问 LLMClient：
   *   LLMClient 确实知道自己的档位，但：
   *     ① 那是它的**私有**实现细节，暴露 getter 会让「档位」变成
   *        两个模块都持有的可变状态；
   *     ② Runner 需要的档位不止一处用 ——
   *        既要选预算预设，又要判断「场景要求的最低档位是否被满足」，
   *        这两处都应该在**运行开始时确定一次**并固定下来，
   *        而不是每次用的时候现问。
   *
   * ★★ 缺省是 'small'（2B）—— 与 LLMClient 的缺省一致，
   *   与 DEFAULT_BUDGET 的标定档位一致。
   */
  modelTier?: ModelTier

  /**
   * ★★★ 设备档位天花板（第二十七轮新增）
   *
   * ★★★ 这是「档位不够」的反方向约束：
   *   实际使用的档位**高于**天花板 → **阻断**（不是警告）。
   *
   * ★★ 为什么必须阻断而不能只警告：
   *   「档位太低」= 结果可能差一点，用户能接受；
   *   「档位太高」= 内存不够 → 整机疯狂换页 → **卡死**
   *     → 用户以为软件坏了，重启，然后放弃产品。
   *   代价差一个量级，所以处理方式也必须不同。
   *
   * ★ 缺省 = 不限制（undefined 时不做这项检查）。
   *   之所以默认不限制：调用方（前端）才有硬件信息，
   *   引擎自己不知道天花板是多少。
   */
  tierCeiling?: ModelTier

  /**
   * ★★ 设备能力不足时是否**严格阻断**（第二十六轮新增）
   *
   * ★ 默认 false = 警告并继续。
   *   理由见 preflight.ts 的 checkCapability 注释：
   *   档位不够只是「可能做不好」，不是「必然做不对」。
   *
   * ★ 场景可以在 manifest 里要求严格（后续扩展），
   *   调用方也可以为特定场景强制开启。
   */
  strictCapability?: boolean

  /**
   * ★★★★ 设备**物理内存总量**（GB）（第四十轮新增）
   *
   * ★ 用于场景 manifest 的 `minRamGB` 门槛检查 ——
   *   之前这个字段在三个场景的 manifest 里都写了，但**零消费**，
   *   4GB 机器不会被拦，一路跑到引擎被系统杀掉。
   *
   * ★ 用**总量**不用可用内存：可用内存随用户开了几个程序剧烈波动，
   *   拿它做门槛会让同一台机器时而能跑时而不能跑。
   *
   * ★ 缺省 = 不做这项检查（调用方没有硬件信息时）。
   */
  totalMemoryGB?: number

  /**
   * ★★★★★ 设备**实际使用的计算后端**（第五十轮新增）
   *
   * ★ 用途：与场景 manifest 的 `backends:` 声明比对 ——
   *   场景可以声明「这个场景至少要显卡」，不匹配时给出明确提醒。
   *
   * ★★ 缺省 = 不知道 → **不做**这项检查（而不是「一律拒绝」）。
   *   与 `totalMemoryGB` 同一套语义：缺省 = 无约束。
   */
  currentBackend?: BackendKind

  /**
   * ★★★ 失败画像策略（第二十二轮新增）
   *
   * ★ 作用：决定「该不该重试」「要不要退避」。
   *   默认用 `classifyFailure` 的标准策略。
   *   传 null = 禁用失败画像（所有失败一律重试，等于回到旧行为）。
   */
  failurePolicy?: FailurePolicy | null

  /**
   * ★ 退避用的睡眠函数（测试注入用）
   *
   * ★ 为什么要有：退避 200/400/800ms 会让每个测试多花几百毫秒，
   *   而测试要跑几百次。→ 注入 noop 让测试瞬间完成。
   */
  sleep?: Sleeper
}

/**
 * ★★★ 失败画像策略（第二十二轮新增）
 *
 * ★ 为什么用「策略对象」而不是简单的布尔开关：
 *   不同失败需要不同处理，而处理方式未来还会变
 *   （比如「截断时换小一点的 maxTokens 而不是提高」）。
 *   → 策略对象让这些变化不需要动 runner 主体。
 */
export interface FailurePolicy {
  /**
   * 判断一次失败是否值得重试。
   *
   * @param err 错误文案
   * @param finishReason 服务端上报的 finish_reason
   * @param attempt 当前是第几次尝试（0 = 第一次）
   */
  classify: (opts: {
    err?: string
    finishReason?: string
    attempt?: number
  }) => FailureClassification
}

export interface RunnerEvent {
  type:
    | 'step_start'
    | 'step_ok'
    | 'step_fail'
    | 'step_retry'
    | 'scenario_end'
    /** ★ 第十八轮新增：流程级校验事件 */
    | 'check_pass'
    | 'check_warn'
    | 'check_fail'
    /**
     * ★★★★ 第四十轮新增：**模型正在逐字生成**
     *
     * ★ 这个事件**不进入进度列表**（那是给人看「做到哪一步了」），
     *   而是驱动界面上的「正在生成…」实时预览区。
     *   → 翻译层见 `scenario-bridge.ts::translateEvent`。
     */
    | 'llm_delta'
  stepId?: string
  message?: string
  detail?: string
  /**
   * ★★★★★ 第四十一轮新增：**结构化错误码**（可选）
   *
   * ★★★ 为什么必须给事件加错误码：
   *   翻译层（`scenario-bridge.ts::translateEvent`）此前只能靠
   *   **事件文案**判断「这次失败是哪一类」——
   *   而 `check_fail` 这一种事件类型下有**六种完全不同的失败语义**
   *   （预算超了 / 天花板破了 / 输入没过 / 内容不合格 / …），
   *   它们全被翻译成同一句「结果没通过检查，已拦下」。
   *
   *   → 4GB 机器跑合同审查，用户看到的是「不会给你一份不合格的结果」
   *     → 用户会去检查**内容质量**，而真正要做的是**关掉占内存的程序**。
   *     → **建议完全指错方向**。
   *
   * ★★ 靠文案匹配的两个致命问题：
   *   ① 文案会变（改个措辞就失效）
   *   ② 失效**不会让任何测试变红** —— 表现只是「建议指错了方向」
   *
   * → 解法：让**产出点**打上码，翻译层按码查表。
   *   这与第四十轮的 `ChatResult.errorKind` 是同一条纪律：
   *   **用结构化信号，不用文案匹配**。
   */
  code?: string
  /**
   * ★★★★★ 第四十一轮新增：**终态标记**（不是错误码）★★★★★
   *
   * ★★★ 为什么要与 `code` 分开：
   *   `code` 是**错误码** —— 它的语义是「失败了，原因是 X」，
   *   而错误码是一份**封闭的白名单**（`error-codes.json`），
   *   TS 与 Rust 共用同一份字节。
   *   → 白名单之外的码会被归一成 `OTHER`（隐私兜底，诊断信息丢失）。
   *
   *   而「成功」与「降级交付」**不是错误** ——
   *   它们是流程的**正常终态**，根本不该进白名单。
   *   → 混用 `code` 会污染白名单，
   *     而守卫（`test_error_code_coverage.ts`）会立刻报「产出点不在白名单内」。
   *
   * ★★ 那个报错不是误报 —— 它**正确地**提醒我：
   *   「你往错误码的位置塞了一个不是错误码的东西。」
   *   → 正确的修法是**分开两个字段**，而不是把排除表越写越长。
   *
   * - `'ok'`      → 全部完成
   * - `'degraded'`→ 部分完成（前面的结果可用）
   * - `'failed'`  → 失败（真正的错误码在 `code` 里）
   */
  outcome?: 'ok' | 'degraded' | 'failed'
}

/**
 * ★★ 循环上下文（第二十八轮新增）
 *
 * ★ 只在 foreach 的 body 里存在 —— 普通步骤没有它。
 */
export interface LoopContext {
  /** 循环变量在模板里的名字 */
  itemVar: string
  /** 当前元素 */
  item: unknown
  /** 当前元素的下标（从 0 开始） */
  itemIndex: number
}

// ─────────────────────────────────────────────────────────────
// 执行器
// ─────────────────────────────────────────────────────────────

 /**
 * ★★★★ 构造后**已归一化**的选项（第三十八轮新增）★★★★
 *
 * ★★ 为什么需要这个类型（而不是 `Required<RunnerOptions>`）：
 *   构造时有些字段**已经兜底**了：
 *     `modelTier` → `?? 'small'`｜`grantedPaths` → `?? []`
 *     `maxRetries` → `?? 1`｜`output` → `?? {}`｜`budget` → `?? {}`
 *   → 它们在**运行时永远有值**，消费处可以直接用（`this.opts.modelTier`）
 *   → 但**类型**上若只写 `RunnerOptions`，消费处就得到处写 `?? 默认值`
 *     （而那会造成「兜底逻辑散落各处」）
 *
 * ★★ 而另一些字段**故意保持可选**（缺省 = 不限制）：
 *   `onlyUnit` / `tierCeiling` / `totalMemoryGB` / `currentBackend`
 *   → 它们**不能**被 `Required` 强制成必填
 *
 * ★★ 所以正确表达是：**逐个列出「已兜底」的字段**，
 *   而不是用 `Required<>` 一刀切（那会连「故意可选」的也变成必填）。
 *
 * ★★★ 判据：**「缺省 = 不限制」与「缺省 = 用这个默认值」是两种不同的语义** ——
 *   用同一个类型工具（Required）表达不了 → 必须分开写。
 */
type NormalizedRunnerOptions = Omit<
  RunnerOptions,
  | 'modelTier'
  | 'grantedPaths'
  | 'maxRetries'
  | 'output'
  | 'input'
  | 'budget'
  | 'strictCapability'
  | 'failurePolicy'
  | 'sleep'
> & {
  modelTier: ModelTier
  grantedPaths: string[]
  maxRetries: number
  output: Record<string, unknown>
  input: Record<string, unknown>
  budget: BudgetOptions
  strictCapability: boolean
  /**
   * ★ `null` 也是合法值 —— 构造时是
   *   `options.failurePolicy === undefined ? DEFAULT_FAILURE_POLICY : options.failurePolicy`
   *   → 显式传 `null` 会被**原样保留**（不是「没传」）
   *   → 「用 null 表示『明确不要重试策略』」是**有意的语义**
   *   → 所以类型必须允许 null（否则 TS 逼着调用方改成 undefined = 语义变了）
   */
  failurePolicy: FailurePolicy | null
  sleep: Sleeper
}

export class Runner {
  private opts: NormalizedRunnerOptions
  /**
   * ★★★ 要回传哪些输出名（第三十轮新增）
   *
   * ★ 与 `opts` 分开存，而不是塞进 `opts`：
   *   `opts` 是 `Required<...>`，`exposeOutputs` 是**可选**的
   *   （不传 = 不回传任何产出物），塞进去就得处理 `undefined`。
   */
  private exposeOutputs: string[]
  /**
   * ★★★ 运行预算守卫（第二十二轮新增）
   *
   * ★ 为什么是「每次 run 新建」而不是「构造时新建」：
   *   预算是**每次运行**的，不是整个 Runner 生命周期的。
   *   同一个 Runner 实例可能被复用来跑多次（前端每次点「开始」都复用）——
   *   如果预算在构造时分配，第二次运行就会带着第一次的用量，
   *   而用户完全不知道。这是「状态泄漏到下一次运行」的典型形态。
   *
   * ★ 不是 readonly：run() 里会根据 manifest 的 `budget:` 段重新分配。
   */
  private budget: BudgetGuard
  /** ★ 失败画像策略 */
  private failurePolicy: FailurePolicy
  /** ★ 退避睡眠函数 */
  private sleep: Sleeper

  constructor(options: RunnerOptions) {
    this.opts = {
      llm: options.llm,
      tools: options.tools ?? {},
      io: options.io,
      input: options.input ?? {},
      output: options.output ?? {},
      grantedPaths: options.grantedPaths ?? [],
      maxRetries: options.maxRetries ?? 2,
      confirm: options.confirm,
      onProgress: options.onProgress,
      // ★★★★★ 第五十轮：只处理第 N 个单元（会话层）★★★★★
      //   ★★ 注意：这里是**逐字段手写**的（不是 `...options`），
      //     → 新加字段忘了复制 = 静默失效（实测踩到：
      //       只Unit 传进来了但 opts.onlyUnit 是 undefined）。
      onlyUnit: options.onlyUnit,
      budget: options.budget ?? {},
      modelTier: options.modelTier ?? 'small',
      tierCeiling: options.tierCeiling,
      strictCapability: options.strictCapability ?? false,
      totalMemoryGB: options.totalMemoryGB,
      currentBackend: options.currentBackend,
      failurePolicy: options.failurePolicy === undefined ? DEFAULT_FAILURE_POLICY : options.failurePolicy,
      sleep: options.sleep ?? realSleep,
    }
    this.budget = new BudgetGuard(this.opts.budget)
    this.failurePolicy = this.opts.failurePolicy ?? DEFAULT_FAILURE_POLICY
    this.sleep = this.opts.sleep ?? realSleep
    // ★★★ 第三十轮：要回传的输出名（显式点名）
    this.exposeOutputs = options.exposeOutputs ?? []
  }

  /**
   * ★★★★★ 执行整个场景 —— **异常安全的公共入口**（第四十一轮新增）★★★
   *
   * ## ★★★ 为什么必须有这一层
   *
   * 第四十轮实测抓到一个真实缺陷：**`run()` 内部有路径会 `throw`**，
   * 而这些 `throw` **绕过了 `fail()`** —— 于是同时丢三样东西：
   *
   *   ① **用量上报**（`scenario-bridge.ts` 的 `reportUsage` 走不到）
   *      → 这次失败运行在「使用统计」里**彻底消失**
   *      → 用户和开发者都看不到「这个场景失败过」
   *   ② **诊断轨迹**（`onTrace` 走不到）
   *      → 诊断面板是空的，或显示的是**上一次**运行的轨迹
   *   ③ **`scenario_end` 终止事件**
   *      → 进度条永远停在那里 → 用户以为软件卡死了
   *
   * 实测复现（真实 contract-review 场景，把分支目标改成不存在的步骤）：
   * ```
   *   抛出异常？ 是: 分支指向了不存在的步骤「NO_SUCH_STEP」
   *   scenario_end？ ★★★ 无
   *   事件: step_start → step_ok → step_start → step_ok → step_start → step_ok → step_start → step_ok
   * ```
   *
   * ★★★ 这正是项目铁律「**异常路径也会丢数据**」的又一个实例：
   *   凡是「函数末尾统一上报/落盘」的设计，
   *   前面的每条 early-return 都要检查 —— 绕过它 = 静默丢数据。
   *
   * ## ★★ 修法：把异常转成**标准 RunResult**，而不是让它逃出去
   *
   * 不是简单加个 try/catch 就完事 —— 关键是转成**和「跑起来了但失败」
   * 完全相同形状的结果对象**，让上层（桥接层）的统一通路照常工作：
   *   - `ok: false`
   *   - `error: { code, message }`（带错误码，不是一句 `String(e)`）
   *   - `usage`（已经消耗的预算照常统计）
   *   - **补发 `scenario_end` 事件**（前端进度条才不会永远转）
   *
   * ★ 顺带修掉 `applyBranch` 抛错时**错误码缺失**的问题：
   *   原来的异常是裸 `Error` → 没有 `errorCode` → 上层只能归一成 `STEP_EXCEPTION`。
   */
  async run(
    scenario: LoadedScenario,
    onEvent?: (e: RunnerEvent) => void,
  ): Promise<RunResult> {
    const t0 = Date.now()
    try {
      return await this.runInner(scenario, onEvent)
    } catch (e) {
      // ★★★ 走到这里 = 引擎内部有一条**没被 fail() 兜住**的路径。
      //   它不该让整个运行「人间蒸发」——
      //   而要变成一次**看得见的失败**。
      const err = e as Error & { errorCode?: string }
      const code = err.errorCode ?? 'STEP_EXCEPTION'
      const message = err.message ?? String(e)

      // ★ 补发终止事件 —— 否则前端的进度条会永远转下去
      try {
        onEvent?.({
          type: 'scenario_end',
          // ★ 第四十一轮：带上错误码 + 终态标记
          code,
          outcome: 'failed',
          message: '场景执行失败',
          detail: `[${code}] ${message}`,
        })
      } catch {
        /* UI 回调异常不能影响主流程 */
      }

      return {
        // ★★★★ 第五十轮修正：兜底块**自己**不能崩 ★★★★
        //
        //   ★★★ 为什么必须修（真机 e2e 抓到）：
        //     原来的写法是 `scenarioId: scenario.manifest.id` ——
        //     而「兜底块」存在的意义是「处理任何异常」，
        //     包括 **scenario 本身畸形**的情况。
        //     → 一旦 scenario.manifest 是 undefined，
        //       兜底块**自己也抛异常** →
        //       整个错误变成**未捕获异常**（用户看到白屏，而不是错误提示）。
        //   → 这违背了「兜底必须比被兜底的更可靠」这条原则。
        //
        //   ★★ 修法：取值全部**防御式**，
        //     拿不到就用降级值（scenarioId 用字符串常量兜底）。
        scenarioId: scenario?.manifest?.id ?? 'unknown',
        ok: false,
        steps: [],
        finalValue: undefined,
        totalLatencyMs: Date.now() - t0,
        // ★ usage 照常统计 —— 已经烧掉的 token 不能因为异常而不算数
        usage: this.budget?.getUsage(),
        error: { code, message },
      }
    }
  }

  /**
   * ★ 场景执行的**内部实现** —— 真正的步骤循环在这里。
   *
   * ★★ 为什么把它单独拆出来：
   *   异常兜底需要包住**整个**执行过程，
   *   而 `run()` 本身还有一段「预算解析 + emit 定义」的前置逻辑，
   *   那些逻辑抛错同样要被兜住。
   *   → 拆成两层：`run()`（兜底）+ `runInner()`（实现）。
   */
  private async runInner(
    scenario: LoadedScenario,
    onEvent?: (e: RunnerEvent) => void,
  ): Promise<RunResult> {
    const t0 = Date.now()

    // ★★★ 预算配置解析（第二十二轮新增 / 第二十六轮按档位分档）★★★
    //
    // ★ 优先级：调用方传入 > 场景 manifest 的 `budget:` 段 > 档位预设 > 引擎默认。
    //   与 preflight / sanity 的优先级规则一致。
    //
    // ★★ 为什么要在 run() 里（而不是构造函数里）解析：
    //   manifest 里的预算是**场景级**的，而 Runner 实例可能跑多个场景。
    //   在构造函数里读的话，预算会「粘」在第一个场景上 ——
    //   这是典型的「状态泄漏到下一次运行」。
    //
    // ★★ 第二十六轮修正：档位预设必须参与这条链。
    //   原来只有「manifest > 引擎默认」，而引擎默认是按 2B 标定的 120000 ——
    //   在 9B 机器上太松（失控），在 0.8B 机器上太紧（跑不完）。
    const resolvedBudget: Required<BudgetOptions> = resolveBudget(
      this.opts.budget,
      scenario.budget ?? null,
      this.opts.modelTier,
    )
    this.budget = new BudgetGuard(resolvedBudget)

    const emit = (e: RunnerEvent) => {
      try {
        onEvent?.(e)
      } catch {
        /* UI 回调异常不能影响主流程 */
      }
      this.opts.onProgress?.(e.message ?? '', e.detail)
    }

    // 步骤输出登记表 —— 同时服务于模板渲染和 ctx.upstream
    const stepValues: Record<string, unknown> = {}
    const stepOutputs: Record<string, string> = {}
    const results: StepResult[] = []

    // ★★★ 预算配置合法性检查（第二十二轮新增）★★★
    //
    // ★ 为什么在流程开始前就验：
    //   一个 `maxSteps: 0` 的配置会让流程一步都跑不了，
    //   而错误发生在「第一步就撞上限」时，用户看到的是
    //   「超出步骤上限」而不是「配置写错了」——
    //   后者才是真正该修的东西。
    const budgetErr = this.budget.validate()
    if (budgetErr) {
      emit({
        type: 'check_fail',
        // ★ 第四十一轮：带上结构化错误码 → 翻译层按码查表，不再靠文案匹配
        code: 'BUDGET_CONFIG_INVALID',
        message: '预算配置无效，已中止',
        detail: budgetErr,
      })
      return this.fail(
        scenario,
        results,
        t0,
        'BUDGET_CONFIG_INVALID',
        `预算配置无效：${budgetErr}`,
        emit,
        this.budget.getUsage(),
      )
    }

    // ★★★ 流程开始前：设备能力预检（第二十六轮新增）★★★
    //
    // ★★★ 这是把 `minModelTier` 从「声明」变成「有效约束」的地方：
    //   两个场景包的 manifest 里都写了 `minModelTier: small`，
    //   但在接线之前，全项目没有任何一处消费它 ——
    //   用户用 0.8B 档点「合同审查」，流程照跑，
    //   直到输出被截断才失败（R19：从未生效的约束比没有约束更危险）。
    //
    // ★★ 为什么放在输入预检**之前**：
    //   档位不够是「设备能力问题」，比「文件内容问题」更根本 ——
    //   文件再完美，0.8B 也装不下合同精查的输出。
    //   → 先说最根本的那个。
    const cap = checkCapability({
      currentTier: this.opts.modelTier,
      minModelTier: scenario.manifest.minModelTier,
      strict: this.opts.strictCapability,
      // ★ 第二十七轮：设备档位天花板 —— 超出即阻断
      tierCeiling: this.opts.tierCeiling,
      // ★★★★ 第四十轮：物理内存门槛（manifest 的 minRamGB）
      //   之前是空承诺 —— 三个场景都声明了 minRamGB: 6，但没人消费。
      minRamGB: scenario.manifest.minRamGB,
      totalMemoryGB: this.opts.totalMemoryGB,
      // ★★★★★ 第五十轮：计算后端约束（manifest 的 excludeBackends）★★★★★
      //   之前是空承诺 —— 四个场景都声明了 backends，但没人消费。
      //   → 现在接上：场景可以声明「这个场景在纯 CPU 上别跑」，
      //     命中时**警告**（不阻断 —— CPU 也能跑，只是慢）。
      excludedBackends: scenario.manifest.excludeBackends,
      currentBackend: this.opts.currentBackend,
    })
    if (!cap.ok) {
      // ★★★ 天花板被突破时，错误码要**区分开**（第二十七轮新增）★★★
      //   为什么：用户看到「配置不足」时不知道该换小模型，
      //   而看到「超出本机能力」时知道该**关掉占内存的程序**。
      //   → 两种情况的建议完全不同，不能共用一个错误码。
      const isCeiling = this.opts.tierCeiling !== undefined &&
        exceedsCeiling(this.opts.modelTier, this.opts.tierCeiling)
      emit({
        type: 'check_fail',
        // ★ 第四十一轮：能力类失败**必须能与其他失败区分开**
        //   → 用户该做的是「关掉占内存的程序」或「换更小的模型」，
        //     而不是「检查内容质量」。
        code: isCeiling ? 'TIER_CEILING_EXCEEDED' : 'CAPABILITY_INSUFFICIENT',
        message: isCeiling
          ? '当前模型超出这台电脑的能力，已中止'
          : '当前设备配置不足以运行这个场景，已中止',
        detail: cap.issues.map((i) => i.message).join('; '),
      })
      return this.fail(
        scenario,
        results,
        t0,
        isCeiling ? 'TIER_CEILING_EXCEEDED' : 'CAPABILITY_INSUFFICIENT',
        isCeiling
          ? `当前模型超出这台电脑的能力，流程未执行：\n` +
            cap.issues.map((i) => `  - ${i.message}`).join('\n')
          : `当前设备配置不足以运行这个场景：\n` +
            cap.issues.map((i) => `  - ${i.message}`).join('\n'),
        emit,
        this.budget.getUsage(),
      )
    }
    if (cap.issues.length > 0) {
      // ★★★ 默认是「警告并继续」—— 见 checkCapability 的注释：
      //   档位不够只是「可能做不好」，不是「必然做不对」。
      //   对电脑小白来说，「这次做得差但有结果」好过「什么都做不了」。
      emit({
        type: 'check_warn',
        message: '当前模型可能处理不好这个场景',
        detail: cap.issues.map((i) => i.message).join('; '),
      })
    }

    // ★★★ 流程开始前：输入预检 ★★★
    //
    // ★ 为什么放在最前面：
    //   输入坏了却照样往下跑 → 每一步的输出单独看都「合法」，
    //   流程走完了，结果是垃圾，而且**没有任何一层会报错**。
    //   → 必须在第一个 token 花出去之前就拦下来。
    const pre = this.preflight(scenario)
    if (!pre.ok) {
      emit({
        type: 'check_fail',
        // ★ 第四十一轮：输入问题 → 用户该做的是「换个文件」
        code: 'PREFLIGHT_FAILED',
        message: '输入检查未通过，已中止',
        detail: pre.issues.map((i) => i.message).join('; '),
      })
      return this.fail(
        scenario,
        results,
        t0,
        'PREFLIGHT_FAILED',
        `输入检查未通过，流程未执行：\n` +
        pre.issues.map((i) => `  - ${i.message}`).join('\n'),
        emit,
      )
    }
    if (pre.issues.length > 0) {
      emit({
        type: 'check_warn',
        message: '输入检查有提醒',
        detail: pre.issues.map((i) => i.message).join('; '),
      })
    }

    // 执行队列 —— branch 步骤会改写它
    const queue: LoadedStep[] = [...scenario.steps]
    let cursor = 0
    let guard = 0

    while (cursor < queue.length) {
      if (++guard > 1000) {
        return this.fail(
          scenario,
          results,
          t0,
          'RUNNER_LOOP',
          '场景步骤超过 1000 次，可能是 branch 形成了死循环',
          emit,
        )
      }

      const step = queue[cursor]!
      const stepId = step.id

      // ★★★ 预算检查点（第二十二轮新增）★★★
      //
      // ★★★ 为什么在「发请求之前」而不是「之后」：
      //   预算超了之后再检查 = 「多做了一步才说超了」。
      //   那一步可能又花了几千 token 和几十秒 ——
      //   对离线产品来说，那就是用户在干等。
      //   → 必须在花钱之前拦。
      const budgetViolation = this.budget.checkBeforeStep(stepId)
      if (budgetViolation) {
        emit({
          type: 'check_fail',
          // ★ 第四十一轮：撞预算 → 用户该做的是「缩短输入 / 换更轻的场景」
          code: budgetViolation.code,
          message: '超出运行预算，已停止',
          detail: budgetViolation.message,
        })
        return this.fail(
          scenario,
          results,
          t0,
          budgetViolation.code,
          budgetViolation.message,
          emit,
          this.budget.getUsage(),
          // ★ 第二十六轮：预算类失败走降级交付 ——
          //   前面的脚本步骤（读文件 / 规则扫描）产出物是干净的，不该被丢掉。
          { stepValues, scenario, cursor },
        )
      }

      this.budget.recordStep()
      emit({ type: 'step_start', stepId, message: `开始步骤 ${stepId}` })

      const res = await this.runStep(step, scenario, stepValues, stepOutputs, emit)
      results.push(res)

      if (!res.ok) {
        emit({
          type: 'step_fail',
          stepId,
          message: `步骤 ${stepId} 失败`,
          detail: res.error?.message,
        })
        // ★★★★★ 第二十一轮修正：步骤失败也必须发 `scenario_end` ★★★★★
        //
        // ★★★ 这是**最主要**的失败路径 —— 模型输出没通过校验时走的就是这里。
        //   原来它直接 `return`，不发终止事件 ——
        //   前端会一直转圈，用户以为软件卡死了。
        //
        // ★★★ 为什么第十九轮只修了一半：
        //   那一轮把「静默重试 = 用户以为软件卡住」列为必须修的问题，
        //   给重试补了 `step_retry` 事件；
        //   但**流程的终点**（无论成功还是失败）没有统一的事件出口 ——
        //   于是「最终失败」仍然对用户不可见。
        //
        // ★★ 修法：统一走 `fail()`，由它负责发终止事件。
        //   → 成功与失败**都有** `scenario_end`，前端只需认这一个信号。
        //
        // ★★★ 第二十六轮：预算类失败也要能降级交付。
        //   LLM 调用级预算检查（checkBeforeLLMCall）失败时，
        //   错误是以 StepResult 的形式返回的（而不是直接 fail），
        //   → 所以这里必须把预算码也传下去，
        //     否则「模型调用前撞预算」这条最常见的路径不会降级。
        return this.fail(
          scenario,
          results,
          t0,
          res.error?.code ?? 'STEP_FAILED',
          res.error?.message ?? `步骤「${stepId}」失败`,
          emit,
          this.budget.getUsage(),
          { stepValues, scenario, cursor },
        )
      }

      // 登记输出
      stepValues[stepId] = res.value
      if (step.output) stepOutputs[stepId] = step.output

      emit({
        type: 'step_ok',
        stepId,
        message: `步骤 ${stepId} 完成`,
        detail: `${res.latencyMs}ms${res.attempts > 1 ? `，重试 ${res.attempts - 1} 次` : ''}`,
      })

      // branch 步骤：改写队列
      if (step.type === 'branch') {
        const next = this.resolveBranch(step, res.value)
        cursor = this.applyBranch(queue, step, cursor, next)
        continue
      }

      cursor++
    }

    const last = results[results.length - 1]

    // ★★★ 流程结束时：跨步骤全局一致性审计 ★★★
    //
    // ★ 为什么必须在最后做：
    //   逐步校验只能发现「某一步自己不对」，
    //   发现不了「每一步自己都对，但合起来是错的」。
    //   最典型的：步骤 1 编造了一条不存在的项目，
    //   步骤 2 忠实复制 → 步骤 2 的业务规则对照的是步骤 1 的输出，
    //   两步都通过 → 错误被下游**放大并确认**。
    if (!this.opts.disableAudit) {
      const audit = auditConsistency(
        results
          .filter((r) => r.ok && r.value !== undefined)
          .map((r) => ({ stepId: r.stepId, value: r.value })),
        {
          // ★ 第四十一轮：传入上游步骤产出（那才是真正的原文）
          inputText: this.extractInputText(stepValues),
          scenarioId: scenario.manifest.id,
        },
      )
      if (!audit.ok) {
        emit({
          type: 'check_fail',
          // ★ 第四十一轮：一致性失败 → 内容不合格 → 该换模型或改内容
          code: 'AUDIT_FAILED',
          message: '结果一致性检查未通过',
          detail: audit.issues.map((i) => i.message).join('; '),
        })
        return this.fail(
          scenario,
          results,
          t0,
          'AUDIT_FAILED',
          `结果一致性检查未通过：\n` +
          audit.issues.map((i) => `  - ${i.message}`).join('\n'),
          emit,
          this.budget.getUsage(),
        )
      }
      const warns = audit.issues.filter((i) => i.level === 'warning')
      if (warns.length > 0) {
        emit({
          type: 'check_warn',
          message: '结果一致性检查有提醒',
          detail: warns.map((i) => i.message).join('; '),
        })
      }
    }

    // ★ 第四十一轮：成功路径显式标终态
    //   → 翻译层靠它区分「全部完成」（绿）vs「失败」vs「降级交付」
    //   ★ 用 `outcome` 而不是 `code` —— 成功不是错误码
    emit({ type: 'scenario_end', outcome: 'ok', message: '场景执行完成' })

    // ★★★ 可观测性指标（第二十二轮新增）★★★
    //
    // ★ 对齐 FinOps guardrails 的 metrics 清单：
    //   - cost per completed task → 本项目无 API 账单，用 token 数代替
    //   - budget-hit rate → 由失败时的 error.code 判定
    //   - retries per task → usage.retries
    //   - steps per task → usage.steps
    //   - tool-call 分布 → usage.perTool
    //
    // ★★ 为什么必须记在**成功路径**上：
    //   只记失败路径的话，统计出来的「平均 token 消耗」全是失败的消耗，
    //   而失败的消耗通常远高于成功 —— 拿它调预算会调错方向。
    const usage = this.budget.getUsage()
    return {
      scenarioId: scenario.manifest.id,
      ok: true,
      steps: results,
      finalValue: last?.value,
      totalLatencyMs: Date.now() - t0,
      usage,
      // ★★★ 第三十轮：把场景产出物一并带回（按输出名索引）★★★
      //
      //   ★ 为什么需要：
      //     论文润色给两份文件（润色结果 + 改动报告），
      //     而界面只给路径 → 用户要「核对改动」必须先打开文件。
      //   ★ 为什么用**输出名**而不是步骤 id：
      //     输出名是场景对外的契约，步骤 id 是内部实现细节。
      outputs: this.collectOutputs(scenario, results, stepValues),
    }
  }

  /**
   * ★★★ 收集场景产出物（第三十轮新增）
   *
   * ★★★ 只收集**调用方点名要的**输出名 ——
   *   详见 `RunnerOptions.exposeOutputs` 的注释：
   *   「哪些产出给用户看」是展示层的关切，不该由引擎替所有人决定。
   *
   * ★★★ 第三十轮实测踩到的两个坑（都记在这里，避免重蹈）：
   *
   *   坑 ① 「只按 output 名过滤」不够 ——
   *     foreach 步骤声明的 `output: polished_paragraphs` 是**循环结果数组**，
   *     属于流程内部中间态，不该进预览。
   *
   *   坑 ② 「只收顶层步骤的 output」也不够 ——
   *     `paper_split` 是顶层 script 步骤，它声明了 output（供下游引用），
   *     但它装着**整篇论文**，进预览会把面板撑爆。
   *     → 显式点名是唯一干净的解法。
   *
   * ★★★ 隐私边界：
   *   这些内容只随返回值回到当前界面，
   *   **绝不**进用量上报、**绝不**落盘。
   *   → 用量上报的字段集合由 `buildUsageReport` 白名单强制，
   *     那里根本没有 outputs 这一项。
   */
  private collectOutputs(
    scenario: LoadedScenario,
    results: StepResult[],
    stepValues: Record<string, unknown>,
  ): Record<string, unknown> {
    const outputs: Record<string, unknown> = {}
    if (this.exposeOutputs.length === 0) return outputs

    for (const r of results) {
      if (!r.ok) continue
      const declared = scenario.steps.find((d) => d.id === r.stepId)
      if (!declared?.output) continue
      // ★ 只回传点名要的
      if (!this.exposeOutputs.includes(declared.output)) continue
      const v = stepValues[r.stepId]
      if (v === undefined) continue
      outputs[declared.output] = v
    }
    return outputs
  }

  /**
   * ★★ 输入预检 —— 流程开始前（参数层）
   *
   * ★ 第十八轮实测踩出来的修正：
   *   最初这里检查的是「输入里的文本内容」，
   *   但真实链路里 `input` 只有**文件路径**，
   *   原始文本是 `read_file` 脚本步骤读出来的。
   *   → 在流程开始前根本拿不到内容，检查路径字符串毫无意义。
   *
   *   正确的分工：
   *     流程开始前 → 检查**参数**（路径为空/相对路径/穿越）
   *     read_file 之后 → 检查**内容**（空/截断/乱码），见 tools.ts
   *
   * ★ 这不是「实现细节」，是**拦截点的必然位置** ——
   *   「文件是空的」这件事只有在读完文件后才知道。
   */
  private preflight(scenario: LoadedScenario): { ok: boolean; issues: ValidationIssue[] } {
    if (this.opts.disablePreflight) return { ok: true, issues: [] }

    // 参数层检查
    const paramResult = preflightParams(this.opts.input)
    if (!paramResult.ok) return paramResult

    // 内容层检查 —— 只有当 input 里**直接带了文本**时才做
    //（比如调用方直接把简历正文塞进 input.raw_text 的场景）
    //
    // ★★★★ 第四十一轮修正：这里**不能**用 `extractInputText()` ★★★★
    //
    //   ★★★ 为什么：
    //     `extractInputText()` 的职责是「给 sanity / audit 找**比对基准**」，
    //     它会**排除文件路径**（路径不是正文）。
    //     而这里的职责不同：「**input 里有没有直接带的正文**」——
    //     如果 input 里只有 `{file: 路径, target_role: '后端开发工程师'}`，
    //     那么「最长的非路径字符串」是 `target_role`（7 个字），
    //     → 它会被当成正文去查「内容只有 7 个字，少于下限 30」→ **误报**。
    //
    //   ★★ 这就是「**一个函数被两处用，含义却不同**」的典型后果：
    //     修好一处，另一处就坏了 —— 而报错还指向完全不相干的地方。
    //
    //   → 修法：这里**只认「input 里明确带着正文」**的情况。
    //     判据是「有一段**不像路径**、且足够长**的文本」。
    const text = this.extractInlineBodyText()
    if (text === undefined) return { ok: true, issues: [] }

    const fileName = typeof this.opts.input?.['file'] === 'string'
      ? (this.opts.input['file'] as string)
      : undefined

    // ★ 优先级：调用方显式传入 > 场景 manifest 里配的 > 空
    //   场景作者在 manifest 里写了 preflight: 段就应该生效，
    //   否则「配置了却不生效」又是一个空承诺。
    const cfg = this.opts.preflight ?? scenario.preflight ?? {}

    return preflightInput(
      { text, source: fileName ? `文件 ${fileName}` : undefined, fileName },
      cfg,
    )
  }

  // ── 单步执行 ───────────────────────────────────────────────

  private async runStep(
    step: LoadedStep,
    scenario: LoadedScenario,
    stepValues: Record<string, unknown>,
    stepOutputs: Record<string, string>,
    emit: (e: RunnerEvent) => void,
    /**
     * ★★ 循环上下文（第二十八轮新增）
     *
     * ★ 只有在 foreach 的 body 里才有值 —— 普通步骤传 undefined。
     * ★ 存在这里而不是别的机制，是为了**只有一处**能决定
     *   「模板变量表长什么样」—— 否则「循环变量怎么注入」会在
     *   多处各写一遍，迟早漂移。
     */
    loopCtx?: LoopContext,
    /**
     * ★★ 重试次数覆盖（第二十八轮新增）—— 由 foreach 传给 body 里的 llm 步骤
     */
    maxRetriesOverride?: number,
  ): Promise<StepResult> {
    const t0 = Date.now()
    try {
      if (step.type === 'script') {
        const v = await this.runScript(
          step as ScriptStep,
          scenario,
          stepValues,
          stepOutputs,
          loopCtx,
        )
        return {
          stepId: step.id,
          ok: true,
          value: v,
          attempts: 1,
          latencyMs: Date.now() - t0,
          degraded: false,
        }
      }

      if (step.type === 'branch') {
        // branch 的判断依据来自 basedOn 指向的那一步的输出
        //
        // ★★★ 第二十八轮修正：改用**共享解析器** `resolveStepRefBase`。
        //   原来只认步骤 id（`stepValues[basedOn.split('.')[0]]`），
        //   场景里写输出名（如 `scan_rules.highCount`，
        //   而步骤 id 是 `scan_rules`、输出名是 `rule_scan`）就查不到 →
        //   分支判断**静默走 default 路径**（不报错，只是走错路）。
        //
        // ★★★ 后果的严重性（比 foreach 那个还隐蔽）：
        //   foreach 查不到会**报错**（用户看得见）；
        //   branch 查不到会**走默认分支**（用户看不见，只看到结果不对）。
        //   → 「看起来对但其实错了」的老问题。
        const basedOn = (step as BranchStep).basedOn
        const src = resolveStepRefBase(basedOn, { stepValues, stepOutputs })
        return {
          stepId: step.id,
          ok: true,
          value: src,
          attempts: 1,
          latencyMs: Date.now() - t0,
          degraded: false,
        }
      }

      // ★★★★ foreach —— 对一组元素重复执行 body（第二十八轮新增）
      if (step.type === 'foreach') {
        return await this.runForEach(
          step as LoadedForEachStep,
          scenario,
          stepValues,
          stepOutputs,
          emit,
        )
      }

      return await this.runLLM(
        step as LoadedLLMStep,
        scenario,
        stepValues,
        stepOutputs,
        emit,
        loopCtx,
        maxRetriesOverride,
      )
    } catch (e) {
      // ★★★ 第二十六轮修正：预算类错误必须保留自己的错误码 ★★★
      //
      // ★★★ 这是一个**真实的死代码**（写的时候以为接上了，其实没接）：
      //   `runScript` 在工具调用撞预算时，把 `budgetCode` 挂到 Error 上抛出，
      //   但这里的 catch **完全没读它** ——
      //   所有异常都被压成 `STEP_EXCEPTION`。
      //
      // ★★ 后果（不是「不好看」，是功能缺失）：
      //   工具级预算错误（BUDGET_REPEAT_CALL / BUDGET_TOOL_CAP_EXCEEDED 等）
      //   在这里被伪装成普通异常 → `fail()` 的 `isBudgetErrorCode` 判定为 false
      //   → **不会降级交付** → 用户什么都拿不到。
      //   而降级交付恰恰是这类错误最该做的事
      //   （重复调用说明前一步已成功，只是后续被拦）。
      //
      // ★★ 修法：优先取 `budgetCode`，没有再退回通用码。
      const budgetCode = (e as Error & { budgetCode?: string }).budgetCode
      // ★★★★ 第四十轮：也读 `errorCode`
      //   工具未注册 / 用户拒绝权限 / 工具执行失败 ——
      //   这三类都有**各自专属**的诊断文案（见 diagnostic-view.ts），
      //   压成 `STEP_EXCEPTION` 就等于把「能自诊断」变成「不能自诊断」。
      const explicitCode = (e as Error & { errorCode?: string }).errorCode
      return {
        stepId: step.id,
        ok: false,
        error: {
          code: budgetCode ?? explicitCode ?? 'STEP_EXCEPTION',
          message: (e as Error).message,
        },
        attempts: 1,
        latencyMs: Date.now() - t0,
        degraded: false,
      }
    }
  }

  // ── foreach 步骤 ───────────────────────────────────────────

  /**
   * ★★★★ 执行一个 foreach 步骤（第二十八轮新增）
   *
   * 【它为什么必须存在】
   *
   *   论文润色的核心约束是「模型只在**一个段落**的尺度上工作」：
   *     - 2B 模型改不动长文本（5000 字会「看起来通顺但内容丢了」）
   *     - 用户要的是润色不是重写（论点/数据/引文一个字都不能变）
   *     - 学术写作要求「每一处改动都要能解释」
   *
   *   → 必须是「分块（确定性） → 逐块润色（模型） → 聚合（确定性）」。
   *
   * 【三条设计决策】
   *
   *   ① **循环变量在独立命名空间里**
   *     `itemVar`（默认 `item`）注入到模板变量表的**顶层**，
   *     而不是塞进 `stepValues` ——
   *     因为 `stepValues` 是「步骤 id → 输出」的登记表，
   *     往里塞 `item` 会让它看起来像一个步骤输出，
   *     而 `{{item.body}}` 这种写法在别处不成立 → 认知污染。
   *
   *   ② **body 在局部作用域里跑**
   *     body 的步骤不写进外层 `stepValues` ——
   *     否则第 N 轮的输出会覆盖第 N-1 轮的，
   *     而下游 `{{steps.xxx.value}}` 拿到的会是**最后一轮**的值，
   *     语义完全不对（论文润色要的是**每一段**的润色结果）。
   *     → 每轮的结果收集到 `results` 数组里，按顺序对应。
   *
   *   ③ **body 的每一步都要计入全局预算**
   *     `recordStep` / `checkBeforeLLMCall` 都走全局 budget ——
   *     否则「1 个 foreach × 30 段」会绕过 maxSteps 与 token 预算，
   *     那正是第二十二轮预算机制要防的「失控运行」。
   */
  private async runForEach(
    step: LoadedForEachStep,
    scenario: LoadedScenario,
    stepValues: Record<string, unknown>,
    stepOutputs: Record<string, string>,
    emit: (e: RunnerEvent) => void,
  ): Promise<StepResult> {
    const t0 = Date.now()

    // ── 取 items ───────────────────────────────────────────
    const items = this.resolveForEachItems(step, stepValues, stepOutputs)
    if (!Array.isArray(items)) {
      // ★★★ 报错要把**能用的名字**列出来 —— 第二十八轮修正
      //
      //   原来只说「检查上游步骤的 output 名」——
      //   对小白用户等于没说（他不知道 output 名是什么，
      //   也不知道该填步骤 id 还是产物名）。
      //   → 直接列出上游所有可引用的名字，一眼就能看出自己填错了什么。
      const available = listStepRefNames({ stepValues, stepOutputs })
      return {
        stepId: step.id,
        ok: false,
        error: {
          code: 'FOREACH_ITEMS_INVALID',
          message:
            `步骤「${step.id}」的数据来源「${step.items}」不是一个数组。\n` +
            `  → 可以引用的上游步骤：${available.length > 0 ? available.join('、') : '（没有上游步骤）'}\n` +
            `  → 写法示例：<步骤名>.<字段名>，字段名要用工具实际返回的字段（不是猜的）。`,
        },
        attempts: 1,
        latencyMs: Date.now() - t0,
        degraded: false,
      }
    }

    if (items.length === 0) {
      // ★ 空数组不是错误 —— 它就是「没有要处理的东西」。
      //   但必须**明确**返回空数组，而不是 undefined，
      //   否则下游会拿到 undefined 然后在别处炸掉。
      return {
        stepId: step.id,
        ok: true,
        value: [],
        attempts: 1,
        latencyMs: Date.now() - t0,
        degraded: false,
      }
    }

    // ★★★★★ 第四十一轮：**运行期**兜底 —— body 里出现 branch 就地拒绝 ★★★★★
    //
    //   ★★★ 为什么已经有加载期校验，还要这一层：
    //     加载期校验（manifest-loader）覆盖的是「从 YAML 加载的场景」——
    //     而 Runner 是**公开 API**，场景包可以从任何地方构造
    //     （测试、脚本、未来可能的第三方场景包）。
    //     → 只靠加载期 = 「换个入口就绕过」。
    //
    //   ★★★ 为什么必须在**运行期**拦（而不是让 branch 静默失效）：
    //     实测：body 里放 branch + 两个分支目标步骤 →
    //       工具调用 ["pathTravel","pathOffice","pathTravel","pathOffice"]
    //       ok = true            ← ★★ 流程**报成功**
    //     每项都跑完了两条路，产出「每张发票都填了所有类别的表」，
    //     金额科目全错，而界面显示「完成」。
    //     → 这是本项目最危险的一类缺陷：**看起来对但其实错了**。
    //
    //   ★★ 两条防线都要有：
    //     加载期 → 场景作者**开发时**就撞到，报错精确、没烧 token
    //     运行期 → 万一绕过加载期，**绝不静默产出错误结果**
    const badBody = step.body.find((b) => b.type === 'branch' || b.type === 'foreach')
    if (badBody) {
      return {
        stepId: step.id,
        ok: false,
        error: {
          code: 'FOREACH_BODY_INVALID',
          message:
            `步骤「${step.id}」的循环体里不允许出现 ${badBody.type} 步骤` +
            `（id 是「${badBody.id}」）。\n` +
            (badBody.type === 'branch'
              ? `  → 原因：分支靠改写顶层步骤队列实现，循环体是另一个队列 —— ` +
                `放进去之后每项都会把所有分支都跑一遍，而且流程仍显示成功。\n` +
                `  → 改法：把「分类 → 走不同路」放到循环外面` +
                `（先分类，再对每一类各起一个循环）。`
              : `  → 原因：嵌套循环后实际步数变成「外层项数 × 内层项数」，` +
                `预算里的 maxSteps 就失去意义了。\n` +
                `  → 改法：把两层循环拆成两个前后相继的循环。`),
        },
        attempts: 1,
        latencyMs: Date.now() - t0,
        degraded: false,
      }
    }

    const itemVar = step.itemVar ?? 'item'
    const results: unknown[] = []
    const keepGoing = step.onError === 'keepGoing'

    emit({
      type: 'step_start',
      stepId: step.id,
      message: `开始处理 ${items.length} 项`,
    })

    for (let i = 0; i < items.length; i++) {
      const item = items[i]

      // ★★★★★ 第五十轮：**只处理目标单元**（会话层的「再改一下第二段」）★★★★★
      //
      //   ★★★ 为什么必须在引擎里做，而不是「先跑完再挑一个」：
      //     30 段的论文重跑第 2 段 → 完整跑要 30 次模型调用；
      //     而只跑第 2 段 → **1 次调用**。
      //     → 省 token、省时间 = 用户体验的根本差别。
      //
      //   ★★ 未重跑的那几项**沿用上一次的产出**（不重新计算）：
      //     否则结果会是「第 2 段新的 + 其余旧的」，
      //     而旧的那些是**模型重新生成的**（浪费且不一致）。
      //     → 沿用 = 结果与上一轮**完全一致**，只有第 2 段变了。
      const onlyUnit = this.opts.onlyUnit
      if (onlyUnit && onlyUnit.stepId === step.id) {
        const targetIdx = onlyUnit.ordinal - 1
        if (i !== targetIdx) {
          // ★ 沿用上一轮的这项产出
          //
          // ★★ 关键：**原样保留对象**，不能提取文本 ——
          //   foreach 的产出是**结构化对象**（如 `{解释, 关键点}`），
          //   而 `extractProducedText` 只返回**字符串** →
          //   → 沿用后结果变成纯文本 → 结构丢了 → 下游拿不到字段。
          //   → ★ 第一版就是这么写的 → 沿用完全失效（6 次调用而不是 1 次）。
          const prev = Array.isArray(onlyUnit.previous)
            ? onlyUnit.previous[i]
            : undefined
          if (prev !== undefined && prev !== null && prev !== '') {
            results.push(prev)
            emit({
              type: 'step_start',
              stepId: step.id,
              message: `沿用第 ${i + 1} / ${items.length} 项（上次的结果）`,
              detail: '这次只重跑你指定的那一项',
            })
            emit({
              type: 'step_ok',
              stepId: step.id,
              message: `沿用第 ${i + 1} 项`,
            })
            continue
          }
          // ★★ 拿不到上一轮的产出 → **不能假装沿用**
          //   （那会产出「空项」，而空项会被下游当成真的结果）
          //   → 老实跑这一项。
        }
      }

      // ★★★ 预算检查点 —— 在**每一轮**之前（不是只在 foreach 之前）
      //
      //   ★★ 为什么必须每一轮都查：
      //     30 段的论文，每段一次模型调用 ≈ 30 × 2500 = 75000 tokens。
      //     2B 档的预算是 120000 —— 够跑。
      //     但 100 段的论文就是 250000 tokens → **必然超预算**。
      //     → 只在 foreach 开头查一次的话，超预算会等到全部跑完才发现，
      //       而那时用户的机器已经卡了十几分钟。
      //     → 必须在每一轮之前拦。
      const budgetViolation = this.budget.checkBeforeStep(`${step.id}[${i}]`)
      if (budgetViolation) {
        return {
          stepId: step.id,
          ok: false,
          error: {
            code: budgetViolation.code,
            message:
              budgetViolation.message +
              `\n  → 已完成 ${i} / ${items.length} 项。` +
              // ★ 第四十七轮：文案**去掉场景语义** ——
              //   「论文太长」是**论文场景**的事，而这里是**通用引擎**。
              //   → 换成人人能懂的通用表述。
              `\n  → 内容太长时，可以先拆成几份分别处理。`,
          },
          attempts: 1,
          latencyMs: Date.now() - t0,
          degraded: false,
        }
      }

      // ── 本轮的局部作用域 ────────────────────────────────
      //
      // ★★★ 只把**上游**步骤的输出传进来，不把上一轮的传进来 ——
      //   上一轮的结果没有理由影响这一轮（段落之间是独立的）。
      const localValues: Record<string, unknown> = { ...stepValues }
      const localOutputs: Record<string, string> = { ...stepOutputs }

      let itemOk = true
      let lastErr = ''
      let lastValue: unknown = undefined

      // ★★★★ 第四十轮新增：**循环内进度事件**
      //
      // ## 为什么必须有（这是一个真实的体验缺陷）
      //
      // foreach 循环体内部原本**不发出任何进度事件** ——
      // 用户在界面上只看到一次「正在润色段落…」，
      // 然后在**整个循环结束前**屏幕一动不动。
      //
      // 实测规模（本机 2B 模型 ~110 tok/s）：
      //   单段最坏 1600 tokens ÷ 110 tok/s ≈ 14.5s
      //   30 段论文 → 最坏 **7.3 分钟**的完全无反馈等待
      //
      // → 「普通设备流畅」不只是「跑得快」，还有「**别让人以为卡死了**」。
      //
      // ## 为什么发「每项一次」而不是「每次 LLM 调用一次」
      //
      // 每项只发一条，30 段 = 30 条进度 ——
      // 不刷屏，且能明确告诉用户「第几段 / 共几段」。
      // ★ 更细的粒度（每 token）留给流式输出（见 llm.ts 的 onDelta）。
      emit({
        type: 'step_start',
        stepId: step.id,
        message: `处理第 ${i + 1} / ${items.length} 项`,
        detail: itemPreview(item),
      })

      for (const bodyStep of step.body) {
        // ★ body 里的每个步骤都要计入全局步骤数
        this.budget.recordStep()

        const res = await this.runStep(
          bodyStep,
          scenario,
          localValues,
          localOutputs,
          emit,
          { itemVar, item, itemIndex: i },
          step.maxItemRetries,
        )

        if (!res.ok) {
          itemOk = false
          lastErr = res.error?.message ?? `第 ${i + 1} 项的步骤「${bodyStep.id}」失败`
          lastErr =
            `处理第 ${i + 1} / ${items.length} 项时失败：${lastErr}`
          break
        }

        localValues[bodyStep.id] = res.value
        if (bodyStep.output) localOutputs[bodyStep.id] = bodyStep.output
      }

      if (!itemOk) {
        if (!keepGoing) {
          // ★★ 默认中止 —— 漏掉一段 = 用户的论文里有一段没被润色，
          //   而用户**不知道**（产出物看起来是完整的）。
          //   → 这正是我们一路在消灭的「看起来对但其实错了」。
          return {
            stepId: step.id,
            ok: false,
            error: {
              code: 'FOREACH_ITEM_FAILED',
              message:
                lastErr +
                `\n  → 已完成 ${i} / ${items.length} 项，其余项未处理。\n` +
                `  → 为了不给你一份「看起来完整、实际漏了内容」的结果，` +
                `这里选择中止。`,
            },
            attempts: 1,
            latencyMs: Date.now() - t0,
            degraded: false,
          }
        }
        // keepGoing：失败项用 null 占位（★ 显式标注，不静默吞掉）
        results.push(null)
        emit({
          type: 'check_warn',
          stepId: step.id,
          message: `第 ${i + 1} 项没通过检查，已跳过`,
          detail: lastErr,
        })
        continue
      }

      // ★ 本项的产出 = body 里**最后一个**步骤的输出
      //   （约定：body 的最后一步是「这一项的最终结果」）
      const lastBodyStep = step.body[step.body.length - 1]
      lastValue = lastBodyStep ? localValues[lastBodyStep.id] : item

      // ★★★ 字数守恒护栏（第二十八轮新增）★★★
      //
      //   ★★★ 为什么放在**引擎**里而不是场景的业务规则里：
      //     业务规则写在 manifest 的 YAML 里，只能校验「模型输出是否符合 schema」，
      //     而「润色结果的长度是否偏离原文」需要拿到**原文**做对照 ——
      //     原文在循环变量 `item` 里，业务规则的 ctx.upstream 拿不到它。
      //
      //   ★★★ 为什么用「长度」而不是「语义相似度」：
      //     语义相似度要调模型 → 又是「用模型判断模型」→ 小模型不可靠，
      //     而且它本身会失败（失败了就等于没有护栏）。
      //     → 长度是**免费、确定、永远可用**的信号。
      //
      //   ★★ 阈值 40% 的依据：
      //     正常润色（同义改写、调整语序）长度波动在 ±15% 以内；
      //     而「悄悄重写论点」必然伴随 >40% 的长度变化。
      //     → 40% 在「允许正常润色」与「拦住悄悄重写」之间留足余量。
      const guard = this.checkItemPreserved(item, lastValue, step.guard)
      if (guard) {
        if (!keepGoing) {
          return {
            stepId: step.id,
            ok: false,
            error: {
              code: 'FOREACH_ITEM_GUARD_FAILED',
              message:
                `处理第 ${i + 1} / ${items.length} 项时，内容守恒检查未通过：\n` +
                `  ${guard}\n` +
                `  → 这说明模型不是在做「润色」，而是在悄悄重写内容。\n` +
                `  → 已中止，不会把这份结果交给你。`,
            },
            attempts: 1,
            latencyMs: Date.now() - t0,
            degraded: false,
          }
        }
        results.push(null)
        emit({
          type: 'check_warn',
          stepId: step.id,
          message: `第 ${i + 1} 项的内容变化过大，已跳过`,
          detail: guard,
        })
        continue
      }

      results.push(lastValue)
    }

    emit({
      type: 'step_ok',
      stepId: step.id,
      message: `处理完成 ${results.length} 项`,
      detail: `${Date.now() - t0}ms`,
    })

    return {
      stepId: step.id,
      ok: true,
      value: results,
      attempts: 1,
      latencyMs: Date.now() - t0,
      degraded: false,
    }
  }

  /**
   * ★★ 取 foreach 的数据源 —— 按 `步骤引用.字段路径` 取值
   *
   * ★★★ 第二十八轮修正：改用**共享解析器** `resolveStepRef`，
   *   而不是自己实现一套（第二十八轮之前它只认步骤 id，
   *   导致场景里写输出名 `paper_split.bodyParagraphs` 时查不到 —— 真机实测踩到）。
   *
   * ★ 现在支持三套写法，语义与模板完全一致：
   *   ① `split_paper.bodyParagraphs`      （步骤 id）
   *   ② `paper_split.bodyParagraphs`       （输出名）
   *   ③ `steps.split_paper.value.bodyParagraphs`（显式命名空间）
   */
  private resolveForEachItems(
    step: ForEachStep,
    stepValues: Record<string, unknown>,
    stepOutputs: Record<string, string>,
  ): unknown {
    return resolveStepRef(step.items, { stepValues, stepOutputs })
  }

  /**
   * ★★★ 内容守恒检查 —— 逐项的字数守恒
   *
   * ★★★ 这是 foreach 的**核心护栏**（第二十八轮新增）
   *
   * ★ 判据：
   *   若循环变量是一个「有 body 字段的对象」，
   *   则要求 `|产出文本长度 - 原文长度| / 原文长度 <= 40%`。
   *
   * ★★★ 为什么「有 body 字段」这个条件是必要的：
   *   foreach 是通用能力，循环变量可能是任意结构
   *   （数字、字符串、任意对象）。
   *   → 只有当它**明确带着原文**（字段名 body / text / content / original）
   *     时，才谈得上「守恒」。
   *   → 否则跳过检查，而不是拿「undefined 长度」去算比例。
   *
   * ★★★★ 第二十九轮修正 —— 产出**不一定是字符串** ★★★★
   *
   *   ★★★ 这是一个真机实测抓出来的**真实缺陷**：
   *     原实现第一行是 `if (typeof produced !== 'string') return null` ——
   *     而论文润色的 body 步骤产出一个**结构化对象**
   *     （`{润色后正文, 改动类型, 是否涉及数据或引文}`），
   *     **不是字符串**。
   *     → 护栏对论文润色这个场景**完全失效**，
   *       一次都没真正拦过东西。
   *
   *   ★★ 而且更糟的是**静默失效**：
   *     护栏看起来在那儿（代码存在、逻辑正确），
   *     但因为一个类型判断，它对**唯一使用它的场景**从不生效。
   *     → 这正是「定义了但不接线」的变种（R41 的同族）。
   *
   *   ★★★ 修法：产出文本由**统一函数**提取（extractProducedText），
   *     护栏与聚合都用它 —— 一处定义，不再有「一处认字符串、一处不认」的分叉。
   */
  private checkItemPreserved(
    item: unknown,
    produced: unknown,
    guardCfg?: { mode?: 'preserve' | 'none' | 'ratio'; maxRatio?: number },
  ): string | null {
    // ★★★★★ 第四十一轮：护栏**可以由场景显式关闭** ★★★★★
    //
    //   ★★★ 为什么需要这个开关（第四十一轮实测）：
    //     这条护栏的判据是「润色」的语义 —— 产出长度应与原文接近。
    //     而摘要 / 提炼 / 翻译 / 分类这四类场景，
    //     **产出天然短于原文** → 被拦是必然的。
    //
    //     实测：长文摘要（800 字 → 25 字摘要）被判
    //     `FOREACH_ITEM_GUARD_FAILED`，流程直接失败。
    //     而护栏在**引擎层**、场景包**没有开关** →
    //     场景作者唯一出路是改引擎源码。
    //
    //   ★★ `none` 必须**显式声明**（与 `sanity.skip` 同一纪律）：
    //     自动豁免 = 约束会在某些时候自动失效，且没人知道。
    if (guardCfg?.mode === 'none') return null

    const maxRatio =
      guardCfg?.mode === 'ratio' && typeof guardCfg.maxRatio === 'number' && guardCfg.maxRatio > 0
        ? guardCfg.maxRatio
        : 0.4

    const text = extractProducedText(produced)
    if (text === null) return null
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null

    const obj = item as Record<string, unknown>
    let original: string | undefined
    for (const key of ['body', 'text', 'content', 'original']) {
      const v = obj[key]
      if (typeof v === 'string' && v.trim().length > 0) {
        original = v
        break
      }
    }
    if (!original) return null

    const oLen = original.trim().length
    const pLen = text.trim().length
    if (oLen === 0) return null

    // ★ 产出为空 —— 原文内容丢失（这是最严重的一种）
    //   ★ 第四十七轮：文案**去掉场景语义** ——
    //     「润色结果」是**润色场景**的说法，而这条护栏住在**通用引擎**里，
    //     摘要 / 提炼 / 翻译 / 分类场景都会走到这里。
    if (pLen === 0) return '产出为空 —— 原文内容丢失'

    const ratio = Math.abs(pLen - oLen) / oLen
    if (ratio > maxRatio) {
      return (
        `产出长度偏离原文 ${(ratio * 100).toFixed(0)}%` +
        `（原文 ${oLen} 字 → 产出 ${pLen} 字），超过允许的 ${(maxRatio * 100).toFixed(0)}%` +
        ` —— 这不是「改写」，是重写了内容`
      )
    }
    return null
  }

  // ── 脚本步骤 ───────────────────────────────────────────────
  private async runScript(
    step: ScriptStep,
    scenario: LoadedScenario,
    stepValues: Record<string, unknown>,
    stepOutputs: Record<string, string>,
    loopCtx?: LoopContext,
  ): Promise<unknown> {
    const tool = this.opts.tools[step.tool]
    if (!tool) {
      // ★★★★ 第四十轮：产出 `TOOL_NOT_FOUND` 错误码
      //
      // ★ 之前这里只 `throw new Error(...)`，
      //   上层 catch 把它压成 `STEP_EXCEPTION`（「某一步执行出错」）——
      //   **诊断信息丢失**：用户看到的是笼统提示，
      //   而真相是「场景配置里写了一个不存在的工具名」。
      //   → 这是**场景作者**能修的问题，必须让错误码指向它。
      const err = new Error(
        `未注册的工具「${step.tool}」—— 场景「${scenario.manifest.id}」的步骤「${step.id}」无法执行`,
      ) as Error & { errorCode?: string }
      err.errorCode = 'TOOL_NOT_FOUND'
      throw err
    }

    // ★★★ 2026-12-10：先算 vars —— 门禁必须问**真实路径** ★★★
    //   原来门禁在模板渲染**之前**跑，问的是未渲染的 `{{output.path}}`，
    //   用户既看不懂也无法核对（0.3.1 真机测试报回的新引入问题）。
    const vars = this.buildVars(scenario, stepValues, stepOutputs, loopCtx)

    // 权限门禁
    if (step.requiresPermission) {
      const what = step.permission === 'write' ? '写入' : '访问'
      const rawTarget = String(step.args?.path ?? '')
      // ★ 渲染成真实路径；模板缺失时 renderTemplate 会保留原文（不会变空串）
      const target = rawTarget ? renderTemplate(rawTarget, vars).text : '（未指定路径）'

      if (!this.opts.confirm) {
        // ★★★ 没有确认通道 → 明确失败，绝不静默放行 ★★★
        if (!this.opts.allowUnconfirmedPermission) {
          const err = new Error(
            `步骤「${step.id}」需要${what}权限：${target}\n` +
              `  → 但当前没有确认通道，已拒绝执行（不会替你决定）`,
          ) as Error & { errorCode?: string }
          err.errorCode = 'PERMISSION_CONFIRM_UNAVAILABLE'
          throw err
        }
      } else {
        const q = `步骤「${step.id}」需要${what}：${target}`
        const ans = await this.opts.confirm(q, ['允许', '拒绝'])
        if (ans !== '允许') {
          // ★★★★ 第四十轮：产出 `CANCELLED` 错误码
          //   「用户拒绝了」与「步骤执行失败」是**完全不同**的事 ——
          //   前者用户知道是自己点的，后者用户会以为是软件坏了。
          const err = new Error(`用户拒绝了步骤「${step.id}」的权限请求`) as Error & {
            errorCode?: string
          }
          err.errorCode = 'CANCELLED'
          throw err
        }
      }
    }
    // 模板渲染（vars 已在门禁之前算好 —— 见上面 2026-12-10 的说明）
    const rendered: Record<string, unknown> = {}
    const missing: string[] = []
    for (const [k, v] of Object.entries(step.args ?? {})) {
      if (typeof v === 'string') {
        const r = renderTemplate(v, vars)
        if (r.missing.length) missing.push(...r.missing)
        // ★★★ 第二十一轮：整串就是一个占位符 → 用原始值，保持参数类型
        //
        //   不这么做的话，`clauses: "{{steps.read_contract.value}}"`
        //   会被 stringify 成 JSON **字符串**，
        //   而下游工具期望的是**数组** —— 类型在步骤之间变形了。
        //
        //   ★★ 这个缺陷在 resume-rewrite 里永远暴露不出来：
        //     那个场景的 script 参数全是路径字符串。
        rendered[k] = r.raw !== undefined ? r.raw : r.text
      } else {
        rendered[k] = v
      }
    }
    if (missing.length) {
      throw new Error(
        `步骤「${step.id}」的模板变量未解析: ${missing.join('、')}\n` +
        `  → 说明上游步骤没有产出这个变量，检查 manifest 的 output 命名。`,
      )
    }

    // ★★★ 工具调用预算检查（第二十二轮新增）★★★
    //
    // ★★★ 为什么放在「渲染之后」而不是「渲染之前」：
    //   重复调用检测需要**真实参数**才能算指纹。
    //   如果在渲染前检查，「同一个工具 + 同一个模板」会看起来都一样，
    //   但渲染后它们可能指向不同的文件（模板变量不同）——
    //   → 误报重复调用，拦掉合法的操作。
    //
    // ★★★ 为什么这条检查重要（本项目的特殊性）：
    //   本项目的脚本步骤是**确定性纯函数** ——
    //   同一个工具 + 同样的参数 = 同样的结果。
    //   → 重复调用**必然是浪费**，而且强烈暗示配置写错了
    //     （分支条件写反、参数模板写错）。
    //   → 这正是 CrewAI 的 `MAX_REPEATED_TOOL_CALLS` 要解决的问题，
    //     本项目把它提前到了「结果相同」之前 —— 因为我们能**证明**结果会相同。
    const toolViolation = this.budget.checkToolCall(step.tool, rendered)
    if (toolViolation) {
      // ★ 用一个专门的错误码，便于前端区分「预算问题」与「工具本身出错」
      const err = new Error(toolViolation.message)
      ;(err as Error & { budgetCode?: string }).budgetCode = toolViolation.code
      throw err
    }
    this.budget.recordToolCall(step.tool, rendered)

    // ★★★★ 第四十轮：产出 `TOOL_FAILED` 错误码
    //
    // ★ 为什么工具抛错要单独归类：
    //   「工具执行失败」与「步骤执行出错」对用户的意义完全不同 ——
    //     前者：文件读不到 / 路径没授权 / 目录不存在
    //           → 用户该检查的是**文件**，换个文件或授权目录就行
    //     后者：泛指一切异常，用户无从下手
    //   → 压成 STEP_EXCEPTION = 把「能自诊断」变成「不能自诊断」。
    //
    // ★★★ 为什么必须在这里包一层、而不是让上层 catch 兜：
    //   上层 catch 也会捕到这个异常，但它**分不清**
    //   「工具抛的」与「模板渲染抛的」「预算检查抛的」。
    //   → 只有**调用发生的那一层**知道真相。
    try {
      return await tool(rendered, {
        grantedPaths: this.opts.grantedPaths,
        // ★★★ 文件 IO 宿主透传（第十九轮）—— 工具代码在两种宿主下完全相同
        io: this.opts.io,
        confirm: this.opts.confirm,
        onProgress: this.opts.onProgress,
        // ★ 输入预检配置传给工具 —— 读文件类工具据此做内容完整性检查
        preflight: this.opts.preflight ?? scenario.preflight,
      })
    } catch (e) {
      // ★ 已经有明确错误码的（预算类）原样保留，不覆盖
      const existing = (e as Error & { errorCode?: string; budgetCode?: string })
      if (existing.errorCode || existing.budgetCode) throw e
      const err = new Error(
        `步骤「${step.id}」调用的工具「${step.tool}」执行失败：${(e as Error).message}`,
      ) as Error & { errorCode?: string }
      err.errorCode = 'TOOL_FAILED'
      throw err
    }
  }

  // ── LLM 步骤 ───────────────────────────────────────────────

  private async runLLM(
    step: LoadedLLMStep,
    scenario: LoadedScenario,
    stepValues: Record<string, unknown>,
    stepOutputs: Record<string, string>,
    emit: (e: RunnerEvent) => void,
    loopCtx?: LoopContext,
    /**
     * ★★ 重试次数覆盖（第二十八轮新增）
     *
     * ★ 用途：foreach 的 body 里某一步可以单独设重试次数
     *   （场景作者可能希望「逐段润色多试几次」）。
     *   缺省 = 用 Runner 的全局 maxRetries。
     */
    maxRetriesOverride?: number,
  ): Promise<StepResult> {
    const t0 = Date.now()

    // 1) 渲染 prompt
    const vars = this.buildVars(scenario, stepValues, stepOutputs, loopCtx)
    const rendered = renderTemplate(step.resolvedPrompt || step.user || '', vars)
    if (rendered.missing.length) {
      throw new Error(
        `步骤「${step.id}」的 prompt 模板变量未解析: ${rendered.missing.join('、')}\n` +
        `  → 检查 manifest 的 input/output 声明与上游步骤的 output 名。`,
      )
    }

    // ★★★★★ 渲染 **system** 提示词（第四十五轮新增）★★★★★
    //
    //   ★★★ 为什么原来 system 不渲染，是个**真实的能力缺口**：
    //     `user` 一直是模板渲染的（`{{input.xxx}}` / `{{steps.x.value}}`），
    //     而 `system` 是**字面量** → 场景作者一旦需要「按输入改变角色设定」
    //     （比如「翻译成日文」），就**只能写在 user 里**。
    //
    //   ★★ 而这恰恰会造成**静默失效**：
    //     翻译场景的 user prompt 写了「翻译成 {{input.target_lang}}」，
    //     system 却写死「翻译成英文」→
    //     **system 的优先级高于 user** → 模型服从 system →
    //     用户选「日文」，出来的还是英文。
    //     → 用户看到的症状与「输入根本没被消费」**完全一样**，
    //       但根因在**另一个地方** → 只查 prompt 模板查不出来。
    //
    //   ★ 修法：**让 system 也能用声明的输入** —— 这是**通用能力**，
    //     不是为翻译场景开的后门。
    const renderedSystem = step.system
      ? renderTemplate(step.system, vars)
      : { text: step.system ?? '', missing: [] as string[] }
    if (renderedSystem.missing.length) {
      throw new Error(
        `步骤「${step.id}」的 system 模板变量未解析: ${renderedSystem.missing.join('、')}\n` +
        `  → 检查 manifest 的 input/output 声明。`,
      )
    }

    // 2) 组装 ctx.upstream —— 跨步骤业务校验的输入
    const upstream: Record<string, unknown> = {}
    for (const [stepId, outName] of Object.entries(stepOutputs)) {
      upstream[outName] = stepValues[stepId]
    }
    // 原始输入也放进 upstream —— 业务规则常要拿它做交叉检测
    Object.assign(upstream, this.opts.input)
    // ★★ 循环变量也放进 upstream（第二十八轮新增）
    //
    //   ★ 为什么业务规则需要它：
    //     foreach 里的业务规则最常见的形态就是
    //     「拿**本项的原文**对照本项的产出」——
    //     而原文在循环变量里，上游步骤表里没有。
    //     → 不注入的话，场景作者只能把守恒检查写进引擎（checkItemPreserved），
    //       自己想写更细的规则就没数据了。
    if (loopCtx) {
      upstream[loopCtx.itemVar] = loopCtx.item
    }
    const ctx = { upstream }

    // 3) 调用 + 守卫 + 重试
    let attempts = 0
    let lastIssues: ValidationIssue[] = []
    let lastErr = ''
    // ★★★★ 第二十一轮新增：截断重试的 token 预算
    //   详见下方「截断重试」注释。undefined = 未触发过截断。
    let maxTokens = step.maxTokens

    // ★★ 生效的重试次数 —— 覆盖优先于全局设置（第二十八轮新增）
    const maxRetries = maxRetriesOverride ?? this.opts.maxRetries

    // ★★★★ 第四十轮：最后一次失败的**结构化类别**（第四十轮新增）
    //
    // ★ 为什么需要单独记一个变量：
    //   重试循环里可能先后遇到不同性质的问题 ——
    //   比如第 1 次是「输出截断」（output 类），
    //   第 2 次引擎挂了（transport 类）。
    //   → 最终要给用户哪个错误码，取决于**最后一次**到底发生了什么。
    //
    // ★★ 为什么不能用「文案匹配」来判定：
    //   上层拿到的 `r.errorKind` 是 llm.ts（知道真相的那一层）打上的标。
    //   如果改用文案匹配，llama.cpp / reqwest 换版本就会悄悄失效，
    //   而失效的表现是「错误码归类错了」—— 没有任何测试会变红。
    //   → 这正是本项目要消灭的「看起来对但其实错了」。
    let lastErrorKind: 'transport' | 'output' | undefined = undefined
    // ★ 第三十九轮：检测到复读 → 重试时改提示（而不是加大 token 预算）
    let repetitionBroken = false

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      attempts = attempt + 1
      // ★★★ 第三十九轮：复读退化时**换一条生成路径** ★★★
      //   → 追加「逐条推进」的提示
      //   → 而普通重试只回灌校验问题
      const user =
        attempt === 0
          ? rendered.text
          : repetitionBroken
            ? `${rendered.text}\n\n${issuesToPrompt(lastIssues)}\n${lastErr}${repetitionRetryHint()}`
            : `${rendered.text}\n\n${issuesToPrompt(lastIssues)}\n${lastErr}`

      if (attempt > 0) {
        emit({
          type: 'step_retry',
          stepId: step.id,
          message: `步骤 ${step.id} 第 ${attempt} 次重试`,
          detail: lastIssues.map((i) => i.message).join('; ').slice(0, 200),
        })
      }

      // ★★★★★ 预算检查点（第二十二轮新增）—— 在**每次模型调用之前** ★★★★★
      //
      // ★★★★ 为什么不能只在「步骤之间」检查：
      //   步骤之间的检查拦不住**步骤内的重试**。
      //   而重试恰恰是最烧 token 的地方 ——
      //   一个步骤重试 3 次 = 3 倍消耗，全在「步骤之间」检查的盲区里。
      //
      // ★★★ 为什么还要「预估」而不是只看「已用」：
      //   已用 800、预算 900、再发一次 400 token 的调用 → 总共 1200，超 33%。
      //   而那 400 token 已经在小模型上跑了十几秒，用户白等。
      //   → 必须在发请求**之前**判断「这次会不会超」。
      //
      // ★★ 这条检查同时覆盖了「重试」与「下一步」两种情况：
      //   因为它就在 `llm.chat` 的正上方 ——
      //   无论这次调用是首次尝试还是第 N 次重试，都要过这一关。
      const llmViolation = this.budget.checkBeforeLLMCall(step.id)
      if (llmViolation) {
        emit({
          type: 'check_fail',
          stepId: step.id,
          // ★ 第四十一轮：同上（LLM 调用前撞预算）
          code: llmViolation.code,
          message: '超出运行预算，已停止',
          detail: llmViolation.message,
        })
        // ★ 直接终止整个运行 —— 不再重试
        //   （重试只会再花一次钱，而预算已经不够了）
        return {
          stepId: step.id,
          ok: false,
          error: {
            code: llmViolation.code,
            message: llmViolation.message,
          },
          attempts,
          latencyMs: Date.now() - t0,
          degraded: false,
        }
      }

      // ★★★★ 第四十轮：接上流式回调
      //
      //   每次收到增量文本就 emit 一个 `llm_delta` 事件，
      //   前端据此做「正在生成…」的实时反馈。
      //
      // ★ 为什么放在 runner 而不是 llm.ts 里直接改 UI：
      //   llm.ts 是**纯逻辑层**，不知道「进度事件」这回事；
      //   runner 才是「编排 + 观测」层。
      //   → 保持「纯函数层不从编排层取函数」的边界（见引擎纪律第 6 条）。
      //
      // ★ 为什么要节流：
      //   小模型 ~110 tok/s → 每秒 110 个 delta 事件。
      //   30 段论文 = 3300 个事件 → 全部塞进进度列表会把界面撑爆。
      //   → 按**时间**节流（≥200ms 才发一次），保证 UI 不被高频事件淹没。
      let lastDeltaEmit = 0
      const r = await this.opts.llm.chat({
        system: renderedSystem.text,
        user,
        schema: step.resolvedSchema,
        schemaName: step.schemaName,
        temperature: step.temperature,
        maxTokens,
        stream: true,
        onToken: (chunk: string) => {
          const now = Date.now()
          if (now - lastDeltaEmit < 200) return
          lastDeltaEmit = now
          emit({
            type: 'llm_delta',
            stepId: step.id,
            message: '正在生成…',
            detail: chunk.slice(0, 120),
          })
        },
      })

      // ★★★ token 记账（第二十二轮新增）★★★
      //
      // ★ 必须在**每次**调用后记，包括失败的那次 ——
      //   失败的调用同样消耗了 prompt tokens（prompt 每次都要重新 eval）。
      //   只记成功的会**低估**真实消耗。
      this.budget.recordLLMCall(r.usage)

      if (!r.ok) {
        lastErr = r.error ?? '未知错误'
        lastIssues = [{ path: '$', message: lastErr, level: 'error' }]
        // ★★★★ 记住这次的失败类别（transport / output）
        lastErrorKind = r.errorKind

        // ★★★★ 第二十一轮修正：截断重试必须**真的改变请求** ★★★★★
        //
        // ★★★ 为什么这是一个真实缺陷（而且是最隐蔽的一种）：
        //   截断（finish_reason === 'length'）的原因是**输出太长**。
        //   而原来的重试逻辑把**完全相同的请求**再发一遍 ——
        //   同样的 prompt、同样的 max_tokens、同样的温度。
        //   → 结果必然还是截断。
        //   → 重试次数用光了，流程就以「校验失败」结束。
        //
        //   ★★ 表面上看「重试了 2 次」，实际上**一次都没成功过** ——
        //     这就是「重试在假装努力」：
        //     它让日志看起来有弹性，但对截断这种确定性失败毫无作用。
        //
        // ★★★ 实测数据（第二十一轮，Qwen3.5-2B，合同精查路径）：
        //   20 轮 risky 输入 → 1 轮失败，失败原因 100% 是
        //   「输出被截断（max_tokens=2000 不够）」，
        //   重试 2 次后仍然失败 → **流程失败，用户拿不到任何产出**。
        //
        // ★★ 修法：截断时**按比例提高 max_tokens** 后重试。
        //   上限是 `TRUNCATION_RETRY_MAX_TOKENS`，
        //   防止在小内存机器上把 ctx 撑爆。
        //
        // ★★★★★ 第三十九轮：先判「是不是复读退化」 ★★★★★
        //   ★★ 两种截断要**两种修法** —— 这是本轮最关键的判断 ★★
        //     ① **输出太长**（内容多但没重复）
        //        → 加大 max_tokens 是对的 → 给它更多空间
        //     ② **复读退化**（同一段反复写）
        //        → 加大 max_tokens 是**错的** → 只是让它复读更久
        //          → 实测：2000 → 4000 后仍然复读，用户白等 30~60 秒
        //        → 正确修法：**改变提示措辞**，给模型一条新的生成路径
        //
        //   ★★★★ 判据（为什么必须实测区分，不能一刀切）★★★★：
        //     实测（Qwen3.5-2B，合同精查，10 轮）：
        //       temp=0.2 复读率 ~10~20%，一旦复读则 100% 截断
        //     → 「截断」这个信号**混着**两种病因
        //     → 不区分就必然给错误的病开药
        //
        //   ★★ 为什么不能只靠 max_tokens 兜底：
        //     翻倍到 4096 上限后，本地 2B 模型单次要多跑 30~60 秒
        //     → 用户体验：白等一分钟，然后**还是**失败
        const repetition = detectRepetition(r.content)
        if (r.finishReason === 'length') {
          if (repetition.repeated) {
            // ★★★ 复读退化 → **改提示**，不加大 token 预算 ★★★
            repetitionBroken = true
            lastErr = `${lastErr}（检测到输出重复 ${repetition.maxRepeat} 次，已改用「逐条推进」的提示重试）`
            lastIssues = [{ path: '$', message: lastErr, level: 'error' }]
          } else {
            // ★ 正常的「内容太长」→ 加大预算（原有修法）
            const base = step.maxTokens ?? 1024
            const bumped = Math.min(
              TRUNCATION_RETRY_MAX_TOKENS,
              Math.max(maxTokens ?? base, base) * 2,
            )
            if (bumped > (maxTokens ?? 0)) {
              maxTokens = bumped
              lastErr = `${lastErr}（已把 token 上限提高到 ${bumped} 后重试）`
              lastIssues = [{ path: '$', message: lastErr, level: 'error' }]
            }
          }
        }

        // ★★★★★ 第二十二轮：按失败画像决定要不要重试 ★★★★★
        //
        // ★★★ 为什么这是本轮最实用的改进之一：
        //   旧逻辑：**任何**失败都重试 2 次。
        //   → 但「模型产生了思考内容」（sidecar 参数错）、
        //     「连不上本地模型服务」（引擎没启动）这两类，
        //     重试 2 次 = 让用户**白等 1~2 分钟**，最后还是同一个错。
        //
        //   ★★ 对本地模型尤其致命：单次推理要几秒到几十秒，
        //     2B 模型在轻薄本上更慢 —— 「明知不会成功还重试」
        //     是「软件很卡」的最主要来源。
        //
        // ★★★ 对齐 Temporal 的做法：
        //   「按失败画像分组，各自独立的 Retry Policy ——
        //     配置错误应该 fail fast 而不是烧掉重试次数。」
        const classification = this.failurePolicy.classify({
          err: lastErr,
          finishReason: r.finishReason,
          attempt,
        })
        if (!classification.retryable) {
          // ★ 不该重试 → 立刻失败，把**原因分类**告诉用户
          lastErr = `${lastErr}（${classification.reason}）`
          lastIssues = [{ path: '$', message: lastErr, level: 'error' }]
          break
        }

        // ★ 瞬时故障 → 退避后重试（让引擎/服务有时间恢复）
        if (classification.backoffMs > 0) {
          emit({
            type: 'step_retry',
            stepId: step.id,
            message: `步骤 ${step.id} 遇到临时问题，稍后重试`,
            detail: `${classification.reason}（${classification.backoffMs}ms 后重试）`,
          })
          await this.sleep(classification.backoffMs)
        }
        this.budget.recordRetry()
        continue
      }

      // ★★ 关键：不要直接用 llm.ts 里 JSON.parse 的结果。
      //   小模型会输出 ```json ... ``` 包裹（实测 MiniCPM5 系必现），
      //   直接 parse 会抛错。guardStructured 也只认裸 JSON。
      //   → 统一在这里剥离代码块后再交给守卫层。
      const cleaned = stripCodeFence(r.content)
      // ★★★★★ 第三十九轮：复读修复（第二道防线）★★★★★
      //   ★★★ 判据（为什么必须在这里做）★★★
      //     复读的产出 = 数组里有 N 个**完全一样**的项
      //     → 先把重复项去掉，再交给护栏
      //     → 护栏看到的是「去重后」的数组
      //     → 才不会因「29 条重复建议」而误判「模型编造」
      //   ★★ 为什么这是**安全的** ★★
      //     只去重「逐字完全相同」的项 → **绝不会**丢掉不同的信息
      //     → 若模型写了 5 条不同的风险，只是措辞相近 → **不动它们**
      //   ★★ 为什么不能只靠「改提示重试」★★★
      //     实测判决性实验：引诱复读时改提示**打不断**（模型被要求照抄，它就照抄）
      //     → 必须有程序这第二道防线
      let cleanedForGuard = cleaned
      const repetition = detectRepetition(cleaned)
      if (repetition.repeated) {
        const parsed = parseLooseJSON(cleaned)
        if (parsed !== null && typeof parsed === 'object') {
          const repaired = repairRepeatedArrayItems(parsed)
          if (repaired.removed > 0) {
            cleanedForGuard = JSON.stringify(repaired.value)
            console.warn(
              `[复读修复] 步骤 ${step.id}：剔除 ${repaired.removed} 个完全重复的数组项` +
                `（同一段内容被连续写了 ${repetition.maxRepeat} 次）`,
            )
          }
        }
      }

      const guarded = guardStructured(
        cleanedForGuard,
        step.resolvedSchema,
        step.businessRules as never,
        ctx,
      )
      if (!guarded.ok) {
        lastIssues = guarded.issues.length
          ? guarded.issues
          : [{ path: '$', message: '校验未通过', level: 'error' }]
        lastErr = lastIssues.map((i) => i.message).join('; ')
        // ★★★★★ 第三十九轮：校验失败也要判「是不是复读退化」 ★★★★★
        //   ★★★ 为什么这里也要判（不能只判截断）★★★
        //     实测复读有三种表现，**只有一种**会走到截断分支：
        //       ① 复读撑满 token → 截断 → JSON 坏 → `finish_reason=length` ✓ 已覆盖
        //       ② 复读撑满 token 但**恰好停在对象边界**
        //          → JSON **语法合法** → `finish_reason=stop`
        //          → 但**必填字段缺失** → 走的是**校验失败**分支 ✗
        //       ③ 复读撑满 token 停在数组中间 → 解析出残缺数组
        //          → JSON 可能仍合法 → 同样走**校验失败**分支 ✗
        //     → 只判截断 = 漏掉 2/3 的复读形态
        //   ★★ 而「复读」与「内容写得不好」需要**不同的修法**：
        //     复读 → 改提示（打断循环）
        //     写得不好 → 回灌校验问题（让它针对性改）
        const rep2 = detectRepetition(r.content)
        if (rep2.repeated && !repetitionBroken) {
          repetitionBroken = true
          lastErr = `${lastErr}（检测到输出重复 ${rep2.maxRepeat} 次，已改用「逐条推进」的提示重试）`
          lastIssues = [{ path: '$', message: lastErr, level: 'error' }]
        }
        // ★ 记账 —— 校验失败也是一次重试（第二十二轮）
        this.budget.recordRetry()
        continue
      }

      // ★★★ 第 ③ 层半：结果整体合理性校验 ★★★
      //
      // ★ 放在 guardStructured **之后** —— 因为合理性检查需要
      //   「一份已经通过 schema 与业务规则的值」才有意义。
      //
      // ★ 顺序很关键：
      //   先过 schema/业务规则（逐项合法性）→ 再过合理性（整体有效性）
      //   反过来会重复报错，且在非法值上做比例计算没有意义。
      //
      // ★ 为什么需要它：schema 全过 + 业务规则没覆盖 = 结果是垃圾。
      //   典型形态：「所有字段都是空字符串」「数组全是重复项」
      //   「输出只有原文的 1%」—— 每项单独看都合法，合起来看是零信息。
      if (!this.opts.disableSanity) {
        const sanity = checkSanity(guarded.value, {
          ...this.opts.sanity,
          // ★★★★ 步骤级的 sanity 配置（第二十一轮新增）
          //   场景包可以在 manifest 里声明跳过某些检查项，
          //   前提是**显式写出来** —— 「引擎发现误伤就自动关」
          //   等于让约束自动失效，比误伤本身更危险。
          skip: [
            ...(this.opts.sanity?.skip ?? []),
            ...(step.sanity?.skip ?? []),
          ],
          // ★ 原始输入要传进来：比例检查与断言检查都依赖它
          // ★ 第四十一轮：同时传入上游步骤产出（真正文在步骤产出里）
          inputText: this.extractInputText(stepValues),
        })
        if (!sanity.ok) {
          lastIssues = sanity.issues.length
            ? sanity.issues
            : [{ path: '$', message: '结果合理性校验未通过', level: 'error' }]
          lastErr = lastIssues.map((i) => i.message).join('; ')
          emit({
            type: 'step_retry',
            stepId: step.id,
            message: `步骤 ${step.id} 的结果不合理，重试`,
            detail: lastIssues.map((i) => i.message).join('; ').slice(0, 200),
          })
          // ★ 记账 —— 合理性失败也是一次重试（第二十二轮）
          this.budget.recordRetry()
          continue
        }
        // warning 级不阻断，但要让用户看见
        const warns = sanity.issues.filter((i) => i.level === 'warning')
        if (warns.length > 0) {
          emit({
            type: 'check_warn',
            stepId: step.id,
            message: `步骤 ${step.id} 有需要注意的地方`,
            detail: warns.map((i) => i.message).join('; ').slice(0, 300),
          })
        }
      }

      return {
        stepId: step.id,
        ok: true,
        value: guarded.value,
        attempts,
        latencyMs: Date.now() - t0,
        degraded: false,
      }
    }

    // ★★★ 区分「校验没过」与「配置/环境问题」（第二十二轮新增）★★★
    //
    // ★ 为什么必须区分：
    //   用户看到「重试 2 次仍未通过校验」会以为是**内容问题**，
    //   于是去改 prompt、改模型 —— 但真实原因可能是「引擎没启动」，
    //   用户应该去**启动引擎**。
    //   → 两种情况给用户的建议完全不同，不能混成一句话。
    const failedProfile = this.failurePolicy.classify({
      err: lastErr,
      attempt: maxRetries,
    })
    const isConfigFailure = failedProfile.profile === 'config'

    // ★★★★ 第四十轮：产出 `LLM_ERROR` / `TIMEOUT` ★★★★
    //
    // ★★★ 四个失败形态的**处置建议完全不同**，必须分开：
    //
    //   | 形态                    | 错误码            | 用户该做什么           |
    //   |-------------------------|-------------------|------------------------|
    //   | 配置错（4xx/引擎没起）  | CONFIG_FAILED     | 启动引擎 / 改配置     |
    //   | 等太久                  | TIMEOUT           | 缩短输入 / 换小模型    |
    //   | 服务临时故障（5xx 等）   | LLM_ERROR         | 等一等（已自动重试过） |
    //   | 内容不合格              | VALIDATION_FAILED | 换模型 / 改输入        |
    //
    // ★★★ 为什么 `LLM_ERROR` 只覆盖「**已重试过仍失败**的服务侧故障」：
    //   「引擎没启动」虽然也是服务侧问题，但它的正确处置是**启动引擎**
    //   （= CONFIG_FAILED 的语义，见 failure-profile.ts 的注释）——
    //   而 `LLM_ERROR` 的语义是「服务端临时故障，重试也没用，去看看是不是引擎崩了」。
    //   → 两者的文案不同，**不能混**。
    //
    // ★★★ 为什么 `LLM_ERROR` **不能**覆盖 output 类（截断/空/JSON 坏）：
    //   那是「模型**有响应**，只是内容不合格」——
    //   用户会以为引擎坏了，去查引擎，而引擎好得很。
    //   → 那是 VALIDATION_FAILED 的语义。
    //
    // ★★ 判定顺序：先超时 → 再配置 → 再服务临时故障 → 最后才落到内容不合格。
    const isTimeout = isTimeoutError(lastErr)
    // ★ 「服务侧故障」= 失败画像是 transient（5xx / 连接重置 / 超时）
    //   且**不是** output 类（模型有响应但内容不合格）。
    const isServiceFailure =
      failedProfile.profile === 'transient' && lastErrorKind !== 'output'

    let errorCode: string
    let errorMessage: string
    if (isTimeout) {
      errorCode = 'TIMEOUT'
      errorMessage =
        `步骤「${step.id}」等待模型响应超时。\n` +
        `最后一次的问题：\n` +
        lastIssues.map((i) => `  - ${i.path}: ${i.message}`).join('\n') +
        `\n  → 这台电脑处理得有点慢。\n` +
        `  → 可以试试：缩短输入内容、关掉其他占内存的程序，或换一个更小的模型档位。`
    } else if (isConfigFailure) {
      errorCode = 'CONFIG_FAILED'
      errorMessage =
        `步骤「${step.id}」失败：${failedProfile.reason}。\n` +
        `最后一次的问题：\n` +
        lastIssues.map((i) => `  - ${i.path}: ${i.message}`).join('\n') +
        `\n  → 这类问题重试也没用，请检查本地模型服务是否已启动、模型档位是否匹配。`
    } else if (isServiceFailure) {
      errorCode = 'LLM_ERROR'
      errorMessage =
        `步骤「${step.id}」调用本地模型失败：${failedProfile.reason}。\n` +
        `最后一次的问题：\n` +
        lastIssues.map((i) => `  - ${i.path}: ${i.message}`).join('\n') +
        `\n  → 已经重试 ${maxRetries} 次仍未成功。\n` +
        `\n  → 请确认本地模型服务还在运行（引擎崩溃或被系统杀掉都会这样）。`
    } else {
      errorCode = 'VALIDATION_FAILED'
      errorMessage =
        `步骤「${step.id}」重试 ${maxRetries} 次仍未通过校验。\n` +
        `最后一次的问题：\n` +
        lastIssues.map((i) => `  - ${i.path}: ${i.message}`).join('\n') +
        (lastErr ? `\n模型返回：${lastErr.slice(0, 300)}` : '')
    }

    return {
      stepId: step.id,
      ok: false,
      error: {
        code: errorCode,
        message: errorMessage,
      },
      attempts,
      latencyMs: Date.now() - t0,
      degraded: false,
    }
  }

  // ── branch ────────────────────────────────────────────────

  /**
   * 解析分支条件。
   *
   * ★ basedOn 支持两种写法：
   *   basedOn: judge         → 用 judge 这一步的**整体输出**做判断
   *   basedOn: judge.匹配    → 用 judge 输出里的**某个字段**做判断（更常用）
   *
   * ★★★ 匹配顺序：先按**原始字符串**精确匹配，再做归一化。
   *
   *   这点很关键 —— 归一化表里 '是'/'否' 会被映射成 'true'/'false'，
   *   但 manifest 里 branches 的键往往就写着中文：
   *       branches: { 是: yes_path, 否: no_path }
   *   如果直接归一化再查表，'是' → 'true' → 查不到 → 落空 → 顺序执行两条路。
   *   实测踩到：分支判断全部失效，两条路径都跑了一遍。
   *
   *   所以：原始值优先，命中不了才归一化。
   */
  private resolveBranch(step: BranchStep, value: unknown): string | null {
    const raw = pickBranchValue(step, value)
    const rawKey = rawToKey(raw)
    if (rawKey !== null && rawKey in step.branches) return step.branches[rawKey]!

    const normKey = truthyKey(raw)
    if (normKey in step.branches) return step.branches[normKey]!

    return step.branches.default ?? null
  }

  /**
   * 应用一次分支跳转。
   *
   * ★ 语义：branch 之后的步骤是**互斥的并行路径**。
   *   选中 yes_path 后，no_path 那一整段都不应该执行。
   *
   * ★ 路径边界的判定规则（声明式、无歧义）：
   *   把 branch 之后、下一个 branch 之前的这一段叫「候选区」。
   *   候选区里所有被任何 branch 声明过的目标，按其在队列中的先后顺序排列：
   *       yes_path, no_path
   *   每个目标**拥有**从它自己到下一个目标之前的全部步骤。
   *   最后一个目标拥有到候选区末尾。
   *
   *   于是 yes_path 拥有 [yes_path, no_path) 这段，no_path 拥有 [no_path, 区末)。
   *   选中谁就只执行谁那段。
   */
  private applyBranch(
    queue: LoadedStep[],
    branchStep: BranchStep,
    cursor: number,
    target: string | null,
  ): number {
    if (!target) {
      // 没有匹配到任何分支 → 没有 default 定义就顺序继续
      return cursor + 1
    }

    const targetIdx = queue.findIndex((s) => s.id === target)
    if (targetIdx < 0) {
      // ★★★ 第四十一轮：给这个异常挂上**错误码**（第四十轮新增的挂码机制）
      //
      //   ★ 为什么必须挂：
      //     裸 `Error` 没有 `errorCode` → 上层只能归一成 `STEP_EXCEPTION`
      //     （「某一步执行出错」）→ 用户看完**不知道该干嘛**。
      //     而这个失败的原因非常明确：**场景配置写错了**（分支目标拼错）。
      //     → 用户该做的是「改场景配置」，不是「重试」或「换模型」。
      //
      //   ★ 错误码叫什么：
      //     用 `CONFIG_FAILED`（场景配置问题）而不是新增一个码 ——
      //     白名单是 TS/Rust 共享的一份表，新增码要同时改两边 + 补文案 + 补行为测试，
      //     而「场景配置错了」与「引擎没启动」在**用户该做什么**上是同一类：
      //     都得去检查配置，不是重试能解决的。
      const err = new Error(
        `分支指向了不存在的步骤「${target}」（可跳转的步骤: ${queue.map((s) => s.id).join('、')}）\n` +
        `  → 这是场景配置里的笔误（分支目标写错了）。\n` +
        `  → 请检查场景 manifest 里这个分支指向的步骤 id 是否拼写正确。`,
      ) as Error & { errorCode?: string }
      err.errorCode = 'CONFIG_FAILED'
      throw err
    }

    // 候选区：cursor 之后、下一个 branch 之前
    let regionEnd = queue.length
    for (let i = cursor + 1; i < queue.length; i++) {
      if (queue[i]!.type === 'branch') {
        regionEnd = i
        break
      }
    }

    // 候选区里所有被声明过的分支目标
    const candidates = new Set<string>()
    for (let i = cursor + 1; i < regionEnd; i++) {
      const s = queue[i]!
      if (s.type === 'branch') {
        for (const t of Object.values(s.branches)) candidates.add(t)
      }
    }
    // 当前 branch 自己声明的目标也算
    for (const t of Object.values(branchStep.branches)) candidates.add(t)

    // 按在队列中的位置排序
    const ordered = [...candidates]
      .map((id) => ({ id, idx: queue.findIndex((s) => s.id === id) }))
      .filter((x) => x.idx >= cursor + 1 && x.idx < regionEnd)
      .sort((a, b) => a.idx - b.idx)

    // 选中目标拥有的区间
    const selPos = ordered.findIndex((x) => x.id === target)
    const selStart = ordered[selPos]?.idx ?? targetIdx
    const selEnd = selPos >= 0 && selPos + 1 < ordered.length ? ordered[selPos + 1]!.idx : regionEnd

    const selected = queue.slice(selStart, selEnd)
    const rest = [
      ...queue.slice(0, cursor + 1),
      ...queue.slice(regionEnd),
    ]

    // ★★★ 重排队列时**必须保持 cursor 的语义不变**。
    //   把选中路径插到 cursor 之前会致「已经跑过的 judge 被重新执行」，
    //   形成死循环（实测：yes_path 被重复执行上千次）。
    //
    //   正确做法：把选中路径**替换掉** cursor+1..regionEnd 这一段，
    //   cursor 原地不动，下一步就是选中路径的第一段。
    const head = queue.slice(0, cursor + 1)
    const tail = queue.slice(regionEnd)
    queue.length = 0
    queue.push(...head, ...selected, ...tail)
    return cursor + 1
  }

  // ── 辅助 ──────────────────────────────────────────────────

  /**
   * 从运行时输入里取出「原始文本」。
   *
   * ★ 为什么需要它：
   *   合理性校验里的「输出/输入比例检查」与「凭空断言检查」
   *   都需要拿原文做基准。
   *
   * ★ 怎么找：按常见字段名找**最长的那个字符串** ——
   *   场景不同，承载原文的字段名不一样
   *   （input.file / input.raw_text / input.content / input.text …），
   *   猜名字会漏。取最长的字符串更稳。
   *
   * ★★★★★ 第四十一轮修正：**排除文件路径** ★★★★★
   *
   * ★★★ 原实现有个致命缺陷：
   *   它取「最长的字符串」—— 而在真实场景里，`input` 里**只有文件路径**：
   *     { file: '/Users/张三/Desktop/我的毕业论文.docx', target_role: '后端开发工程师' }
   *   → 取到的是**路径**，不是正文。
   *
   * ★★★ 后果（实测第四十一轮）：
   *   ① `checkNoFabricatedAssertions`（结论性断言检查）拿路径当「原文」比对
   *      → 论文里本来就有的「必然」被当成「模型凭空加的断言」→ **误伤**
   *   ② `checkOutputScale`（产出规模检查）拿路径当基准（31 字 < 200 阈值）
   *      → **这条检查从上线至今从未真正生效过**
   *
   * ★★ 为什么原来没被发现：
   *   `preflight()` 里已经有同样的判据（`looksLikePath` → 跳过检查），
   *   但 `extractInputText()` **没有**做这个判断 ——
   *   → 同一件事两处实现，其中一处是错的（R19 的形态）。
   *
   * ★★ 修法（不是「加个排除表」）：
   *   路径的形态是**可判定的**（绝对路径 / 含路径分隔符 / 有扩展名），
   *   而正文的形态**不会**是这样 → 用形态判定，不靠字段名黑名单。
   *
   * ★★ 同时保留「上游步骤产出」作为正文来源：
   *   正文其实是 `read_file` / `split_paper` 读出来的，在**步骤产出**里，
   *   不在 `input` 里 → 优先用那个（那才是真正的原文）。
   */
  /**
   * ★★★★ 从 `input` 里取「**直接带的正文**」（第四十一轮新增）★★★★
   *
   * ## ★★★ 与 `extractInputText()` 的区别（这是关键）
   *
   * | | `extractInputText()` | `extractInlineBodyText()`（本方法） |
   * |---|---|---|
   * | 用途 | 给 sanity / audit 找**比对基准** | 判断「input 里有没有直接带的正文」 |
   * | 来源 | input + **上游步骤产出** | **只有** input |
   * | 排除路径 | ✅ | ✅ |
   * | 长度下限 | 无（取「最长的」） | **有**（短于 30 字不算正文） |
   *
   * ★★★ 为什么必须有长度下限：
   *   `input` 里除了路径，还有用户填的小字段（目标岗位、邮箱…）。
   *   这些**不是正文**，但它们是「非路径的字符串」——
   *   → 不设下限的话，「后端开发工程师」会被当成正文去查内容质量 → 误报。
   *
   * ★★ 与 `preflightParams` 的分工：
   *   参数层查「参数对不对」（路径是不是绝对路径、有没有穿越）；
   *   内容层查「内容够不够」—— 只在**真的有正文**时才查。
   */
  private extractInlineBodyText(): string | undefined {
    const input = this.opts.input ?? {}
    let best: string | undefined
    for (const v of Object.values(input)) {
      if (typeof v !== 'string') continue
      if (looksLikeFilePath(v)) continue
      if (!best || v.length > best.length) best = v
    }
    // ★ 短于 30 字 → 那是用户填的小字段，不是正文
    if (best === undefined || best.trim().length < 30) return undefined
    return best
  }

  private extractInputText(stepValues?: Record<string, unknown>): string | undefined {
    const input = this.opts.input ?? {}
    let best: string | undefined

    // ★★★★ 第四十一轮：**优先用上游步骤的产出** ★★★★
    //
    //   ★★★ 为什么这才是「真正的原文」：
    //     `input` 里只有**文件路径**与用户填的小字段（如目标岗位），
    //     而**文档正文**是 `read_file` / `split_paper` 读出来的，
    //     存在于**步骤产出**里。
    //     → 只看 `input` 的话，正文永远拿不到，
    //       于是「结论性断言检查」与「产出规模检查」的基准都是错的。
    //
    //   ★★ 优先顺序：上游步骤产出（真正文） > input 里的非路径文本。
    if (stepValues) {
      for (const v of Object.values(stepValues)) {
        const t = typeof v === 'string' ? v : extractProducedText(v)
        if (typeof t !== 'string') continue
        if (t.trim().length === 0) continue
        if (!best || t.length > best.length) best = t
      }
    }

    for (const v of Object.values(input)) {
      if (typeof v !== 'string') continue
      // ★★★ 跳过「看起来像文件路径」的字符串 ——
      //   路径不是正文，拿它当基准毫无意义（见上方注释）。
      if (looksLikeFilePath(v)) continue
      if (!best || v.length > best.length) best = v
    }
    return best
  }

  private buildVars(
    scenario: LoadedScenario,
    stepValues: Record<string, unknown>,
    stepOutputs: Record<string, string>,
    loopCtx?: LoopContext,
  ): TemplateVars {
    // ★★★ 循环变量注入到模板变量表的**顶层**（第二十八轮新增）
    //
    //   ★ 为什么放顶层而不是塞进 stepValues：
    //     `stepValues` 是「步骤 id → 输出」的登记表。
    //     往里塞 `item` 会让它看起来像一个步骤输出，
    //     而 `{{item.body}}` 这种写法在别处不成立 → 认知污染。
    //
    //   ★ 为什么放顶层能取到字段：
    //     `lookup()` 的「扁平兜底」会先查 `vars.input`，
    //     再查步骤的 output 名，最后查 `vars.output`。
    //     → 把循环变量放进 `input` 就能被 `{{item.body}}` 取到。
    const input: Record<string, unknown> = { ...(this.opts.input ?? {}) }
    if (loopCtx) {
      input[loopCtx.itemVar] = loopCtx.item
      // ★★ 同时提供下标 —— 场景里常需要「第几段」
      input[`${loopCtx.itemVar}_index`] = loopCtx.itemIndex
    }

    return {
      input,
      stepOutputs,
      stepValues,
      output: this.opts.output,
    }
  }

  private fail(
    scenario: LoadedScenario,
    steps: StepResult[],
    t0: number,
    code: string,
    message: string,
    emit?: (e: RunnerEvent) => void,
    usage?: BudgetUsage,
    /**
     * ★★★ 降级交付所需的上下文（第二十六轮新增）
     *
     * ★ 为什么单独传而不是让 fail() 自己去猜：
     *   fail() 拿不到「哪些步骤已完成」「每个步骤声明的 output 名是什么」——
     *   这些信息在 run() 的局部变量里（stepValues / scenario.steps）。
     *   → 由调用方传进来，fail() 只负责组装。
     */
    degradeCtx?: {
      /** 已完成步骤的输出值（stepId → value） */
      stepValues: Record<string, unknown>
      /** 场景声明的步骤（用来知道 output 名与未执行步骤） */
      scenario: LoadedScenario
      /** 已执行到的位置（用来知道哪些步骤被跳过） */
      cursor: number
    },
  ): RunResult {
    // ★★★★★ 第二十一轮修正：失败路径也必须发 `scenario_end` ★★★★★
    //
    // ★★★ 为什么这是一个真实缺陷（不是「锦上添花」）：
    //   `scenario_end` 原本**只在成功路径**发出。
    //   → 流程失败时，前端**收不到任何终止信号** ——
    //     进度条会一直转下去，用户以为软件卡死了。
    //
    // ★★★ 为什么它符合第十九轮「校验必须对用户可见」的原则：
    //   那一轮把「静默重试 = 用户以为软件卡住」列为必须修的问题。
    //   但只修了一半 —— 重试现在有事件了，
    //   **最终失败却没有事件**，于是「校验失败」仍然对用户不可见。
    //
    // ★★ 为什么端到端测试没能立刻发现：
    //   `e2e_contract.ts` 里 `if (report) { ... }` —— 报告为空时**整节跳过**，
    //   断言数从 27 掉到 11，看起来像「测试自己少跑了」，
    //   而不像「产品少发了一个事件」。
    //   → 断言必须**无条件执行**，不能被 if 吞掉。

    // ★★★ 降级交付判定（第二十六轮新增）★★★
    //
    // ★★★ 只有**预算类**错误可以降级 —— 这是本方法最重要的一条判据：
    //
    //   可以降级：BUDGET_TOKEN_EXCEEDED / BUDGET_STEPS_EXCEEDED /
    //            BUDGET_TOOL_CALLS_EXCEEDED / BUDGET_REPEAT_CALL /
    //            BUDGET_TOOL_CAP_EXCEEDED
    //   ★ 理由：这些错误发生时，**已经完成的步骤产出物是干净的** ——
    //     它们要么是确定性脚本的输出，要么是已通过全部校验的模型输出。
    //     丢掉它们毫无道理。
    //
    //   ★ 绝不能降级：VALIDATION_FAILED / CONFIG_FAILED / PREFLIGHT_FAILED /
    //              AUDIT_FAILED / STEP_FAILED / RUNNER_LOOP
    //   ★ 理由：这些错误意味着「已完成的步骤里有不合格的东西」，
    //     或者「流程结构本身有问题」——
    //     交付出去的是**错误结果**，比不给更糟。
    //     —— 这正是第七轮「重试耗尽 → 绝不返回『部分成功』的空壳」的延伸：
    //     「部分成功」的前提是「部分确实是成功的」。
    const degradable = isBudgetErrorCode(code)

    if (degradable && degradeCtx) {
      const d = this.buildDegraded(
        scenario,
        steps,
        degradeCtx.stepValues,
        degradeCtx.cursor,
        code,
        message,
      )
      if (d) {
        emit?.({
          type: 'scenario_end',
          // ★ 第四十一轮：降级交付有**自己的终态标记**
          //   → 翻译层据此给「部分完成」而不是绿色的「全部完成」
          //   ★ 用 `outcome` 而不是 `code` —— 降级不是错误码
          outcome: 'degraded',
          message: '已停止，但前面的结果仍然可用',
          detail: d.message,
        })
        return {
          scenarioId: scenario.manifest.id,
          // ★ ok 仍然是 false —— 流程**没有**完整跑完。
          //   绝不能因为「有部分产出」就把 ok 设成 true：
          //   那是「用部分成功掩盖完整失败」，正是我们一直在防的那类假成功。
          ok: false,
          steps,
          error: { code, message },
          totalLatencyMs: Date.now() - t0,
          usage: usage ?? this.budget.getUsage(),
          degraded: d,
        }
      }
    }

    emit?.({
      type: 'scenario_end',
      // ★ 第四十一轮：失败带上真实错误码 + 终态标记
      code,
      outcome: 'failed',
      message: '场景执行失败',
      detail: `[${code}] ${message}`,
    })
    return {
      scenarioId: scenario.manifest.id,
      ok: false,
      steps,
      error: { code, message },
      totalLatencyMs: Date.now() - t0,
      // ★ 用量也必须带上 —— 失败的运行恰恰是最需要知道花了多少的
      usage: usage ?? this.budget.getUsage(),
    }
  }

  /**
   * ★★★ 组装降级交付信息（第二十六轮新增）
   *
   * ★★★ 为什么要有这个方法：
   *   「已完成的部分仍然可用」这句话要落地，
   *   必须回答三个问题：
   *     ① 哪些步骤完成了？（→ completedSteps）
   *     ② 哪些步骤被跳过了？（→ skippedSteps）
   *     ③ 完成的那些产出物是什么？（→ partialOutputs）
   *
   * ★★ 为什么 partialOutputs 用「output 名」而不是「stepId」作键：
   *   output 名是**场景对外的契约**（manifest 里声明的 `output: clauses`），
   *   而 stepId 是内部实现细节。
   *   → 用户/上层拿到的应该是契约里的名字。
   *
   * @returns null 表示**没有可交付的部分** → 应当走常规失败路径
   */
  private buildDegraded(
    scenario: LoadedScenario,
    steps: StepResult[],
    stepValues: Record<string, unknown>,
    cursor: number,
    code: string,
    message: string,
  ): RunResult['degraded'] | null {
    // 已完成且成功的步骤
    const okSteps = steps.filter((s) => s.ok)
    if (okSteps.length === 0) return null

    // ★★ 只有「声明了 output 的步骤」才产出可交付的契约
    const partialOutputs: Record<string, unknown> = {}
    const completedSteps: string[] = []
    for (const s of okSteps) {
      const declared = scenario.steps.find((d) => d.id === s.stepId)
      if (!declared) continue
      completedSteps.push(s.stepId)
      if (declared.output) {
        const v = stepValues[s.stepId]
        if (v !== undefined) partialOutputs[declared.output] = v
      }
    }

    // ★★ 一个可用产出物都没有 → 没有降级的意义 → 走常规失败
    if (Object.keys(partialOutputs).length === 0) return null

    // 被跳过的步骤（cursor 之后的）
    const skippedSteps = scenario.steps
      .slice(cursor)
      .map((s) => s.id)
      .filter((id) => !completedSteps.includes(id))

    const outNames = Object.keys(partialOutputs)
    const userMessage =
      `已完成的 ${completedSteps.length} 个步骤里，有 ${outNames.length} 项结果可以直接使用` +
      `（${outNames.join('、')}）。\n` +
      `  → 后续步骤因为超出运行预算被跳过（${code}）。\n` +
      `  → 这些结果是已经通过检查的，可以直接使用；` +
      `若需要完整结果，请换一个更短的文件或更大的模型档位。`

    return {
      ok: true,
      message: userMessage,
      completedSteps,
      skippedSteps,
      partialOutputs,
    }
  }
}

/**
 * ★★ 预算类错误码判定
 *
 * ★ 为什么用**白名单**而不是「不是校验类就算预算类」：
 *   白名单意味着「新增错误码时默认**不**降级」——
 *   这是安全的默认：宁可少交付，不可错交付。
 *
 * ★★★ 第二十七轮修正：这个白名单原本是**硬编码在函数体里**的，
 *   与 Rust 侧 `summarize` 的判定、TS 侧 usage 落盘的白名单**三处各写一份**。
 *
 *   ★★★ 后果是**已经发生的漂移**：
 *   `budget.ts` 会产出 `BUDGET_CONFIG_INVALID`，
 *   但这个函数的白名单里**没有它** →
 *   配置文件无效导致的失败**不会降级交付**，
 *   而它本来属于「配置问题、产出物干净」的那一类。
 *   → 而且这种漂移**不会让任何测试变红**。
 *
 *   → 现在统一读 `error-codes.json`，与 Rust 侧同一份字节。
 */
function isBudgetErrorCode(code: string): boolean {
  return sharedIsBudgetErrorCode(code)
}

/**
 * 原始值的字符串键 —— null 表示无法作为键使用
 *
 * 保留原样（不归一化），供 resolveBranch 做第一轮精确匹配。
 */
function rawToKey(v: unknown): string | null {
  if (v === null || v === undefined) return null
  if (typeof v === 'boolean') return String(v)
  if (typeof v === 'number') return String(v)
  if (Array.isArray(v)) return v.length ? 'true' : 'empty'
  const s = String(v).trim()
  return s === '' ? null : s
}

/** 把任意值映射成 branch 的键 */
function truthyKey(v: unknown): string {
  if (v === true) return 'true'
  if (v === false) return 'false'
  if (v === null || v === undefined) return 'empty'
  if (Array.isArray(v)) return v.length ? 'true' : 'empty'
  const s = String(v).trim()
  if (s === '') return 'empty'
  if (['true', '1', 'yes', '是', '高', 'pass'].includes(s.toLowerCase())) return 'true'
  if (['false', '0', 'no', '否', '低', 'fail'].includes(s.toLowerCase())) return 'false'
  return s
}

/**
 * 按 basedOn 取出用于判断的值。
 *
 *   basedOn: judge        → 整个输出（对象本身）
 *   basedOn: judge.匹配   → 输出里的「匹配」字段
 *
 * ★★★ 第二十八轮修正：改用共享的 `pickRefField`（支持多层路径 + 剥离 `value` 段）。
 *   原来只取**一层**字段（`(value)[field]`），
 *   → `basedOn: a.b.c` 会被当成「找 a 里的 b.c 这个键」→ 找不到 → 分支静默走 default。
 */
function pickBranchValue(step: BranchStep, value: unknown): unknown {
  return pickRefField(step.basedOn, value)
}

/**
 * ★★★★ 产出文本提取 —— 结构化产出的「文本视图」（第二十九轮新增） ★★★★
 *
 * 【★ 这是一个真机实测抓出来的真实缺陷的解法】
 *
 * ★★★ 背景：
 *   foreach 的 body 步骤通常返回一个**结构化对象**
 *   （论文润色是 `{润色后正文, 改动类型, 是否涉及数据或引文}`），
 *   而「这个产出对应的文本是什么」在不同地方有不同的答案：
 *
 *   · 内容守恒护栏（runner.ts）—— 原本只认字符串 → **护栏完全失效**
 *   · 聚合工具（tools.ts）—— 只接受字符串 → **润色结果被丢弃**
 *
 *   → 两处各写一份、各认一种类型，就是「同类概念、两套实现」的又一次重演
 *     （第二十八轮刚在 step-ref.ts 上修过一次）。
 *
 * ★★★★ 修法：**一处定义，三处复用**：
 *   ① 内容守恒护栏用它取「产出文本」
 *   ② 聚合工具用它取「每段的润色后正文」
 *   ③ 场景作者可以在业务规则里用它做自定义判断
 *
 * 【★ 提取顺序是有讲究的】
 *
 *   ① **显式指定的文本字段**（`producedTextField`）
 *      → 场景作者明确说「产出里的哪个字段是正文」时，**优先**用它。
 *
 *   ② **常见中文字段名**（润色后正文 / 正文 / 内容 / 文本 / 结果 / 改写后 …）
 *      → 覆盖绝大多数「模型输出结构化对象」的场景。
 *
 *   ③ **对象里唯一的字符串值**
 *      → 结构未知时的兜底：只有一个字符串字段时，它**必然**是正文。
 *
 *   ④ **对象本身当字符串**
 *      → 产出本来就是字符串时。
 *
 *   ★ 顺序 ③ 之前**不能**用「取第一个字符串」：
 *     `{润色后正文: '...', 改动类型: '语言润色'}` 里
 *     第一个字符串不一定是正文 —— 字段顺序不该决定语义。
 *
 * @param produced 步骤产出
 * @param producedTextField 场景指定的文本字段名（可选）
 * @returns 提取到的文本；提取不到返回 null
 */
export function extractProducedText(
  produced: unknown,
  producedTextField?: string,
): string | null {
  return sharedExtractProducedText(produced, producedTextField)
}

/**
 * ★★★ 「产出元信息」也从共享模块取 ——
 *   护栏、聚合、溯源三者对「产出是什么」的判断必须一致。
 */
export { extractChangeMeta } from './produced-text.ts'

/**
 * ★★★★ 取循环项的一段短预览 —— 给进度事件用（第四十轮新增）
 *
 * ## 为什么需要
 *
 * foreach 的进度事件只说「第 3 / 30 项」，用户不知道**在处理什么**。
 * 给一句原文开头，用户能立刻确认「对，是这段」。
 *
 * ## 安全边界
 *
 * ★ 只取**前 40 个字符**，且：
 * - 换行替换成空格（避免撑坏单行布局）
 * - 截断后加省略号
 *
 * ★★★ 但**这个字符串会进界面** —— 必须确认它不会被当成
 * 「要落盘或上报的数据」。
 * → 进度事件只存在于内存中的 `state.scenario.progress`，
 *   usage 统计只落盘**指标数字**，不落盘事件内容。
 *   → 与「隐私红线：产出物只在内存里回传」一致。
 */
function itemPreview(item: unknown): string | undefined {
  // 常见形态：{ body: '...' }（论文段落）、{ text: '...' }、纯字符串
  let text: string | undefined
  if (typeof item === 'string') {
    text = item
  } else if (item && typeof item === 'object') {
    const rec = item as Record<string, unknown>
    for (const key of ['body', 'text', 'content', '正文', '内容']) {
      const v = rec[key]
      if (typeof v === 'string' && v.trim()) {
        text = v
        break
      }
    }
  }
  if (!text) return undefined

  const flat = text.replace(/\s+/g, ' ').trim()
  if (!flat) return undefined
  return flat.length > 40 ? flat.slice(0, 40) + '…' : flat
}
