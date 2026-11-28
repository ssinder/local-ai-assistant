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

/**
 * ★★★★★ 渲染**目录卡片**（第三十五轮新增）★★★★★
 *
 * ★★ 为什么需要（真实框架限制）：
 *   现有 8 个场景的输入**全是文件** → 输出目录 = 源文件旁的「输出」子目录。
 *   → 而「邮件润色」「学习助手」这类**纯文本场景没有源文件**
 *     → 没有目录可写 → 连跑都跑不起来
 *     （实测：`buildScenarioInputs` 里「没有 file 字段就直接 return null」）。
 *   → 修法：给场景加一个 `dir` 类型的输入 → 用户选一个输出文件夹。
 *
 * ★★ 为什么**复用文件卡片的视觉**：
 *   用户已经熟悉「一个卡片 + 一个选择按钮 + 一个 ✕」这套交互
 *   → 目录用同一套语言 → 不用学新东西。
 *
 * @param dirPath 已选的目录（空 = 还没选）
 * @param name   输入字段名（用于事件绑定）
 */
export function renderDirCard(dirPath: string, name: string): string {
  const has = dirPath.trim().length > 0
  const shown = has ? dirPath : '还没有选择文件夹'
  return `
    <div class="file-card file-${has ? 'ready' : 'empty'}" data-dir-card="${esc(name)}">
      <div class="file-icon">${has ? '✓' : '📁'}</div>
      <div class="file-meta">
        <div class="file-name" title="${esc(shown)}">${esc(has ? basenameOf(dirPath) : shown)}</div>
        <div class="file-sub">${esc(has ? dirPath : '润色结果会保存到这里')}</div>
      </div>
      ${has ? `<button type="button" class="file-clear" data-dir-clear="${esc(name)}" title="换一个文件夹" aria-label="换一个文件夹">✕</button>` : ''}
      <button type="button" class="btn-pick" data-dir-pick="${esc(name)}">${has ? '换一个' : '选择文件夹'}</button>
    </div>`
}

/** ★ 从路径里取最后一段（显示用） */
function basenameOf(p: string): string {
  const parts = p.split(/[\\/]/).filter(Boolean)
  return parts[parts.length - 1] ?? p
}

/**
 * ★★★★★ 渲染**多文件卡片**（第三十五轮新增）★★★★★
 *
 * ★★ 为什么需要：
 *   「票据录入」的语义是「**把这一叠发票整理成一张表**」——
 *   一个文件对应不了一个场景 → `file` 类型（单文件）做不了。
 *
 * ★★ 视觉语言与单文件卡片**一致**（用户已经熟悉那套交互），
 *   只是多了一个**已选文件列表**。
 *
 * @param paths  已选的文件路径
 * @param name   输入字段名（用于事件绑定）
 */
export function renderFilesCard(paths: string[], name: string): string {
  const list = (paths ?? []).filter((p) => p && p.trim().length > 0)
  const count = list.length

  const items = list
    .map(
      (p, i) => `
        <div class="file-item">
          <span class="file-item-name" title="${esc(p)}">${esc(basenameOf(p))}</span>
          <button type="button" class="file-item-x" data-file-remove="${esc(name)}" data-index="${i}"
                  title="移出这一份" aria-label="移出这一份">✕</button>
        </div>`,
    )
    .join('')

  return `
    <div class="file-card file-${count > 0 ? 'ready' : 'empty'}" data-files-card="${esc(name)}">
      <div class="file-icon">${count > 0 ? '✓' : '🧾'}</div>
      <div class="file-meta">
        <div class="file-name">${
          count > 0 ? `已选 ${count} 个文件` : '还没有选择文件'
        }</div>
        <div class="file-sub">${
          count > 0
            ? '可以再选一些，或移出不要的'
            : '一次可以选多个'
        }</div>
        ${count > 0 ? `<div class="file-items">${items}</div>` : ''}
      </div>
      <button type="button" class="btn-pick" data-files-pick="${esc(name)}">${
        count > 0 ? '再选一些' : '选择文件'
      }</button>
    </div>`
}
