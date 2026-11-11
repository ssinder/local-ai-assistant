/**
 * ★★★ 用量上报（第二十七轮新增）
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【它解决什么】
 * ═══════════════════════════════════════════════════════════════════
 *
 * 第二十二轮给引擎加了 `RunResult.usage`（8 项指标），
 * 但它只**随返回值回到调用方** —— 没有任何持久化。
 *
 * ★★★ 后果是「预算调不了」：
 *   要把预算从 120000 调到某个更合适的值，
 *   前提是知道「真实运行到底花了多少」：
 *   - cost per completed task（每次成功任务烧多少 token）
 *   - budget-hit rate（撞顶率 —— 太高说明预算配低了）
 *   - retries per task 的 p50 / p95（重试太多说明校验太严）
 *   - steps per task（步骤数分布）
 *
 *   没有落盘 → 这些数字**永远算不出来** → 预算只能靠猜。
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【★★★ 隐私红线 —— 只传指标，绝不传内容】
 * ═══════════════════════════════════════════════════════════════════
 *
 * 绝对不能上报的东西：
 *   - 简历 / 合同 / 论文的**任何片段**
 *   - **文件路径**（路径本身泄露身份：`C:\Users\张三\Desktop\求职\阿里终面.pdf`）
 *   - 模型输出内容、错误详情里的用户数据
 *
 * 允许上报的：
 *   - 场景 id（产品常量）、token / 步数 / 工具调用 / 重试数、耗时
 *   - 是否成功、**错误码（分类而非消息文本）**、模型档位
 *
 * ★★ 为什么连路径都不传：
 *   我们只需要「这次运行花了多少」—— 路径对调参**毫无价值**。
 *
 * ★★ 为什么错误码要过白名单：
 *   直接传 `res.error.code` 看似安全（它本来就是码），
 *   但**没有任何机制保证调用方传的就是码** ——
 *   一旦有人图省事传了 `res.error.message`，
 *   用户的错误消息就会落进磁盘。
 *   → 过一遍 `normalizeErrorCode`，不在白名单的一律 `OTHER`。
 *   → Rust 侧还有第二道（`normalize_usage_error_code`），
 *     **双层防御**：任一层单独失效都不破防。
 */

import type { RunResult } from './types'
import { normalizeErrorCode } from './error-codes.ts'
import type { TauriInvoke } from './scenario-bridge.ts'

/**
 * ★★ 上报一条用量记录所需的数据
 *
 * ★ 全部是**结构化的数字与枚举**，没有任何自由文本槽位。
 */
export interface UsageReport {
  /** 场景 id（产品常量，如 'resume-rewrite'） */
  scenarioId: string
  /** 模型档位 */
  modelTier: string
  /** 是否成功 */
  ok: boolean
  /** 错误码（分类，不含消息文本） */
  errorCode: string
  /** 是否降级交付 */
  degraded: boolean
  /** 已消耗 token */
  tokens: number
  /** 输入 token */
  promptTokens: number
  /** 输出 token */
  completionTokens: number
  /** 步骤数 */
  steps: number
  /** 工具调用数 */
  toolCalls: number
  /** 重试数 */
  retries: number
  /** 模型调用数 */
  llmCalls: number
  /** 耗时（毫秒） */
  latencyMs: number
  /** 每个工具的调用次数 */
  perTool: Record<string, number>
}

/**
 * ★★★ 把运行结果转成上报记录
 *
 * ★ 为什么要有这个函数（而不是让调用方自己拼）：
 *   - 「该报哪些字段」的规则集中在这里，避免各处口径不一
 *   - ★ 隐私红线在**函数内部**强制执行，调用方绕不过
 */
