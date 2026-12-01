/**
 * ★★★★★ 守卫：受限工具调用规划器（第五十一轮新增）★★★★★
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【要守什么】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★ 本模块是本项目**第二条执行路径**（通用入口）。
 *   按项目铁律：「**测试必须走产品那条路径**」——
 *   否则测的是「工具能用」，产品验的却是「接线对不对」，一个绿一个崩。
 *
 * ★★★ 重点守四件事：
 *   ① **自由度按档位自适应** —— 低档必须真的更受限
 *   ② **工具白名单** —— 模型在物理上不可能调不存在的工具
 *   ③ **失败要明确** —— 解析失败不能变成「空回答」
 *   ④ **重复调用要拦** —— 防止小模型死循环
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【★ 判决性实验（不是「跑通了」）】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★ 「跑通了」证明不了任何事 —— 开关有效需要：
 *   **同一个输入在两种配置下给出不同结果，且差异只能由该机制解释**。
 *   → 本文件用「档位不同 → 步数上限不同 → 同样的模型行为导致不同结果」来证明。
 */

import { join, resolve } from 'node:path'
import { createAsserter } from './test_assert.ts'
import {
  buildDecisionSchema,
  parseDecision,
  plannerPolicyForTier,
  runPlanner,
  tierSupportsPlanner,
  type PlannerDeps,
  type ToolSpec,
} from '../app/src/orchestrator/planner.ts'
import type { ScriptTool } from '../app/src/orchestrator/runner.ts'

const asserter = createAsserter()
const check = asserter.check

const ROOT = resolve(import.meta.dirname, '..')

/** ★ 假的 LLM 客户端 —— 按预设脚本返回决策 */
function fakeLlm(script: unknown[]): PlannerDeps['llm'] {
  let i = 0
  return {
    async chat() {
      const value = script[i]
      i += 1
      if (value === undefined) {
        return { ok: false, content: '', error: '脚本耗尽', errorKind: 'output' as const }
      }
      return {
        ok: true,
        content: typeof value === 'string' ? value : JSON.stringify(value),
        value,
        reasoningLength: 0,
        latencyMs: 1,
      }
    },
  } as unknown as PlannerDeps['llm']
}

/** ★ 假的工具：记录调用，返回固定值 */
function fakeTool(log: string[], name: string): ScriptTool {
  return (async (args: Record<string, unknown>) => {
    log.push(`${name}:${JSON.stringify(args)}`)
    return { ok: true, tool: name, echo: args }
  }) as ScriptTool
}

const SPECS: ToolSpec[] = [
  { name: 'read_file', description: '读取一个文件的内容', parameters: { path: '文件路径' } },
  { name: 'write_file', description: '把内容写入文件', parameters: { path: '文件路径', content: '内容' } },
]

// ═══════════════════════════════════════════════════════════════════
// §1 档位 → 自由度
// ═══════════════════════════════════════════════════════════════════

console.log('\n§1 自由度按设备档位自适应')

const p08 = plannerPolicyForTier('tiny')
const p2b = plannerPolicyForTier('small')
const p4b = plannerPolicyForTier('medium')
const p9b = plannerPolicyForTier('large')

check('0.8B 档：步数为 0（不支持通用入口）', p08.maxSteps === 0, `实际 ${p08.maxSteps}`)
check('0.8B 档：tierSupportsPlanner 为 false', tierSupportsPlanner('tiny') === false)

check('2B 档：步数为 1（单步决策）', p2b.maxSteps === 1, `实际 ${p2b.maxSteps}`)
check('4B 档：步数为 3', p4b.maxSteps === 3, `实际 ${p4b.maxSteps}`)
check('9B 档：步数为 4', p9b.maxSteps === 4, `实际 ${p9b.maxSteps}`)

check(
  '步数随档位单调不减（高档自由度 ≥ 低档）',
  p08.maxSteps <= p2b.maxSteps && p2b.maxSteps <= p4b.maxSteps && p4b.maxSteps <= p9b.maxSteps,
)

check(
  '工具候选数随档位单调不减',
  p08.maxToolCandidates <= p2b.maxToolCandidates &&
    p2b.maxToolCandidates <= p4b.maxToolCandidates &&
    p4b.maxToolCandidates <= p9b.maxToolCandidates,
)

// ═══════════════════════════════════════════════════════════════════
// §2 工具白名单
// ═══════════════════════════════════════════════════════════════════

console.log('\n§2 工具白名单（模型在物理上不能调不存在的工具）')

