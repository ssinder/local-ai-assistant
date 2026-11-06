/**
 * ★★★ 自动配置编排 —— 把「检测 → 选型 → 启动 → 验证 → 兜底」串成闭环 ★★★
 *
 * ## 这个模块解决什么
 *
 * 用户的要求是：「检测用户设备的配置之后自动使用合适的模型，**保证能够流程运行**」。
 *
 * 前半句（检测 + 选型）由 Rust 侧的 `autopilot.rs` 完成 ——
 *   它基于实测知识库，快、准、零延迟。
 *
 * ★★ 后半句（**保证流程运行**）必须靠**真实跑一次**才能保证：
 *   知识库可能过时，用户自己下的模型我们没测过，
 *   同一模型在不同量化格式下行为也可能不同。
 *
 * ## 三层保障
 *
 * ```text
 * 第 1 层：静态知识库（Rust 侧 autopilot.rs）
 *   └─ 挡住「已知会塌陷」的模型 —— 快筛，零延迟
 *
 * 第 2 层：运行时探针（本模块 verify-flow.ts）
 *   └─ 真跑一次反类型样本 —— 终判，不通过就换下一个
 *
 * 第 3 层：业务规则校验（guard.ts，编排执行器内）
 *   └─ 场景实际执行时的字段级校验 —— 兜底
 * ```
 *
 * ★★★ 三层缺一不可：
 *   只有第 1 层 → 知识库过时就出错
 *   只有第 2 层 → 每次启动都白等十几秒
 *   只有第 3 层 → 用户已经拿到空字段了才发现
 *
 * ## 降级链
 *
 * ★ 每一层失败都**不直接报错给用户**，而是往下退一格：
 *   探针不通过 → 换下一个候选模型
 *   候选都试完 → 明确告诉用户「哪些模型不行、为什么」
 *
 *   这与 autopilot.rs 的「宁可降级，不可失败」是同一条原则。
 */

import { verifyCandidates, verifyModelFlow, type FlowVerifyResult } from './verify-flow.ts'
import { LLMClient, type ModelTier } from './llm.ts'
import type { AutoConfigureResult, LimitingFactor, Selection } from './types.ts'

/**
 * ★ 硬件档位 → LLM 档位 的映射
 *
 * ★★★ 这是一个**跨语言接线契约**（dev-plan §3.6）：
 *   Rust 侧 `HardwareTier`（minimal/standard/performance）
 *   ↔ TS 侧 `ModelTier`（tiny/small/medium/large）
 *
 *   两边不一致 = 8GB 机器跑 2B 却用了 4B 的温度（0.3），
 *   而 2B 实测在 temp 0.5 就开始出幻觉 —— 直接产生坏结果。
 */
export const TIER_TO_MODEL_TIER: Record<string, ModelTier> = {
  minimal: 'tiny',
  standard: 'small',
  performance: 'medium',
}

/** ★ 把 Rust 的档位翻译成 TS 的模型档位（带兜底） */
export function toModelTier(tier: string | undefined): ModelTier {
  return TIER_TO_MODEL_TIER[tier ?? ''] ?? 'medium'
}

// ─────────────────────────────────────────────────────────────
// 编排结果
// ─────────────────────────────────────────────────────────────

export interface AutoSetupOutcome {
  /** ★ 最终采用的模型路径（空 = 没有可用的） */
  modelPath: string
  /** ★ 最终采用的模型名 */
  modelName: string
  /** ★ 是否通过运行时验证 */
  verified: boolean
  /** ★ 验证结论（面向用户） */
  verifyMessage: string
  /** ★ 详细诊断 */
  verifyDiagnosis: string
  /** ★ 尝试过的候选（按顺序） */
  attempts: Array<{ name: string; status: string; message: string }>
  /** ★ 全部失败时的完整说明 */
  summary: string
}

