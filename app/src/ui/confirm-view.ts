/**
 * ★★★ 确认弹窗的视图模型（2026-12-10）★★★ — 纯函数，可单测
 *
 * ## 为什么必须自绘
 *
 * ★★★ 真机实测（macOS / WKWebView）：`window.confirm` **既不弹框也不返回**，
 * Promise 永远悬空 → 所有「最后一步要存文件」的场景**永久转圈**，
 * 没超时、没报错、没取消按钮，用户只能重启应用。
 *
 * 源码注释里原本写着「Tauri WebView 里 window.confirm 是可用的」——
 * 那是一个**从未被测试过的假设**，被实机证伪。
 * 而 CI 全绿是因为 e2e 注入的是**桩**（`confirm: async () => '允许'`），
 * **产品自己的确认实现一行都没被执行过**。
 *
 * ## 这一层只做计算
 *
 * 「有哪些按钮、Esc 算什么、超时算什么」是产品判断 → 纯函数；
 * DOM 绑定在 `confirm-dialog.ts`。
 */
export interface ConfirmView {
  /** 标题（给用户看的一句话） */
  title: string
  /** 详细说明 */
  detail: string
  /** 按钮（顺序即从左到右） */
  buttons: Array<{ label: string; value: string; primary: boolean }>
  /** Esc / 关闭 / 超时 时返回的值（默认「拒绝」—— 宁可不做，不可乱写） */
  cancelValue: string
  /** 超时（毫秒）—— ★ 防止再次出现「永久悬空」 */
  timeoutMs: number
}

/** 默认超时：10 分钟。放得够宽（用户可能去倒杯水），但**绝不无限**。 */
export const CONFIRM_TIMEOUT_MS = 10 * 60 * 1000

/**
 * ★ 构建确认视图。
 *
 * @param question 问题
 * @param options  选项（第一个是「允许」，第二个是「拒绝」）
 */
export function buildConfirmView(question: string, options: string[]): ConfirmView {
  const allowed = options.length > 0 ? options : ['允许', '拒绝']
  const allow = allowed[0] ?? '允许'
  const deny = allowed[1] ?? '拒绝'
  return {
    title: '需要你确认',
    detail: question,
    buttons: [
      { label: allow, value: allow, primary: true },
      { label: deny, value: deny, primary: false },
    ],
    // ★ Esc / 关闭 / 超时 一律算「拒绝」：
    //   写文件这种事，宁可这一步不做，也不能替用户决定。
    cancelValue: deny,
    timeoutMs: CONFIRM_TIMEOUT_MS,
  }
}

/** 用户点了某个按钮 */
export function resolveChoice(view: ConfirmView, value: string): string {
  return view.buttons.some((b) => b.value === value) ? value : view.cancelValue
}

/** Esc / 关闭 / 超时 */
export function resolveCancel(view: ConfirmView): string {
  return view.cancelValue
}
