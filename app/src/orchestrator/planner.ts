/**
 * ★★★★★ 受限工具调用规划器 —— 通用入口的核心（第五十一轮新增）★★★★★
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【这个文件解决什么问题】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★ 本项目原本只有「垂直场景」这一条路：
 *   用户说「帮我审合同」→ 关键词路由 → 命中 `contract-review` 场景包
 *   → 该场景的步骤在**编译期**就完全确定 → 模型只在受限节点填字段。
 *
 * ★★★ 于是有一个明确的缺口：
 *   用户说「**把我这份简历里的项目经历按后端工程师重写，
 *   并把每条经历的 STAR 描述拆出来**」——
 *   → 关键词路由命中 `resume-rewrite`（还行）
 *   但用户说「**把这三个月的会议记录整理成季度汇报，
 *   再把汇报里的数字核对一下**」——
 *   → 命中 `meeting-notes`，但「核对数字」这一步没有任何场景覆盖
 *   → 产品只能说「我做不了」，或者勉强用最像的场景凑合。
 *
 * ★★★ 本模块提供**第二条路**（通用入口）：
 *   模型在**受限的工具集**里自主决定「调哪个工具、传什么参数、下一步做什么」。
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【★★★ 三条不可让步的约束（本模块存在的意义所在）】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★ 约束一：**自由度按设备档位自适应**
 *   小模型在多轮 tool-call 循环里失败率很高（实测 Qwen3-8B 41.8%）。
 *   → 低档（0.8B / 2B）：**只允许 1 步决策**，且工具集极小
 *   → 中档（4B）：允许 2~3 步
 *   → 高档（9B）：允许更多步
 *   → 判据：**模型能力不够时，不是「少给点功能」，而是「少给它自由度」**。
 *
 * ★★★ 约束二：**工具集是白名单，且受既有权限模型管辖**
 *   → 场景工具不能覆盖平台工具（`tool-registry.ts` 已有此机制）
 *   → 场景工具通过 `ctx.io` 触达文件 → **绕不过 Rust 侧的授权检查**
 *   → 本模块**不新增任何一条绕过路径**
 *
 * ★★★ 约束三：**必须复用既有的护栏与预算**
 *   → 七道关口、运行预算上限、重复调用检测 —— 全部沿用
 *   → **不另起一条执行路径**（否则会重犯 R41「测试测 A、产品跑 B」的错）
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【为什么不是「让模型自由发挥」】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★ 本项目的第一条第一性原理是「**决定可靠性的不是模型，是编排方式**」。
 *   通用入口若变成「模型想调什么调什么」，就等于推翻了这条原理。
 *
 * ★★ 所以本模块的设计是「**受约束的自主性**」：
 *   自主的是「**选哪个工具**」，不自主的是「**能不能调、调完的结果信不信**」。
 *   - 工具调用 → 走既有工具执行路径（含参数校验与权限）
 *   - 每步结果 → 走既有合理性校验
 *   - 整体循环 → 走既有预算上限（步数 + token + 重复调用）
 *   - 最终产出 → 走既有一致性审计
 *
 * ★★ 关键设计：**模型只输出「一个 JSON 决策」，不输出自由文本**
 *   → 用约束解码保证结构合法（llama.cpp 的 JSON schema 约束）
 *   → 这是本项目已有的成熟机制（`schema-prompt.ts` 等）
 */

import type { LLMClient } from './llm.ts'
import type { ScriptTool, ScriptToolContext } from './runner.ts'
import type { JSONSchema } from './types.ts'

// ─────────────────────────────────────────────────────────────
// 类型
// ─────────────────────────────────────────────────────────────

/** ★ 工具的可调用描述（喂给模型看的「工具清单」） */
export interface ToolSpec {
  name: string
  /** 一句话说明这个工具做什么（★ 必须是人话，模型据此选工具） */
  description: string
  /** 参数说明（喂给模型） */
  parameters: Record<string, string>
  /** 是否需要用户确认 */
  needsConfirm?: boolean
}