export function buildUsageReport(
  result: RunResult,
  modelTier: string,
): UsageReport {
  const u = result.usage
  return {
    scenarioId: result.scenarioId,
    modelTier,
    ok: result.ok,
    // ★★★ 错误码过白名单 —— 不在白名单的一律 OTHER
    errorCode: normalizeErrorCode(result.error?.code ?? ''),
    // ★ 降级交付：**结果 ok=false 但有可用的部分产出**
    degraded: result.degraded?.ok === true,
    tokens: u?.tokens ?? 0,
    promptTokens: u?.promptTokens ?? 0,
    completionTokens: u?.completionTokens ?? 0,
    steps: u?.steps ?? result.steps.length,
    toolCalls: u?.toolCalls ?? 0,
    retries: u?.retries ?? 0,
    llmCalls: u?.llmCalls ?? 0,
    latencyMs: result.totalLatencyMs ?? 0,
    perTool: u?.perTool ?? {},
  }
}

/**
 * ★★★ 上报一次运行的用量
 *
 * ★★★ 失败**绝不抛出**：
 *   统计落盘是辅助功能，
 *   它失败不应该让用户等了几分钟的任务变成「失败了」。
 *   → 吞掉异常，返回 false。
 *
 * ★ 这条纪律是第十一轮「自动配置闭环」的延续：
 *   **任何非核心的辅助步骤都不能让主流程失败。**
 */
export async function reportUsage(
  invoke: TauriInvoke,
  report: UsageReport,
): Promise<boolean> {
  try {
    await invoke('record_usage', {
      scenarioId: report.scenarioId,
      modelTier: report.modelTier,
      ok: report.ok,
      errorCode: report.errorCode,
      degraded: report.degraded,
      tokens: report.tokens,
      promptTokens: report.promptTokens,
      completionTokens: report.completionTokens,
      steps: report.steps,
      toolCalls: report.toolCalls,
      retries: report.retries,
      llmCalls: report.llmCalls,
      latencyMs: report.latencyMs,
      perTool: report.perTool,
    })
    return true
  } catch (e) {
    // ★ 开发期能看见，生产期用户不受打扰
    console.warn('[usage] 上报失败（不影响本次运行）:', e)
    return false
  }
}

/**
 * ★ 读取用量汇总 —— 「预算该配多少」的答案
 *
 * ★ 失败时返回 null 而不是抛错 ——
 *   前端展示统计是「锦上添花」，不该让界面崩掉。
 */
export async function fetchUsageSummary(
  invoke: TauriInvoke,
): Promise<UsageSummary | null> {
  try {
    return await invoke<UsageSummary>('usage_summary')
  } catch (e) {
    console.warn('[usage] 读取汇总失败:', e)
    return null
  }
}

/** ★ 汇总统计的形状 —— 与 Rust 侧 `UsageSummary` 对齐 */
export interface UsageSummary {
  totalRuns: number
  successfulRuns: number
  budgetHits: number
  degradedRuns: number
  avgTokensPerSuccess: number
  p50Tokens: number
  p95Tokens: number
  p50Retries: number
  p95Retries: number
  avgSteps: number
  avgLatencyMs: number
  /**
   * ★★★ 按场景分组的统计（第三十一轮新增）
   *
   * ★★★ 为什么需要它：
   *   全局汇总是**混在一起**的 ——
   *   「平均每次成功烧 8000 token」对谁都没用：
   *   简历改写天生便宜（一段文本、一次模型调用），
   *   论文润色天生贵（逐段调用，调用次数与段落数成正比）。
   *   → 混在一起的均值**同时掩盖了两个场景的真相**：
   *     看不出「哪个场景贵」，也看不出「哪个场景的预算配得不对」。
   *
   * ★ 与 Rust 侧 `ScenarioUsage` 一一对应。
   */
  byScenario: ScenarioUsage[]
}

/**
 * ★ 单个场景的用量统计 —— 与 Rust 侧 `ScenarioUsage` 对齐
 *
 * ★ 场景 id 是**产品常量**（resume-rewrite / paper-polish …），不含用户信息。
 */
export interface ScenarioUsage {
  scenarioId: string
  runs: number
  successfulRuns: number
  budgetHits: number
  degradedRuns: number
  avgTokensPerSuccess: number
  avgLatencyMs: number
  avgSteps: number
}
