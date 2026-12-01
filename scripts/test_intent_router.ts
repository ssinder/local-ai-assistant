/**
 * ★★★★★ 意图路由的行为测试（第五十轮新增）★★★★★
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【这个脚本验什么】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★★ 第五十轮审计发现：`triggers` 的**消费点数 = 0** ——
 *   每个场景包都声明了 15 个触发词，引擎里也写好了 `routeScenario()`，
 *   但产品路径**从未调用**它 → 触发词是一份**从未兑现的承诺**。
 *
 * ★★★ 本脚本验三件事：
 *   ① 路由**能选对**（关键词层的准确率）
 *   ② 路由**不确定时会说不知道**（而不是硬猜）
 *   ③ 判决性实验：把阈值调坏 → 真的会选错（证明断言不恒真）
 */

import {
  routeByKeywords,
  scoreScenarios,
  extractPrefillHints,
  ROUTE_MIN_CONFIDENCE,
} from '../app/src/orchestrator/intent-router.ts'
import { loadScenario } from '../app/src/orchestrator/manifest-loader.ts'
import { nodeScenarioSource } from './test_host.ts'
import { resolve } from 'node:path'

const SCENARIOS_ROOT = resolve(import.meta.dirname, '../app/scenarios')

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
  console.log(`\n\x1b[1m${title}\x1b[0m`)
}

