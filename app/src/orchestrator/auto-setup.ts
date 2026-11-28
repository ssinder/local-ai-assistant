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
import type {
  AutoConfigureResult,
  ComfortableAlternative,
  FitLevel,
  LimitingFactor,
  Selection,
  SpeedExpectation,
} from './types.ts'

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

/**
 * ★★★ 硬件档位 → **模型档位天花板**（第二十七轮新增）
 *
 * ★★★ 为什么天花板不能直接用 `TIER_TO_MODEL_TIER`：
 *   那是「**自动配置时选哪个模型**」的映射 ——
 *   它回答的是「这台机器**推荐**跑哪一档」。
 *
 *   而天花板是「这台机器**最多能承受**哪一档」——
 *   它回答的是「超过哪一档就会卡死」。
 *
 * ★★★ 两者的区别在 `performance` 档上体现得最清楚：
 *   - 映射表：performance → medium（4B）
 *     → 16GB+ 机器的**推荐**模型是 4B
 *   - 天花板：performance → **large**（9B）
 *     → 16GB+ 机器**勉强能承受** 9B（虽然会很慢）
 *
 *   为什么天花板更高：
 *     9B Q4_K_M 约 4.9GB，加上 ctx 与开销约 6.5GB ——
 *     在 16GB 机器上虽然慢，但**不会卡死**。
 *     → 「慢」是可接受的，「卡死」不是。
 *
 * ★★ 反过来，minimal 档的天花板是 tiny：
 *   4GB 机器跑 2B（约 3.5GB 常驻）→ 内存直接耗尽 → 必卡死。
 *   → 这正是 #79 要拦的情况。
 *
 * ★★★ 为什么这个映射要放在 TS 侧而不是 Rust 侧：
 *   Rust 侧已有 `HardwareTier::detect(mem)`（按**物理总量**分档），
 *   但真正决定「跑不跑得动」的是**可用内存**（还要留系统开销）。
 *   而 `DeviceProfile::tier_ceiling()` 用的正是可用内存。
 *   → 两边口径不同时，**以可用内存为准**（第十一轮已确立这条口径）。
 */
export const TIER_TO_TIER_CEILING: Record<string, ModelTier> = {
  minimal: 'tiny',
  standard: 'small',
  performance: 'large',
}

/** ★ 把 Rust 的档位翻译成 TS 的模型档位（带兜底） */
export function toModelTier(tier: string | undefined): ModelTier {
  return TIER_TO_MODEL_TIER[tier ?? ''] ?? 'medium'
}

/**
 * ★★★ 把 Rust 的硬件档位翻译成**模型档位天花板**（第二十七轮新增）
 *
 * @param tier Rust 的 HardwareTier
 * @param availableMemoryGb 当前**可用**内存 GB —— 决定真实上限
 * @returns 模型档位天花板
 *
 * ★★ 为什么还要看可用内存，而不只是硬件档位：
 *   一台 16GB 的机器，如果用户开了 6 个 Chrome 标签 + 微信 + 钉钉，
 *   可用内存可能只剩 4GB —— 那它此刻能承受的其实是 tiny 档。
 *   → 天花板必须按**此刻的可用内存**算。
 *
 * ★★★ 分档依据（与 Rust 侧 `DeviceProfile::tier_ceiling` 同口径）：
 *   可用内存 < 6GB  → tiny  （2B 约需 3.5GB 常驻 + 系统开销）
 *   可用内存 < 12GB → small （4B 约需 5.5GB）
 *   否则             → large （9B 约需 6.5GB，且慢但不死）
 */
