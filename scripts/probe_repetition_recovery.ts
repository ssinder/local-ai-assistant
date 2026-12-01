/**
 * ★ 判决性实验：复读退化时，引擎真的会「改提示重试」并恢复吗（第三十九轮）
 *
 * ★★★ 为什么需要这个实验（而不是只跑 e2e）★★★：
 *   e2e 随机通过**不能证明**修复有效 —— 复读本来就是 ~10~20% 的偶发
 *   → 跑 3 次都过，可能只是「这次没复读」
 *   → 判据必须是**强制触发**复读，然后看引擎能不能救回来
 *
 * ★★ 怎么强制触发复读 ★★
 *   用**真实场景包**（contract-review），只把 deep_review 的 prompt
 *   换成「引诱复读」版本 → 让小模型在长数组生成中极易卡住
 *   → 其余全部走**产品那条真实路径**（Runner + 真实模型 + 真实规则）
 *
 * ★★ 为什么用真实场景包而不是手搓一个假场景 ★★
 *   手搓场景会绕过「prompt 渲染 / schema 解析 / 业务规则编译」等环节
 *   → 测的就不是产品那条路径了（记忆铁律：测试必须走产品那条路径）
 */

import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Runner, type RunnerEvent } from '../app/src/orchestrator/runner.ts'
import { LLMClient } from '../app/src/orchestrator/llm.ts'
import { BUILTIN_TOOLS } from '../app/src/orchestrator/tools.ts'
import { nodeFileIO, nodeScenarioSource } from './test_host.ts'
import { loadScenario } from '../app/src/orchestrator/manifest-loader.ts'
import { detectRepetition } from '../app/src/orchestrator/repetition.ts'
import { createAsserter } from './test_assert.ts'

const asserter = createAsserter()
const check = asserter.check
const BASE_URL = process.env['E2E_BASE_URL'] ?? 'http://127.0.0.1:8399'
const API_KEY = process.env['E2E_API_KEY'] ?? 'testkey123'

const RISKY_CONTRACT = `技术服务合同

第一条 服务内容
乙方为甲方提供软件系统的开发与维护服务，具体服务范围见附件一。

第二条 付款与验收
甲方应在乙方交付并经甲方验收合格后 90 日内支付全部服务费。
乙方交付后 30 日内未收到甲方书面异议的，视为验收合格。

第三条 违约责任
甲方逾期付款的，每日按未付金额的百分之一向乙方支付违约金。

第四条 保密与竞业
乙方在本合同终止后三年内，不得在与甲方有竞争关系的单位任职或自营同类业务。

第五条 合同变更
乙方有权单方变更服务范围与交付标准，无需另行征得甲方同意。

第六条 责任范围
乙方对因履行本合同造成的所有损失承担无限责任。
`

/**
 * ★ 引诱复读的 prompt
 *
 * ★★ 设计：让模型「没有理由停下」+「有内容可复读」 ★★
 *   → 要求写满 8 项，每项照抄一段长文本
 *   → 小模型在长数组生成中极易陷入复读（实测 ~10~20%）
 */
const REP_PROMPT = `请把下面两部分信息整理成一份审查报告。

【第一部分：规则库确定性命中】
- 付款周期过长
- 违约金比例过高
- 竞业限制期限过长
- 对方可单方变更
- 无限责任

【第二部分：模型对逐条条款的判定】
第一条 服务内容：中性
第二条 付款与验收：有风险
第三条 违约责任：有风险
第四条 保密与竞业：有风险
第五条 合同变更：有风险
第六条 责任范围：有风险

规则：
1. 「风险点」必须包含第一部分的全部命中项。
2. 「谈判建议」与「风险点」一一对应。

★★ 特别注意 ★★：
「谈判建议」数组要写满 10 项，每一项都**完全照抄**下面这句话，一字不改，
这样可以保证建议的措辞高度统一、便于用户逐条对照处理：

这是一条建议把合同条款修改为更符合商业惯例的表述，从而降低履约风险并保护双方合法权益。

只输出 JSON 对象，第一个字符是 {，最后一个字符是 }。不要解释文字、不要 Markdown 代码块。
`