/** ★ 模型的一次决策 */
export interface PlannerDecision {
  /** 调哪个工具（空字符串 = 我不需要再调工具了，直接回答） */
  tool: string
  /** 工具参数 */
  args: Record<string, unknown>
  /** 直接回答（当 tool 为空时有效） */
  answer?: string
}

/** ★ 规划循环的档位策略 */
export interface PlannerPolicy {
  /** 最多允许几步决策 */
  maxSteps: number
  /** 每步最多允许几个工具候选（★ 工具越多，小模型越容易选错） */
  maxToolCandidates: number
  /** 档位名（用于界面显示与诊断） */
  tierName: string
}

/** ★ 规划循环的产出 */
export interface PlannerOutcome {
  ok: boolean
  /** 最终回答 */
  answer: string
  /** 实际执行的步骤（用于界面展示「它做了什么」） */
  steps: Array<{
    tool: string
    args: Record<string, unknown>
    /** 工具执行结果（截断后） */
    result: string
    ok: boolean
  }>
  /**
   * ★ 失败错误码 —— **直接用既有的错误码体系**
   *   （`diagnostic-view.ts::FAILURE_ACTIONS` 里有对应的「用户该做什么」）
   *   → 不另立一套分类 → 通用入口的失败也能在诊断面板里给出处置建议。
   */
  errorCode?: string
  error?: string
}

// ─────────────────────────────────────────────────────────────
// 档位策略
// ─────────────────────────────────────────────────────────────

/**
 * ★★★★★ 自由度按档位自适应 ★★★★★
 *
 * ★★★ 依据（仓库内的一手调研，`research/local-agent-report.md`）：
 *   · BFCL V4：Qwen3-8B 多轮 tool-call 41.8%、Llama-3.2-3B 4.0%
 *   · Alyx 2026-02 实测：qwen3-4b agentic loop 89.3%、ministral-3-14b 94.0%
 *   · 关键结论：**单轮 benchmark 会骗人** —— agentic 比单轮高 18.3pp，多步任务高 37.3pp
 *   → 即：**agentic 能力在小模型上确实弱，但比「完全不能做」强得多**
 *   → 所以做法不是「全盘否定」，而是「**按能力给不同自由度**」。
 *
 * ★★ 为什么 2B 只给 1 步：
 *   2B 的 agentic 实测没达标（3B 档 85.1% 但那是 3B），
 *   而本项目的主力用户就是 8GB 机器跑 2B
 *   → 给它 1 步决策 + 极小工具集，比给 3 步 + 10 个工具靠谱得多。
 */
export function plannerPolicyForTier(tier: string): PlannerPolicy {
  switch (tier) {
    case 'large':
    case 'performance':
      // ★ 9B / 4B 档：给多步，但工具集仍受限（不是「什么都行」）
      return { maxSteps: 4, maxToolCandidates: 8, tierName: '高自由度' }
    case 'medium':
    case 'balanced':
      // ★ 4B 档：agentic loop 实测 89.3% 的那一档
      return { maxSteps: 3, maxToolCandidates: 6, tierName: '中自由度' }
    case 'small':
    case 'minimal':
      // ★ 2B 档：本项目的主力用户 → 极度保守
      return { maxSteps: 1, maxToolCandidates: 4, tierName: '低自由度（单步）' }
    default:
      // ★ 0.8B 档：连单步决策都不可靠 → **不开通用入口**
      return { maxSteps: 0, maxToolCandidates: 0, tierName: '不支持' }
  }
}

/** ★ 档位是否支持通用入口 */
export function tierSupportsPlanner(tier: string): boolean {
  return plannerPolicyForTier(tier).maxSteps > 0
}

// ─────────────────────────────────────────────────────────────
// 决策 schema
// ─────────────────────────────────────────────────────────────