export function toTierCeiling(
  tier: string | undefined,
  availableMemoryGb?: number,
): ModelTier {
  // ★ 优先按**可用内存**判定 —— 它比硬件档位更贴近真实承受力
  if (typeof availableMemoryGb === 'number' && availableMemoryGb > 0) {
    if (availableMemoryGb < 6) return 'tiny'
    if (availableMemoryGb < 12) return 'small'
    return 'large'
  }
  // 没有可用内存信息 → 退回硬件档位映射
  return TIER_TO_TIER_CEILING[tier ?? ''] ?? 'small'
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

// ─────────────────────────────────────────────────────────────
// 第十四轮：三档适配 + 速度预期 + 更流畅的替代品
// ─────────────────────────────────────────────────────────────

/**
 * ★★★ 生成「适配档位」的提示文案
 *
 * ★★★ 为什么必须有第三档（第十四轮竞品调研的核心发现）：
 *
 *   竞品全都用三档语义，而不是布尔值：
 *     Jan：`Fits` / `May be slow` / `Won't fit`
 *     LM Studio：`Full GPU Offload` / `Partial GPU Offload` / `Likely too large`
 *
 *   而本项目原来只有 `can_run: true/false` ——
 *   于是「16GB 跑 4B（流畅 50 tok/s）」和
 *   「8GB 跑 4B（勉强 6.7 tok/s）」**显示完全一样**。
 *
 * ★★ 但用户真正要知道的不是「跑不跑得动」，而是「**要等多久**」。
 *   「能跑但很慢」是最危险的中间态 ——
 *   比「跑不动」更糟：用户以为一切正常，实际每次等 30 秒，然后以为软件卡死。
 *
 * @param fitLevel 三档适配判定
 * @returns 提示文案；Comfortable 时返回空字符串（不用打扰用户）
 */
export function buildFitHint(fitLevel: FitLevel | undefined): string {
  switch (fitLevel) {
    case 'comfortable':
      // ★ 宽裕 —— 不需要额外提示，保持界面干净
      return ''
    case 'tight':
      return (
        '⚠️ 这个配置能跑，但内存比较紧张，生成结果会明显变慢。' +
        '如果觉得等待太久，可以关掉一些占内存的程序。'
      )
    case 'blocked':
      // ★ Blocked 时由 blockedReason 负责说明，不重复
      return ''
    default:
      return ''
  }
}

/**
 * ★★★ 生成「更流畅的替代品」提示文案
 *
 * ★★★ 为什么要有这条（第十四轮）：
 *   选中 4B（92%）但内存只够「勉强」时，
 *   候选里往往有 2B（80%）能跑得很流畅。
 *
 * ★★ 为什么不**自动**改选 2B：
 *   准确率差 12 个百分点 ——
 *   为了「流畅几秒」牺牲 12pp 是**产品决策**，不是技术必然。
 *   自动降级会让用户白白损失准确率，而且**不知情**。
 *
 * ★★ 所以两边都做：保持准确率优先选型，但把替代品**主动告诉用户**，
 *   让用户自己决定要「更准」还是「更快」。
 *   （与 Msty 的 `Truncate Middle` 同思路 —— 保质降级 + 给用户选择权。）
 *
 * @param alt Rust 侧给出的替代品
 * @returns 提示文案；没有替代品时返回空字符串
 */
export function buildAlternativeHint(
  alt: ComfortableAlternative | undefined,
): string {
  if (!alt) return ''

  const accuracyText = alt.measured
    ? `准确率会从当前模型的水平降到 ${alt.measuredAccuracy}%`
    : '但我们没有它的实测准确率数据'

  return (
    `💡 换成 ${alt.fileName} 会流畅很多（${accuracyText}` +
    `，相差 ${Math.abs(alt.accuracyDelta)} 个百分点）。` +
    `你可以自己在上面的列表里切换。`
  )
}

/**
 * ★★★ 生成「速度预期」文案
 *
 * ★★★ 关键约束：**不给精确数字**。
 *   我们从未在用户这台机器上测量过，
 *   说「23.7 tok/s」是编造测量结果。
 *
 * ★★ 只说档位（流畅 / 较快）和体感（秒出 / 十几秒），
 *   这与竞品模式 8 一致：
 *   「用一句人话给出预期 —— 这台机器大约属于'能用但偏慢'档」。
 *
 * @param speed Rust 侧给出的速度预期
 * @returns 面向小白的文案
 */
export function buildSpeedHint(
  speed: SpeedExpectation | undefined,
): string {
  if (!speed) return ''
  return `${speed.label} · ${speed.detail}`
}

// ─────────────────────────────────────────────────────────────
// 第十四轮改进 D：模型卡分离「下载体积」与「运行内存」
// ─────────────────────────────────────────────────────────────

/**
 * ★★★ 生成「运行内存需求」文案
 *
 * ★★★ 这是竞品调研带回来的最重要一条 UX 修正（GPT4All 模型表）：
 *   `Filesize 4.66 GB`  |  `RAM Required 8 GB`
 *   —— 两列分列，不混为一谈。
 *
 * ★★ 我们原来的模型列表只显示**文件大小**（`fmtSize(m.sizeBytes)`）。
 *   用户会自然推断「模型多大就吃多少内存」——
 *   于是下载了 8GB 的模型，在 8GB 内存的电脑上直接卡死。
 *
 * ★★ 实测（本项目）：4B Q4_K_M 磁盘 2.74GB，实际常驻约 3.5GB。
 *   下载体积与运行内存**不是一回事**。
 *
 * @param requiredMemoryGb 运行时需要的内存（GB），undefined = 算不出来
 * @returns 面向小白的文案；算不出来时返回空字符串
 */
export function buildMemoryHint(requiredMemoryGb: number | undefined): string {
  if (requiredMemoryGb === undefined || !Number.isFinite(requiredMemoryGb)) return ''
  // ★★★★ 第四十九轮：措辞去掉「运行约需…内存」的技术味 ★★★★
  //   「运行约需 4.5 GB 内存」→ 保留**数字**（安全提示不能丢），
  //   但去掉「运行约需」这个**术语** → 「要留 4.5 GB 内存给它」。
  //   ★ 用户要判断的是「我这电脑够不够」→ 数字必须留着。
  return `要留 ${requiredMemoryGb.toFixed(1)} GB 内存给它`
}

/**
 * ★★★ 生成「适配档位」徽标文案
 *
 * ★ 对标 Jan 的 `Fits` / `May be slow` / `Won't fit`、
 *   LM Studio 的 `Full GPU Offload` / `Partial` / `Likely too large`。
 *
 * ★ 用中文说「跑不动」比说「内存不足」更直白 ——
 *   用户看的是「这玩意儿在我电脑上能不能用」，不是技术细节。
 */
export function buildFitBadge(fitLevel: FitLevel | undefined): string {
  switch (fitLevel) {
    case 'comfortable':
      return '流畅'
    case 'tight':
      return '会慢'
    case 'blocked':
      return '跑不动'
    default:
      return ''
  }
}

/**
 * ★★★ 生成模型卡的完整副标题 —— 「下载体积 + 运行内存 + 适配状态」
 *
 * ★★★ 为什么合成一个函数而不是让前端拼字符串：
 *   界面层不该有业务规则（dev-plan 分层约定）——
 *   这段话里「什么该显示、什么不该显示」是**产品判断**，
 *   写死在渲染函数里等于没有测试覆盖。
 *
 * @param m 模型卡信息
 * @returns 一行副标题；没有任何附加信息时返回空字符串
 */
export function buildModelCardSubtitle(m: {
  sizeBytes: number
  requiredMemoryGb?: number
  fitLevel?: FitLevel
}): string {
  // ★★★★ 第四十九轮：副标题**保持完整**（这里不能简化！）★★★★
  //
  //   ★★★ 为什么这里**不能**简化（我试过，被第十四轮的竞品调研打回）：
  //     原来显示「2.74 GB · 运行约需 4.5 GB 内存 · 流畅」——
  //     用户看到「2.74 GB」会自然推断「跑起来就吃 2.74GB 内存」，
  //     于是下载 8GB 模型到 8GB 电脑上 → **直接卡死**。
  //     → 所以「下载体积」与「运行内存」**必须**是两个独立数字。
  //
  //   ★★ 而第四十九轮要解决的是**另一个问题**：
  //     「自动选中的那个」根本不需要用户做这个判断 ——
  //     系统已经替他选好了能跑的。
  //     → **简化放在调用方**（main.ts / mock），
  //       而不是改这个函数 —— 否则所有场景都丢了安全提示。
  //
  //   ★ 判据：**函数保持完整语义，简化只针对「不需要用户判断」的那一个**。
  const parts: string[] = [formatDownloadSize(m.sizeBytes)]

  const mem = buildMemoryHint(m.requiredMemoryGb)
  if (mem) parts.push(mem)

  const fit = buildFitBadge(m.fitLevel)
  if (fit) parts.push(fit)

  return parts.join(' · ')
}

/**
 * ★★★★★ 自动选中模型的**简化**副标题（第四十九轮新增）★★★★★
 *
 * ★★★ 为什么需要单独一个函数：
 *   `buildModelCardSubtitle` 保留完整语义（下载体积 + 运行内存 + 适配状态），
 *   因为**第十四轮竞品调研**的结论不能丢：
 *   用户看到「2.74 GB」会推断「跑起来就吃 2.74GB 内存」→ 下载大模型 → 卡死。
 *
 * ★★ 但**自动选中的那个**不需要用户做这个判断 ——
 *   系统已经替他选好了能跑的 → 展示这些只会增加认知负担。
 *   → 所以：**同一个模型，显示的内容按「用户要不要做判断」决定**。
 *
 * @param sizeBytes 模型文件大小
 */
export function buildAutoModelSubtitle(sizeBytes: number): string {
  return `占 ${formatDownloadSize(sizeBytes)}`
}

/**
 * ★★★★★ 备选模型的**友好名**（第四十九轮新增）★★★★★
 *
 * ★★★ 为什么备选模型也不显示文件名：
 *   `qwen3.5-2b-q4km.gguf` 对普通用户**没有任何意义** ——
 *   他不知道 .gguf 是什么、不知道 2b 是哪一档、不知道 q4km 是什么。
 *   → 换成**用途描述**：用户要判断的是「这个跑得快还是慢、准不准」。
 *
 * ★★ 判据：用户能比较的维度只有两个 —— **速度** 与 **质量**。
 *   → 按模型大小给出定性描述（小 = 快但糙，大 = 慢但准）。
 *
 * @param sizeBytes 模型大小
 * @param fitLevel  适配等级
 */
export function plainModelName(sizeBytes: number, fitLevel?: FitLevel): string {
  const gb = sizeBytes / 1_000_000_000
  if (gb < 1) return '最小巧 · 速度最快'
  if (gb < 2) return '轻巧 · 速度较快'
  if (gb < 3) return '均衡 · 速度与质量兼顾'
  return '细致 · 质量最好（会慢一些）'
}

/**
 * ★★★ 下载体积格式化 —— 与内存需求**分开**显示
 *
 * ★★★ 第四十七轮：改为**共享实现**（`orchestrator/format.ts`）——
 *   原来这里是 `main.ts::fmtSize` 的**逐字符复制**，
 *   注释说「由测试保证它和前端一致」，
 *   但两个函数各测各的 → **防不住漂移**。
 *   → 现在只有一份实现，测试保证的是「它等于它自己」这件事不再成立，
 *     因为**根本只有一份**。
 */
// ★ 同时建立**本地绑定** —— `export { x as y } from '...'` 只导出、不引入本地名，
//   而本文件内部也在用 `formatDownloadSize` → 必须是 import + 再导出。
import { formatBytes as formatDownloadSize } from './format.ts'
export { formatDownloadSize }
