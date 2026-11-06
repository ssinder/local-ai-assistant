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

/** JSON Schema 子集 —— 传递给 llama-server response_format.json_schema */
export interface JSONSchema {
  type: 'object' | 'array' | 'string' | 'number' | 'integer' | 'boolean' | 'null'
  properties?: Record<string, JSONSchema>
  items?: JSONSchema
  required?: string[]
  enum?: (string | number | boolean)[]
  additionalProperties?: boolean
  description?: string
  /** ★ 数组元素个数上限 —— 小模型常输出 20 条「工作经历」这种明显异常 */
  maxItems?: number
  /** ★ 字符串最小长度 —— 挡「空理由必是编造」这类规则 */
  minLength?: number
  /** ★ 字符串最大值 */
  maxLength?: number
}

/** 步骤类型 —— 只有三种，没有"让模型自由决定下一步" */
export type StepType = 'llm' | 'script' | 'branch'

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
   */
  check: (
    value: unknown,
    ctx?: { upstream?: Record<string, unknown> },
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

export type Step = LLMStep | ScriptStep | BranchStep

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
