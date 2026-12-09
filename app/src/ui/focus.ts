/**
 * ★★★ 「场景已确定了吗」—— 决定 tab 列表要不要收起（2026-12-09）★★★
 *
 * ## 为什么需要
 *
 * 改造前 tab 列表**永远摊开**：10 个功能一字排开，
 * 而用户此刻只想处理一份文件 —— 那是「选场景 → 填表单」这条老路径的起点。
 *
 * → 一旦用户**已经确定要做什么**（说了需求 / 拖了文件 / 自己点过 tab），
 *   tab 列表就收进「换一个功能」折叠区：
 *   ★ **收起 ≠ 删除** —— 兜底能力必须留着，用户随时能改主意。
 * ★ 还没确定时保持展开：否则用户会失去「自己选」的路。
 */
export interface DecisionState {
  /** 意图路由命中了场景 */
  routed: boolean
  /** 已经把文件交给场景了 */
  filesAssigned: boolean
  /** 用户自己点过 tab */
  userPicked: boolean
}

export function shouldCollapsePicker(s: DecisionState): boolean {
  return Boolean(s.routed || s.filesAssigned || s.userPicked)
}
