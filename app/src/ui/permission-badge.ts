/**
 * ★★★★★ 权限徽标 —— 把「只读授权目录」变成**常驻状态**（第四十四轮新增）★★★★★
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【为什么需要它】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★★ 第四十三轮调研（对照 Cursor 的 Run Modes 表）发现：
 *
 *   「数据不出本机」这句话以前是：
 *   - 页面顶部的一句副标题（`.sub`）
 *   - 隐私说明卡片里的一段文字
 *   - 文件输入框下面的一句 `.field-hint`
 *
 *   → 三处**分散**，而且都是**静态文字** ——
 *     用户授权了目录之后，界面**没有任何变化**告诉他「现在你能读哪里」。
 *
 * ★ Cursor 的做法：把它做成**一张对照表**，而不是一句免责话术。
 * ★ 本产品的做法（轻量版）：做一个**常驻徽标**，
 *   授权状态**变化时徽标跟着变** ——
 *   → 「只读授权目录」从一个**承诺**变成一个**可见的状态**。
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【三种状态】
 * ═══════════════════════════════════════════════════════════════════
 *
 * | 状态 | 徽标 | 含义 |
 * |---|---|---|
 * | `none` | 「还没授权任何文件夹」 | 选文件时会弹出系统授权 |
 * | `granted` | 「只读取你授权的文件夹」 | 授权成功，能读了 |
 * | `denied` | 「没有读取权限」 | 授权被拒 —— **需要用户处理** |
 */

export type PermissionState = 'none' | 'granted' | 'denied'

/** 权限徽标的视图模型 */
export interface PermissionBadgeView {
  state: PermissionState
  /** 徽标文字（2–6 字最好） */
  label: string
  /** 补充说明（tooltip 里显示） */
  hint: string
}

/**
 * ★★★★★ 构造权限徽标的视图模型 ★★★★★
 */
export function buildPermissionBadge(state: PermissionState): PermissionBadgeView {
  switch (state) {
    case 'granted':
      return {
        state,
        label: '只读授权目录',
        hint: '应用只能读取你授权过的文件夹，不会访问其他位置',
      }
    case 'denied':
      return {
        state,
        label: '没有读取权限',
        hint: '系统没有授予这个文件夹的读取权限 —— 请重新选择文件并允许访问',
      }
    case 'none':
    default:
      return {
        state: 'none',
        label: '还没授权文件夹',
        hint: '选择文件时会请求访问该文件所在文件夹的权限',
      }
  }
}

/**
 * ★ 渲染权限徽标
 */
export function renderPermissionBadge(view: PermissionBadgeView): string {
  return `
    <span class="scope-badge scope-${view.state}" title="${view.hint}">
      <span class="scope-dot"></span>${view.label}
    </span>`
}
