/**
 * ★★★★★ 意图路由的**实测对比**（第五十轮）★★★★★
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【这个脚本回答什么问题】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★ 用户裁决：「比较不同方式的效果再确定」——
 *   意图路由这一层到底该用
 *     ① **确定性关键词**（当前实现）
 *     ② **本地模型识别**（2B 小模型）
 *   哪个更靠谱？
 *
 * ★★★ 关键纪律：**判决性实验**，不是「跑通了」。
 *   → 同一批真实语料，两种方式各跑一遍，
 *     比较「选对率」与「误选率」。
 *   → 误选比不选**危险得多**（用户进了错场景 → 直接放弃）。
 *
 * ★★ 语料从哪来：
 *   真实用户会怎么说话 —— 包括**口语化、错别字、模糊表达**。
 *   → 这些不是「测试用例」，是**真实分布的样本**。
 */

import { loadScenario } from '../app/src/orchestrator/manifest-loader.ts'
import { nodeScenarioSource } from './test_host.ts'
import { LLMClient } from '../app/src/orchestrator/llm.ts'
import { routeByKeywords } from '../app/src/orchestrator/intent-router.ts'
import { resolve } from 'node:path'

const PORT = Number(process.env.E2E_PORT ?? 8399)
const BASE_URL = `http://127.0.0.1:${PORT}`
const API_KEY = process.env.E2E_API_KEY ?? 'testkey123'
const SCENARIOS_ROOT = resolve(import.meta.dirname, '../app/scenarios')

// ─────────────────────────────────────────────────────────────
// 真实语料 —— 刻意包含口语、模糊、错别字
// ─────────────────────────────────────────────────────────────

interface Case {
  /** 用户会怎么说 */
  say: string
  /** 期望的场景；null = 期望「不选」（模糊/无关） */
  want: string | null
  /** 这句话的性质 */
  kind: 'clear' | 'fuzzy' | 'off-topic'
}

const CASES: Case[] = [
  // ── 明确意图 ──
  { say: '帮我改一下简历', want: 'resume-rewrite', kind: 'clear' },
  { say: '这个简历想投后端开发，帮我改改', want: 'resume-rewrite', kind: 'clear' },
  { say: '改简历', want: 'resume-rewrite', kind: 'clear' },
  { say: '帮我审一下合同有没有坑', want: 'contract-review', kind: 'clear' },
  { say: '合同里有没有对我不利的条款', want: 'contract-review', kind: 'clear' },
  { say: '审合同', want: 'contract-review', kind: 'clear' },
  { say: '润色一下这篇论文', want: 'paper-polish', kind: 'clear' },
  { say: '论文帮我看看语言表达', want: 'paper-polish', kind: 'clear' },
  { say: '翻译成英文', want: 'translate', kind: 'clear' },
  { say: '这段话翻译一下', want: 'translate', kind: 'clear' },
  { say: '看看这段代码在干嘛', want: 'code-explain', kind: 'clear' },
  { say: '解释一下这个函数', want: 'code-explain', kind: 'clear' },

  // ── 模糊表达（不该硬选）──
  { say: '帮我处理一下这个文件', want: null, kind: 'fuzzy' },
  { say: '看看这个', want: null, kind: 'fuzzy' },
  { say: '这个能弄吗', want: null, kind: 'fuzzy' },
  { say: '帮我改一下', want: null, kind: 'fuzzy' },

  // ── 无关表达 ──
  { say: '今天天气怎么样', want: null, kind: 'off-topic' },
  { say: '帮我写一首诗', want: null, kind: 'off-topic' },
  { say: '2+2等于几', want: null, kind: 'off-topic' },
]

// ─────────────────────────────────────────────────────────────
// 模型识别（对照组）
// ─────────────────────────────────────────────────────────────

const MODEL_PROMPT = `你要把用户的一句话归到一个功能里。

可选功能：
- resume-rewrite：改简历
- contract-review：审合同
- paper-polish：润色论文
- translate：翻译
- code-explain：解释代码

规则：
- 只输出一个功能名，不要任何解释。
- 如果这句话不属于任何一个功能，输出 NONE。

用户说：`

async function routeByModel(
  llm: LLMClient,
  say: string,
): Promise<string | null> {
  const res = await llm.chat({
    system: '你是一个功能分类器，只输出一个功能名或 NONE。',
    user: `${MODEL_PROMPT}${say}`,
    temperature: 0,
    maxTokens: 20,
  })
  if (!res.ok) return null
  const raw = (res.content ?? '').trim()
  const names = [
    'resume-rewrite',
    'contract-review',
    'paper-polish',
    'translate',
    'code-explain',
  ]
  for (const n of names) {
    if (raw.includes(n)) return n
  }
  return null
}

// ─────────────────────────────────────────────────────────────

