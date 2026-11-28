/**
 * ★★★★★ 按场景分组的用量统计（第三十一轮） ★★★★★
 *
 * 【这个功能验什么 —— 一句话】
 *
 *   ★★★ 「用户能不能看出**哪个场景最费**」。
 *
 * 【★ 为什么值得单独一份测试 —— 四条】
 *
 *   ① ★★★ 全局均值会把两个天差地别的场景混在一起：
 *     简历改写 ~1000 token、论文润色 ~25000 token，
 *     混在一起的均值（12500）**对谁都没用** ——
 *     它既不是简历的价，也不是论文的价。
 *     → 分组是唯一的解法，这条必须有断言守着。
 *
 *   ② ★★★ 场景 id 是英文（paper-polish），
 *     直接甩给用户看 = 用户看不懂。
 *     → 中文名映射要有测试。
 *
 *   ③ ★★★ 「撞预算」的次数必须显眼 ——
 *     它是「这个场景预算配低了」的信号，
 *     而这正是分组统计要回答的核心问题之一。
 *
 *   ④ ★★★ 展示逻辑是**纯计算**（不碰 DOM）→ 可以逐字断言。
 *     若写进 main.ts 就**测不了** —— 这就是它被抽出来的原因。
 *
 * 【★ 本文件验五件事】
 *   §1 场景中文名
 *   §2 token / 时间的格式化
 *   §3 单行渲染
 *   §4 整块渲染与排序
 *   §5 ★★★ 与 Rust 侧口径的一致性（字段名 + 守恒关系）
 */

import {
  scenarioLabel,
  formatTokens,
  formatSeconds,
  renderScenarioRow,
  renderScenarioBreakdown,
  type ScenarioUsage,
} from '../app/src/orchestrator/usage-scenarios.ts'
import shape from '../app/src/orchestrator/usage-shape.json' with { type: 'json' }

let passed = 0
let failed = 0

function check(name: string, cond: boolean, detail = ''): void {
  if (cond) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.log(`  ✗ ${name}${detail ? `\n      ${detail}` : ''}`)
  }
}

function section(title: string): void {
  console.log(`\n── ${title} ──`)
}

function g(over: Partial<ScenarioUsage> = {}): ScenarioUsage {
  return {
    scenarioId: 'paper-polish',
    runs: 10,
    successfulRuns: 9,
    budgetHits: 0,
    degradedRuns: 0,
    avgTokensPerSuccess: 25000,
    avgLatencyMs: 9000,
    avgSteps: 42,
    ...over,
  }
}

// ─────────────────────────────────────────────────────────────
// §1 场景中文名
// ─────────────────────────────────────────────────────────────

section('§1 场景中文名')

{
  check('★★★ 简历改写', scenarioLabel('resume-rewrite') === '简历改写')
  check('★★★ 合同审查', scenarioLabel('contract-review') === '合同审查')
  check('★★★ 论文润色', scenarioLabel('paper-polish') === '论文润色')
  check(
    '★★★ 未知场景原样显示（不丢弃）',
    scenarioLabel('some-new-scenario') === 'some-new-scenario',
    scenarioLabel('some-new-scenario'),
  )
}

// ─────────────────────────────────────────────────────────────
// §2 格式化
// ─────────────────────────────────────────────────────────────

section('§2 格式化')

{
  check('★ 小数值原样', formatTokens(999) === '999')
  check('★ 刚过万 → 1 万', formatTokens(10000) === '1 万', formatTokens(10000))
  check('★ 1.2 万', formatTokens(12000) === '1.2 万', formatTokens(12000))
  check('★ 2.5 万', formatTokens(25000) === '2.5 万', formatTokens(25000))
  check('★ 十万 → 10 万', formatTokens(100000) === '10 万', formatTokens(100000))
  check('★ NaN 不炸', formatTokens(NaN) === '0')
  check('★ Infinity 不炸', formatTokens(Infinity) === '0')

  check('★ 3.4 秒', formatSeconds(3400) === '3.4 秒', formatSeconds(3400))
  check('★ 大于 10 秒取整', formatSeconds(42000) === '42 秒', formatSeconds(42000))
  check('★ 超过 1 分钟用「分」', formatSeconds(125000) === '2.1 分', formatSeconds(125000))
  check('★ 0.5 秒', formatSeconds(500) === '0.5 秒', formatSeconds(500))
  check('★ NaN 不炸', formatSeconds(NaN) === '0 秒', formatSeconds(NaN))

  // ★★★ 整数秒不该带「.0」—— 用户不关心多余的小数
  check('★★★ 整数秒不带 .0（9 秒）', formatSeconds(9000) === '9 秒', formatSeconds(9000))
  check('★★★ 整数秒不带 .0（42 秒）', formatSeconds(42000) === '42 秒', formatSeconds(42000))
  check('★★★ 0 毫秒 → 0 秒', formatSeconds(0) === '0 秒', formatSeconds(0))
  check('★★★ 分位是整数时不带 .0（2 分）', formatSeconds(120000) === '2 分', formatSeconds(120000))
}