/**
 * ★★★ 自动配置的完整闭环
 *
 * @param auto Rust 侧 `autoconfigure` 的结果
 * @param candidates 候选模型（按优先级排好序 —— 第一个是自动选中的）
 * @param startClient 启动某个模型并返回客户端
 * @param stopClient 停止某个模型
 * @param shouldVerify 是否做运行时验证
 *   - `true`（默认）：完整三层保障
 *   - `false`：只做第 1 层（快）—— 用于「用户明确说不要等待」的场景
 */
export async function runAutoSetup(opts: {
  auto: AutoConfigureResult
  candidates: Array<{ name: string; path: string }>
  startClient: (path: string) => Promise<LLMClient>
  stopClient?: (path: string) => Promise<void>
  shouldVerify?: boolean
}): Promise<AutoSetupOutcome> {
  const { auto, candidates, startClient, stopClient } = opts
  const shouldVerify = opts.shouldVerify ?? true

  const selection: Selection = auto.selection

  // ── 情形 A：静态选型就没选出可用的模型 ──────────────────
  if (!selection.canRun || !auto.modelPath) {
    return {
      modelPath: '',
      modelName: '',
      verified: false,
      verifyMessage: selection.blockedReason || selection.reason,
      verifyDiagnosis: selection.reason,
      attempts: [],
      summary:
        selection.blockedReason ||
        '没有找到可用的模型。\n→ 请下载一个模型（推荐 Qwen3.5 系列）后再试。',
    }
  }

  // ── 情形 B：不做运行时验证（快速路径）────────────────────
  if (!shouldVerify) {
    return {
      modelPath: auto.modelPath,
      modelName: selection.fileName,
      verified: false,
      verifyMessage: '',
      verifyDiagnosis: '（已跳过运行时检测）',
      attempts: [],
      summary: '',
    }
  }

  // ── 情形 C：完整流程 —— 逐个候选做运行时验证 ────────────
  //
  // ★★★ 候选顺序很重要：**自动选中的那个排第一**。
  //   绝大多数情况下它一次就通过，用户感知到的延迟 = 一次探针。
  const ordered = [
    { name: selection.fileName, path: auto.modelPath },
    ...candidates.filter((c) => c.path !== auto.modelPath),
  ]

  const result = await verifyCandidates(ordered, startClient, stopClient)

  if (result.chosen) {
    const passed = result.attempts.find((a) => a.path === result.chosen!.path)
    return {
      modelPath: result.chosen.path,
      modelName: result.chosen.name,
      verified: true,
      verifyMessage: passed?.result.message ?? '检测通过',
      verifyDiagnosis: passed?.result.diagnosis ?? '',
      attempts: result.attempts.map((a) => ({
        name: a.name,
        status: a.result.status,
        message: a.result.message,
      })),
      summary: '',
    }
  }

  // ── 全部候选都没通过 ────────────────────────────────────
  //
  // ★ 关键决策：这时候**不能**直接报错说「没有可用模型」——
  //   静态选型明明选出了一个「已知可用」的模型。
  //   真正的问题是「运行时探测全部失败」，那可能是：
  //     - 模型确实不行（塌陷）
  //     - 模型起不来（文件损坏 / 版本不兼容）
  //     - 探针本身的环境问题
  //   这三种要给用户不同的下一步。
  const hasCollapsed = result.attempts.some((a) => a.result.status === 'collapsed')
  const hasInconclusive = result.attempts.some((a) => a.result.status === 'inconclusive')

  let summary: string
  if (hasCollapsed) {
    summary =
      `自动选择的模型在检测中未通过（会漏掉内容），其他候选也没通过。\n` +
      `${result.summary}`
  } else if (hasInconclusive) {
    summary =
      `所有候选模型都无法完成检测 —— 这更可能是模型文件或引擎的问题，而不是模型能力问题。\n` +
      `${result.summary}`
  } else {
    summary = result.summary
  }

  // ★ 兜底：把静态选型的结果还给用户。
  //   「运行时没验过」不等于「一定不能用」——
  //   用户自己点了开始，那是他自己的选择，我们不该替他拦死。
  const fallbackVerdict: FlowVerifyResult = {
    status: 'inconclusive',
    message: '运行时检测未完成，已使用自动选择的模型',
    diagnosis: result.attempts.map((a) => `${a.name}: ${a.result.diagnosis}`).join('\n'),
    score: 0,
    expectedFields: 0,
    collapsedFields: [],
    latencyMs: 0,
  }

  return {
    modelPath: auto.modelPath,
    modelName: selection.fileName,
    verified: false,
    verifyMessage: fallbackVerdict.message,
    verifyDiagnosis: fallbackVerdict.diagnosis,
    attempts: result.attempts.map((a) => ({
      name: a.name,
      status: a.result.status,
      message: a.result.message,
    })),
    summary,
  }
}

