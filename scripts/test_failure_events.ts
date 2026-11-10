/**
 * ★★★★★ 失败路径事件契约（第二十一轮新增） ★★★★★
 *
 * 【这个文件为什么必须存在】
 *
 * ★★★ 起因：一次端到端偶发失败 —— 断言数从 27 掉到 11，
 *   第 6 节「有 scenario_end 事件」失败。
 *   查下去发现是一个**真实的引擎缺陷**：
 *   `scenario_end` 事件**只在成功路径发出**。
 *
 *   → 流程失败时，前端**收不到任何终止信号** ——
 *     进度条会一直转下去，用户以为软件卡死了。
 *
 * ★★★ 为什么第十九轮没抓到：
 *   那一轮把「静默重试 = 用户以为软件卡住」列为必须修的问题，
 *   修好了「重试有事件」，
 *   但**最终失败却没有事件** —— 只修了一半。
 *
 * ★★★★ 为什么端到端脚本也没抓到：
 *   `if (report) { ... }` 把整节断言吞掉了 ——
 *   报告为空时断言数变少，看起来像「测试自己少跑了」，
 *   而不像「产品少发了一个事件」。
 *   → **断言被条件跳过，是一种静默失效**。
 *
 * 【本文件验什么】
 *
 *   ① 失败时**必须**发出 `scenario_end` 事件
 *   ② 失败事件必须带失败原因（用户要知道为什么失败）
 *   ③ 成功时也必须发 `scenario_end`（对照，防止修成「总是发」）
 *   ④ 输入预检失败（最早期的失败）也必须发
 *   ⑤ 事件**不得重复**发（防止前端收到两个终止信号）
 */

import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { Runner, type RunnerEvent } from '../app/src/orchestrator/runner.ts'
import { LLMClient } from '../app/src/orchestrator/llm.ts'
import { BUILTIN_TOOLS } from '../app/src/orchestrator/tools.ts'
import { loadScenario } from '../app/src/orchestrator/manifest-loader.ts'
import { nodeFileIO, nodeScenarioSource } from './test_host.ts'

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
  console.log(`\n── ${title} ──`)
}

/**
 * ★ 永远失败的假 LLM —— 返回合法 JSON 但**违反业务规则**
 *
 * ★ 为什么不用「返回坏 JSON」：
 *   返回坏 JSON 会走「解析失败」分支，
 *   而我们要验的是「**校验层拦下**之后」的失败路径 ——
 *   那才是真实产品里最常见的失败（模型输出不满足业务约束）。
 */
function failingLLM(): LLMClient {
  return {
    async chat(req: { schemaName?: string }): Promise<{ ok: boolean; content: string; error?: string }> {
      switch (req.schemaName) {
        case 'contract_clause':
          // ★ 「理由」过短 → 触发 reason_not_trivial 规则
          return {
            ok: true,
            content: JSON.stringify([
              {
                条款类型: '付款与结算',
                是否对你不利: '是',
                理由: '短',
                原文引用: '甲方应在服务交付并经验收合格后 90 天内支付',
              },
            ]),
          }
        case 'contract_report':
          // ★ 风险点为空 → 触发 rule_hits_all_included 规则（漏报确定性风险）
          return {
            ok: true,
            content: JSON.stringify({
              风险点: [],
              谈判建议: [],
              总体评价: '这是一份看起来没什么问题的合同，整体条款比较常规与均衡。',
            }),
          }
        default:
          return { ok: false, content: '', error: `未预期的 schemaName: ${req.schemaName}` }
      }
    },
  } as unknown as LLMClient
}

