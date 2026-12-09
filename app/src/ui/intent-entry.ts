/**
 * ★★★★★ 意图入口 —— 「说出你要什么」的一层薄壳 ★★★★★
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【设计立场：为什么是「入口 + tab 兜底」，而不是「对话优先」】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★ 用户选了「并存」：意图路由 + tab 兜底。
 *   理由不是保守，而是**小模型的能力边界**：
 *     意图识别本身就要模型参与，而 2B 模型的识别准确率
 *     远达不到「一句话就能找对场景」的水平。
 *   → 如果只有对话入口，用户说错一个字就进了错的场景 →
 *     **比没有入口更糟**。
 *
 * ★★★ 所以这里的形态是：
 *   - 上方一个输入框（「你想做什么？」）
 *   - **确定**时直接切到场景（并把能抽的输入预填好）
 *   - **不确定**时**不猜**，而是把候选场景列出来让用户点
 *   - 下方**永远保留** tab 列表（用户随时可以自己选）
 *
 * ★★ 「不确定就不猜」是本项目的一贯纪律：
 *   路由错（进了不相干的场景）比路由失败（用户自己选）严重得多。
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【分层：视图模型 / DOM 渲染 / 控制器】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★ 第四十三轮确立的架构：**DOM 操作无法在 Node 里测试** →
 *   分三层，让「声明是否正确」纯逻辑可测，
 *   「渲染是否正确」靠真机 e2e + 截图。
 *   → 本文件是**第一层**：纯函数，不碰 DOM。
 */

import type { RouteResult } from '../orchestrator/intent-router.ts'
import { t } from './i18n.ts'

/**
 * ★ 意图入口的视图模型 —— 界面要显示什么
 */
export interface IntentEntryView {
  /** 输入框的占位提示 */
  placeholder: string
  /** 输入框下方的提示（说明它能做什么） */
  hint: string
  /** ★ 当前状态 */
  status: 'idle' | 'routing' | 'matched' | 'ambiguous' | 'no-match'
  /**
   * ★ 状态对应的**一句话**（给用户看的）
   *
   * ★★ 判据：状态不只是给人看，还要**驱动下一步**——
   *   匹配成功 → 自动切场景；
   *   歧义 → 显示候选列表；
   *   没匹配 → 显示 tab 列表。
   */
  message?: string
  /** ★ 候选场景（歧义或没匹配时给出，让用户点） */
  candidates: IntentCandidateView[]
}

export interface IntentCandidateView {
  scenarioId: string
  /** 场景在 tab 上的短名 */
  label: string
  /** 一句话说明这个场景做什么 */
  description: string
  /** 命中的词（让用户看懂「为什么推荐它」） */
  matched: string[]
  /**
   * ★★★ 是否是「通用处理」这个**特殊候选**（第五十一轮新增）
   *
   * ★★ 为什么需要单独标记：
   *   通用入口**不是一个场景**，它没有 tab、没有 manifest、
   *   也没有对应的输入表单 —— 它是「**没有场景匹配时的兜底**」。
   *   → 若不标记，界面层无法区分「点这个是切场景」与
   *     「点这个是走通用规划」→ 两条完全不同的执行路径。
   *   → 混淆的后果：点错路径 → 用户等了几十秒得到一个不相关的结果。
   */
  isGeneral?: boolean
}

/** ★★★ 通用入口的候选 id（第五十一轮新增）★★★★★ */
export const GENERAL_ENTRY_ID = '__general__'

/**
 * ★★ 意图入口的默认文案
 *
 * ★ 判据三问（第四十九轮的纪律）：
 *   ① 用户能据此做决定吗 ② 用户能理解吗 ③ 服务于他当前要做的事吗
 */
export function intentPlaceholder(): string {
  return t('intent.placeholder')
}

