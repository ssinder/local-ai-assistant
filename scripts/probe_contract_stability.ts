/**
 * ★★★★★ contract-review 稳定性探针（第二十一轮新增） ★★★★★
 *
 * 【这个脚本验什么】
 *
 * ★★★ 起因：端到端脚本偶发失败 —— 同一条命令，
 *   第一次 11 项断言（失败 4 项），紧接着连跑 3 次都 27/27 全过。
 *   → 这不是「偶发的小波动」，这是**真模型输出的不确定性**在端到端层的暴露。
 *
 * ★★★ 为什么必须专门量化它：
 *   1. 「重试机制救了场」和「重试机制掩盖了系统性失败」，
 *      从外面看**一模一样**。必须把成功率测出来才能区分。
 *   2. 端到端测试如果本身是 flaky 的，
 *      就没有人敢把它的绿灯当成「产品能跑」的证据 ——
 *      那就等于第二十轮方法论 ③ 里说的「测试通过 ≠ 产品能跑」被反向打破：
 *      **测试不可信 ⇒ 产品不可信**。
 *   3. 这个数字直接决定「能不能把 2B 模型当作默认档位的推荐引擎」。
 *
 * 【本脚本不测什么】
 *   不测「这次跑过没过」—— 那是 e2e_contract.ts 的职责。
 *   本脚本测的是**分布**：跑 N 次，统计成功率与失败原因分布。
 */

import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { LLMClient } from '../app/src/orchestrator/llm.ts'
import { Runner } from '../app/src/orchestrator/runner.ts'
import { BUILTIN_TOOLS } from '../app/src/orchestrator/tools.ts'
import { loadScenario } from '../app/src/orchestrator/manifest-loader.ts'
import { nodeFileIO, nodeScenarioSource } from './test_host.ts'
import type { RunnerEvent } from '../app/src/orchestrator/runner.ts'

const PORT = Number(process.env.E2E_PORT ?? 8399)
const BASE_URL = `http://127.0.0.1:${PORT}`
const API_KEY = process.env.E2E_API_KEY ?? 'testkey123'
const SCENARIOS_ROOT = resolve(import.meta.dirname, '../app/scenarios')
const ROUNDS = Number(process.env.PROBE_ROUNDS ?? 5)

/** 与 e2e_contract.ts 保持一致的高危合同 —— 含 3 条会被规则库命中的条款 */
const RISKY_CONTRACT = `技术服务合同

甲方：华宁科技有限公司
乙方：远景信息技术有限公司

第1条 合作内容
甲方委托乙方提供系统开发与运维服务，具体范围见附件一。

第2条 付款周期
甲方应在服务验收合格后 90 日内向乙方支付当年度服务费。

第3条 违约责任
乙方逾期交付的，每逾期一日应按合同总���的 45% 向甲方支付违约金。

第4条 合同变更
甲方有权单方变更本合同的服務范围及价款，变更自甲方书面通知之日起生效。

第5条 保密义务
双方对合作过程中知悉的对方商业秘密负有保密义务，保密期限为合同终止后五年。

第6条 争议解决
因本合同发生的争议，双方应友好协商解决；协商不成的，提交甲方所在地人民法院诉讼解决。
`

/** 与 e2e_contract.ts 一致的普通合同 —— 规则库不命中 → 走轻量路径 */
const SAFE_CONTRACT = `技术服务合同

第一条 服务内容
乙方为甲方提供软件系统的开发与维护服务。

第二条 付款方式
甲方应在服务交付并经验收合格后 30 天内支付合同总价的 100%。

第三条 保密义务
双方对因履行本合同知悉的商业秘密承担保密义务。

第四条 知识产权
乙方为履行本合同而开发的一切成果，其知识产权归甲方所有。
`

interface RunOutcome {  ok: boolean
  executed: string[]
  error?: string
  retries: number
  failures: { stepId: string; message: string }[]
  hasFile: boolean
}