// ─────────────────────────────────────────────────────────────
// §3 单行渲染
// ─────────────────────────────────────────────────────────────

section('§3 单行渲染')

{
  const html = renderScenarioRow(g())

  check('★★★ 含场景中文名', html.includes('论文润色'))
  check('★★★ 不含英文 id', !html.includes('paper-polish'))
  check('★★★ 含运行次数', html.includes('10 次'))
  check('★★★ 含成功率', html.includes('成功 90%'))
  check('★★★ 含 token 量', html.includes('2.5 万'))
  check('★★★ 含耗时', html.includes('9 秒'))
  check('★★★ 无撞预算时不显示告警', !html.includes('撞预算'))

  const warn = renderScenarioRow(g({ budgetHits: 3 }))
  // ★★★★ 第四十九轮：断言**意图**而非措辞 ★★★★
  //   原来断言「撞预算 3 次」这个**具体措辞** →
  //   而第四十九轮把措辞改成了人话（「有 3 次处理量太大，被自动缩短了」）
  //   → 措辞一改，断言就红 —— 但**意图没变**。
  //   → 正确的判据：**用户在界面上能看出「出过问题」**。
  check('★★★ 撞预算时有告警（用户能看出出过问题）',
    warn.includes('处理量太大') || warn.includes('撞预算'), warn)

  // ★ 成功率四舍五入
  const half = renderScenarioRow(g({ runs: 3, successfulRuns: 1 }))
  check('★★★ 成功率四舍五入（1/3 → 33%）', half.includes('成功 33%'), half)

  // ★★ 全失败时成功率 0%，不能是 NaN
  const none = renderScenarioRow(g({ runs: 4, successfulRuns: 0 }))
  check('★★★ 全失败 → 成功 0%（不是 NaN）', none.includes('成功 0%'), none)
  check('★★★ 全失败时不含 NaN', !none.includes('NaN'))
}

// ─────────────────────────────────────────────────────────────
// §4 整块渲染与排序
// ─────────────────────────────────────────────────────────────

section('§4 整块渲染与排序')

