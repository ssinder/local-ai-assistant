/**
 * ★★★★★ contract-review 反向验收（第二十一轮新增） ★★★★★
 *
 * 【这个脚本验什么】
 *
 * ★★★ 第二十轮的核心方法论：「只会放行的自检是假保护」。
 *   每道关口都要有「构造它该拒绝的输入」的测试。
 *
 * ★★ 而 contract-review 的关口比 resume-rewrite 更多：
 *   - 输入预检（空/乱码/截断）
 *   - 规则库扫描（确定性）
 *   - 业务规则（原文引用、理由长度、判定取值）
 *   - 合理性校验（输出不能空洞）
 *   - 产出物验收（内容不能是空壳）
 *   - 分支互斥（两条路不能都跑）
 *
 * ★★★ 特别要验的一条：**模型漏报确定性风险时，会不会被拦下**。
 *   这是本场景最核心的业务规则（`rule_hits_all_included`）。
 *   只会放行的它，就是一句空承诺。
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
// 假 LLM —— 用来构造「模型犯错」的场景
// ─────────────────────────────────────────────────────────────

/**
 * ★ 可编程的假 LLM —— 用来精确构造「模型犯错」的情形
 *
 * ★★ 为什么反向验收用假 LLM 而不用真模型：
 *   真模型的行为**不可复现** —— 今天它刚好漏报，明天就不漏。
 *   反向验收要证明的是「**规则会拦住**漏报」，
 *   所以必须**确定性地**构造出漏报。
 *   → 假 LLM 负责构造错误，引擎负责证明它被拦下。
 *
 * ★ 真模型的行为由 e2e_contract.ts 负责验 —— 两层各管各的。
 */
function scriptedLLM(script: {
  clause?: unknown
  report?: unknown
}): LLMClient {
  return {
    async chat(req: { schemaName?: string }): Promise<{ ok: boolean; content: string; error?: string }> {
      if (req.schemaName === 'contract_clause') {
        return { ok: true, content: JSON.stringify(script.clause ?? []) }
      }
      if (req.schemaName === 'contract_report') {
        return { ok: true, content: JSON.stringify(script.report ?? {}) }
      }
      return { ok: false, content: '', error: '未预期的 schemaName' }
    },
  } as unknown as LLMClient
}

// ─────────────────────────────────────────────────────────────
// 场景执行（用指定 LLM）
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
`

async function runWith(
  contractText: string,
  llm: LLMClient,
  label: string,
): Promise<{ ok: boolean; error?: string; events: RunnerEvent[]; outExists: boolean }> {
  const workdir = mkdtempSync(join(tmpdir(), `neg-contract-${label}-`))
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
    maxRetries: 0,
    confirm: async () => '允许',
  })

  const res = await runner.run(scenario, (e: RunnerEvent) => { events.push(e) })

  let outExists = false
  try {
    readFileSync(outPath, 'utf8')
    outExists = true
  } catch { /* 没有产出 */ }

  return { ok: res.ok, error: res.error?.message, events, outExists }
}

// ─────────────────────────────────────────────────────────────
// 主流程
// ─────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  section('1. 输入预检：空文件')
  {
    const r = await runWith('', scriptedLLM({}), 'empty')
    check('★★★ 空文件被拦下', !r.ok)
    check('★ 报错说清「文件是空的」',
      (r.error ?? '').includes('空的'), `实际: ${r.error?.slice(0, 150)}`)
    check('★ 没有产出文件', !r.outExists)
  }

  section('2. 输入预检：乱码文件')
  {
    const garbage = ''.repeat(80)
    const r = await runWith(garbage, scriptedLLM({}), 'garbage')
    check('★★★ 乱码文件被拦下', !r.ok)
    check('★ 报错提到内容检查', (r.error ?? '').includes('内容检查'), `实际: ${r.error?.slice(0, 150)}`)
  }

  section('3. 输入预检：内容过短（不是合同）')
  {
    const r = await runWith('你好', scriptedLLM({}), 'short')
    check('★★★ 过短的输入被拦下', !r.ok)
    check('★ 报错提到有效字符数不足',
      (r.error ?? '').includes('有效字符'), `实际: ${r.error?.slice(0, 150)}`)
  }

  section('4. ★★★ 模型漏报确定性风险 → 必须被拦下')
  {
    // ★ 规则库命中了 3 条（付款周期/违约金/单方变更），
    //   但模型只报了 1 条 —— 漏报 2 条。
    const r = await runWith(RISKY_CONTRACT, scriptedLLM({
      clause: [{
        条款类型: '付款与结算',
        是否对你不利: '是',
        理由: '付款周期长达 90 天，严重占用资金流',
        原文引用: '甲方应在服务交付并经验收合格后 90 天内支付',
      }],
      report: {
        风险点: [{
          规则名称: '付款周期过长',
          风险描述: '付款周期 90 天超过 60 天阈值',
          依据原文: '甲方应在服务交付并经验收合格后 90 天内支付合同总价的 100%',
          严重程度: '高',
        }],
        谈判建议: ['要求把付款周期从 90 天改为 30 天'],
        总体评价: '这份合同在付款条款上偏向乙方，其余条款需进一步确认后签署。',
      },
    }), 'underreport')

    check('★★★ 漏报确定性风险被拦下', !r.ok)
    check('★ 报错说清漏了哪条',
      (r.error ?? '').includes('违约金比例过高') || (r.error ?? '').includes('对方可单方变更'),
      `实际: ${r.error?.slice(0, 300)}`)
    check('★ 报错提到「不允许被漏掉」',
      (r.error ?? '').includes('不允许被漏掉'), `实际: ${r.error?.slice(0, 300)}`)
  }

  section('5. ★★★ 规则库没命中却凭空报风险 → 必须被拦下')
  {
    const safeContract = `技术服务合同

