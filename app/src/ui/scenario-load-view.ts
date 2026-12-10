/**
 * ★★★ 场景加载失败的可见视图（2026-12-10）★★★ — 纯函数
 *
 * ## 为什么必须有
 *
 * ★★★ 真机实测：真实 App 只加载了 1/10 个场景，而浏览器预览是 10 个 ★★★
 *
 * 原因不是「功能不存在」，而是**加载失败只写进 `console.warn`** ——
 * 用户看到的只是「这个功能不存在」，连带意图路由也全部失效
 * （输入「帮我改简历」被判成无匹配，因为 resume-rewrite 根本没加载进来）。
 *
 * ★ 判据：**「状态不对」必须让用户看得见** —— 静默降级等于欺骗。
 */
export interface ScenarioLoadFailure {
  id: string
  /** 底层错误（给用户与开发者看，不做美化 —— 掩盖原因就没法修） */
  message: string
}

export interface ScenarioLoadFailureView {
  /** 没有失败就不显示 */
  visible: boolean
  /** 一句话标题 */
  title: string
  /** 说明（说清「这不是功能不存在，是没加载成功」） */
  hint: string
  rows: Array<{ id: string; message: string }>
}

/** 构建失败视图 */
export function buildLoadFailureView(failures: ScenarioLoadFailure[]): ScenarioLoadFailureView {
  const list = (failures ?? []).filter((f) => f && typeof f.id === 'string' && f.id.length > 0)
  if (list.length === 0) {
    return { visible: false, title: '', hint: '', rows: [] }
  }
  return {
    visible: true,
    title: `有 ${list.length} 个功能没能加载`,
    hint:
      '这些功能在安装包里，但加载失败，所以暂时用不了（不是「不存在」）。' +
      '把下面的信息发给我们，就能定位原因。',
    rows: list.map((f) => {
      // ★ 空串也要兜底（`??` 只能挡 null/undefined，挡不住空串）
      const msg = String(f.message ?? '').trim()
      return { id: f.id, message: msg.length > 0 ? msg : '（没有错误信息）' }
    }),
  }
}

/** 生成可复制的诊断文本 */
export function buildLoadFailureReport(failures: ScenarioLoadFailure[]): string {
  const v = buildLoadFailureView(failures)
  if (!v.visible) return ''
  const lines = [v.title, '']
  for (const r of v.rows) {
    lines.push(`[${r.id}]`, r.message, '')
  }
  return lines.join('\n')
}