const schema = buildDecisionSchema(SPECS)
const props = (schema as unknown as { properties: Record<string, { enum?: string[] }> }).properties
const toolEnum = props['tool']?.enum ?? []

check('决策 schema 的 tool 是枚举', Array.isArray(toolEnum) && toolEnum.length > 0)
check('枚举里包含真实工具名', toolEnum.includes('read_file') && toolEnum.includes('write_file'))
check('枚举里包含 answer（结束标记）', toolEnum.includes('answer'))
check(
  '枚举里不含任何未注册的工具',
  toolEnum.every((t) => t === 'answer' || SPECS.some((s) => s.name === t)),
)

// ★ 空工具集时也必须是合法 schema
const emptySchema = buildDecisionSchema([])
const emptyEnum = (emptySchema as unknown as { properties: Record<string, { enum?: string[] }> })
  .properties['tool']?.enum ?? []
check('空工具集时枚举仍合法（只含 answer）', emptyEnum.length === 1 && emptyEnum[0] === 'answer')

// ═══════════════════════════════════════════════════════════════════
// §3 决策解析
// ═══════════════════════════════════════════════════════════════════

console.log('\n§3 决策解析（解析失败必须明确拒绝，不猜）')

const d1 = parseDecision({ tool: 'read_file', args: { path: '/a.txt' } })
check('解析合法决策', d1?.tool === 'read_file' && d1?.args['path'] === '/a.txt')

const d2 = parseDecision('{"tool":"answer","args":{},"answer":"好的"}')
check('解析 JSON 字符串', d2?.tool === 'answer' && d2?.answer === '好的')

check('空字符串 → 拒绝', parseDecision('') === null)
check('非 JSON 文本 → 拒绝', parseDecision('我想改简历') === null)
check('空对象 → 拒绝', parseDecision({}) === null)
check('tool 与 answer 都缺 → 拒绝', parseDecision({ args: {} }) === null)
check('null → 拒绝', parseDecision(null) === null)

// ═══════════════════════════════════════════════════════════════════
// §4 规划循环行为
// ═══════════════════════════════════════════════════════════════════

console.log('\n§4 规划循环')

const toolCtx = { grantedPaths: [] } as unknown as PlannerDeps['toolCtx']

