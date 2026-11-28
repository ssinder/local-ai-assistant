/**
 * ★★★★★ 运行状态的视图模型（第四十四轮新增）★★★★★
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【为什么需要它】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★★ 第四十三轮调研（对照 Open WebUI `app.css` 与 Cursor 首页）：
 *
 *   原来的流式预览是一个**等宽字体 + 灰色 + 滚动**的文本框：
 *   ```html
 *   <div class="streaming-preview">…模型输出的 JSON 尾部…</div>
 *   ```
 *   ★ 问题：
 *   ① 它显示的是**模型的原始输出** —— 对用户是**噪音**
 *      （用户在等结果，不是在读 JSON）
 *   ② 要**维护滚动**、要跟着更新文本内容 —— 有状态、有成本
 *   ③ 模型输出可能很长 → 撑布局
 *
 * ★ Open WebUI 的做法：**纯 CSS 的 shimmer**（零 JS、零依赖）——
 *   只给状态行加一个 class，动画自己跑。
 *
 * ★ Cursor 的做法：**两段式分区** ——
 *   「进行中」与「已完成」分成两个有明确标题的区块。
 *   → 用户一眼知道「现在在做什么」和「已经做完了什么」。
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【本产品的取舍】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★ 保留原来的实时文本预览（它确实有用 —— 让用户看到「在动」），
 *   但**把它降级为次要信息**：
 *   - **主**：一行状态（shimmer）+ 当前步骤
 *   - **次**：实时文本（折叠，不是默认占位）
 *
 * ★ 为什么不全删掉实时文本：
 *   逐段处理时单段可能十几秒 → 用户需要看到「真的在动」，
 *   纯 shimmer 表达不了「有实质进展」。
 *   → 两者并存：**shimmer 说「在动」，文本说「动到哪了」**。
 */

import type { ScenarioProgress } from '../orchestrator/scenario-bridge.ts'

/** 进度项的等级 */
export type ProgressLevel = 'info' | 'ok' | 'warn' | 'error'

/** 进度项的视图模型 */
export interface ProgressItemView {
  id: string
  /** 主文案 */
  message: string
  /** 次要说明 */
  detail?: string
  level: ProgressLevel
  /** 是否是「正在做的那一步」 */
  active: boolean
}

/** 运行状态的视图模型 */
export interface RunStatusView {
  /** 当前正在做什么（一行） */
  current: string
  /** 是否有「正在进行」的步骤 */
  running: boolean
  /** 进行中的步骤 */
  runningItems: ProgressItemView[]
  /** 已完成的步骤 */
  doneItems: ProgressItemView[]
  /** 是否有实时文本 */
  hasStream: boolean
}

/**
 * ★★★★★ 进度列表 → 运行状态视图模型 ★★★★★
 *
 * ★ 什么算「已完成」：
 *   `level === 'ok'` → 完成
 *   `level === 'error'` → 失败（也算「结束」了，不是「在做」）
 *   `level === 'info' / 'warn'` → 还在进行或只是提示
 *
 * ★★ 为什么要这样分：
 *   用户最想知道的两个问题：
 *     ① 「现在在做什么？」（进行中）
 *     ② 「已经做完了什么？」（已完成）
 *   → 两段式分区直接回答这两个问题（抄 Cursor）。
 */
export function buildRunStatusView(
  progress: ScenarioProgress[],
  streamingText: string,
): RunStatusView {
  const items: ProgressItemView[] = progress.map((p, i) => ({
    id: `${p.message}-${i}`,
    message: p.message,
    detail: p.detail,
    level: (p.level ?? 'info') as ProgressLevel,
    // ★ 最后一条 info/warn 就是「当前正在做的」
    active: false,
  }))

  // ★★ 阶段收尾的项（done/failed）不算「进行中」
  //   —— 否则最后一条 done 之后，进度条会一直显示「在动」。

  // ★ 标记「正在做」：最后一条未结束的项
  let activeIdx = -1
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i]!
    if (it.level === 'info' || it.level === 'warn') {
      activeIdx = i
      break
    }
  }
  if (activeIdx >= 0) items[activeIdx]!.active = true

  const runningItems = items.filter((it) => it.active)
  const doneItems = items.filter((it) => !it.active)

  // ★ 当前状态的文案
  const active = runningItems[0]
  let current: string
  if (active) {
    current = active.detail ? `${active.message} · ${active.detail}` : active.message
  } else if (doneItems.length > 0) {
    current = '正在整理结果…'
  } else {
    current = '正在准备…'
  }

  return {
    current,
    running: activeIdx >= 0,
    runningItems,
    doneItems,
    hasStream: streamingText.trim().length > 0,
  }
}

/**
 * ★ 进度项的 CSS 类（抄 Cursor：进行中 vs 已完成）
 */
export function progressItemClass(item: ProgressItemView): string {
  const base = item.level === 'error' ? 'error' : item.level === 'warn' ? 'warn' : item.level === 'ok' ? 'ok' : 'info'
  return item.active ? `${base} active` : base
}