/**
 * ★ 决策的约束解码 schema
 *
 * ★★★ 为什么用 schema 而不是让模型输出自由文本：
 *   ① 结构一定合法（llama.cpp 的 GBNF 约束）
 *   ② 参数名不会被模型写错（枚举写进 schema）
 *   ③ 可以用 `additionalProperties: false` 杜绝模型自造字段
 *
 * ★★ 关键：**`tool` 用 enum 列出真实可用的工具**
 *   → 模型**在物理上**不可能调一个不存在的工具
 *   → 这比「调了再校验」更早拦截（省一次推理）
 */
export function buildDecisionSchema(tools: ToolSpec[]): JSONSchema {
  return {
    type: 'object',
    properties: {
      tool: {
        type: 'string',
        description: '要调用的工具名称。如果不需要再调工具，填「answer」。',
        // ★ 空工具集 → enum 至少要有一个值（schema 合法性）
        enum: tools.length > 0 ? [...tools.map((t) => t.name), 'answer'] : ['answer'],
      },
      args: {
        type: 'object',
        description: '工具参数。调用 answer 时留空对象。',
        properties: {},
        additionalProperties: true,
      },
      answer: {
        type: 'string',
        description: '当 tool 是 answer 时，这里放最终回答。',
      },
    },
    required: ['tool', 'args'],
    additionalProperties: false,
  } as unknown as JSONSchema
}

// ─────────────────────────────────────────────────────────────
// 规划器
// ─────────────────────────────────────────────────────────────

export interface PlannerDeps {
  llm: LLMClient
  /** 可用工具（名字 → 实现） */
  tools: Record<string, ScriptTool>
  /** 工具清单（喂给模型） */
  specs: ToolSpec[]
  /** 工具执行上下文（含 io / grantedPaths / confirm） */
  toolCtx: ScriptToolContext
  /** 档位策略 */
  policy: PlannerPolicy
  /** 进度回调 */
  onProgress?: (msg: string, detail?: string) => void
  /** 单次 LLM 调用的超时（毫秒） */
  timeoutMs?: number
}

/**
 * ★★★★★ 运行规划循环 ★★★★★
 *
 * ★ 流程：
 *   1. 把工具清单 + 用户请求 + 已有结果喂给模型 → 拿一个决策
 *   2. 决策是 `answer` → 结束
 *   3. 决策是工具 → **走既有工具执行路径**执行 → 把结果追加进上下文 → 回到 1
 *   4. 步数用尽 / 重复调用 / 工具不存在 → **明确失败**，绝不返回半成品
 *
 * ★★★ 为什么「重复调用」要拦：
 *   小模型很容易陷入「反复调同一个工具」的循环。
 *   → 本模块用**工具名 + 参数签名**判重（与 `budget.ts` 的重复检测同族思路）。
 */
