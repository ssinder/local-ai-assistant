/**
 * 核心类型定义 —— 所有场景共享的抽象基元
 *
 * 设计原则（来自本机实测，详见 docs/benchmarks.md 与
 * research/qwen35-migration-compat.md）：
 *  1. 模型只做单步生成，不做多轮决策
 *  2. 结构化输出必须走 json_schema + strict，禁止 json_object
 *  3. tool call 必须多通道解析（原生 tool_calls + JSON 回退 + XML 式回退）
 *  4. ★ schema 的 required 不是「校验」，是「强制填满」——
 *     小模型宁可凭空编造也不肯输出空数组（实测 0.8B 全字段 required → 10/10 造项目；
 *     收敛 required → 0/10）。「必须有值」要写成 BusinessRule。
 */

/**
 * JSON Schema 子集 —— 传递给 llama-server response_format.json_schema
 *
 * ★★ 第十八轮扩充：补齐了「写出来却从未被校验」的关键字。
 *
 *   为什么这很重要 —— 一个**从未生效的约束比没有约束更危险**：
 *   场景包作者在 schema 里写了 `pattern: '^\\d{4}$'`，
 *   看到「我写了约束」就放心了，但代码根本不看它 →
 *   约束成为一句空承诺，而空承诺比诚实地说「我没做这层检查」更糟。
 *
 *   已补齐：`minItems` / `pattern` / `minimum` / `maximum` /
 *            `exclusiveMinimum` / `exclusiveMaximum` / `minProperties` /
 *            `allOf` / `anyOf` / `oneOf` / `not` / `multipleOf`
 */
export interface JSONSchema {
  /** ★ 类型名；数组形式表示「或」语义，如 `['string','null']` */
  type?: SchemaType | SchemaType[]
  properties?: Record<string, JSONSchema>
  items?: JSONSchema
  required?: string[]
  enum?: (string | number | boolean)[]
  additionalProperties?: boolean
  description?: string
  /** ★ 数组元素个数上限 —— 小模型常输出 20 条「工作经历」这种明显异常 */
  maxItems?: number
  /** ★ 数组元素个数下限 */
  minItems?: number
  /** ★ 字符串最小长度 —— 挡「空理由必是编造」这类规则 */
  minLength?: number
  /** ★ 字符串最大值 */
  maxLength?: number
  /** ★ 正则约束 —— 如 `'^\\d{4}$'`（毕业年份） */
  pattern?: string
  /** ★ 数值下界（含） */
  minimum?: number
  /** ★ 数值上界（含） */
  maximum?: number
  /** ★ 数值下界（不含） */
  exclusiveMinimum?: number
  /** ★ 数值上界（不含） */
  exclusiveMaximum?: number
  /** ★ 数值必须是该值的整数倍 */
  multipleOf?: number
  /** ★ 对象最少字段数 */
  minProperties?: number
  /** ★ 对象最多字段数 */
  maxProperties?: number
  /** ★ 全部满足 */
  allOf?: JSONSchema[]
  /** ★ 至少满足一个 */
  anyOf?: JSONSchema[]
  /** ★ 恰好满足一个 */
  oneOf?: JSONSchema[]
  /** ★ 必须不满足 */
  not?: JSONSchema
}

/** JSON Schema 的类型名 */
export type SchemaType =
  | 'object'
  | 'array'
  | 'string'
  | 'number'
  | 'integer'
  | 'boolean'
  | 'null'

/**
 * ★★★ 步骤类型 —— 四种，没有"让模型自由决定下一步"
 *
 * ★★★ 第二十八轮新增 `foreach`：
 *
 *   背景 —— 第三个场景包（论文润色）撞出的**真实引擎缺口**：
 *   前三种类型里没有任何一种能表达「对一组元素重复做同一件事」。
 *
 *   ★ 为什么这不是「场景自己想办法绕过」的问题：
 *     论文润色必须**逐段**做。如果一次性把全文丢给模型，
 *     2B 模型在 5000 字上会「看起来通顺但内容丢了」——
 *     而「内容丢了」正是这个场景**最不能接受**的失败模式。
 *     → 所以「逐段」不是优化，是**正确性要求**。
 *
 *   ★ 为什么不能用 branch 绕：
 *     branch 是**二选一**（命中/不命中），
 *     而逐段处理是「对 N 个元素各做一次」。
 *     → 用 branch 表达 N 段 = 要写 N 个分支，
 *       而段落数由用户文件决定 —— 场景包不可能预先知道。
 *
 *   ★ 为什么不能只靠「一次 LLM 调用输出一个数组」：
 *     那正是「全文重写」的变体 —— 模型一次要处理 N 段，
 *     注意力仍然会散，而且失败时**全盘皆输**（重试要从头再来）。
 *     → 逐段调用天然带来「失败只影响那一段、可单独重试」的好处。
 */
