/**
 * ★★★★★ 预览渲染器与产出角色的**唯一真相源**（第四十七轮新增）★★★★★
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【为什么要单独一个文件】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★★ 第四十七轮架构审计发现：
 *   同一个联合类型在 **4 个地方各写一遍**，而且**已经漂移**：
 *
 *   | 位置 | 写的取值 |
 *   |---|---|
 *   | `types.ts` | changes / contract-report / generic |
 *   | `ui/scenario-view.ts` | changes / contract-report / generic |
 *   | `manifest-loader.ts`（白名单） | changes / contract-report / **translate** / generic |
 *   | `main.ts` | changes / contract-report / **translate** |
 *
 *   → 第四十五轮加了 `translate` 渲染器，白名单补了、**类型没跟上**。
 *   → 而 `scripts/typecheck.ts` 只做语法校验、**不做类型校验** → 漂移不会被发现。
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【怎么做到「只有一份」】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★ 这里放**运行时数组**，类型由它**派生**：
 *
 * ```ts
 * export const PREVIEW_KIND_VALUES = ['changes', 'contract-report', 'translate', 'generic'] as const
 * export type PreviewKind = (typeof PREVIEW_KIND_VALUES)[number]
 * ```
 *
 * → 加载期的白名单校验直接用这个数组；
 * → 类型定义由它派生 → **不可能再漂移**。
 */

/** 预览渲染器的全部取值（顺序即界面上的推荐顺序） */
export const PREVIEW_KIND_VALUES = [
  'changes',
  'contract-report',
  'translate',
  // ★★★★★ 第五十轮新增：`text` —— **纯文本**产出预览器 ★★★★★
  //   ★ 为什么需要它：
  //     第四十五轮的 `translate` 缺陷的同族 ——
  //     「产出是纯文本」的场景（代码解释 / 长文摘要 / 会议纪要）
  //     复用 `changes` 渲染器时，它按「【第 N 段】」标记分块，
  //     而纯文本**没有这个标记** → `pickChangedBlocks` 返回空
  //     → **预览空白且没有任何报错**。
  //   → 与其为每个纯文本场景加一个专用渲染器，
  //     不如加一个**通用的纯文本渲染器**。
  'text',
  'generic',
] as const

/** 预览渲染器类型（由上面的数组派生） */
export type PreviewKind = (typeof PREVIEW_KIND_VALUES)[number]

/**
 * ★ 产出物的角色
 *
 * ★ `primary` —— 主产出（界面上给路径的那一个，只能有一个）
 * ★ `extra`  —— 附加产出（可以有多个）
 */
export const OUTPUT_ROLES = ['primary', 'extra'] as const

/** 产出角色类型（由上面的数组派生） */
export type OutputRole = (typeof OUTPUT_ROLES)[number]
