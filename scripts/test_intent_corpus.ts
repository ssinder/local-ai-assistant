/**
 * ★★★★★ 意图路由的**语料回归测试**（第五十轮）★★★★★
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【为什么要有这个】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★★ 实测（第五十轮）的结论：
 *   确定性关键词 100% 选对 + **0 误选**
 *   本地模型识别 100% 选对 + **1 误选**（「帮我改一下」→ 简历）
 *   → 结论：**确定性层必须留在第一位**，模型只能做兜底。
 *
 * ★★★ 但「100% 选对率」是**当前语料**上的结果 ——
 *   场景作者改了触发词、或加了新场景，
 *   这个数字会悄悄掉下去，而**没有任何测试会变红**。
 *   → 把它固化成**回归测试**：语料 + 期望结果，
 *     触发词退化 → 立刻红。
 *
 * ★★ 语料的形态（刻意包含口语、模糊、错别字）：
 *   这不是「测试用例」，是**真实分布的样本**。
 *   → 只测标准说法 = 测不出真实用户怎么说话。
 */

import { loadScenario } from '../app/src/orchestrator/manifest-loader.ts'
import { routeByKeywords } from '../app/src/orchestrator/intent-router.ts'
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

interface Case {
  say: string
  /** 期望场景；null = 期望「不选」 */
  want: string | null
}

const CASES: Case[] = [
  // ── 明确意图 ──
  { say: '帮我改一下简历', want: 'resume-rewrite' },
  { say: '这个简历想投后端开发，帮我改改', want: 'resume-rewrite' },
  { say: '改简历', want: 'resume-rewrite' },
  { say: '帮我审一下合同有没有坑', want: 'contract-review' },
  { say: '合同里有没有对我不利的条款', want: 'contract-review' },
  { say: '审合同', want: 'contract-review' },
  { say: '润色一下这篇论文', want: 'paper-polish' },
  { say: '论文帮我看看语言表达', want: 'paper-polish' },
  { say: '翻译成英文', want: 'translate' },
  { say: '这段话翻译一下', want: 'translate' },
  { say: '看看这段代码在干嘛', want: 'code-explain' },
  { say: '解释一下这个函数', want: 'code-explain' },

  // ── 模糊表达（必须不硬选）──
  { say: '帮我处理一下这个文件', want: null },
  { say: '看看这个', want: null },
  { say: '这个能弄吗', want: null },
  { say: '帮我改一下', want: null },

  // ── ★★ 歧义句式：命中了但**语境不符**（第五十轮实测踩到的误选）★★
  //
  //   ★ 症状：「解释一下闭包」被路由到**代码解释**，置信度**满格 1.00**。
  //   ★ 根因：「解释一下」是高度歧义的句式；
  //     命中后独占性 = 1（无竞争场景）→ 没有任何回落机会。
  //   ★ 修法：场景用 `triggerContext` 声明「语境词」——
  //     命中触发词还必须同时出现语境词才算命中。
  { say: '解释一下闭包', want: null },
  { say: '解释一下什么是多态', want: null },
  { say: '讲讲这个闭包', want: null },
  // ★ 对照：带代码语境时**必须**命中（防过度拦截）
  { say: '解释一下这个函数', want: 'code-explain' },
  { say: '讲讲这个函数', want: 'code-explain' },

  // ── 无关表达 ──
  { say: '今天天气怎么样', want: null },
  { say: '帮我写一首诗', want: null },
  { say: '2+2等于几', want: null },
]

