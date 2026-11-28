/**
 * ★★★ 按场景分组的用量展示（第三十一轮新增）
 *
 * 【它解决什么】
 *
 *   全局汇总是**混在一起**的：
 *     「平均每次成功烧 8000 token」
 *   这个数字对谁都没用 ——
 *     简历改写天生便宜（一段文本、一次模型调用），
 *     论文润色天生贵（逐段调用，调用次数与段落数成正比）。
 *   → 混在一起的均值**同时掩盖了两个场景的真相**：
 *     看不出「哪个场景贵」，也看不出「哪个场景的预算配得不对」。
 *
 * 【★★★ 为什么单独一个模块】
 *
 *   展示文案是**纯计算**（拼字符串），不碰 DOM → 可以直接断言。
 *   → 而展示文案恰恰是最容易「悄悄退化」的地方：
 *     场景 id 是英文（paper-polish），
 *     直接甩给用户看 = 用户看不懂。
 *
 * 【★ 场景 id → 中文名】
 *
 *   ★★★ 界面上的每个词都应该是用户能懂的 —— 这与
 *     `scenario-bridge.ts` 里的 `STEP_LABELS` 是同一条纪律，
 *     只是粒度不同（那里是步骤，这里是场景）。
 *
 *   ★ 未知场景 id **原样显示**而不是丢掉 ——
 *     丢掉的话用户会以为「这个场景没跑过」，
 *     而事实是「新版加的场景，还没来得及加中文名」。
 */

/** ★ 场景 id → 用户看得懂的名字 */
/**
 * ★ 场景中文名的**兜底表**（第四十七轮：场景包优先）
 *
 * ★★★ 为什么要留这张表：
 *   场景包已经在 `ui.tab` 里声明了自己的名字（「改简历」「审合同」…），
 *   那才是**唯一真相源** —— 但这张表**没有 translate**，
 *   → 用量统计里 translate 显示成英文 id。
 *   → 现在：优先用场景包声明的，这张表只做兜底。
 */
const SCENARIO_LABELS: Record<string, string> = {
  'resume-rewrite': '简历改写',
  'contract-review': '合同审查',
  'paper-polish': '论文润色',
  translate: '翻译',
}

/** ★ 拿场景的中文名；没登记的原样返回 */
export function scenarioLabel(scenarioId: string): string {
  return SCENARIO_LABELS[scenarioId] ?? scenarioId
}

/** ★ 一个场景的分组统计（与 Rust 侧 `ScenarioUsage` 对齐） */
export interface ScenarioUsage {
  scenarioId: string
  runs: number
  successfulRuns: number
  budgetHits: number
  degradedRuns: number
  avgTokensPerSuccess: number
  avgLatencyMs: number
  avgSteps: number
}

/**
 * ★★★ 把 token 数格式化成「人看得懂」的字符串
 *
 * ★ 为什么不用「12345」：
 *   用户不关心精确值，关心的是「量级」。
 *   → 1.2万 / 3456 两种表达，按大小自动选。
 */
import { plainBudgetHit, plainTokenUsage } from '../ui/plain-language.ts'

export function formatTokens(n: number): string {
  const v = Number.isFinite(n) ? n : 0
  if (Math.abs(v) >= 10000) {
    const w = v / 10000
    // ★ 保留一位小数，但去掉多余的 .0
    const s = w.toFixed(1)
    return `${s.endsWith('.0') ? s.slice(0, -2) : s} 万`
  }
  return String(Math.round(v))
}

/**
 * ★★★ 把毫秒格式化成「秒」
 *
 * ★★ 为什么按量级换算单位：
 *   「3400 毫秒」用户要多想一步；
 *   「3.4 秒」直接可比。
 *
 * ★★★ 整数秒**不显示多余的小数**：
 *   「9.0 秒」比「9 秒」多一个没意义的字符 ——
 *   而用户要的是「大概多久」，不是精度。
 *   → 只有真的带小数（3.4 秒）才保留一位小数。
 *
 * ★ 同理，分数位是整数时也不显示「2.0 分」→「2 分」。
 */
export function formatSeconds(ms: number): string {
  const v = Number.isFinite(ms) ? ms : 0
  const s = v / 1000
  if (s >= 60) {
    const m = s / 60
    const text = m.toFixed(1)
    return `${text.endsWith('.0') ? text.slice(0, -2) : text} 分`
  }
  // ★ 保留一位小数，但整数就不带小数
  const rounded = Math.round(s * 10) / 10
  return Number.isInteger(rounded) ? `${rounded} 秒` : `${rounded.toFixed(1)} 秒`
}