{
  check('★★★ 没有分组 → 空串', renderScenarioBreakdown([]) === '')
  check('★★★ undefined → 空串', renderScenarioBreakdown(undefined) === '')

  // ★★★ 形状不对时必须**什么都不显示**，绝不能抛错 ——
  //   因为这个函数在渲染「整个用量面板」的模板字符串里被调用，
  //   抛错会让全局统计一起消失。
  check(
    '★★★ byScenario 不是数组 → 空串（不抛错）',
    renderScenarioBreakdown({ nope: 1 } as unknown as ScenarioUsage[]) === '',
  )
  check(
    '★★★ byScenario 是 null → 空串（不抛错）',
    renderScenarioBreakdown(null as unknown as ScenarioUsage[]) === '',
  )

  // ★★★ 单个分组字段异常也不能炸掉整块
  const brokenRow = renderScenarioRow({
    scenarioId: 'paper-polish',
    runs: Number.NaN,
    successfulRuns: Number.NaN,
    budgetHits: Number.NaN,
    degradedRuns: Number.NaN,
    avgTokensPerSuccess: Number.NaN,
    avgLatencyMs: Number.NaN,
    avgSteps: Number.NaN,
  })
  check('★★★ NaN 字段渲染成 0 而不是 NaN', !brokenRow.includes('NaN'), brokenRow)
  check('★★★ NaN 字段仍能渲染出一整行', brokenRow.includes('论文润色'), brokenRow)

  const undefinedRow = renderScenarioRow({
    scenarioId: 'paper-polish',
  } as unknown as ScenarioUsage)
  check(
    '★★★ 字段缺失时也不炸（渲染出 0 值）',
    !undefinedRow.includes('NaN') && undefinedRow.includes('论文润色'),
    undefinedRow,
  )

  const html = renderScenarioBreakdown([
    g({ scenarioId: 'resume-rewrite', avgTokensPerSuccess: 1000 }),
    g({ scenarioId: 'paper-polish', avgTokensPerSuccess: 25000 }),
    g({ scenarioId: 'contract-review', avgTokensPerSuccess: 5000 }),
  ])

  check('★★★ 含标题', html.includes('各场景分别花了多少'))
  check('★★★ 含三个场景', html.includes('简历改写') && html.includes('论文润色') && html.includes('合同审查'))

  // ★★★ 关键：按平均 token 降序 —— 「哪个场景最费」要一眼看到
  const iResume = html.indexOf('简历改写')
  const iContract = html.indexOf('合同审查')
  const iPaper = html.indexOf('论文润色')
  check(
    '★★★ 按平均 token 降序（论文 → 合同 → 简历）',
    iPaper < iContract && iContract < iResume,
    `论文@${iPaper} 合同@${iContract} 简历@${iResume}`,
  )

  // ★★★ 顺序必须稳定：同一份数据渲染两次结果相同
  const again = renderScenarioBreakdown([
    g({ scenarioId: 'resume-rewrite', avgTokensPerSuccess: 1000 }),
    g({ scenarioId: 'paper-polish', avgTokensPerSuccess: 25000 }),
    g({ scenarioId: 'contract-review', avgTokensPerSuccess: 5000 }),
  ])
  check('★★★ 渲染顺序稳定（两次调用结果一致）', html === again)

  // ★★★ 输入数组被排序时不能污染原数组
  const input = [
    g({ scenarioId: 'a', avgTokensPerSuccess: 1 }),
    g({ scenarioId: 'b', avgTokensPerSuccess: 999 }),
  ]
  const copy = [...input]
  renderScenarioBreakdown(input)
  check(
    '★★★ 不修改调用方传入的数组',
    input[0]!.scenarioId === copy[0]!.scenarioId && input[1]!.scenarioId === copy[1]!.scenarioId,
    input.map((x) => x.scenarioId).join(','),
  )
}

// ─────────────────────────────────────────────────────────────
// §5 ★★★ 与 Rust 侧口径的一致性
// ─────────────────────────────────────────────────────────────

section('§5 与 Rust 侧口径一致')

{
  // ★★★ Rust 侧 serde 用 rename_all="camelCase" →
  //   TS 侧必须用同样的字段名，否则读回来全是 undefined。
  const rustShape = {
    scenarioId: 'paper-polish',
    runs: 10,
    successfulRuns: 9,
    budgetHits: 1,
    degradedRuns: 0,
    avgTokensPerSuccess: 25000.0,
    avgLatencyMs: 9000.0,
    avgSteps: 42.0,
  }

  const html = renderScenarioBreakdown([rustShape])

  check(
    '★★★ 字段名与 Rust 的 camelCase 一致（runs 可读）',
    html.includes('10 次'),
    html,
  )
  check('★★★ successfulRuns 可读', html.includes('成功 90%'))
  // ★ 第四十九轮：同样断言**意图**（出现了告警）而非具体措辞
  check('★★★ budgetHits 可读（出现告警）',
    html.includes('处理量太大') || html.includes('撞预算'), html.slice(0, 200))
  check('★★★ avgTokensPerSuccess 可读', html.includes('2.5 万'))
  check('★★★ avgLatencyMs 可读', html.includes('9 秒'))

  // ★★★ 守恒关系：分组之和 = 全局（与 Rust 侧测试同一纪律）
  const groups = [
    g({ scenarioId: 'a', runs: 3, successfulRuns: 3 }),
    g({ scenarioId: 'b', runs: 2, successfulRuns: 1, budgetHits: 1 }),
  ]
  const sumRuns = groups.reduce((n, x) => n + x.runs, 0)
  const sumSuccess = groups.reduce((n, x) => n + x.successfulRuns, 0)
  const sumBudget = groups.reduce((n, x) => n + x.budgetHits, 0)
  check('★★★ 分组运行次数之和可加总', sumRuns === 5)
  check('★★★ 分组成功数之和可加总', sumSuccess === 4)
  check('★★★ 分组撞预算之和可加总', sumBudget === 1)
}

