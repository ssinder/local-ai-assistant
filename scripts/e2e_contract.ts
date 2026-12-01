/**
 * ★★★★★ contract-review 真机端到端验收（第二十一轮新增） ★★★★★
 *
 * 【这个脚本验什么】
 *
 * ★★★ 第二十一轮的核心命题：
 *   「基础 agent 模块要可复用」这个架构主张，
 *   二十轮里只被 `resume-rewrite` 一个场景检验过。
 *   → 这个脚本是**第二个场景的首次真机验证**。
 *
 * ★★ 与 e2e_resume.ts 的关键差异：
 *   resume-rewrite 的每一步都是「模型产出 → 校验」；
 *   contract-review 里有一整段是「**脚本产出 → 模型消费**」，
 *   而且模型输出必须与脚本结论**一致**。
 *   → 这是引擎的一条**新链路**，之前从没跑过。
 *
 * ★★ 本脚本重点验三件事：
 *   ① 规则库命中的风险，**一条都不能漏**（漏了 = 用户漏掉真实风险）
 *   ② 模型**不得编造**规则库没命中的风险（编了 = 用户被误导）
 *   ③ 分支互斥：高危合同走精查路径，普通合同走轻量路径
 *
 * ★ 不 mock 任何东西。真实 llama-server、真实模型、真实文件。
 */

import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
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

// ─────────────────────────────────────────────────────────────
// 样例合同
// ─────────────────────────────────────────────────────────────

const RISKY_CONTRACT = `技术服务合同

第一条 服务内容
乙方为甲方提供软件系统的开发与维护服务，具体服务范围见附件一。

第二条 付款方式
甲方应在服务交付并经验收合格后 90 天内支付合同总价的 100%。

第三条 违约责任
任何一方违反本合同约定的，应向对方支付合同总金额 50% 的违约金。

第四条 合同变更
乙方有权单方面变更服务内容与交付方式，无需事先征得甲方书面同意。

第五条 保密义务
双方对因履行本合同知悉的对方商业秘密承担保密义务。

第六条 知识产权
乙方为履行本合同而开发的一切成果，其知识产权归甲方所有。
`

const SAFE_CONTRACT = `技术服务合同

第一条 服务内容
乙方为甲方提供软件系统的开发与维护服务。

第二条 付款方式
甲方应在服务交付并经验收合格后 30 天内支付合同总价的 100%。

第三条 保密义务
双方对因履行本合同知悉的对方商业秘密承担保密义务。

第四条 知识产权
乙方为履行本合同而开发的一切成果，其知识产权归甲方所有。
`

// ─────────────────────────────────────────────────────────────
// 主流程
// ─────────────────────────────────────────────────────────────

async function runOne(
  contractText: string,
  label: string,
  opts?: { asPdf?: boolean },
): Promise<{
  ok: boolean
  executed: string[]
  report: any
  outPath: string
  events: RunnerEvent[]
  error?: string
  /** ★ 规则扫描结果（确定性，用于判决性实验） */
  ruleScan?: any
}> {
  const workdir = mkdtempSync(join(tmpdir(), `e2e-contract-${label}-`))
  // ★★★★★ 第五十轮：支持喂 **PDF**（不只是 txt）★★★★★
  //
  //   ★ 为什么加这个：
  //     判决性实验 —— **同一份内容**，走 txt 与 pdf 两条路径，
  //     结论应当一致。若 PDF 路径的结论不同 → PDF 提取有信息损失。
  //   ★ PDF 用 macOS 自带的 `cupsfilter` 生成（有文字对象的真 PDF）。
  const asPdf = opts?.asPdf ?? false
  const contractPath = join(workdir, asPdf ? 'contract.pdf' : 'contract.txt')
  if (asPdf) {
    const srcPath = join(workdir, 'src.txt')
    writeFileSync(srcPath, contractText, 'utf8')
    execFileSync('sh', ['-c', `cupsfilter "${srcPath}" > "${contractPath}"`], {
      stdio: 'ignore',
    })
  } else {
    writeFileSync(contractPath, contractText, 'utf8')
  }
  const outPath = join(workdir, '审查结果.json')

  const scenario = await loadScenario('contract-review', {
    source: nodeScenarioSource(SCENARIOS_ROOT),
    scenariosRoot: SCENARIOS_ROOT,
  })

  const llm = new LLMClient({
    baseUrl: BASE_URL,
    apiKey: API_KEY,
    modelTier: 'small',
  })

  const executed: string[] = []
  const events: RunnerEvent[] = []

  const runner = new Runner({
    llm,
    tools: BUILTIN_TOOLS,
    io: nodeFileIO(),
    input: { file: contractPath },
    output: { path: outPath },
    grantedPaths: [workdir],
    maxRetries: 2,
    // ★★★ 第五十八轮：暴露**规则扫描**结果 ★★★
    //   → 判决性实验要比较的是**确定性**的部分（规则命中）
    //   → 而不是模型判定的风险条数（模型本来就会波动）
    //
    // ★★ 注意：`exposeOutputs` 是**白名单** ——
    //   只回传点名的输出（实测踩到：只写 `['rule_scan']`
    //   → `report` 不再回传 → 13 项断言全挂）。
    exposeOutputs: ['rule_scan', 'report', 'clause_finding', 'flagged'],
    // 写出文件要用户确认 —— 这里直接放行
    confirm: async () => '允许',
  })

  const res = await runner.run(scenario, (e: RunnerEvent) => {
    events.push(e)
    if (e.type === 'step_ok') executed.push(e.stepId)
  })

  let report: any = null
  try {
    report = JSON.parse(readFileSync(outPath, 'utf8'))
  } catch {
    report = null
  }

  return {
    ok: res.ok,
    executed,
    report,
    // ★ 规则扫描结果（确定性）
    ruleScan: (res as unknown as { outputs?: Record<string, unknown> }).outputs?.['rule_scan'],
    outPath,
    events,
    error: res.error?.message,
  }
}

