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
import { BudgetGuard, resolveBudget, type BudgetOptions, type BudgetUsage } from './budget.ts'
import {
  classifyFailure,
  realSleep,
  type FailureClassification,
  type Sleeper,
} from './failure-profile.ts'
import type { LLMClient } from './llm.ts'
import { exceedsCeiling, type ModelTier } from './tier.ts'
import { isBudgetErrorCode as sharedIsBudgetErrorCode } from './error-codes.ts'
import { extractProducedText as sharedExtractProducedText } from './produced-text.ts'
import type { FileIO } from './host.ts'
import type {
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
  stepId?: string
  message?: string
  detail?: string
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

export class Runner {
  private opts: Required<Omit<RunnerOptions, 'confirm' | 'onProgress'>> & {
    confirm?: RunnerOptions['confirm']
    onProgress?: RunnerOptions['onProgress']
  }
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
      budget: options.budget ?? {},
      modelTier: options.modelTier ?? 'small',
      tierCeiling: options.tierCeiling,
      strictCapability: options.strictCapability ?? false,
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
   * 执行整个场景。
   *
   * @param onEvent 事件回调（UI 用来显示进度）
   */
  async run(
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
          inputText: this.extractInputText(),
          scenarioId: scenario.manifest.id,
        },
      )
      if (!audit.ok) {
        emit({
          type: 'check_fail',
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

    emit({ type: 'scenario_end', message: '场景执行完成' })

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
    const text = this.extractInputText()
    if (text === undefined) return { ok: true, issues: [] }

    // ★ 路径长度不等于正文长度 —— 别把路径当正文查
    const looksLikePath = text === this.opts.input?.['file']
    if (looksLikePath) return { ok: true, issues: [] }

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
      return {
        stepId: step.id,
        ok: false,
        error: {
          code: budgetCode ?? 'STEP_EXCEPTION',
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
              `\n  → 论文太长时，可以先拆成几份分别处理。`,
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
      const guard = this.checkItemPreserved(item, lastValue)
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
  private checkItemPreserved(item: unknown, produced: unknown): string | null {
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
    if (pLen === 0) return '润色结果为空 —— 原文内容丢失'

    const ratio = Math.abs(pLen - oLen) / oLen
    if (ratio > 0.4) {
      return (
        `润色后长度偏离原文 ${(ratio * 100).toFixed(0)}%` +
        `（原文 ${oLen} 字 → 润色后 ${pLen} 字），超过允许的 40%` +
        ` —— 这不是润色，是重写了内容`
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
      throw new Error(
        `未注册的工具「${step.tool}」—— 场景「${scenario.manifest.id}」的步骤「${step.id}」无法执行`,
      )
    }

    // 权限门禁
    if (step.requiresPermission && this.opts.confirm) {
      const q = `步骤「${step.id}」需要${step.permission === 'write' ? '写入' : '访问'}：${
        String(step.args?.path ?? '（未指定路径）')
      }`
      const ans = await this.opts.confirm(q, ['允许', '拒绝'])
      if (ans !== '允许') {
        throw new Error(`用户拒绝了步骤「${step.id}」的权限请求`)
      }
    }

    // 模板渲染
    const vars = this.buildVars(scenario, stepValues, stepOutputs, loopCtx)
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

    return tool(rendered, {
      grantedPaths: this.opts.grantedPaths,
      // ★★★ 文件 IO 宿主透传（第十九轮）—— 工具代码在两种宿主下完全相同
      io: this.opts.io,
      confirm: this.opts.confirm,
      onProgress: this.opts.onProgress,
      // ★ 输入预检配置传给工具 —— 读文件类工具据此做内容完整性检查
      preflight: this.opts.preflight ?? scenario.preflight,
    })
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

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      attempts = attempt + 1
      const user =
        attempt === 0
          ? rendered.text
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

      const r = await this.opts.llm.chat({
        system: step.system,
        user,
        schema: step.resolvedSchema,
        schemaName: step.schemaName,
        temperature: step.temperature,
        maxTokens,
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
        if (r.finishReason === 'length') {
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
      const guarded = guardStructured(
        cleaned,
        step.resolvedSchema,
        step.businessRules as never,
        ctx,
      )
      if (!guarded.ok) {
        lastIssues = guarded.issues.length
          ? guarded.issues
          : [{ path: '$', message: '校验未通过', level: 'error' }]
        lastErr = lastIssues.map((i) => i.message).join('; ')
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
          inputText: this.extractInputText(),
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

    return {
      stepId: step.id,
      ok: false,
      error: {
        code: isConfigFailure ? 'CONFIG_FAILED' : 'VALIDATION_FAILED',
        message: isConfigFailure
          ? `步骤「${step.id}」失败：${failedProfile.reason}。\n` +
            `最后一次的问题：\n` +
            lastIssues.map((i) => `  - ${i.path}: ${i.message}`).join('\n') +
            `\n  → 这类问题重试也没用，请检查本地模型服务是否已启动、模型档位是否匹配。`
          : `步骤「${step.id}」重试 ${maxRetries} 次仍未通过校验。\n` +
            `最后一次的问题：\n` +
            lastIssues.map((i) => `  - ${i.path}: ${i.message}`).join('\n') +
            (lastErr ? `\n模型返回：${lastErr.slice(0, 300)}` : ''),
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
      throw new Error(
        `分支指向了不存在的步骤「${target}」（可跳转的步骤: ${queue.map((s) => s.id).join('、')}）`,
      )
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
   */
  private extractInputText(): string | undefined {
    const input = this.opts.input ?? {}
    let best: string | undefined
    for (const v of Object.values(input)) {
      if (typeof v !== 'string') continue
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