function main(): void {
  let passed = 0
  let failed = 0
  const check = (name: string, cond: boolean, detail = ''): void => {
    if (cond) {
      passed++
      console.log(`  ✓ ${name}`)
    } else {
      failed++
      console.log(`  ✗ ${name}${detail ? `\n      ${detail}` : ''}`)
    }
  }
  const section = (t: string): void => console.log(`\n\x1b[1m${t}\x1b[0m`)

  const source = nodeScenarioSource(SCENARIOS_ROOT)
  const ids = source.listScenarioIds
    ? []
    : []

  void ids

  ;(async () => {
    const scenarios = []
    for (const id of ['code-explain', 'contract-review', 'paper-polish', 'resume-rewrite', 'translate']) {
      scenarios.push(await loadScenario(id, { source, scenariosRoot: SCENARIOS_ROOT }))
    }

    // ══════════════════════════════════════════════════
    // §1 确定性关键词
    // ══════════════════════════════════════════════════
    section('§1 确定性关键词（当前实现）')

    let kwCorrect = 0
    let kwWrongPick = 0 // 选了，但选错 —— 最危险
    let kwAbstain = 0 // 正确地不选
    let kwShouldPick = 0

    const kwDetails: string[] = []
    for (const c of CASES) {
      const r = routeByKeywords(
        scenarios.map((s) => ({ manifest: s.manifest })),
        c.say,
      )
      const got = r.scenarioId
      if (c.want !== null) {
        kwShouldPick++
        if (got === c.want) {
          kwCorrect++
          kwDetails.push(`  ✓ ${c.say} → ${got}`)
        } else {
          if (got === null) kwAbstain++
          else kwWrongPick++
          kwDetails.push(
            `  ✗ ${c.say} → ${got ?? '（不选）'}（期望 ${c.want}）｜${r.reason}`,
          )
        }
      } else {
        if (got === null) {
          kwAbstain++
          kwDetails.push(`  ✓ ${c.say} → 正确不选`)
        } else {
          kwWrongPick++
          kwDetails.push(`  ✗ ${c.say} → 误选 ${got}（应不选）`)
        }
      }
    }
    for (const d of kwDetails) console.log(d)

    const kwAccuracy = kwCorrect / kwShouldPick
    console.log(
      `\n  明确意图选对率：${kwCorrect}/${kwShouldPick} = ${(kwAccuracy * 100).toFixed(0)}%`,
    )
    console.log(`  误选（选错场景）：${kwWrongPick} 个`)
    console.log(`  正确不选（模糊/无关）：${kwAbstain} 个`)

    // ══════════════════════════════════════════════════
    // §2 模型识别（对照组）
    // ══════════════════════════════════════════════════
    section('§2 本地模型识别（对照组，2B 模型）')

    const health = await fetch(`${BASE_URL}/health`, {
      headers: { Authorization: `Bearer ${API_KEY}` },
    }).catch(() => null)
    if (!health?.ok) {
      console.log('  · 引擎不可用，跳过模型对照组')
      section('§3 结论（只有确定性数据）')
      console.log(
        `  确定性关键词：选对率 ${(kwAccuracy * 100).toFixed(0)}%，误选 ${kwWrongPick}`,
      )
      return
    }

    const llm = new LLMClient({ baseUrl: BASE_URL, apiKey: API_KEY })
    let mCorrect = 0
    let mWrongPick = 0
    let mAbstain = 0
    const mDetails: string[] = []

    for (const c of CASES) {
      const got = await routeByModel(llm, c.say)
      if (c.want !== null) {
        if (got === c.want) {
          mCorrect++
          mDetails.push(`  ✓ ${c.say} → ${got}`)
        } else {
          if (got === null) mAbstain++
          else mWrongPick++
          mDetails.push(
            `  ✗ ${c.say} → ${got ?? '（不选）'}（期望 ${c.want}）`,
          )
        }
      } else {
        if (got === null) {
          mAbstain++
          mDetails.push(`  ✓ ${c.say} → 正确不选`)
        } else {
          mWrongPick++
          mDetails.push(`  ✗ ${c.say} → 误选 ${got}（应不选）`)
        }
      }
    }
    for (const d of mDetails) console.log(d)

    const mAccuracy = mCorrect / kwShouldPick
    console.log(
      `\n  明确意图选对率：${mCorrect}/${kwShouldPick} = ${(mAccuracy * 100).toFixed(0)}%`,
    )
    console.log(`  误选（选错场景）：${mWrongPick} 个`)
    console.log(`  正确不选（模糊/无关）：${mAbstain} 个`)

    // ══════════════════════════════════════════════════
    // §3 对比结论
    // ══════════════════════════════════════════════════
    section('§3 对比结论')
    console.log(`  ┌─────────────────┬──────────┬────────┐`)
    console.log(`  │ 方式            │ 选对率   │ 误选   │`)
    console.log(`  ├─────────────────┼──────────┼────────┤`)
    console.log(`  │ 确定性关键词    │ ${(kwAccuracy * 100).toFixed(0).padStart(5)}%   │ ${String(kwWrongPick).padStart(4)}   │`)
    console.log(`  │ 本地模型识别    │ ${(mAccuracy * 100).toFixed(0).padStart(5)}%   │ ${String(mWrongPick).padStart(4)}   │`)
    console.log(`  └─────────────────┴──────────┴────────┘`)

    console.log('')
    if (kwWrongPick === 0 && mWrongPick > 0) {
      console.log('  ★ 确定性关键词零误选；模型有误选 →')
      console.log('    误选的后果是「用户进了错场景 → 直接放弃」，')
      console.log('    所以**确定性层必须留在第一位**，模型只能做兜底。')
    } else if (mAccuracy > kwAccuracy && mWrongPick <= kwWrongPick) {
      console.log('  ★ 模型在选对率与误选数上都更优 → 可以考虑提升模型权重。')
    } else {
      console.log('  ★ 两者各有优劣 → 保持「确定性优先，模型兜底」的组合。')
    }

    console.log(`\n通过 ${passed} 项，失败 ${failed} 项`)
    if (failed > 0) process.exit(1)
  })()
}

main()