export type StepType = 'llm' | 'script' | 'branch' | 'foreach'

/** 权限级别 */
export type PermissionLevel =
  | 'none'      // 纯读，无副作用
  | 'read'      // 读用户授权目录
  | 'write'     // 写用户授权目录
  | 'elevated'  // 需要明确确认的高风险操作

/** 计算后端 —— 与 sidecar.rs 的 Backend 对齐 */
export type BackendKind = 'cuda' | 'vulkan' | 'metal' | 'cpu'

/**
 * ★ 业务校验规则 —— 「格式对但语义错」的拦截层
 *
 * 约束解码只保证语法合法，不保证语义正确。
 * 把「低风险」写成「高风险」在 JSON 语法上完全合法，必须靠这层拦。
 */
export interface BusinessRule {
  /** 规则标识，出错时回灌给模型用 */
  id: string
  /** 人类可读描述 */
  description: string
  /**
   * 检查函数 —— 返回 null 表示通过，返回字符串表示错误原因。
   *
   * ctx 提供上游步骤输出，用于跨步骤一致性校验
   * （如「改写后工作经历条数 == 抽取出的条数」）。
   *
   * ★★★★ 第三十三轮新增：`arrayIndex`（第三十三轮新增）——
   *   校验数组输出时，当前元素在数组里的下标（0 起）。
   *   没有它，规则无法做「逐条对应」校验
   *   （只能拿所有元素的合并文本比对 → 张冠李戴查不出来）。
   */
  check: (
    value: unknown,
    ctx?: {
      upstream?: Record<string, unknown>
      /** 当前元素在数组里的下标（0 起）；非数组元素时为 undefined */
      arrayIndex?: number
      /** 当前元素所属数组的长度 */
      arrayLength?: number
    },
  ) => string | null
}

export interface StepContext {
  /** 步骤执行过程中的实时状态回调 */
  onProgress?: (msg: string, detail?: string) => void
  /** 用户已授权的目录 */
  grantedPaths: string[]
  /** 是否处于交互式确认模式 */
  confirm?: (question: string, options: string[]) => Promise<string>
}

export interface LLMStep {
  id: string
  type: 'llm'
  /** 系统提示模板 */
  system: string
  /** 用户输入模板，支持 {{stepId.value}} 引用 */
  user: string
  /** 约束解码 schema —— 必填 */
  schema: JSONSchema
  temperature?: number
  maxTokens?: number
  /** 输出变量名 */
  output?: string
  /** ★ prompt 模板引用（与 system/user 二选一，避免两处措辞漂移） */
  promptRef?: string
  /** ★ schema 文件引用 */
  schemaRef?: string
  /** ★ json_schema 的 name 字段 */
  schemaName?: string
  /** ★ 业务校验规则 —— 语义层守卫 */
  businessRules?: BusinessRule[]
  /**
   * ★★★★ 合理性校验的场景级配置（第二十一轮新增）
   *
   * ★★★ 为什么需要它：
   *   合理性校验（`sanity.ts`）里的「结论性断言」词表
   *   （保证 / 承诺 / 一定能 / 最适合…）是**为简历改写设计的** ——
   *   在简历里，「保证」「承诺」几乎必然是模型编造。
   *
   *   ★★ 但同一个词在**合同审查**里是完全合法的业务术语：
   *   「要求对方承诺在 30 天内付款」是**正常的谈判建议**，
   *   不是模型编造。
   *   → 不加区分的话，合同审查会被这条规则**误伤** ——
   *     而校验规则误伤比校验规则漏检更隐蔽：
   *     它让一个正确的场景**跑不起来**。
   *
   * ★★★ 实测（第二十一轮，Qwen3.5-2B，合同精查路径）：
   *   20 轮里 1 轮失败，失败原因正是
   *   「输出里出现了原文没有的结论性断言「承诺」」。
   *
   * ★★ 设计原则：**校验项默认开启，但允许场景按需关闭**。
   *   → 关闭必须是**显式声明**（写在 manifest 里），
   *     而不是「引擎发现误伤就自动关」——
   *     否则「约束会自动失效」，比误伤更危险。
   */
  sanity?: {
    /** 跳过哪些检查项（名字见 `SANITY_CHECKS`） */
    skip?: string[]
  }
}

