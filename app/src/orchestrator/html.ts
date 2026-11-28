/**
 * ★★★★★ HTML 转义的唯一真相源（第四十七轮新增）★★★★★
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【为什么要抽出来】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★★ 第四十七轮架构审计发现：
 *   全仓库有 **8 份** HTML 转义实现（`esc` / `escapeHtml`），
 *   而且**已经开始漂移**：
 *
 *   | 实现 | 转义单引号 `'` |
 *   |---|---|
 *   | `ui/scenario-render.ts` | ✓ |
 *   | `orchestrator/translate-preview.ts` | ✓ |
 *   | `orchestrator/diagnostic-view.ts` | ✓ |
 *   | `main.ts` | ✗ |
 *   | `dev/mock-preview.ts` | ✗ |
 *   | `orchestrator/output-preview.ts` | ✗ |
 *   | `orchestrator/model-download.ts` | ✗ |
 *   | `orchestrator/model-guide.ts` | ✗ |
 *
 *   ★★ `model-download.ts` 的注释还写着「与 output-preview.ts 同规则，保持展示层一致」——
 *     **事实上它们规则不同** → 注释已经在骗人了。
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【风险】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★ 不转义单引号 → 任何一处 `title='${esc(x)}'` 就会变成**注入点**。
 *   目前这几处都在文本节点里，**暂时没被利用** → 这是**定时炸弹**。
 * ★★ `model-download.ts` 的内容来自**远端 catalog** → 风险等级更高。
 * ★★ 9 份副本 → 改一次规则要改 9 处，漏一处就出现不一致输出。
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【顺带解决】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★ `ui/file-card.ts` ⟷ `ui/scenario-render.ts` 之前存在**运行时循环依赖**：
 *   `scenario-render.ts` import `renderFileCard`（值）
 *   `file-card.ts` import `esc`（值）
 *   → ESM 靠 hoisting 能跑，但任何模块在顶层调 `esc()` 都会踩 TDZ，
 *     且打包器做 chunk 拆分时会真的炸。
 * → 把 `esc` 抽到这里 → 循环消失。
 */

/**
 * ★ 转义 HTML 特殊字符
 *
 * ★★★ 统一转义**单引号**（更严）——
 *   理由：`'` 在 HTML 属性值里必须转义（当属性用单引号包裹时），
 *   而转义它**不会**破坏任何正常文本的显示。
 *
 * @param s 任意值（null/undefined → 空串）
 */
export function escapeHtml(s: unknown): string {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  })[c] ?? c)
}

/**
 * ★ `escapeHtml` 的短别名 —— 与项目里已有的 `esc` 命名习惯一致
 *
 * ★ 为什么保留别名而不是全部改成 `escapeHtml`：
 *   8 处调用点的 import 语句已经用 `esc`，
 *   改成别名能让改动**只动 import 一行**，调用点不动 → 改动面最小。
 */
export const esc = escapeHtml
