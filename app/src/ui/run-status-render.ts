/**
 * ★★★★★ 运行状态的 DOM 渲染（第四十四轮新增）★★★★*
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【结构】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ```
 * ┌────────────────────────────────────────────┐
 * │ ⟳ 正在逐段润色（第 3 段）        ← shimmer  │  主：现在在做什么
 * ├────────────────────────────────────────────┤
 * │ 进行中                                      │  两段式分区（抄 Cursor）
 * │  ● 逐段润色 · 第 3 段                        │
 * │ 已完成                                      │
 * │  ✓ 读取论文文件                              │
 * │  ✓ 拆分段落（12 段）                         │
 * └────────────────────────────────────────────┘
 * ```
 *
 * ★ 为什么这样分层：
 *   用户最想知道的两个问题 —— 「现在在做什么」和「已经做完了什么」——
 *   两段式分区直接回答它们（抄 Cursor 的 IN PROGRESS / READY FOR REVIEW）。
 */

// ★ 转义从**唯一真相源**取（第四十七轮）—— 不经过中间层
import { esc } from '../orchestrator/html.ts'
import { buildRunStatusView, progressItemClass, type RunStatusView } from './run-status.ts'
import type { ScenarioProgress } from '../orchestrator/scenario-bridge.ts'

/** 渲染一个进度项 */
function renderItem(
  item: ReturnType<typeof buildRunStatusView>['runningItems'][number],
): string {
  return `
    <li class="progress-item ${progressItemClass(item)}">
      <span class="progress-dot"></span>
      <span class="progress-text">
        ${esc(item.message)}
        ${item.detail ? `<span class="progress-detail">${esc(item.detail)}</span>` : ''}
      </span>
    </li>`
}

/**
 * ★★★★★ 渲染运行状态 ★★★★★
 *
 * @param progress      进度列表
 * @param streamingText 实时文本（可选）
 */
export function renderRunStatus(
  progress: ScenarioProgress[],
  streamingText = '',
): string {
  const view: RunStatusView = buildRunStatusView(progress, streamingText)

  // ★ 没有进度时什么都不渲染 —— 不要占位
  if (progress.length === 0) return ''

  const runningBlock = view.runningItems.length
    ? `
      <div class="run-section running">进行中</div>
      <ul class="timeline">${view.runningItems.map(renderItem).join('')}</ul>`
    : ''

  const doneBlock = view.doneItems.length
    ? `
      <div class="run-section done">已完成</div>
      <ul class="timeline">${view.doneItems.map(renderItem).join('')}</ul>`
    : ''

  return `
    <div class="run-status" data-run-status>
      <div class="status-line">
        <span class="spinner"></span>
        <span class="status-text${view.running ? ' shimmer' : ''}">${esc(view.current)}</span>
      </div>
      ${runningBlock}
      ${doneBlock}
    </div>`
}