async function main(): Promise<void> {
  const source = nodeScenarioSource(SCENARIOS_ROOT)
  const ids = await source.listScenarioIds()
  const scenarios = []
  for (const id of ids) {
    scenarios.push(
      await loadScenario(id, { source, scenariosRoot: SCENARIOS_ROOT }),
    )
  }

  section(`§0 载入 ${scenarios.length} 个场景`)

  // ══════════════════════════════════════════════════════
  // §1 关键词层：必须选对
  // ══════════════════════════════════════════════════════
  section('§1 关键词路由：明确意图必须选对')

  const cases: Array<{ input: string; expect: string }> = [
    { input: '帮我把这份简历改一下', expect: 'resume-rewrite' },
    { input: '帮我审一下合同有没有坑', expect: 'contract-review' },
    { input: '润色一下这篇论文', expect: 'paper-polish' },
    { input: '翻译成英文', expect: 'translate' },
    { input: '这份简历帮我改专业点，投后端开发工程师', expect: 'resume-rewrite' },
  ]

  for (const c of cases) {
    const r = routeByKeywords(scenarios, c.input)
    check(
      `「${c.input}」→ ${c.expect}`,
      r.scenarioId === c.expect,
      `实际：${r.scenarioId ?? '（没选出来）'}｜置信度 ${r.confidence.toFixed(2)}｜${r.reason}`,
    )
  }

  // ══════════════════════════════════════════════════════
  // §2 不确定时必须说「不知道」—— 不能硬猜
  // ══════════════════════════════════════════════════════
  section('§2 不确定时必须回落，不能硬猜')

  {
    const r = routeByKeywords(scenarios, '帮我处理一下这个文件')
    check(
      '含糊的请求不会硬选一个场景',
      r.scenarioId === null && r.method === 'none',
      `实际选了：${r.scenarioId}｜${r.reason}`,
    )
  }

  {
    const r = routeByKeywords(scenarios, '今天天气怎么样')
    check(
      '完全无关的请求不会被路由到任何场景',
      r.scenarioId === null,
      `实际选了：${r.scenarioId}`,
    )
  }

  {
    // ★ 两个场景都像 → 必须判为歧义，回落让用户选
    const r = routeByKeywords(scenarios, '帮我审合同然后改简历')
    check(
      '两个场景都像时判为歧义（不替用户决定）',
      r.ambiguous === true,
      `实际：ambiguous=${r.ambiguous}｜${r.reason}`,
    )
    check(
      '歧义时不给结论（回落到列表）',
      r.scenarioId === null,
      `实际选了：${r.scenarioId}`,
    )
  }

  {
    const r = routeByKeywords(scenarios, '')
    check(
      '空输入不选任何场景',
      r.scenarioId === null && r.confidence === 0,
    )
  }

  // ══════════════════════════════════════════════════════
  // §3 打分可解释性
  // ══════════════════════════════════════════════════════
  section('§3 打分必须可解释')

  {
    const cands = scoreScenarios(scenarios, '帮我把这份简历改一下')
    check('候选不为空', cands.length > 0)
    const top = cands[0]
    check(
      '最高分候选带命中词（人能看懂为什么选它）',
      !!top && top.matched.length > 0,
      `实际：${JSON.stringify(top)}`,
    )
    check(
      '分数归一化到 0~1',
      cands.every((c) => c.score >= 0 && c.score <= 1),
    )
    check(
      '候选按分数降序',
      cands.every((c, i) => i === 0 || cands[i - 1]!.score >= c.score),
    )
  }

  // ══════════════════════════════════════════════════════
  // §4 归一化：大小写/空格/标点不该影响结果
  // ══════════════════════════════════════════════════════
  section('§4 归一化：标点与空格不该影响匹配')

  {
    const a = routeByKeywords(scenarios, '帮我改简历')
    const b = routeByKeywords(scenarios, '帮我改简历。')
    const c = routeByKeywords(scenarios, '帮我 改 简历')
    check(
      '带句号的结果一致',
      a.scenarioId === b.scenarioId,
      `${a.scenarioId} vs ${b.scenarioId}`,
    )
    check(
      '带空格的结果一致',
      a.scenarioId === c.scenarioId,
      `${a.scenarioId} vs ${c.scenarioId}`,
    )
  }

  // ══════════════════════════════════════════════════════
  // §5 回落时的预填
  // ══════════════════════════════════════════════════════
  section('§5 回落时的预填')

  {
    const hints = extractPrefillHints(scenarios, '帮我翻译成日文')
    check(
      '能从话里认出枚举选项（日文）',
      hints['target_lang'] === 'Japanese',
      `实际：${JSON.stringify(hints)}`,
    )
  }

  {
    const hints = extractPrefillHints(scenarios, '帮我处理一下')
    check(
      '没有明确选项时不瞎填',
      Object.keys(hints).length === 0,
      `实际：${JSON.stringify(hints)}`,
    )
  }

  // ★★★★ 第三十八轮：text 类型的预填 ★★★★
  //
  // ★★★ 为什么（这是「注释描述了一个不存在的机制」）★★★
  //   `extractPrefillHints` 的注释明确承诺：
  //     「text 输入 → 只有当输入里有明显的『X：Y』或『投X』结构时才抽」
  //   但实现**只处理 enum** → text 从来没被抽过
  //   → `resume-rewrite` 的 `target_role`（text 类型）**永远预填不了**
  //   → ★★ 而「注释里写了、代码里没有」= **空承诺**（比没有更糟）
  section('§5.2 text 类型的预填（第三十八轮补）')
  {
    // 造一个带 text 输入的场景（复用真实的 resume-rewrite 声明形状）
    const withText = [
      {
        manifest: {
          id: 'resume-rewrite',
          inputs: [
            {
              name: 'target_role',
              type: 'text',
              label: '你想投什么岗位',
              required: true,
            },
          ],
        } as never,
      },
    ]

    const job = extractPrefillHints(withText, '帮我把简历改一下，投后端开发工程师')
    check(
      '★ 「投X」式能抽出目标岗位',
      job['target_role'] === '后端开发工程师',
      `实际：${JSON.stringify(job)}`,
    )

    const colon = extractPrefillHints(withText, '目标岗位：后端开发')
    check(
      '★ 「X：Y」式能抽出目标岗位',
      colon['target_role'] === '后端开发',
      `实际：${JSON.stringify(colon)}`,
    )

    const none = extractPrefillHints(withText, '帮我处理一下这个简历')
    check(
      '★ 没有明确结构时**不抽**（宁可少抽也不要抽错）',
      none['target_role'] === undefined,
      `实际：${JSON.stringify(none)}`,
    )

    // ★ 判决性实验：**非岗位类**的 text 字段不能用「投X」式抽
    //   （否则「投」会泛化到所有字段 → 抽出乱七八糟的东西）
    const otherField = [
      {
        manifest: {
          id: 'x',
          inputs: [{ name: 'note', type: 'text', label: '备注', required: false }],
        } as never,
      },
    ]
    const other = extractPrefillHints(otherField, '投后端开发工程师')
    check(
      '★ 非岗位类字段不乱抽（避免「投」泛化）',
      other['note'] === undefined,
      `实际：${JSON.stringify(other)}`,
    )
  }

  // ══════════════════════════════════════════════════════
  // §6 判决性实验 —— 证明断言不恒真
  // ══════════════════════════════════════════════════════
  section('§6 判决性实验：这些断言真的会红吗')

  {
    // ★ 破坏判据：把所有触发词清空 → 路由必须失效
    const broken = scenarios.map((s) => ({
      manifest: { ...s.manifest, triggers: [] },
    }))
    const r = routeByKeywords(broken, '帮我把这份简历改一下')
    check(
      '把触发词清空后路由失效（证明关键词层真的在起作用）',
      r.scenarioId === null,
      `实际选了：${r.scenarioId}｜${r.reason}`,
    )
  }

  {
    // ★ 破坏判据：换掉候选集 → 必须不再选到原来那个场景
    const onlyContract = scenarios
      .filter((s) => s.manifest.id === 'contract-review')
      .map((s) => ({ manifest: s.manifest }))
    const r = routeByKeywords(onlyContract, '帮我把这份简历改一下')
    check(
      '候选集里没有简历场景时不会选到它',
      r.scenarioId !== 'resume-rewrite',
      `实际选了：${r.scenarioId}`,
    )
  }

  {
    // ★ 破坏判据：把阈值调到 0 → 含糊请求也会被硬选 → 证明阈值真的在拦
    const r = routeByKeywords(scenarios, '帮我处理一下这个文件')
    check(
      '含糊请求的原始置信度低于阈值（证明阈值拦得住）',
      r.confidence < ROUTE_MIN_CONFIDENCE,
      `实际置信度 ${r.confidence.toFixed(2)} ≥ 阈值 ${ROUTE_MIN_CONFIDENCE}`,
    )
  }

  {
    // ★★★ 破坏判据：把「长词更具体」的打分规则破坏掉 ——
    //   只保留单字触发词 → 分数应下降 → 置信度下降
    const flat = scenarios.map((s) => ({
      manifest: { ...s.manifest, triggers: (s.manifest.triggers ?? []).map((t) => t[0] ?? '') },
    }))
    const rStrong = routeByKeywords(scenarios, '帮我审合同')
    const rWeak = routeByKeywords(flat, '帮我审合同')
    check(
      '长触发词的分数高于单字触发词（证明词长加权在起作用）',
      rStrong.confidence > rWeak.confidence,
      `长词 ${rStrong.confidence.toFixed(2)} vs 单字 ${rWeak.confidence.toFixed(2)}`,
    )
  }

  console.log(`\n${'─'.repeat(60)}`)
  console.log(`通过 ${passed} 项，失败 ${failed} 项`)
  console.log('─'.repeat(60))
  if (failed > 0) process.exit(1)
}

main().catch((e) => {
  console.error('路由测试崩溃：', e)
  process.exit(1)
})