export interface ScriptStep {
  id: string
  type: 'script'
  /** 工具名，需在 Rust 能力层注册 */
  tool: string
  args: Record<string, unknown>
  /** 该工具需要的权限级别 */
  permission?: PermissionLevel
  output?: string
  /** ★ 是否需要用户明确授权（比 permission 更严格的门禁） */
  requiresPermission?: boolean
}

export interface BranchStep {
  id: string
  type: 'branch'
  /** 判定条件基于哪个步骤的输出 */
  basedOn: string
  /** 分支映射：条件值 -> 下一个步骤 id */
  branches: Record<string, string>
  /** 置信度低于此阈值时询问用户 */
  minConfidence?: number
}

/**
 * ★★★★ foreach 步骤 —— 对一组元素重复执行同一批步骤（第二十八轮新增）
 *
 * 【它解决什么问题】
 *
 * 论文润色的核心约束是「模型只在**一个段落**的尺度上工作」：
 *   - 2B 模型改不动长文本（5000 字会「看起来通顺但内容丢了」）
 *   - 用户要的是润色不是重写（论点、数据、引文一个字都不能变）
 *   - 学术写作要求「每一处改动都要能解释」
 *
 * → 所以必须是「分块（确定性） → 逐块润色（模型） → 聚合（确定性）」。
 *
 * 【语义】
 *
 *   foreach 会把 `items` 里的**每一个元素**依次送进 `body` 里的步骤，
 *   每次送入时都额外提供一个循环变量（默认名 `item`）。
 *
 *   产出是一个**数组**，长度与 `items` 一致，元素顺序与 `items` 一致。
 *   → 「顺序不变」是结构性保证，不是靠模型自觉。
 *
 * 【为什么它是「结构性保证」而不是「校验」】
 *
 *   校验只能告诉你「结果不对」；
 *   而 foreach 保证「标题不会被润色、段落顺序不会变、参考文献不会丢」——
 *   因为这些**根本不在 body 里**，模型碰不到它们。
 *
 * 【失败语义 —— 关键设计】
 *
 *   某一项失败时**默认中止整个 foreach**，而不是跳过它继续跑。
 *
 *   ★★ 为什么不能「跳过继续」：
 *     对论文润色来说，漏掉一段 = 用户的论文里有一段没被润色，
 *     而用户**不知道**（产出物看起来是完整的）。
 *     → 这正是我们一路在消灭的「看起来对但其实错了」。
 *   → 所以要么这一项成功，要么整体失败（用户看得见）。
 *
 *   ★★ 但「中止」不等于「作废前面的成果」：
 *     引擎会把已完成项的结果保留在 `partialOutputs` 里，
 *     配合第二十六轮的降级交付机制，用户能拿到「润色了 N-1 段」。
 */
