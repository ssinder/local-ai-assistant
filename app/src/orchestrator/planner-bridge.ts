/**
 * ★★★★★ 通用入口桥接层 —— 第二条执行路径（第五十一轮新增）★★★★★
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【这个文件解决什么问题】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★ 本项目原本只有一条执行路径：
 *   `runScenario()` → 加载场景包 → 步骤队列在**编译期**完全确定
 *   → 模型只在受限节点填字段。
 *
 * ★★★ 于是有一个明确缺口：用户提的需求**没有任何场景覆盖**时，
 *   产品只能说「我做不了」。
 *   例：「把这三个月的会议记录整理成季度汇报，再把汇报里的数字核对一下」
 *   → 命中 `meeting-notes`（还行），但「核对数字」这步没有场景覆盖。
 *
 * ★★★ 本模块提供第二条路：**受限工具调用规划**。
 *   模型在受限工具集里自主决定「调哪个工具、传什么参数」。
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【★★★ 本桥接层最重要的一条：复用同一条宿主路径 ★★★】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★ 按项目铁律「**测试必须走产品那条路径**」与
 *   「**模块就绪 ≠ 接线**」：
 *   → 这里**不是**新写一套 IO / transport / 权限，
 *     而是**复用** `runScenario` 里那套完全相同的组装逻辑：
 *       · `createTauriFileIO(invoke)` → 权限检查在 Rust 侧
 *       · `createTauriTransport(invoke, channelFactory)` → 代理绕过在 Rust 侧
 *       · `LLMClient` → 端点不变量（拒绝非回环）
 *       · `mergeTools(BUILTIN_TOOLS, ...)` → 工具白名单 + 场景工具不能覆盖平台工具
 *   → ★ **场景工具通过 ctx.io 触达文件 → 绕不过 Rust 侧的授权检查**
 *     → 通用入口**没有新增任何一条绕过权限的路径**。
 *
 * ★★ 如果这里另起一套 IO（哪怕功能等价），就会出现
 *   「垂直场景受权限约束、通用入口不受约束」→
 *   **那就是一个安全洞**。→ 绝不这么做。
 */

import { LLMClient } from './llm.ts'
import { BUILTIN_TOOLS } from './tools.ts'
import { mergeTools } from './tool-registry.ts'
import { runPlanner, plannerPolicyForTier, type ToolSpec } from './planner.ts'
import {
  createTauriFileIO,
  createTauriTransport,
  createDefaultChannelFactory,
  type FileIO,
  type TauriInvoke,
} from './host.ts'
import type { ScriptTool, ScriptToolContext } from './runner.ts'
import type { RunResult } from './types.ts'
import { reportUsage, buildUsageReport } from './usage-reporter.ts'
import { describeFailureAction } from './diagnostic-view.ts'

export interface RunPlannerRequest {
  /** ★ 用户用自然语言说的话 */
  userRequest: string
  invoke: TauriInvoke
  endpoint: { baseUrl: string; apiKey: string; port: number }
  /** 已授权目录 */
  grantedPaths: string[]
  /** 模型档位（决定自由度） */
  modelTier?: string
  /** 用户确认回调（写文件等敏感操作） */
  confirm?: ScriptToolContext['confirm']
  onProgress?: (msg: string, detail?: string) => void
}

/**
 * ★★★ 通用入口的工具清单 ★★★
 *
 * ★ 只暴露**平台工具** —— 场景专用工具（split_contract 等）
 *   属于某个垂直场景的语义，混进通用入口会让模型在
 *   「审合同」这种请求下去调合同工具，而通用入口本该走
 *   「读文件 → 自己处理」的通用路径。
 *
 * ★★ 但 `read_file` / `write_file` 是**平台工具**，
 *   它们受 Rust 授权约束，且 `write_file` 需要用户确认。
 */
const PLANNER_TOOL_SPECS: ToolSpec[] = [
  {
    name: 'read_file',
    description: '读取一个文本文件的内容。可以用来读简历、合同、笔记等。',
    parameters: {
      path: '文件的绝对路径',
    },
  },
  {
    name: 'write_file',
    description: '把一段文字写入文件。需要用户确认。',
    parameters: {
      path: '要写入的文件路径',
      content: '要写入的内容',
    },
    needsConfirm: true,
  },
]