/**
 * ★★★ 渲染一个场景的分组统计（纯字符串，不碰 DOM）
 *
 * @param g 分组统计
 * @returns 一行 HTML
 *
 * ★★★ 为什么「成功率」要显示：
 *   分组统计最大的价值就是**对比**：
 *   论文润色成功率 60% vs 简历改写 95% →
 *   → 前者的校验太严或预算配低了。
 */
export function renderScenarioRow(g: ScenarioUsage): string {
  // ★★★ 数字字段统一走「非有限数 → 0」——
  //   NaN / undefined 会渲染成「NaN 次」，用户以为程序坏了。
  const num = (v: number | undefined): number =>
    typeof v === 'number' && Number.isFinite(v) ? v : 0

  const label = scenarioLabel(g.scenarioId ?? '')
  const runs = num(g.runs)
  const rate = runs > 0 ? Math.round((num(g.successfulRuns) / runs) * 100) : 0

  // ★★★★★ 第四十九轮：token → 人话，撞预算 → 说清后果 ★★★★★
  //
  //   ★★★ 为什么：
  //     「token」是**计费单位**，不是**信息** ——
  //     普通用户看到「平均 2.5 万 token」不知道该做什么。
  //     → 改成「平均 2.5 万字」（**大概的规模**，能理解）。
  //
  //   ★★ 「撞预算」是**内部机制**（token 用超了）：
  //     用户需要知道的是「处理量太大被缩短了」（**后果**），
  //     而不是「预算被撞了」（**机制**）。
  const budgetFlag =
    num(g.budgetHits) > 0
      ? `<span class="usage-scn-warn">${plainBudgetHit(num(g.budgetHits))}</span>`
      : ''

  return (
    `<div class="usage-scn-row">` +
    `<span class="usage-scn-name">${label}</span>` +
    `<span class="usage-scn-stat">${runs} 次 · 成功 ${rate}%</span>` +
    `<span class="usage-scn-stat">平均 ${plainTokenUsage(num(g.avgTokensPerSuccess))}</span>` +
    `<span class="usage-scn-stat">平均 ${formatSeconds(num(g.avgLatencyMs))}</span>` +
    budgetFlag +
    `</div>`
  )
}

/**
 * ★★★ 渲染整个分组区块（纯字符串）
 *
 * @param groups 分组统计（Rust 侧已按运行次数降序排好）
 * @returns HTML 片段；没有分组时返回空串
 *
 * ★★★ 为什么按「token 消耗」排序而不是沿用 Rust 的顺序：
 *   用户看这个区块是为了回答「**哪个场景最费**」——
 *   → 直接按平均 token 降序，答案就在第一行。
 *   → Rust 侧的顺序是「运行次数降序」，那是给统计口径用的。
 *   ★ 两边顺序不同不是 bug —— 用途不同。
 */
export function renderScenarioBreakdown(groups: ScenarioUsage[] | undefined): string {
  // ★★★ 必须是数组，否则**什么都不显示** —— 绝不抛错。
  //
  // ★★★ 为什么这条很重要：
  //   这个函数是在渲染**整个用量面板**的模板字符串里被调用的。
  //   一旦这里抛异常，模板字符串整体求值失败 →
  //   → `box.innerHTML = ...` 根本没执行 →
  //   → **连本来正常的全局统计也一起没了**。
  //   → 用户看到的是「用量统计整个不见了」，而不是「分组那一块没显示」。
  //
  // ★★★ 什么时候会不是数组：
  //   - 旧版本缓存的汇总 JSON 里没有这个字段 → undefined（已挡）
  //   - Rust 侧字段改名后前端读不到 → undefined（已挡）
  //   - 契约被改坏（字段类型从数组变成对象）→ 也会被这道闸挡住
  //   → 展示层必须对**任何**形状都活着。
  if (!Array.isArray(groups) || groups.length === 0) return ''

  // ★ 按平均 token 降序；相同则按运行次数降序；再相同按 id 升序（保证稳定）
  const sorted = [...groups].sort((a, b) => {
    return (
      b.avgTokensPerSuccess - a.avgTokensPerSuccess ||
      b.runs - a.runs ||
      // ★★★ 第三十二轮修正：scenarioId 缺失时不能抛错 ★★★
      //   缺字段 → undefined → `.localeCompare` 抛 TypeError
      //   → 而这个函数是在渲染**整个用量面板**的模板字符串里被调用的
      //   → 一旦抛错，`box.innerHTML = ...` 根本没执行
      //   → 连本来正常的全局统计也一起消失。
      //   用空串兜底（与本模块其它降级保持同一口径）。
      String(a.scenarioId ?? '').localeCompare(String(b.scenarioId ?? ''))
    )
  })

  return (
    `<div class="usage-scn">` +
    `<div class="usage-scn-title">各场景分别花了多少</div>` +
    sorted.map(renderScenarioRow).join('') +
    `</div>`
  )
}