/**
 * ★★★★★ 输入框下方的提示（第五十轮修正）★★★★★
 *
 * ★★★★ 原来写的是「说清楚你要处理的东西，我会帮你找到对应的功能。」——
 *   ★★★ 实测踩到的伤害：
 *     用户说「把这些发票记成表格」（**说得很清楚**），
 *     而「票据录入」场景**根本还没做** →
 *     → 系统回「说清楚你要处理的东西」
 *     → **这是在否定用户**，而且毫无帮助：
 *       用户说得越清楚，越应该得到「这个现在还没有，但这些能做」。
 *   → 改后的措辞**不预设用户没���清**，
 *     只说明「我会帮你找」——
 *     → 无论命中与否，这句话都不冒犯用户。
 */
export function intentHint(): string {
  return t('intent.hint')
}

/**
 * ★★★★★ 构建意图入口的视图模型 —— **纯函数** ★★★★★
 *
 * @param route    路由结果（null = 还没输入或还没路由）
 * @param scenarios 所有场景的 id → 展示信息
 */
export function buildIntentEntryView(
  route: RouteResult | null,
  scenarios: Array<{ id: string; label: string; description: string }>,
): IntentEntryView {
  const base: IntentEntryView = {
    placeholder: intentPlaceholder(),
    hint: intentHint(),
    status: 'idle',
    candidates: [],
  }

  if (!route) return base

  const byId = new Map(scenarios.map((s) => [s.id, s]))

  // ── 匹配成功 → 一句确认 ────────────────────────────
  if (route.method !== 'none' && route.scenarioId) {
    const hit = byId.get(route.scenarioId)
    return {
      ...base,
      status: 'matched',
      message: hit ? t('intent.matched', { label: hit.label }) : undefined,
      candidates: [],
    }
  }

  // ── 歧义 → 列出候选，让用户选 ──────────────────────
  if (route.ambiguous) {
    return {
      ...base,
      status: 'ambiguous',
      message: t('intent.ambiguous'),
      candidates: route.candidates
        .filter((c) => c.matched.length > 0)
        .slice(0, 4)
        .map((c) => {
          const s = byId.get(c.scenarioId)
          return {
            scenarioId: c.scenarioId,
            label: s?.label ?? c.scenarioId,
            description: s?.description ?? '',
            matched: c.matched,
          }
        }),
    }
  }

  // ── 没匹配上 → 不猜，回落到场景列表 ────────────────
  //
  // ★★★★ 第五十轮实测修正（P0-B）★★★★★：
  //
  //   ★★★ 原来的文案是「没找到对应的功能 —— 从下面的列表里选一个：」，
  //     但 `candidates` 是**空数组** ——
  //     → 用户被指着一个**不存在的列表**。
  //   ★★ 更伤的是「说清楚你要处理的东西」这句提示（`INTENT_HINT`）：
  //     用户**已经说清楚了**（如「把这些发票记成表格」），
  //     而那个功能**根本还没做** ——
  //     → 提示用户「说清楚」是在**否定用户**，且毫无帮助。
  //
  //   ★★ 修法（两个都改）：
  //     ① 未命中时**列出全部可用场景**（让用户能转向，而不是面对空白）
  //     ② 文案说「现在能做的有这几个」而不是「没找到」
  //        → **转向**而不是否定。
  //
  // ★★★★★ 第五十一轮：末尾追加「通用处理」★★★★★
  //   → 当**没有任何场景匹配**时，这是最后一条路：
  //     让模型自己决定调哪个工具（受限工具集 + 按档位给自由度）。
  //   → 放在**最后**：垂直场景永远优先（它们更可靠、产出更结构化）。
  //   → 用 `isGeneral` 标记，让界面层能走**不同的执行路径**。
  const allScenarios: IntentCandidateView[] = scenarios.slice(0, 6).map((s) => ({
    scenarioId: s.id,
    label: s.label,
    description: s.description,
    matched: [] as string[],
  }))
  allScenarios.push({
    scenarioId: GENERAL_ENTRY_ID,
    label: t('intent.general.label'),
    description: t('intent.general.desc'),
    matched: [],
    isGeneral: true,
  })
  return {
    ...base,
    status: 'no-match',
    message: t('intent.noMatch'),
    candidates: allScenarios,
  }
}