async function main(): Promise<void> {
  const source = nodeScenarioSource(SCENARIOS_ROOT)
  const ids = ['code-explain', 'contract-review', 'paper-polish', 'resume-rewrite', 'translate']
  const scenarios = []
  for (const id of ids) {
    scenarios.push(await loadScenario(id, { source, scenariosRoot: SCENARIOS_ROOT }))
  }
  const list = scenarios.map((s) => ({ manifest: s.manifest }))

  section('§1 明确意图必须选对')
  let correct = 0
  let shouldPick = 0
  for (const c of CASES) {
    if (c.want === null) continue
    shouldPick++
    const r = routeByKeywords(list, c.say)
    if (r.scenarioId === c.want) {
      correct++
      console.log(`  ✓ ${c.say} → ${r.scenarioId}`)
    } else {
      console.log(`  ✗ ${c.say} → ${r.scenarioId ?? '（不选）'}（期望 ${c.want}）`)
      console.log(`      ${r.reason}`)
    }
  }

  section('§2 模糊与无关表达必须「不选」')
  let abstainOk = 0
  let abstainTotal = 0
  let wrongPick = 0
  for (const c of CASES) {
    if (c.want !== null) continue
    abstainTotal++
    const r = routeByKeywords(list, c.say)
    if (r.scenarioId === null) {
      abstainOk++
      console.log(`  ✓ ${c.say} → 正确不选`)
    } else {
      wrongPick++
      console.log(`  ✗ ${c.say} → 误选 ${r.scenarioId}（应不选）`)
    }
  }

  section('§3 汇总结论')
  check(
    `明确意图选对率 = 100%（${correct}/${shouldPick}）`,
    correct === shouldPick,
    `漏了 ${shouldPick - correct} 个 —— 触发词退化`,
  )
  check(
    `零误选（模糊/无关一个都不选）`,
    wrongPick === 0,
    `误选 ${wrongPick} 个 —— 误选比不选危险得多（用户进了错场景就放弃了）`,
  )
  check(
    `模糊与无关表达全部正确不选（${abstainOk}/${abstainTotal}）`,
    abstainOk === abstainTotal,
  )

  section('§4 判决性实验：断言不恒真')
  {
    // ★ 破坏判据：清空所有触发词 → 必须大面积失效
    const broken = scenarios.map((s) => ({
      manifest: { ...s.manifest, triggers: [] },
    }))
    const r = routeByKeywords(broken, '帮我改一下简历')
    check(
      '清空触发词后路由失效（证明语料测试真的在测触发词）',
      r.scenarioId === null,
      `实际选了 ${r.scenarioId}`,
    )
  }
  {
    // ★ 破坏判据：把「简历」触发词删掉 → 「改简历」必须漏
    const noResume = scenarios.map((s) =>
      s.manifest.id === 'resume-rewrite'
        ? { manifest: { ...s.manifest, triggers: ['不存在的词'] } }
        : { manifest: s.manifest },
    )
    const r = routeByKeywords(noResume, '帮我改一下简历')
    check(
      '删掉简历场景的触发词后该语料漏选（证明语料能抓到退化）',
      r.scenarioId !== 'resume-rewrite',
      `实际选了 ${r.scenarioId}`,
    )
  }
  {
    // ★★★★ 破坏判据：**去掉语境约束** → 歧义句式又被误选 ★★★★
    //
    //   ★ 这是「语境约束真的在起作用」的判决性实验：
    //     不加这条，断言可能恒真（因为语料里恰好没有「解释一下闭包」）。
    const noContext = scenarios.map((s) => ({
      manifest: { ...s.manifest, triggerContext: undefined },
    }))
    const withCtx = routeByKeywords(
      scenarios.map((s) => ({ manifest: s.manifest })),
      '解释一下闭包',
    )
    const withoutCtx = routeByKeywords(noContext, '解释一下闭包')
    check(
      '去掉语境约束后「解释一下闭包」被误选（证明约束在起作用）',
      withCtx.scenarioId === null && withoutCtx.scenarioId === 'code-explain',
      `有约束 → ${withCtx.scenarioId ?? '（不选）'}｜无约束 → ${withoutCtx.scenarioId ?? '（不选）'}`,
    )
  }
  {
    // ★ 破坏判据：语境词**全部删掉** → 该触发词彻底失效
    //
    //   ★★ 注意判据的精确性：
    //     「解释一下这个函数」里**还含**另一个触发词「解释这个函数」——
    //     所以场景仍会命中 code-explain，这是**正确行为**
    //     （语境约束只作用于它约束的那个触发词）。
    //   → 要精确断言的是「**那个触发词**不再计入 matched」。
    const badCtx = scenarios.map((s) =>
      s.manifest.id === 'code-explain'
        ? {
            manifest: {
              ...s.manifest,
              triggerContext: { 解释一下: ['不可能出现的词xyz'] },
            },
          }
        : { manifest: s.manifest },
    )
    const r = routeByKeywords(badCtx, '解释一下这个函数')
    const stillMatched = r.candidates.find((c) => c.scenarioId === 'code-explain')
    check(
      '语境词全是死词时「解释一下」不再计入命中（证明约束真在过滤）',
      !(stillMatched?.matched ?? []).includes('解释一下'),
      `实际 matched：${(stillMatched?.matched ?? []).join('、')}`,
    )
    check(
      '但其他触发词仍能命中（证明约束是精确的，不是一刀切）',
      r.scenarioId === 'code-explain',
      `实际选了 ${r.scenarioId ?? '（不选）'}`,
    )
  }

  console.log(`\n${'─'.repeat(60)}`)
  console.log(`通过 ${passed} 项，失败 ${failed} 项`)
  console.log('─'.repeat(60))
  if (failed > 0) process.exit(1)
}

main().catch((e) => {
  console.error('语料回归测试崩溃：', e)
  process.exit(1)
})