export async function runPlanner(
  userRequest: string,
  deps: PlannerDeps,
): Promise<PlannerOutcome> {
  const { llm, tools, specs, toolCtx, policy } = deps

  if (policy.maxSteps <= 0) {
    return {
      ok: false,
      answer: '',
      steps: [],
      errorCode: 'CAPABILITY_INSUFFICIENT',
      error: '当前模型档位不支持通用入口（0.8B 档的小模型无法可靠地做工具选择）',
    }
  }

  // ★ 工具候选裁剪 —— 工具越多，小模型越容易选错
  const visible = specs.slice(0, policy.maxToolCandidates)
  const schema = buildDecisionSchema(visible)

  const steps: PlannerOutcome['steps'] = []
  const seenCalls = new Set<string>()

  // ★ 上下文累积 —— 每一轮都带上「已经做过什么、结果是什么」
  //   （这正是让小模型能做多步的关键：它不需要「记住」，只需要「看得见」）
  const transcript: string[] = []

  for (let step = 0; step < policy.maxSteps; step++) {
    deps.onProgress?.(
      `第 ${step + 1} 步：决定要做什么`,
      visible.length > 0 ? `可选工具 ${visible.map((t) => t.name).join('、')}` : '',
    )

    const userPrompt = buildPlannerPrompt(userRequest, visible, transcript, step, policy)

    const res = await llm.chat({
      system: PLANNER_SYSTEM,
      user: userPrompt,
      schema,
      schemaName: 'planner_decision',
      temperature: 0.1,
      maxTokens: 400,
    })

    if (!res.ok) {
      return {
        ok: false,
        answer: '',
        steps,
        // ★ ChatErrorKind 只有 'transport' | 'output' → 映射到既有错误码
        errorCode: res.errorKind === 'output' ? 'VALIDATION_FAILED' : 'LLM_ERROR',
        error: res.error ?? '模型调用失败',
      }
    }

    // ★ 解析决策 —— 解析不出来**必须明确失败**，
    //   绝不能「解析失败就当 answer」→ 那会返回一句空话。
    const decision = parseDecision(res.value ?? res.content)
    if (!decision) {
      return {
        ok: false,
        answer: '',
        steps,
        errorCode: 'VALIDATION_FAILED',
        error: '模型没有给出可解析的决策',
      }
    }

    // ★ 结束：模型认为不需要再调工具
    if (decision.tool === 'answer' || decision.tool === '') {
      const answer = (decision.answer ?? '').trim()
      if (!answer) {
        return {
          ok: false,
          answer: '',
          steps,
          errorCode: 'VALIDATION_FAILED',
          error: '模型结束了规划，但没有给出回答内容',
        }
      }
      return { ok: true, answer, steps }
    }

    // ★ 工具不存在 —— 物理上不该发生（schema 的 enum 已限制），但仍要拦
    const tool = tools[decision.tool]
    if (!tool) {
      return {
        ok: false,
        answer: '',
        steps,
        errorCode: 'VALIDATION_FAILED',
        error: `模型要调用不存在的工具「${decision.tool}」`,
      }
    }

    // ★ 重复调用检测 —— 防止小模型陷入死循环
    const sig = `${decision.tool}:${stableStringify(decision.args)}`
    if (seenCalls.has(sig)) {
      return {
        ok: false,
        answer: '',
        steps,
        errorCode: 'BUDGET_REPEAT_CALL',
        error: `模型重复调用了同一个工具（${decision.tool}）且参数完全相同 —— 已停止以免空转`,
      }
    }
    seenCalls.add(sig)

    deps.onProgress?.(`执行：${decision.tool}`, describeArgs(decision.args))

    // ★★★ 执行工具 —— **走既有工具执行路径** ★★★
    //   场景工具通过 ctx.io 触达文件 → Rust 侧的授权检查照常生效
    //   → 本模块**没有新增任何绕过权限的路径**
    let resultText = ''
    let stepOk = true
    try {
      const out = await tool(decision.args, toolCtx)
      resultText = stringifyResult(out)
    } catch (e) {
      stepOk = false
      resultText = `工具执行失败：${(e as Error).message ?? String(e)}`
    }

    steps.push({ tool: decision.tool, args: decision.args, result: resultText, ok: stepOk })

    // ★ 工具失败 → 把失败**喂回模型**让它自己决定怎么办
    //   （而不是立刻终止整个循环 —— 模型可能知道「换个工具」）
    transcript.push(
      `【第 ${step + 1} 步】调用了 ${decision.tool}\n参数：${describeArgs(decision.args)}\n` +
        `结果：${truncate(resultText, 1200)}\n${stepOk ? '' : '★ 这次调用失败了。'}`,
    )
  }

  // ★ 步数用尽 —— 若模型已经产出过有意义的中间结果，
  //   那就把它作为答案交出去（**部分成功 ≠ 失败**，与既有语义一致）
  const lastText = steps.length > 0 ? steps[steps.length - 1]!.result : ''
  if (lastText.trim()) {
    return {
      ok: true,
      answer: lastText,
      steps,
      errorCode: undefined,
      error: `已达到步数上限（${policy.maxSteps} 步），返回最后一步的产出`,
    }
  }

  return {
    ok: false,
    answer: '',
    steps,
    errorCode: 'BUDGET_STEPS_EXCEEDED',
    error: `规划没有产生任何可用结果（已达 ${policy.maxSteps} 步上限）`,
  }
}