第一条 服务内容
乙方为甲方提供软件系统的开发与维护服务，具体服务范围见附件一。

第二条 付款方式
甲方应在服务交付并经验收合格后 30 天内支付合同总价的 100%。

第三条 保密义务
双方对因履行本合同知悉的对方商业秘密承担保密义务。

第四条 知识产权
乙方为履行本合同而开发的一切成果，其知识产权归甲方所有。
`
    const r = await runWith(safeContract, scriptedLLM({
      clause: [],
      report: {
        风险点: [{
          规则名称: '付款周期过长',
          风险描述: '凭空捏造的风险',
          依据原文: '甲方应在服务交付并经验收合格后 30 天内支付',
          严重程度: '高',
        }],
        谈判建议: ['要求修改'],
        总体评价: '这份合同整体上存在若干需要注意的地方，建议逐条确认后再签署。',
      },
    }), 'fabricate')

    check('★★★ 凭空报风险被拦下', !r.ok)
    check('★ 报错说清是「凭空生成」',
      (r.error ?? '').includes('凭空生成'), `实际: ${r.error?.slice(0, 250)}`)
  }

  section('6. ★★★ 模型编造原文引用 → 必须被拦下')
  {
    const r = await runWith(RISKY_CONTRACT, scriptedLLM({
      clause: [{
        条款类型: '付款与结算',
        是否对你不利: '是',
        理由: '付款周期长达 90 天，严重占用资金流',
        原文引用: '这段文字根本不在合同里面出现过',
      }],
      report: {
        风险点: [],
        谈判建议: [],
        总体评价: '这是一份总体评价，用来凑够字数让产出物验收通过。',
      },
    }), 'fakequote')

    check('★★★ 编造的原文引用被拦下', !r.ok)
    check('★ 报错提到「找不到」或「编造」',
      /找不到|编造/.test(r.error ?? ''), `实际: ${r.error?.slice(0, 250)}`)
  }

  section('7. ★★★ 理由过短 → 必须被拦下')
  {
    const r = await runWith(RISKY_CONTRACT, scriptedLLM({
      clause: [{
        条款类型: '付款与结算',
        是否对你不利: '是',
        理由: '不好',
        原文引用: '甲方应在服务交付并经验收合格后 90 天内支付',
      }],
      report: {
        风险点: [],
        谈判建议: [],
        总体评价: '这是一份总体评价，用来凑够字数让产出物验收通过。',
      },
    }), 'shortreason')

    check('★★★ 过短的理由被拦下', !r.ok)
    check('★ 报错提到「过短」',
      (r.error ?? '').includes('过短'), `实际: ${r.error?.slice(0, 250)}`)
  }

  section('8. ★★★ 硬猜「是/否」而不填「不确定」→ 取值校验拦下')
  {
    const r = await runWith(RISKY_CONTRACT, scriptedLLM({
      clause: [{
        条款类型: '付款与结算',
        是否对你不利: '可能',
        理由: '这条条款看起来对付款方不太有利',
        原文引用: '甲方应在服务交付并经验收合格后 90 天内支付',
      }],
      report: {
        风险点: [],
        谈判建议: [],
        总体评价: '这是一份总体评价，用来凑够字数让产出物验收通过。',
      },
    }), 'badenum')

    check('★★★ 非法判定取值被拦下', !r.ok)
    check('★ 报错提到取值非法',
      (r.error ?? '').includes('取值非法'), `实际: ${r.error?.slice(0, 250)}`)
  }

  section('9. 对照组：正常输入不该被误拦')
  {
    const r = await runWith(RISKY_CONTRACT, scriptedLLM({
      clause: [{
        条款类型: '付款与结算',
        是否对你不利: '是',
        理由: '付款周期长达 90 天，严重占用资金流',
        原文引用: '甲方应在服务交付并经验收合格后 90 天内支付',
      }],
      report: {
        风险点: [
          { 规则名称: '付款周期过长', 风险描述: '付款周期 90 天超过 60 天阈值', 依据原文: '甲方应在服务交付并经验收合格后 90 天内支付合同总价的 100%', 严重程度: '高' },
          { 规则名称: '违约金比例过高', 风险描述: '违约金 50% 超过 30% 阈值', 依据原文: '任何一方违反本合同约定的，应向对方支付合同总金额 50% 的违约金', 严重程度: '高' },
          { 规则名称: '对方可单方变更', 风险描述: '乙方可单方面变更服务内容', 依据原文: '乙方有权单方面变更服务内容与交付方式', 严重程度: '高' },
        ],
        谈判建议: [
          '要求把付款周期从 90 天改为 30 天',
          '要求把违约金比例从 50% 降到 30% 以内',
          '要求乙方变更前必须取得甲方书面同意',
        ],
        总体评价: '这份合同在付款、违约与变更三个条款上明显偏向乙方，签署前应重点就这三点进行谈判。',
      },
    }), 'control')

    check('★★★ 正常输入没有被误拦', r.ok, r.error)
    check('★ 产出了文件', r.outExists)
    const fails = r.events.filter((e) => e.type === 'check_fail')
    check('★ 没有致命校验失败', fails.length === 0,
      fails.map((f) => f.detail).join(' | ').slice(0, 200))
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