export interface ForEachStep {
  id: string
  type: 'foreach'
  /**
   * ★★★ 数据来源 —— 指向某个上游步骤的输出数组
   *
   * 格式：`步骤id.字段路径`，如 `split_paper.paragraphs`。
   * 引擎会从上游步骤的输出里按路径取值，**必须得到数组**。
   */
  items: string
  /**
   * ★★ 循环变量在模板里的名字 —— 默认 `item`
   *
   * 例：`items: split_paper.paragraphs`、`itemVar: paragraph`
   * → 模板里写 `{{paragraph.body}}`。
   */
  itemVar?: string
  /**
   * ★★ body —— 对每个元素重复执行的步骤序列
   *
   * ★ 只能是 llm / script 步骤 —— **不能嵌套 foreach**
   *   （嵌套会让「跑了多少步」变得无法估算，预算就失去意义了）。
   * ★ 也不能有 branch —— 分支语义是「路径互斥」，
   *   在循环里没有意义（选哪条路都一样）。
   */
  body: Step[]
  /**
   * ★★ 输出名 —— 循环结果数组的变量名
   *
   * 下游可以用 `{{steps.<id>.value}}` 引用它（拿到整个数组）。
   */
  output?: string
  /**
   * ★★ 失败时的行为
   *
   * - `abort`（默认）：任一项失败 → 整个 foreach 失败
   * - `keepGoing`：失败项用 `null` 占位，继续跑完
   *
   * ★ 默认 abort 的理由见上面的「失败语义」。
   */
  onError?: 'abort' | 'keepGoing'
  /**
   * ★★ 单项最大重试次数 —— 覆盖 Runner 的全局 maxRetries
   *
   * 逐段处理时，某一段失败不该让**所有**段都用同一个重试次数。
   * 但这个字段的真正价值是：场景作者可以为「本就很长的段落」单独放宽。
   */
  maxItemRetries?: number
}

export type Step = LLMStep | ScriptStep | BranchStep | ForEachStep

export interface ScenarioManifest {
  id: string
  name: string
  version: string
  description?: string
  icon?: string
  /** 隐私声明：local-only 表示数据不出本机 */
  privacy?: 'local-only' | 'local-with-download'
  /** 触发词 —— 场景路由靠它 */
  triggers: string[]
  /**
   * ★ 最低物理内存需求 GB
   *
   * 语义说明：这是「能不能装下并跑动」的硬门槛，
   * 但「内存够 ≠ 能流畅跑」——还要看后端与模型档位。
   */
  minRamGB?: number
  /** ★ 最低可运行的模型档位（与 llm.ts 的 ModelTier 对齐） */
  minModelTier?: 'tiny' | 'small' | 'medium' | 'large'
  /** ★ 是否要求有可用 GPU 后端（纯核显也算） */
  requiresGpu?: boolean
  /** ★ 允许的后端，缺省表示任意 */
  backends?: BackendKind[]
  steps: Step[]
}

export interface StepResult {
  stepId: string
  ok: boolean
  value?: unknown
  error?: { code: string; message: string }
  /** 实际重试次数 */
  attempts: number
  latencyMs: number
  /** 是否走了降级路径 */
  degraded: boolean
}

