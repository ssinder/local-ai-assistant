/**
 * 核心类型定义 —— 所有场景共享的抽象基元
 *
 * 设计原则（来自本机实测，详见 docs/benchmarks.md）：
 *  1. 模型只做单步生成，不做多轮决策
 *  2. 结构化输出必须走 json_schema + strict，禁止 json_object
 *  3. tool call 必须双通道解析（原生 tool_calls + content 回退）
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
}

/** 步骤类型 —— 只有三种，没有"让模型自由决定下一步" */
export type StepType = 'llm' | 'script' | 'branch'

/** 权限级别 */
export type PermissionLevel =
  | 'none'      // 纯读，无副作用
  | 'read'      // 读用户授权目录
  | 'write'     // 写用户授权目录
  | 'elevated'  // 需要明确确认的高风险操作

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
  /** 最低内存需求 GB */
  minMemoryGB?: number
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