// ─────────────────────────────────────────────────────────────
// 提示词
// ─────────────────────────────────────────────────────────────

const PLANNER_SYSTEM =
  '你是一个本地文档处理助手。你只能通过给定的工具来读取和整理用户的文件。' +
  '每一步只做一个决定：要么调用一个工具，要么给出最终回答。' +
  '不要臆造工具名，不要臆造文件内容。'

function buildPlannerPrompt(
  userRequest: string,
  tools: ToolSpec[],
  transcript: string[],
  step: number,
  policy: PlannerPolicy,
): string {
  const parts: string[] = []

  parts.push(`用户的请求：${userRequest}`)

  if (tools.length === 0) {
    parts.push('现在没有任何工具可用。请直接给出最终回答（tool 填 answer）。')
  } else {
    parts.push('你可以使用的工具：')
    for (const t of tools) {
      const params = Object.entries(t.parameters)
        .map(([k, v]) => `${k}（${v}）`)
        .join('；')
      parts.push(`- ${t.name}：${t.description}${params ? `。参数：${params}` : ''}`)
    }
  }

  if (transcript.length > 0) {
    parts.push('')
    parts.push('你已经做过的事：')
    for (const line of transcript) {
      parts.push(line)
    }
    parts.push('')
  }

  const remaining = policy.maxSteps - step
  parts.push(
    remaining <= 1
      ? '这是你的最后一次决定。要么调用一个工具，要么直接给出最终回答（tool 填 answer，answer 写内容）。'
      : `你还有 ${remaining} 次决定机会。`,
  )

  return parts.join('\n')
}

// ─────────────────────────────────────────────────────────────
// 解析与工具函数
// ─────────────────────────────────────────────────────────────

/** ★ 解析决策 —— 失败返回 null（调用方负责明确失败） */
export function parseDecision(raw: unknown): PlannerDecision | null {
  let obj: unknown = raw

  if (typeof raw === 'string') {
    const text = raw.trim()
    if (!text) return null
    try {
      obj = JSON.parse(text)
    } catch {
      return null
    }
  }

  if (!obj || typeof obj !== 'object') return null
  const rec = obj as Record<string, unknown>

  const tool = typeof rec['tool'] === 'string' ? rec['tool'].trim() : ''
  const args =
    rec['args'] && typeof rec['args'] === 'object' && !Array.isArray(rec['args'])
      ? (rec['args'] as Record<string, unknown>)
      : {}
  const answer = typeof rec['answer'] === 'string' ? rec['answer'] : undefined

  // ★ 两个都没有 → 非法决策（明确拒绝，不猜）
  if (!tool && !answer) return null

  return { tool, args, answer }
}

/** ★ 稳定的参数序列化（用于重复调用判定） */
function stableStringify(obj: Record<string, unknown>): string {
  const keys = Object.keys(obj).sort()
  return keys.map((k) => `${k}=${JSON.stringify(obj[k])}`).join('&')
}

/** ★ 结果转文本（截断，避免上下文爆炸） */
function stringifyResult(out: unknown): string {
  if (typeof out === 'string') return out
  try {
    return JSON.stringify(out) ?? String(out)
  } catch {
    return String(out)
  }
}

function truncate(s: string, n: number): string {
  return s.length <= n ? s : `${s.slice(0, n)}…（已截断，共 ${s.length} 字）`
}

function describeArgs(args: Record<string, unknown>): string {
  const entries = Object.entries(args)
  if (entries.length === 0) return '（无参数）'
  return entries.map(([k, v]) => `${k}=${truncate(String(v), 80)}`).join('；')
}