/**
 * ★ 单模型验证（不换模型）—— 用于「用户手动指定了模型」的场景
 *
 * ★ 手动指定的模型也要验证 —— 用户可能自己下了一个会塌陷的模型。
 *   但**不自动换** —— 那是用户自己的选择，我们只提示。
 */
export async function verifySingleModel(
  client: LLMClient,
  modelName: string,
): Promise<FlowVerifyResult> {
  return verifyModelFlow(client, { modelName })
}

// ─────────────────────────────────────────────────────────────
// 用户提示文案（第十一轮新增）
// ─────────────────────────────────────────────────────────────

/**
 * ★★★ 生成「上限受限」的提示文案
 *
 * ★★★ 为什么这段逻辑要放在**可测试的模块**里，而不是写在渲染函数里：
 *   渲染函数（`main.ts` 的 `renderAutoReport`）没有测试环境，
 *   写在那里的逻辑等于**没有测试覆盖** ——
 *   而这段文案恰恰决定用户能不能多拿 16pp 准确率。
 *
 *   原则：**界面层不该有业务规则**（dev-plan 的分层约定）。
 *   这里只生成「纯文本」，前端拿去做渲染。
 *
 * @param limitingFactor Rust 侧给出的受限类型
 * @param device        设备画像（用于把数字说清楚）
 * @returns 提示文案；没有受限因素时返回空字符串
 */
export function buildLimitingHint(
  limitingFactor: LimitingFactor | undefined,
  device: { availableMemoryGb: number; freeDiskGb: number },
): string {
  if (!limitingFactor) return ''

  switch (limitingFactor) {
    case 'diskSpace':
      return (
        `💡 磁盘空间只剩 ${device.freeDiskGb} GB。` +
        `清出一些空间后，还能换成更准的大模型（准确率可达 92%）。`
      )
    case 'memory':
      return (
        `💡 当前可用内存只有 ${device.availableMemoryGb} GB。` +
        `关掉一些占内存的程序后，还能换成更准的大模型。`
      )
    case 'memoryAndDisk':
      return (
        `💡 内存和磁盘都比较紧张` +
        `（可用 ${device.availableMemoryGb} GB 内存 / ${device.freeDiskGb} GB 磁盘）。` +
        `清理一下后可以换成更准的大模型。`
      )
    default:
      return ''
  }
}

/**
 * ★★★ 生成「未实测」提示文案
 *
 * ★★★ 这条不能省：
 *   用户自己下载的模型我们**没测过**，
 *   准确率只是排序用的**占位值**。
 *   如果界面显示「实测 60%」，就是在**编造我们没做过的测量**。
 *
 * ★ 用户对这个项目的要求里明确写着「不要夸大数字」。
 */
export function buildUnmeasuredNote(measured: boolean): string {
  if (measured) return ''
  return '这个模型我们还没实测过准确率，首次使用时会自动检测是否正常。'
}

/**
 * ★★★ 把准确率渲染成用户能懂的文案 —— 区分实测与未实测
 *
 * ★ 没有实测数据时**不显示数字** ——
 *   显示一个占位数字比不显示更糟：
 *   用户会把它当成真实测量结果。
 */
export function formatAccuracy(measuredAccuracy: number, measured: boolean): string {
  if (!measured) return '未实测'
  return `${measuredAccuracy}%`
}
