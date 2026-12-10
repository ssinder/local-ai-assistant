/**
 * ★★★ 确认弹窗的 DOM 绑定（2026-12-10）★★★
 *
 * ★ 不用 `window.confirm` —— 真机实测它在 WKWebView 里既不弹框也不返回。
 * ★ 必须**可关闭、可超时**：任何路径都不能让 Promise 永久悬空。
 */
import { buildConfirmView, resolveChoice, resolveCancel, type ConfirmView } from './confirm-view.ts'

/** 弹窗容器 id（全局唯一，同时只允许一个确认） */
export const CONFIRM_ROOT_ID = 'confirm-root'

let active: { cleanup: () => void } | null = null

/**
 * ★ 问用户一个问题，返回他选的选项。
 *
 * @param question 问题
 * @param options 选项（第一个为「允许」）
 * @param doc 仅测试用（默认全局 document）
 */
export function askInApp(
  question: string,
  options: string[],
  doc: Document = document,
): Promise<string> {
  const view = buildConfirmView(question, options)

  // ★ 同时只允许一个确认：上一个先按「取消」收掉（否则会叠三层弹窗）
  if (active) active.cleanup()

  return new Promise<string>((resolve) => {
    const root = doc.getElementById(CONFIRM_ROOT_ID) ?? doc.body
    const host = doc.createElement('div')
    host.className = 'confirm-backdrop'
    host.setAttribute('role', 'presentation')

    const dialog = doc.createElement('div')
    dialog.className = 'confirm-dialog'
    dialog.setAttribute('role', 'dialog')
    dialog.setAttribute('aria-modal', 'true')
    dialog.setAttribute('aria-label', view.title)

    const title = doc.createElement('div')
    title.className = 'confirm-title'
    title.textContent = view.title

    const detail = doc.createElement('div')
    detail.className = 'confirm-detail'
    detail.textContent = view.detail

    const row = doc.createElement('div')
    row.className = 'confirm-actions'

    const finish = (value: string): void => {
      clearTimeout(timer)
      doc.removeEventListener('keydown', onKey)
      host.remove()
      active = null
      resolve(value)
    }

    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') finish(resolveCancel(view))
    }

    for (const b of view.buttons) {
      const btn = doc.createElement('button')
      btn.type = 'button'
      btn.className = b.primary ? 'primary' : ''
      btn.textContent = b.label
      btn.addEventListener('click', () => finish(resolveChoice(view, b.value)))
      row.appendChild(btn)
    }

    dialog.append(title, detail, row)
    host.appendChild(dialog)
    root.appendChild(host)
    doc.addEventListener('keydown', onKey)

    // ★ 超时兜底：绝不无限等待（这正是真机上「永久转圈」的形态）
    const timer = setTimeout(() => finish(resolveCancel(view)), view.timeoutMs)

    // ★ 焦点交给「拒绝」—— 误触回车不会直接放行写文件
    const denyBtn = row.querySelectorAll('button')[1] as HTMLButtonElement | undefined
    denyBtn?.focus()

    active = { cleanup: () => finish(resolveCancel(view)) }
  })
}

/** 当前是否有确认在等（测试与诊断用） */
export function hasPendingConfirm(): boolean {
  return active !== null
}

export type { ConfirmView }