export interface RunResult {
  scenarioId: string
  ok: boolean
  steps: StepResult[]
  finalValue?: unknown
  error?: { code: string; message: string }
  totalLatencyMs: number
  /**
   * ★★★ 场景产出物（第三十轮新增）—— 按**输出名**索引
   *
   * ★ 为什么需要它：
   *   论文润色会给用户**两份**文件（润色结果 + 改动报告），
   *   但界面只显示了**路径**——
   *   → 用户要「核对改动」就必须先打开文件、翻到对应段落。
   *   → 而「改动报告」存在的全部意义就是**方便核对**。
   *
   * ★★★ 为什么是「**调用方点名要**」而不是「全部回传」★★★
   *
   *   ★ 实测踩到的坑：一开始是「把顶层步骤声明的 output 全部回传」，
   *     结果 `paper_split`（分块结果，装着**整篇论文**）也进来了。
   *   → 一是预览面板可能被整篇论文撑爆，
   *     二是「全部回传」把大量用户**没要求**的数据带过了边界。
   *
   *   ★★ 关键判断：「哪些产出是给用户看的」是**展示层**的关切，
   *     不是场景包的关切 ——
   *     场景包负责产出数据，界面负责决定展示什么。
   *   → 所以由调用方（前端）显式点名，最小化原则。
   *
   * ★★★ 隐私边界（与用量上报同一条纪律）：
   *   这里的内容**只留在内存里**给当前界面显示，
   *   **绝不**上报、**绝不**落盘到统计文件。
   */
  outputs?: Record<string, unknown>
  /**
   * ★★★ 运行用量指标（第二十二轮新增）
   *
   * ★ 对齐 FinOps guardrails 的 metrics 清单：
   *   cost per completed task / budget-hit rate / retries per task /
   *   steps per task / tool-call 分布
   *
   * ★ 本项目没有 API 账单（完全离线），
   *   所以用 token 数代替「成本」—— 它是本地推理耗时的直接代理指标。
   *
   * ★ 成功与失败路径**都**要填 —— 只记成功会低估消耗，
   *   而失败的消耗通常更高。
   */
  usage?: {
    /** 已消耗 token（输入 + 输出） */
    tokens: number
    promptTokens: number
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
   * ★★★ 降级交付信息（第二十六轮新增）
   *
   * ★★★ 为什么要做降级交付：
   *   预算撞顶时，旧行为是「整次运行作废，报错」——
   *   用户等了几分钟，最后什么都拿不到。
   *
   *   ★ 对齐 Agent Native 的做法：
   *   「无论哪个先耗尽（预算/步数/验证器），
   *   都触发一个**带标签的退出**，而不是抛异常」，
   *   且「已完成的部分仍然可用」。
   *
   * ★★ 对本项目的具体意义：
   *   合同精查路径里，前 3 步（读文件 / 规则扫描 / 收集待判定清单）
   *   都是**确定性脚本** —— 它们的产出完全可用。
   *   如果第 4 步（模型逐条判定）撞了预算，
   *   规则扫描结果（用户最关心的「哪些条款有风险」）**不该被一起丢掉**。
   *
   * ★★ 什么时候**不**降级：
   *   - 校验失败（模型输出不合格）→ 不能交付，那是错误结果
   *   - 产出物验收失败 → 不能交付，那是垃圾文件
   *   - 预算类错误 → 可以降级，前面的产出物是干净的
   */
  degraded?: {
    /** 是否处于降级状态 */
    ok: boolean
    /** 给用户看的说明 —— 说清楚「拿到了什么、缺了什么」 */
    message: string
    /** 已完成且可用的步骤 id */
    completedSteps: string[]
    /** 因预算被跳过的步骤 id */
    skippedSteps: string[]
    /** 可用的部分产出物（已完成步骤里声明了 output 的那些） */
    partialOutputs?: Record<string, unknown>
  }
}

// ─────────────────────────────────────────────────────────────
// 自动配置（第十轮新增）
// ─────────────────────────────────────────────────────────────

/**
 * ★★★ 自动配置相关类型 —— 必须与 Rust 侧 serde 输出**逐字段对应**
 *
 * ★★★ 跨语言契约（dev-plan §3.6）：
 *   Rust 的 `#[serde(rename_all = "camelCase")]` 决定了这里的字段名。
 *   改 Rust 侧字段名时**必须**同步改这里，否则前端会拿到 undefined ——
 *   而 undefined 在 JS 里不会报错，只会静默变成「没有理由」「准确率 0」。
 *   （这正是「跨语言思维惯性是隐蔽 bug 高发区」的典型形态。）
 */

/** 硬件档位 —— 与 Rust 的 `HardwareTier` 对应 */
export type HardwareTier = 'minimal' | 'standard' | 'performance'

/** 计算后端 —— 与 Rust 的 `Backend` 对应 */
export type BackendKind = 'cuda' | 'vulkan' | 'metal' | 'cpu'

/** 设备画像（展示用） */
export interface DeviceReport {
  totalMemoryGb: number
  /** ★ 当前可用内存 —— 选型的真正依据 */
  availableMemoryGb: number
  cpuCores: number
  freeDiskGb: number
  backend: BackendKind
  /** ★ 体验上限档位 */
  tier: HardwareTier
  /** ★ 档位中文名 */
  tierName: string
  /** ★ 档位说明（面向小白） */
  tierDesc: string
  /** 该档位能到的实测准确率 */
  measuredAccuracyPercent: number
  /** ★★★ 速度预期 —— 面向小白的「大概会有多快」 */
  speed?: SpeedExpectation
}

/** 被排除的候选 */
export interface RejectedModel {
  fileName: string
  reason: string
}

/**
 * ★★ 阻塞类型 —— 让前端能分别渲染内存/磁盘提示
 *
 * ★ 内存不足与磁盘不足的**解法完全不同**：
 *   内存 → 关掉其他程序
 *   磁盘 → 清理磁盘空间
 * 而且**可能同时发生** —— 必须能分开呈现，不能合并成一句话。
 */
export type BlockedKind =
  | 'memory'
  | 'disk'
  | 'memoryAndDisk'
  | 'noModel'
  | 'backendUnavailable'

/** ★ 结构化的阻塞信息 */
export interface BlockedInfo {
  kind: BlockedKind
  requiredMemoryGb: number
  availableMemoryGb: number
  requiredDiskGb: number
  freeDiskGb: number
  /** 面向小白的一句话说明 */
  message: string
}

/**
 * ★★★ 上限受限的原因
 *
 * ★★★ 即使现在能跑，也要告诉用户「什么卡住了上限」：
 *   磁盘只剩 1GB 时选型器会挑 0.8B（装得下），
 *   但**磁盘快满这件事不能只藏在折叠列表里** ——
 *   用户默认不会展开那个区域，等于信息丢失。
 *   清一下磁盘就能用 4B（92% vs 76%），这个价值必须主动说出来。
 */
export type LimitingFactor = 'diskSpace' | 'memory' | 'memoryAndDisk'

/**
 * ★★★ 三档适配判定 —— 与 Rust 的 `FitLevel` 对应
 *
 * ★★★ 为什么不能只有布尔值（第十四轮竞品调研）：
 *   竞品全都用三档（Jan 的 `Fits`/`May be slow`/`Won't fit`）。
 *   只有 `canRun: boolean` 时，
 *   「16GB 跑 4B（流畅 50 tok/s）」与
 *   「8GB 跑 4B（勉强 6.7 tok/s）」显示完全一样 —— 体验差 7 倍。
 *
 * ★ 而「能跑但很慢」比「跑不动」更危险：
 *   用户以为一切正常，实际每次等 30 秒，然后以为软件卡死了。
 */
export type FitLevel = 'comfortable' | 'tight' | 'blocked'

/**
 * ★★★ 更流畅的替代品 —— 用户在「更准」与「更快」之间自己选
 *
 * ★ 不自动改选：准确率差 12pp 是**产品决策**，不该由技术逻辑替用户做。
 */
export interface ComfortableAlternative {
  fileName: string
  sizeLabel: string
  measuredAccuracy: number
  /** ★ 这个准确率是实测得来的吗 */
  measured: boolean
  /** 与当前选择的准确率差（百分点）—— 负数表示更准 */
  accuracyDelta: number
}

/**
 * ★★★ 速度预期 —— 面向小白的「大概会有多快」
 *
 * ★ 只给区间与档位名，**绝不给精确数字** ——
 *   我们没在用户这台机器上测量过。
 */
export interface SpeedExpectation {
  /** 速度档位名（流畅 / 较快） */
  label: string
  /** 面向小白的体感说明 */
  detail: string
  /** 慢端速度（tok/s）—— 实测外推表的最低值 */
  slowTps: number
  /** 快端速度（tok/s）—— 实测外推表的最高值 */
  fastTps: number
}

/** 选型结果 */
export interface Selection {
  fileName: string
  sizeBytes: number
  tier: HardwareTier
  /** ★ 为什么选它 */
  reason: string
  /** 实测准确率（百分比） */
  measuredAccuracy: number
  /**
   * ★★ 这个准确率是实测得来的吗？
   *
   * ★ 为 false 时 `measuredAccuracy` 是**占位值**，
   *   前端**不得**说「实测 X%」—— 那是在编造我们没做过的测量。
   */
  measured: boolean
  /** ★ 降级说明 */
  degradedNote: string
  /** ★ 被排除的候选 */
  rejected: RejectedModel[]
  /** ★ 能不能真的跑起来 */
  canRun: boolean
  /** ★★★ 三档适配判定 */
  fitLevel?: FitLevel
  /** ★★★ 更流畅的替代品（选中项只是「能跑但会慢」时给出） */
  comfortableAlternative?: ComfortableAlternative
  /** ★ 跑不起来的原因 */
  blockedReason: string
  /** ★ 结构化的阻塞信息（可选） */
  blocked?: BlockedInfo
  /** ★★★ 是什么限制了这台电脑的上限（可选） */
  limitingFactor?: LimitingFactor
}

/** `autoconfigure` 命令的完整返回值 */
export interface AutoConfigureResult {
  device: DeviceReport
  selection: Selection
  /** ★ 选中的模型完整路径 */
  modelPath: string
  /** 该模型是否在知识库里（库里才有实测准确率） */
  knownModel: boolean
}