async function main(): Promise<void> {
  section('0. 引擎连通性')
  {
    const llm = new LLMClient({ baseUrl: BASE_URL, apiKey: API_KEY, modelTier: 'small' })
    const r = await llm.chat({ system: '你是测试助手', user: '说「好」' })
    check('★ 引擎可用', r.ok, r.error)
  }

  section('1. 高危合同 → 精查路径')
  const risky = await runOne(RISKY_CONTRACT, 'risky')
  {
    check('★ 流程成功', risky.ok, risky.error)
    check('★ 走了规则扫描', risky.executed.includes('scan_rules'))
    check('★ 走了条款判定', risky.executed.includes('analyze_clauses'))
    check('★★ 走了精查路径', risky.executed.includes('deep_review'),
      `实际: ${risky.executed.join(', ')}`)
    check('★★★ 没有走轻量路径（互斥）', !risky.executed.includes('light_review'),
      `实际: ${risky.executed.join(', ')}`)
  }

  section('2. 产出物：规则命中的风险一条都不能漏')
  {
    const report = risky.report
    check('★ 产出了报告', !!report)
    // ★★★★ 第二十一轮修正：断言必须**无条件执行**，不能被 `if (report)` 吞掉
    //   ★★★ 为什么这是一个真实缺陷：
    //     报告为空时 `if (report) { ... }` 会把整节断言**全部跳过** ——
    //     断言数从 27 掉到 11，看起来像「测试自己少跑了」，
    //     而不像「产品少发了一个事件」。
    //   → 这正是「断言静默失效」的一种：
    //     它让「产品出问题时测试只跑一半」这件事变得不可见。
    //   → 修法：报告为空时断言**直接判失败**，而不是跳过。
    const risks = Array.isArray(report?.['风险点']) ? report!['风险点'] : []
    const flat = JSON.stringify(risks)

    check('★ 风险点非空', risks.length > 0, `报告为 null 或风险点为空`)
    check('★★ 含「付款周期过长」（规则库命中）', flat.includes('付款周期过长'),
      `风险点: ${flat.slice(0, 300)}`)
    check('★★ 含「违约金比例过高」（规则库命中）', flat.includes('违约金比例过高'),
      `风险点: ${flat.slice(0, 300)}`)
    check('★★ 含「对方可单方变更」（规则库命中）', flat.includes('对方可单方变更'),
      `风险点: ${flat.slice(0, 300)}`)

    check('★ 谈判建议与风险点数量对应',
      Array.isArray(report?.['谈判建议']) &&
      report!['谈判建议'].length === risks.length,
      `风险点 ${risks.length} 条，建议 ${report?.['谈判建议']?.length} 条`)
    check('★ 总体评价非空且不短',
      String(report?.['总体评价'] ?? '').length >= 20)
    check('★ 产出物里没有校验提示语泄漏',
      !/未通过校验|请重试|检查失败|上一次输出/.test(JSON.stringify(report)))
  }

  section('3. 模型不得编造规则库没命中的风险')
  {
    const flat = JSON.stringify(risky.report?.['风险点'] ?? [])
    check('★★ 没有编造「竞业限制」（合同里没有这条）', !flat.includes('竞业限制'))
    check('★★ 没有编造「保密义务」风险（规则库未命中）', !flat.includes('保密'))
    check('★★ 没有编造「无限责任」（合同里没有）', !flat.includes('无限责任'))
  }

  section('4. 普通合同 → 轻量路径（模型不得凭空报风险）')
  const safe = await runOne(SAFE_CONTRACT, 'safe')
  {
    check('★ 流程成功', safe.ok, safe.error)
    check('★★ 走了轻量路径', safe.executed.includes('light_review'),
      `实际: ${safe.executed.join(', ')}`)
    check('★★★ 没有走精查路径（互斥）', !safe.executed.includes('deep_review'),
      `实际: ${safe.executed.join(', ')}`)
    const risks = safe.report?.['风险点']
    check('★★★ 规则库没命中 → 风险点必须为空（不许编造）',
      Array.isArray(risks) && risks.length === 0,
      `实际风险点: ${JSON.stringify(risks)?.slice(0, 300)}`)
    check('★ 总体评价仍然有内容（轻量路径不是什么都不产出）',
      String(safe.report?.['总体评价'] ?? '').length >= 20)
  }

  section('5. 判定依据确实出自原文（防编造原文）')
  {
    // ★★★ 同样是无条件断言 —— 报告为空时直接判失败，不跳过整节
    const quotes = (risky.report?.['风险点'] ?? [])
      .map((r: any) => String(r['依据原文'] ?? ''))
      .filter((s: string) => s.length > 0)
    const inSource = quotes.filter((q: string) => RISKY_CONTRACT.replace(/\s+/g, '').includes(q.replace(/\s+/g, '')))
    check('★ 引用了原文片段', quotes.length > 0, '报告为 null 或没有依据原文字段')
    check('★★ 引用确实出自合同原文',
      quotes.length > 0 && inSource.length === quotes.length,
      `共 ${quotes.length} 条引用，出自原文 ${inSource.length} 条`)
  }

  section('6. 事件序列（小白看得懂的进度）')
  {
    const types = risky.events.map((e) => e.type)
    check('★ 有 step_start 事件', types.includes('step_start'))
    check('★ 有 step_ok 事件', types.includes('step_ok'))
    check('★ 有 scenario_end 事件', types.includes('scenario_end'))
    const checkFails = risky.events.filter((e) => e.type === 'check_fail')
    console.log(`  · 致命校验失败: ${checkFails.length} 次`)
    console.log(`  · 重试次数: ${risky.events.filter((e) => e.type === 'step_retry').length} 次`)
  }

  section('7. ★ PDF 输入：同一份内容，两条路径结论一致（判决性实验）')
  {
    // ★★★ 为什么这是判决性实验：
    //   同一份合同，一次喂 .txt，一次喂 .pdf（真 PDF，有文字对象）。
    //   → 若结论不同 → PDF 提取**有信息损失**（那才是真问题）。
    //   → 只断言「PDF 也跑通了」证明不了**内容等价**。
    let pdfResult: { ok: boolean; error?: string; executed: string[]; report: any } | null = null
    let pdfErr: string | undefined
    try {
      pdfResult = await runOne(RISKY_CONTRACT, 'pdf', { asPdf: true })
    } catch (e) {
      pdfErr = (e as Error).message
    }

    check('★ PDF 输入的流程成功', !!pdfResult?.ok, `错误：${pdfErr ?? pdfResult?.error}`)
    check(
      '★ 走了同样的路径（规则扫描 + 精查）',
      !!pdfResult?.executed.includes('scan_rules') &&
        !!pdfResult?.executed.includes('deep_review'),
      `实际: ${pdfResult?.executed.join(', ')}`,
    )

    if (pdfResult?.report) {
      // ★★★ 内容等价的判据：**两边都检出了风险**，且数量相当
      // ★ 字段名是中文的「风险点」（场景产出用中文键）
      const txtRisks = (risky.report?.['风险点'] ?? []).map((r: { 风险描述?: string; 条款?: string }) =>
        `${r?.条款 ?? '?'} ${r?.风险描述 ?? ''}`.slice(0, 40))
      const pdfRisks = (pdfResult.report?.['风险点'] ?? []).map((r: { 风险描述?: string; 条款?: string }) =>
        `${r?.条款 ?? '?'} ${r?.风险描述 ?? ''}`.slice(0, 40))
      const txtRisk = txtRisks.length
      const pdfRisk = pdfRisks.length
      // ★★★ 第五十八轮：改成比较**规则命中**（确定性），而不是模型判定 ★★★
      //
      //   ★★★★ 实测踩到：原来比的是「模型判出的风险条数」——
      //     而**模型判定本来就会波动**（实测：同一份 txt 跑 4 次，
      //     风险条数分别是 3 / 3 / **0** / 3）
      //     → 这条断言本质上是在断言「模型输出稳定」→ 假红。
      //
      //   ★★ 而「PDF 提取有没有信息损失」这个问题，
      //     真正该比的是**确定性**的部分：
      //       规则扫描命中的**规则 ID 集合**（同样的条款 → 同样的命中）
      //     → 那才是「提取等价」的准确判据。
      //
      //   ★★ 模型判定那部分，改成「**都检出了至少一条**」——
      //     验「两条路径都能走通并产出结论」，不断言条数相等。
      const txtRuleIds = (risky.ruleScan?.['hits'] ?? []).map((h: { ruleId?: string }) => h.ruleId).sort()
      const pdfRuleIds = (pdfResult.ruleScan?.['hits'] ?? []).map((h: { ruleId?: string }) => h.ruleId).sort()

      check(
        '★★★ 两条路径**规则命中的规则集合一致**（PDF 提取无信息损失）',
        txtRuleIds.length > 0 &&
          JSON.stringify(txtRuleIds) === JSON.stringify(pdfRuleIds),
        `txt ${JSON.stringify(txtRuleIds)}\n      pdf ${JSON.stringify(pdfRuleIds)}`,
      )
      check(
        '★★ 两条路径都产出了风险结论（都走通了）',
        txtRisk > 0 && pdfRisk > 0,
        `txt ${txtRisk} 条｜pdf ${pdfRisk} 条`,
      )
    }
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
