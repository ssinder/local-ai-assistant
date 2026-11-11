/**
 * 模型档位 —— 全项目唯一的真相源（第二十六轮新增）
 *
 * 【为什么抽这个模块】
 *
 * 第一性原理：档位是**横切概念**——
 *   - `llm.ts` 用它决定默认温度与默认 max_tokens
 *   - `budget.ts` 用它决定运行预算上限（第二十六轮新增）
 *   - `preflight.ts` 用它判断「场景要求的最低档位是否被满足」（第二十六轮新增）
 *   - `types.ts` 的 `minModelTier` 字段必须与它对齐
 *
 * ★★ 如果各文件各自声明一份档位，会出现两类真实故障：
 *   ① **档位顺序不一致**：一边认为 `tiny < small`，另一边认为 `small < tiny`
 *      → 「最低档位检查」会把该放行的场景拦下来，或放行本该拦的。
 *   ② **档位集合不一致**：一边有 `large`，另一边没有
 *      → 类型系统不报错，运行时才炸。
 *
 * ★★★ 这正是第九轮 R19「从未生效的约束比没有约束更危险」的一个变体：
 *   约束分散在多处、彼此不校验 → 看起来有约束，实际上没人保证它们一致。
 *
 * → 单一真相源 + 从这里导出，是唯一可靠的做法。
 */

/**
 * 模型档位 —— 决定默认温度与默认 token 预算
 *
 * 实测依据（Qwen3.5，research/qwen35-migration-compat.md §S4）：
 * - 0.8B：temp 0.1 → 6/6 JSON 合法、0 幻觉；temp 0.5 → 2 幻觉；temp 0.9 → 3 幻觉
 * - max_tokens 扫描：256 → 截断失败；384/512/768/1024 → 全部成功（实际输出 ~281 tok）
 */
export type ModelTier = 'tiny' | 'small' | 'medium' | 'large'

/**
 * ★★★ 档位顺序表 —— 「档位够不够」的唯一判据
 *
 * ★★★ 为什么用**数组**而不是对象：
 *   对象（`{tiny: 0, small: 1}`）需要另行维护「顺序即大小」的假设，
 *   而数组的顺序**就是**语义 —— 加一个档位只需在正确位置插入。
 *
 * ★★★ 为什么档位顺序对应「模型能力递增」：
 *   tiny(0.8B) < small(2B) < medium(4B) < large(9B)
 *   —— 参数规模递增 → 能处理的上下文与表达复杂度递增。
 */
export const TIER_ORDER: readonly ModelTier[] = ['tiny', 'small', 'medium', 'large']

/** 各档位的默认模型参数 —— 实测标定，不要随意调高温度 */
export const TIER_DEFAULTS: Record<
  ModelTier,
  { temperature: number; maxTokens: number }
> = {
  tiny: { temperature: 0.1, maxTokens: 768 }, // 0.8B：最保守
  small: { temperature: 0.2, maxTokens: 1024 }, // 2B
  medium: { temperature: 0.3, maxTokens: 2048 }, // 4B
  large: { temperature: 0.3, maxTokens: 2048 }, // 9B
}

/** 档位的数值序号（用于比较大小） */
export function tierRank(tier: ModelTier): number {
  const i = TIER_ORDER.indexOf(tier)
  // ★ 兜底：非法档位当成最低档处理，而不是当成最高档。
  //   理由：「不知道」时应当保守（拦住），而不是乐观（放行）。
  return i < 0 ? 0 : i
}

/**
 * ★★★ 判断「当前档位是否达到要求的最低档位」
 *
 * ★★★ 语义要精确 —— 这是「场景要求 vs 设备实际」的唯一比较点：
 *   `tierAtLeast(current, required)` 表示
 *   **当前档位的能力 ≥ 要求的能力**。
 *
 * ★ 为什么要求方在前、实际方在后（参数顺序）：
 *   读代码时 `tierAtLeast(实际, 要求)` 读起来像
 *   「实际是否至少达到要求」—— 与语义一致。
 *
 * @param current 当前设备实际使用的档位
 * @param required 场景声明的最低档位
 * @returns true = 满足要求
 */
export function tierAtLeast(current: ModelTier, required: ModelTier): boolean {
  return tierRank(current) >= tierRank(required)
}

/**
 * ★ 把任意字符串安全地解析成档位
 *
 * ★ 为什么需要「安全」：
 *   档位来自 manifest（人手写的 YAML）与 Rust 侧配置（跨语言），
 *   两者都可能出现拼写错误或旧版本遗留值。
 *   → 解析失败时**返回兜底值而不是抛错**：
 *     manifest 的拼写错误不该让整个场景加载失败。
 *   → 但兜底值必须**明确**，不能是 undefined。
 */
export function parseTier(v: string | undefined | null, fallback: ModelTier): ModelTier {
  if (!v) return fallback
  const t = String(v).trim().toLowerCase() as ModelTier
  return TIER_ORDER.includes(t) ? t : fallback
}

// ─────────────────────────────────────────────────────────────
// 档位天花板（第二十七轮新增）
// ─────────────────────────────────────────────────────────────

/**
 * ★★★ 档位天花板 —— 设备能承受的最高档位
 *
 * 【为什么需要它 —— 这是「档位不够」的反方向问题】
 *
 * 第二十六轮做了 `minModelTier` 检查，解决的是：
 *   「当前档位**太低**，这个场景可能做不好」。
 *
 * ★★★ 但还有另一个方向，本项目至今**完全没有防护**：
 *   「当前档位**太高**，这台机器承受不住」。
 *
 *   真实场景（不是理论）：
 *     用户在 8GB 笔记本上，手动选了一个 9B 模型（4.9GB）
 *     → 系统内存不够 → 操作系统开始疯狂换页
 *     → **整机卡死**，用户以为软件坏了，重启
 *     → 体验比「用小模型效果差一点」差得多。
 *
 *   而本项目的自动配置（第十轮）会**自动**避免这个 ——
 *   但用户可以手动选模型，配置文件里也可以写死。
 *
 * ★★★ 这对齐 FinOps / Agent Spend Guardrails 的 model-tier ceiling：
 *   「禁止未经批准使用超出设备能力的模型」——
 *   否则一次「升档」会让整台机器卡死，而代价由用户承担。
 *
 * 【语义】
 *
 *   `ceiling` = 设备能承受的**最高**档位。
 *   实际使用的档位**高于** ceiling → 必须拦下。
 *
 *   ★ 注意方向与 `minModelTier` **正好相反**：
 *     minModelTier —— 实际 < 要求 → 警告（可能做不好）
 *     ceiling       —— 实际 > 上限 → 阻断（会卡死机器）
 *
 *   ★★ 为什么 ceiling 是**阻断**而 minModelTier 只是**警告**：
 *     「档位太低」= 结果可能差一点，用户能接受；
 *     「档位太高」= 机器会卡死，用户会失去耐心并放弃产品。
 *     后者的代价高得多。
 */
export type TierCeiling = ModelTier

/**
 * ★ 判断「实际使用的档位是否超出了设备天花板」
 *
 * @param actual 实际使用的档位
 * @param ceiling 设备能承受的最高档位
 * @returns true = 超出了天花板（应当阻断）
 */
export function exceedsCeiling(actual: ModelTier, ceiling: TierCeiling): boolean {
  return tierRank(actual) > tierRank(ceiling)
}
