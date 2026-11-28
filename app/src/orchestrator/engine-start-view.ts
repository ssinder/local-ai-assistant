/**
 * 引擎启动进度文案（纯函数，第三十七轮）。
 *
 * ★ 为什么单独成模块：
 *   main.ts 依赖 DOM，测不了；而「进度说什么」恰恰是最容易误导用户的地方 ——
 *   模型加载没有真实百分比，编一个假进度条会「看着精确实则假」。
 *   → 抽成纯函数，断言「只报阶段 + 已等待秒数，不编百分比」。
 *
 * ★ 字段与 Rust sidecar::EngineStartProgress 对齐（serde camelCase）。
 */
export interface EngineStartProgressShape {
  phase: string       // preparing / spawning / loading / ready / failed
  message: string
  waitedSecs: number
}

/** 进度点 → 显示用的小圆点样式（阶段语义，不是百分比） */
export function progressDot(phase: string): string {
  if (phase === 'ready') return '✓'
  if (phase === 'failed') return '!'
  if (phase === 'loading') return '…'
  return '·'
}

/**
 * 生成显示文案。
 * ★ 形状不对降级为通用文案，不抛错、不显示 undefined/NaN。
 */
export function engineStartText(p: EngineStartProgressShape | undefined | null): string {
  if (!p || typeof p !== 'object') return '正在启动引擎…'
  const msg = typeof p.message === 'string' && p.message.trim() ? p.message : '正在启动引擎…'
  // ★★ 明确不编百分比 —— 断言里会检查输出里没有 %
  return msg
}

/** 是否应该更新顶部消息框（loading 阶段每秒更新一次即可，避免刷屏） */
export function shouldUpdateMessage(p: EngineStartProgressShape | null, prevPhase: string): boolean {
  if (!p) return false
  if (p.phase !== prevPhase) return true          // 阶段变化必更新
  if (p.phase === 'loading' && Number.isFinite(p.waitedSecs) && p.waitedSecs > 0) return true
  return false
}