/** 永远成功的假 LLM —— 用于对照组 */
function okLLM(): LLMClient {
  return {
    async chat(req: { schemaName?: string; user?: string }): Promise<{ ok: boolean; content: string; error?: string }> {
      const user = req.user ?? ''
      switch (req.schemaName) {
        case 'contract_clause':
          return {
            ok: true,
            content: JSON.stringify([
              {
                条款类型: '付款与结算',
                是否对你不利: '是',
                理由: '付款周期长达 90 天，严重占用资金流',
                原文引用: '甲方应在服务交付并经验收合格后 90 天内支付',
              },
            ]),
          }
        case 'contract_report': {
          const names = Array.from(
            new Set([...user.matchAll(/"ruleName"\s*:\s*"([^"]+)"/g)].map((m) => m[1]!)),
          )
          const risks = names.map((name) => ({
            规则名称: name,
            风险描述: `${name}：命中确定性规则`,
            依据原文: '（来自规则库）',
            严重程度: '高',
          }))
          return {
            ok: true,
            content: JSON.stringify({
              风险点: risks,
              谈判建议: risks.map(() => '要求与对方协商修改该条款'),
              总体评价: '这份合同在付款与违约条款上明显偏向乙方，其余条款基本公允，需重点谈判。',
            }),
          }
        }
        default:
          return { ok: false, content: '', error: `未预期的 schemaName: ${req.schemaName}` }
      }
    },
  } as unknown as LLMClient
}

const RISKY_CONTRACT = `技术服务合同

第一条 服务内容
乙方为甲方提供软件系统的开发与维护服务。

第二条 付款方式
甲方应在服务交付并经验收合格后 90 天内支付合同总价的 100%。

第三条 违约责任
任何一方违约的，应向对方支付合同总金额 50% 的违约金。
`

async function runWith(
  llm: LLMClient,
  contractText: string,
  label: string,
): Promise<{ events: RunnerEvent[]; ok: boolean; error?: string }> {
  const workdir = mkdtempSync(join(tmpdir(), `fail-evt-${label}-`))
  const contractPath = join(workdir, 'contract.txt')
  writeFileSync(contractPath, contractText, 'utf8')
  const outPath = join(workdir, 'out.json')

  const scenario = await loadScenario('contract-review', {
    source: nodeScenarioSource(SCENARIOS_ROOT),
    scenariosRoot: SCENARIOS_ROOT,
  })

  const events: RunnerEvent[] = []
  const runner = new Runner({
    llm,
    tools: BUILTIN_TOOLS,
    io: nodeFileIO(),
    input: { file: contractPath },
    output: { path: outPath },
    grantedPaths: [workdir],
    maxRetries: 0, // ★ 不重试 —— 让失败立刻暴露，而不是被重试掩盖
    confirm: async () => '允许',
  })

  const res = await runner.run(scenario, (e: RunnerEvent) => {
    events.push(e)
  })
  return { events, ok: res.ok, error: res.error?.message }
}

async function main(): Promise<void> {
  section('1. 业务校验失败 → 必须发 scenario_end')
  {
    const r = await runWith(failingLLM(), RISKY_CONTRACT, 'fail')
    const ends = r.events.filter((e) => e.type === 'scenario_end')

    check('★ 流程确实失败了', !r.ok, `ok=${r.ok}`)
    check('★★★ 失败时发出了 scenario_end 事件', ends.length === 1,
      `实际 ${ends.length} 个 scenario_end 事件`)
    check('★★★ 事件数量恰好为 1（不能重复发）', ends.length === 1,
      `实际 ${ends.length} 个`)
    check('★★ 失败事件带了失败原因', !!(ends[0]?.detail && ends[0].detail.length > 0),
      `detail=${JSON.stringify(ends[0]?.detail)}`)
    check('★★ 失败原因里含错误码', /VALIDATION_FAILED|PREFLIGHT_FAILED|AUDIT_FAILED|RUNNER_LOOP/.test(
      String(ends[0]?.detail ?? '')),
      `detail=${String(ends[0]?.detail ?? '').slice(0, 200)}`)
    check('★ 有 step_fail 事件（用户能看到哪一步失败）',
      r.events.some((e) => e.type === 'step_fail'))
  }

  section('2. 输入内容预检失败 → 也必须发 scenario_end')
  {
    // ★ 故意给一个过短的合同 → read_file 内部的内容预检拦下
    //   （★ 注意：内容预检在**工具内部**做，不在流程开始前 ——
    //     因为「文件是空的」这件事只有读完文件后才知道，见 runner.ts 预检注释）
    const r = await runWith(okLLM(), '太短了', 'preflight')
    const ends = r.events.filter((e) => e.type === 'scenario_end')

    check('★ 流程确实失败了', !r.ok, `ok=${r.ok}`)
    check('★★★ 内容预检失败也发出了 scenario_end', ends.length === 1,
      `实际 ${ends.length} 个`)
    check('★★ 失败原因里含失败信息', !!(ends[0]?.detail && ends[0].detail.length > 0),
      `detail=${JSON.stringify(ends[0]?.detail)}`)
    check('★ 有 step_fail 事件（用户能看到哪一步失败）',
      r.events.some((e) => e.type === 'step_fail'))
    check('★★ 失败原因里说清了是内容检查（用户知道自己该干什么）',
      /输入内容检查未通过|有效字符|太短/.test(String(ends[0]?.detail ?? '')),
      `detail=${String(ends[0]?.detail ?? '').slice(0, 300)}`)
  }

  section('3. 对照组：成功时也发 scenario_end（防止修成「总是发」）')
  {
    const r = await runWith(okLLM(), RISKY_CONTRACT, 'ok')
    const ends = r.events.filter((e) => e.type === 'scenario_end')

    check('★ 流程成功了', r.ok, r.error)
    check('★★ 成功时也发出 scenario_end', ends.length === 1, `实际 ${ends.length} 个`)
    check('★ 成功事件的 detail 为空（失败信息不应出现在成功路径）',
      !ends[0]?.detail, `detail=${JSON.stringify(ends[0]?.detail)}`)
  }

  console.log('\n====================================================')
  console.log(`通过 ${passed} / 失败 ${failed}`)
  console.log('====================================================')
  if (failed > 0) {
    console.error(`\n✗ ${failed} 项未通过`)
    process.exit(1)
  }
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