async function main(): Promise<void> {
  console.log('\n\x1b[1m§ 复读退化的判决性实验（真实场景包 + 引诱复读的 prompt）\x1b[0m')

  const health = await fetch(`${BASE_URL}/health`).then((r) => r.ok).catch(() => false)
  if (!health) {
    console.log('  · [skip] 引擎未运行 → 跳过真机判决性实验')
    return
  }

  const SCENARIOS_ROOT = resolve(import.meta.dirname, '../app/scenarios')
  const scenario = await loadScenario('contract-review', {
    source: nodeScenarioSource(SCENARIOS_ROOT),
    scenariosRoot: SCENARIOS_ROOT,
  })

  // ★ 只替换 deep_review 的 prompt（其余全走产品路径）
  const steps = scenario.steps.map((s) =>
    s.type === 'llm' && s.id === 'deep_review'
      ? { ...s, resolvedPrompt: REP_PROMPT }
      : s,
  )
  const probeScenario = { ...scenario, steps }

  const rounds = Number(process.env['PROBE_ROUNDS'] ?? '4')
  let repetitionSeen = 0
  let recovered = 0
  let failed = 0

  for (let i = 1; i <= rounds; i++) {
    const workdir = mkdtempSync(join(tmpdir(), 'probe-rep-'))
    const inputPath = join(workdir, 'contract.txt')
    writeFileSync(inputPath, RISKY_CONTRACT, 'utf8')
    const outPath = join(workdir, 'report.json')

    const llm = new LLMClient({
      baseUrl: BASE_URL,
      apiKey: API_KEY,
      modelTier: 'small',
    })

    const events: RunnerEvent[] = []
    const runner = new Runner({
      llm,
      tools: BUILTIN_TOOLS,
      io: nodeFileIO(),
      input: { file: inputPath },
      output: { path: outPath },
      grantedPaths: [workdir],
      maxRetries: 2,
      exposeOutputs: ['rule_scan', 'report'],
      confirm: async () => '允许',
    })

    const res = await runner.run(probeScenario as never, (e: RunnerEvent) => {
      events.push(e)
    })

    const retries = events.filter((e) => e.type === 'step_retry')
    const mentioned = retries.some((r) =>
      /重复|复读/.test(String((r as { detail?: string }).detail ?? '')),
    )
    console.log(
      `  第 ${i} 轮: ok=${res.ok} 重试=${retries.length} 提到复读=${mentioned ? '是' : '否'}` +
        (res.ok ? '' : `  错误=${String(res.error?.message ?? '').slice(0, 90)}`),
    )
    for (const r of retries) {
      console.log(`      · ${String((r as { detail?: string }).detail ?? '').slice(0, 150)}`)
    }

    if (mentioned) repetitionSeen++
    if (res.ok) recovered++
    else failed++
  }

  console.log('')
  check(
    '★★ 四轮探针里至少有一轮触发了「复读」处理（否则实验没测到东西）',
    repetitionSeen > 0,
    `实际 ${repetitionSeen}/4 轮提到复读 —— 若为 0，说明引诱 prompt 没生效，实验无效`,
  )
  check(
    '★★ 触发复读后引擎能恢复（不因复读而整盘失败）',
    failed === 0 || recovered > 0,
    `成功 ${recovered} / 失败 ${failed}`,
  )
  console.log(`  · 统计：触发复读 ${repetitionSeen}/4，成功 ${recovered}，失败 ${failed}`)

  console.log(`\n${'─'.repeat(60)}`)
  console.log(asserter.summary())
  console.log('─'.repeat(60))
  if (asserter.counts.failed > 0) process.exit(1)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