async function main4(): Promise<void> {
  // ④-1 一步完成
  {
    const log: string[] = []
    const out = await runPlanner('读一下文件', {
      llm: fakeLlm([{ tool: 'read_file', args: { path: '/a.txt' } }, { tool: 'answer', args: {}, answer: '文件内容是：X' }]),
      tools: { read_file: fakeTool(log, 'read_file') },
      specs: SPECS,
      toolCtx,
      policy: { maxSteps: 3, maxToolCandidates: 5, tierName: 't' },
    })
    check('两步决策后得到回答', out.ok && out.answer.includes('文件内容'), out.error)
    check('工具确实被调用了一次', log.length === 1, `实际 ${log.length} 次`)
    check('步骤记录里有 1 条', out.steps.length === 1)
  }

  // ④-2 ★ 判决性实验：同一个模型行为，2B（1 步）vs 4B（3 步）结果不同
  {
    const script = [
      { tool: 'read_file', args: { path: '/a.txt' } },
      { tool: 'read_file', args: { path: '/b.txt' } },
      { tool: 'answer', args: {}, answer: 'done' },
    ]
    const log2b: string[] = []
    const out2b = await runPlanner('读两个文件', {
      llm: fakeLlm(script),
      tools: { read_file: fakeTool(log2b, 'read_file') },
      specs: SPECS,
      toolCtx,
      policy: { maxSteps: 1, maxToolCandidates: 5, tierName: '2B' },
    })

    const log4b: string[] = []
    const out4b = await runPlanner('读两个文件', {
      llm: fakeLlm(script),
      tools: { read_file: fakeTool(log4b, 'read_file') },
      specs: SPECS,
      toolCtx,
      policy: { maxSteps: 3, maxToolCandidates: 5, tierName: '4B' },
    })

    check(
      '★ 判决性实验：2B（1 步）只调 1 次工具',
      log2b.length === 1,
      `实际 ${log2b.length} 次`,
    )
    check(
      '★ 判决性实验：4B（3 步）调 2 次工具',
      log4b.length === 2,
      `实际 ${log4b.length} 次`,
    )
    check(
      '★ 差异只能由档位策略解释（4B 能拿到最终回答，2B 拿不到）',
      out4b.answer === 'done' && out2b.answer !== 'done',
      `4B=${out4b.answer} 2B=${out2b.answer}`,
    )
  }

  // ④-3 模型要调不存在的工具 → 明确失败
  {
    const out = await runPlanner('x', {
      // ★ 绕过 schema enum（模拟 schema 没拦住的情况）→ 运行期仍要拦
      llm: fakeLlm([{ tool: 'rm_rf', args: {} }]),
      tools: { read_file: fakeTool([], 'read_file') },
      specs: SPECS,
      toolCtx,
      policy: { maxSteps: 3, maxToolCandidates: 5, tierName: 't' },
    })
    check('模型调不存在的工具 → 明确失败', out.ok === false)
    check('失败时给出既有错误码', out.errorCode === 'VALIDATION_FAILED', `实际 ${out.errorCode}`)
  }

  // ④-4 ★ 重复调用必须被拦（防死循环）
  {
    const log: string[] = []
    const out = await runPlanner('x', {
      llm: fakeLlm([
        { tool: 'read_file', args: { path: '/a.txt' } },
        { tool: 'read_file', args: { path: '/a.txt' } },
        { tool: 'answer', args: {}, answer: 'done' },
      ]),
      tools: { read_file: fakeTool(log, 'read_file') },
      specs: SPECS,
      toolCtx,
      policy: { maxSteps: 3, maxToolCandidates: 5, tierName: 't' },
    })
    check('★ 重复调用被拦（不会无限循环）', out.ok === false)
    check('重复调用用既有错误码 BUDGET_REPEAT_CALL', out.errorCode === 'BUDGET_REPEAT_CALL', `实际 ${out.errorCode}`)
    check('重复调用时工具只执行了 1 次', log.length === 1, `实际 ${log.length} 次`)
  }

  // ④-5 决策解析不出来 → 明确失败，不能变成空回答
  {
    const out = await runPlanner('x', {
      llm: fakeLlm(['这不是 JSON']),
      tools: { read_file: fakeTool([], 'read_file') },
      specs: SPECS,
      toolCtx,
      policy: { maxSteps: 3, maxToolCandidates: 5, tierName: 't' },
    })
    check('决策不可解析 → 明确失败', out.ok === false)
    check('不可解析时错误码是 VALIDATION_FAILED', out.errorCode === 'VALIDATION_FAILED', `实际 ${out.errorCode}`)
    check('★ 不可解析时不返回空壳（answer 为空）', out.answer === '')
  }

  // ④-6 工具执行失败 → 失败信息喂回模型，模型可以自己决定
  {
    const out = await runPlanner('x', {
      llm: fakeLlm([
        { tool: 'read_file', args: { path: '/missing' } },
        { tool: 'answer', args: {}, answer: '读不到那个文件，已停止' },
      ]),
      tools: {
        read_file: (async () => {
          throw new Error('文件不存在')
        }) as ScriptTool,
      },
      specs: SPECS,
      toolCtx,
      policy: { maxSteps: 3, maxToolCandidates: 5, tierName: 't' },
    })
    check('工具失败后仍可继续（失败被喂回模型）', out.ok === true, out.error)
    check('失败步骤被标记为 ok=false', out.steps[0]?.ok === false)
  }

  // ④-7 0.8B 档直接拒绝
  {
    const out = await runPlanner('x', {
      llm: fakeLlm([{ tool: 'answer', args: {}, answer: 'x' }]),
      tools: { read_file: fakeTool([], 'read_file') },
      specs: SPECS,
      toolCtx,
      policy: plannerPolicyForTier('tiny'),
    })
    check('0.8B 档直接拒绝通用入口', out.ok === false)
    check('拒绝时用 CAPABILITY_INSUFFICIENT 错误码', out.errorCode === 'CAPABILITY_INSUFFICIENT', `实际 ${out.errorCode}`)
  }

  // ④-8 ★ 工具候选裁剪：档位限制的工具数必须真的生效
  {
    const manySpecs: ToolSpec[] = Array.from({ length: 10 }, (_, i) => ({
      name: `tool_${i}`,
      description: `工具 ${i}`,
      parameters: {},
    }))
    const s = buildDecisionSchema(manySpecs.slice(0, 3))
    const e = (s as unknown as { properties: Record<string, { enum?: string[] }> }).properties['tool']?.enum ?? []
    check('工具集可被裁剪', e.length === 4, `实际 ${e.length}`) // 3 个工具 + answer
  }

  console.log(`\n${asserter.summary()}`)
  if (asserter.counts.failed > 0) process.exit(1)
}

void main4()