/**
 * ★★★★★ 跑一次通用入口 ★★★★★
 *
 * ★ 返回结构与 `runScenario` **完全一致**（`RunResult`）→
 *   → 前端的渲染、诊断、用量统计**全部可以复用**，不需要新写一套。
 */
export async function runPlannerEntry(req: RunPlannerRequest): Promise<RunResult> {
  const t0 = Date.now()
  const modelTier = req.modelTier ?? 'medium'
  const policy = plannerPolicyForTier(modelTier)

  // ── 档位不支持 → 明确失败（不静默降级） ──
  if (policy.maxSteps <= 0) {
    const failed: RunResult = {
      scenarioId: 'general',
      ok: false,
      steps: [],
      error: {
        code: 'CAPABILITY_INSUFFICIENT',
        message: '当前模型档位不支持通用入口 —— 0.8B 档的小模型无法可靠地选择工具。',
      },
      totalLatencyMs: Date.now() - t0,
      usage: undefined,
    }
    await reportUsage(req.invoke, buildUsageReport(failed, modelTier))
    return failed
  }

  // ── 宿主能力（★ 与 runScenario 完全相同的组装） ──
  const io: FileIO = createTauriFileIO(req.invoke)
  const channelFactory = await createDefaultChannelFactory()
  const transport = createTauriTransport(req.invoke, channelFactory ?? undefined)

  const llm = new LLMClient({
    baseUrl: req.endpoint.baseUrl,
    apiKey: req.endpoint.apiKey,
    modelTier: modelTier as never,
    transport,
  })

  // ★ 工具表 —— 与 runScenario 一样从 BUILTIN_TOOLS 出发
  //   （这里不叠加任何场景工具，理由见 PLANNER_TOOL_SPECS 注释）
  const tools = mergeTools(BUILTIN_TOOLS, {}, () => 'none')

  const toolCtx: ScriptToolContext = {
    grantedPaths: req.grantedPaths,
    io,
    confirm: req.confirm,
    preflight: {
      minChars: 0,
    },
  }

  req.onProgress?.('正在理解你的需求…', `档位：${policy.tierName}（最多 ${policy.maxSteps} 步）`)

  const outcome = await runPlanner(req.userRequest, {
    llm,
    tools: tools as Record<string, ScriptTool>,
    specs: PLANNER_TOOL_SPECS,
    toolCtx,
    policy,
    onProgress: req.onProgress,
  })

  // ── 失败 → 标准 RunResult（走既有的诊断与统计通路） ──
  if (!outcome.ok) {
    const code = outcome.errorCode ?? 'VALIDATION_FAILED'
    const action = describeFailureAction(code)
    req.onProgress?.('没能完成', outcome.error ?? '')

    const failed: RunResult = {
      scenarioId: 'general',
      ok: false,
      steps: outcome.steps.map((s, i) => ({
        stepId: `plan_${i + 1}`,
        ok: s.ok,
        value: s.result,
        attempts: 1,
        latencyMs: 0,
        degraded: false,
      })),
      error: {
        code,
        message: `${outcome.error ?? '通用入口失败'}${action ? `。${action}` : ''}`,
      },
      totalLatencyMs: Date.now() - t0,
      usage: undefined,
    }
    await reportUsage(req.invoke, buildUsageReport(failed, modelTier))
    return failed
  }

  // ── 成功 ──
  req.onProgress?.('完成', outcome.answer.slice(0, 200))

  const ok: RunResult = {
    scenarioId: 'general',
    ok: true,
    steps: outcome.steps.map((s, i) => ({
      stepId: `plan_${i + 1}`,
      ok: s.ok,
      value: s.result,
      attempts: 1,
      latencyMs: 0,
      degraded: false,
    })),
    finalValue: outcome.answer,
    totalLatencyMs: Date.now() - t0,
    usage: undefined,
  }
  await reportUsage(req.invoke, buildUsageReport(ok, modelTier))
  return ok
}