async function runOne(contractText: string, label: string): Promise<RunOutcome> {
  const workdir = mkdtempSync(join(tmpdir(), `probe-contract-${label}-`))
  const contractPath = join(workdir, 'contract.txt')
  writeFileSync(contractPath, contractText, 'utf8')
  const outPath = join(workdir, '审查结果.json')

  const scenario = await loadScenario('contract-review', {
    source: nodeScenarioSource(SCENARIOS_ROOT),
    scenariosRoot: SCENARIOS_ROOT,
  })

  const llm = new LLMClient({ baseUrl: BASE_URL, apiKey: API_KEY, modelTier: 'small' })

  const executed: string[] = []
  const events: RunnerEvent[] = []
  const failures: { stepId: string; message: string }[] = []

  const runner = new Runner({
    llm,
    tools: BUILTIN_TOOLS,
    io: nodeFileIO(),
    input: { file: contractPath },
    output: { path: outPath },
    grantedPaths: [workdir],
    maxRetries: 2,
    confirm: async () => '允许',
  })

  const res = await runner.run(scenario, (e: RunnerEvent) => {
    events.push(e)
    if (e.type === 'step_ok') executed.push(e.stepId)
    if (e.type === 'step_fail' && e.stepId) {
      // ★★★ detail 里才是真正的失败原因 ——
      //   message 只是「步骤 X 失败」这句模板话，没有信息量。
      failures.push({ stepId: e.stepId, message: String(e.detail ?? e.message ?? '') })
    }
  })

  let hasFile = false
  try {
    const parsed = JSON.parse(readFileSync(outPath, 'utf8'))
    hasFile = Array.isArray(parsed['风险点']) || typeof parsed['总体评价'] === 'string'
  } catch {
    hasFile = false
  }

  return {
    ok: res.ok,
    executed,
    error: res.error?.message,
    retries: events.filter((e) => e.type === 'step_retry').length,
    failures,
    hasFile,
  }
}

async function main(): Promise<void> {
  console.log(`\n═══ contract-review 稳定性探针（${ROUNDS} 轮 × 2 种输入）═══\n`)

  let okCount = 0
  let totalCount = 0
  const retryHistogram = new Map<number, number>()
  const failReasons: string[] = []
  /** 按输入类型分别统计 —— 高危与普通走的是两条不同分支 */
  const byKind = new Map<string, { ok: number; total: number }>()

  for (let i = 1; i <= ROUNDS; i++) {
    // ★★★★ 两份输入都要测 ——
    //   高危合同走「精查路径」（2 个 LLM 步骤 + 4 条业务规则）
    //   普通合同走「轻量路径」（1 个 LLM 步骤 + 1 条业务规则）
    //   → 它们的失败模式完全不同，只测一份会漏掉一半的问题。
    for (const kind of ['risky', 'safe'] as const) {
      const text = kind === 'risky' ? RISKY_CONTRACT : SAFE_CONTRACT
      const t0 = Date.now()
      const r = await runOne(text, `${kind}-r${i}`)
      const dt = Date.now() - t0
      totalCount++
      retryHistogram.set(r.retries, (retryHistogram.get(r.retries) ?? 0) + 1)

      const stat = byKind.get(kind) ?? { ok: 0, total: 0 }
      stat.total++
      byKind.set(kind, stat)

      if (r.ok && r.hasFile) {
        okCount++
        stat.ok++
        console.log(`  轮 ${i} [${kind}] ✅ 成功  ${dt}ms  重试 ${r.retries} 次  步骤 ${r.executed.length} 个`)
      } else {
        console.log(`  轮 ${i} [${kind}] ❌ 失败  ${dt}ms  重试 ${r.retries} 次`)
        console.log(`       步骤: ${r.executed.join(', ') || '(无)'}`)
        for (const f of r.failures) {
          console.log(`       失败步骤 ${f.stepId}: ${f.message.slice(0, 500)}`)
          failReasons.push(`[${kind}] ${f.stepId}: ${f.message}`)
        }
        if (r.error && r.failures.length === 0) {
          console.log(`       整体错误: ${r.error.slice(0, 500)}`)
          failReasons.push(`[${kind}] 整体: ${r.error}`)
        }
      }
    }
  }

  console.log(`\n─── 汇总 ───`)
  console.log(`  总成功率: ${okCount} / ${totalCount}  (${((okCount / totalCount) * 100).toFixed(0)}%)`)
  for (const [kind, s] of byKind) {
    console.log(`    ${kind}: ${s.ok} / ${s.total}  (${((s.ok / s.total) * 100).toFixed(0)}%)`)
  }
  console.log(`  重试事件次数分布:`)
  for (const [k, v] of [...retryHistogram.entries()].sort((a, b) => a[0] - b[0])) {
    console.log(`    ${k} 次 → ${v} 轮`)
  }
  if (failReasons.length > 0) {
    console.log(`  失败原因（去重前 ${failReasons.length} 条）:`)
    const uniq = new Set(failReasons.map((s) => s.slice(0, 300)))
    for (const s of uniq) console.log(`    - ${s}`)
  }
  console.log()
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
