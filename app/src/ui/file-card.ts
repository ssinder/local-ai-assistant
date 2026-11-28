/**
 * ★★★★★ 文件卡片的 DOM 渲染（第四十四轮新增）★★★★★
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【为什么是「卡片」而不是「输入框」】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★ Open WebUI `FileItem.svelte` 的结构：
 *   **图标块 + 两行文字（名称 / 类型·大小）**
 *   → 而不是「一个输入框显示路径」
 *   → 因为路径太长会撑破布局，而小白看不懂路径。
 *
 * ★ 本产品的场景：用户选的是「我的简历.docx」，
 *   不是「/Users/jung/Downloads/2024/简历 终版 v3(改).docx」。
 *   → 界面该显示**文件名**，路径只作为次要信息。
 *
 * ★★ 抄的关键细节（LobeChat）：
 *   错误信息用**单行截断 + tooltip** ——
 *   中文错误信息通常更长，直接撑破布局很丑。
 */

// ★ 直接从**唯一真相源**取（第四十七轮）——
//   原来它 import scenario-render.ts 的 esc，而 scenario-render.ts 又 import 它
//   → 形成**运行时循环依赖**（ESM 靠 hoisting 能跑，但顶层调用会踩 TDZ）
import { esc } from '../orchestrator/html.ts'
import type { FileCardView } from './file-state.ts'

/** 各状态对应的图标（用字符，避免引入图标库） */
const STATE_ICONS: Record<FileCardView['state'], string> = {
  empty: '',
  ready: '✓',
  unsupported: '⚠',
  missing: '⚠',
  granting: '◌',
  denied: '⚠',
}

/**
 * ★★★★★ 渲染文件卡片 ★★★★★
 *
 * @param view  文件卡片视图模型
 * @param name  输入字段名（用于事件绑定）
 */
export function renderFileCard(view: FileCardView, name: string): string {
  // ── 空态：只有一行提示 + 选择按钮 ──
  if (view.state === 'empty') {
    return `
      <div class="file-card file-empty" data-file-card="${esc(name)}" data-file-state="empty">
        <div class="file-icon file-icon-empty">＋</div>
        <div class="file-meta">
          <div class="file-name">还没有选择文件</div>
          <div class="file-sub">选好后会需要授权这个文件所在的文件夹</div>
        </div>
        <button type="button" class="btn-pick" data-pick="${esc(name)}">选择文件</button>
      </div>`
  }

  const icon = STATE_ICONS[view.state]
  const sub = view.sizeLabel
    ? `${view.typeLabel} · ${view.sizeLabel}`
    : view.typeLabel

  return `
    <div class="file-card file-${esc(view.state)}"
         data-file-card="${esc(name)}" data-file-state="${esc(view.state)}">
      <div class="file-icon">${esc(icon)}</div>
      <div class="file-meta">
        <div class="file-name" title="${esc(view.fileName)}">${esc(view.fileName)}</div>
        <div class="file-sub">${esc(sub)}</div>
        ${view.message ? `<div class="file-msg" title="${esc(view.message)}">${esc(view.message)}</div>` : ''}
      </div>
      <button type="button" class="file-clear" data-clear="${esc(name)}" title="换一个文件" aria-label="换一个文件">✕</button>
      <button type="button" class="btn-pick" data-pick="${esc(name)}">换一个</button>
    </div>`
}

/**
 * ★ 读取文件卡片的当前状态（给控制器用）
 */
export function readFileState(root: ParentNode, name: string): string | null {
  const el = root.querySelector(`[data-file-card="${CSS.escape(name)}"]`) as HTMLElement | null
  return el?.dataset['fileState'] ?? null
}