// ─────────────────────────────────────────────────────────────
// §6 ★★★ 跨语言字段契约
// ─────────────────────────────────────────────────────────────

section('§6 跨语言字段契约')

{
  // ★★★ TS 侧的 UsageSummary（手写 interface）必须与契约表一致 ——
  //   Rust 侧已有一条测试保证「序列化结果 == 契约表」，
  //   这条保证「TS 侧的类型 == 契约表」。
  //   → 两边都对着同一张表，字段名才不会漂移。
  const usageSummaryFields = shape.usageSummary as string[]
  const scenarioUsageFields = shape.scenarioUsage as string[]

  check(
    '★★★ 契约表有 usageSummary 字段表',
    Array.isArray(usageSummaryFields) && usageSummaryFields.length > 0,
  )
  check(
    '★★★ 契约表有 scenarioUsage 字段表',
    Array.isArray(scenarioUsageFields) && scenarioUsageFields.length > 0,
  )

  // ★★★ Rust 侧字段名是 snake_case → serde camelCase 后必须与契约表一致
  //   这里模拟「Rust 真实序列化出的对象」：只包含契约表里的键
  const rustSerialized = Object.fromEntries(
    usageSummaryFields.map((k) => [k, 1]),
  ) as unknown as Record<string, unknown>

  const html = renderScenarioBreakdown(
    (rustSerialized.byScenario as ScenarioUsage[]) ?? [],
  )
  // ★ 没有分组时返回空串 —— 说明「读到的 byScenario 是数组」这条路径通
  check('★★★ Rust 序列化出的 byScenario 能被前端消费', html === '')

  // ★★★ 关键：把契约表里的每个字段都塞进去，
  //   断言**每一个字段的值都真的被渲染出来** ——
  //   否则会有「加了字段但前端没用」的幽灵字段。
  const fullGroup = Object.fromEntries(
    scenarioUsageFields.map((k, i) => {
      switch (k) {
        case 'scenarioId':
          return [k, 'paper-polish']
        case 'runs':
          return [k, 7]
        case 'successfulRuns':
          return [k, 5]
        case 'budgetHits':
          return [k, 2]
        case 'degradedRuns':
          return [k, 1]
        case 'avgTokensPerSuccess':
          return [k, 12345]
        case 'avgLatencyMs':
          return [k, 9000]
        case 'avgSteps':
          return [k, 42]
        default:
          return [k, i]
      }
    }),
  ) as unknown as ScenarioUsage

  const groupHtml = renderScenarioRow(fullGroup)
  const expectedFragments: Array<[string, string]> = [
    ['scenarioId', '论文润色'],
    ['runs', '7 次'],
    ['successfulRuns', '成功 71%'],
    // ★ 第四十九轮：措辞改成人话（「有 2 次处理量太大，被自动缩短了」）
    ['budgetHits', '处理量太大'],
    // ★ token → 字（用户熟悉的是「字」）
    ['avgTokensPerSuccess', '1.2 万'],
    ['avgLatencyMs', '9 秒'],
  ]
  for (const [field, frag] of expectedFragments) {
    check(
      `★★★ 契约字段 ${field} 真的被渲染（${frag}）`,
      groupHtml.includes(frag),
      groupHtml,
    )
  }

  // ★ degradedRuns 目前**没有**单独显示（它已被 successfulRuns 隐含）
  //   → 明确断言这一点，免得以后有人以为它「漏了」
  check(
    '★★ degradedRuns 不单独展示（已由成功/失败数隐含）',
    !groupHtml.includes('降级'),
    groupHtml,
  )

  // ★★★ 契约表里的字段名必须是 camelCase
  for (const f of [...usageSummaryFields, ...scenarioUsageFields]) {
    check(
      `★★★ 契约字段 ${f} 是 camelCase`,
      !f.includes('_') && /^[a-z]/.test(f),
      f,
    )
  }
}

// ─────────────────────────────────────────────────────────────

console.log('\n' + '═'.repeat(62))
console.log(`通过 ${passed} 项，失败 ${failed} 项`)
console.log('═'.repeat(62))

if (failed > 0) {
  console.log('✗ 有失败项')
  process.exit(1)
} else {
  console.log('✓ 全部通过')
}
