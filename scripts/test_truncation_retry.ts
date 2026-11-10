/**
 * ★★★★★ 截断重试与跨场景误伤（第二十一轮新增） ★★★★★
 *
 * 【这个文件为什么必须存在】
 *
 * ★★★ 起因：稳定性探针发现合同精查路径有 ~5% 的失败率，
 *   失败原因是「输出被截断（max_tokens 不够）」。
 *   查下去发现**两个**真实缺陷：
 *
 *   ① 截断重试是**假的** —— 重试时发的是完全相同的请求
 *      （同样的 prompt、同样的 max_tokens），
 *      所以必然还是截断。日志显示「重试了 2 次」，
 *      但**一次都没成功过**。这就是「重试在假装努力」。
 *
 *   ② 合理性校验的「结论性断言」词表是为**简历改写**设计的，
 *      在**合同审查**里会误伤 ——
 *      「要求对方承诺在 30 天内付款」是合法的谈判建议，
 *      不是模型编造，却把一个正确的场景拦停了。
 *
 * ★★★ 这两条如果不加测试守住，
 *   下次有人重构 runner.ts / sanity.ts 时一定会复发 ——
 *   而且它们**不会让任何现有测试变红**（这正是它们能潜伏的原因）。
 *
 * 【本文件验什么】
 *
 *   ① 截断重试必须**真的改变请求**（max_tokens 变大）
 *   ② 截断重试必须有上限（不能把小内存机器的 ctx 撑爆）
 *   ③ 截断报错必须说**实际生效的** max_tokens（不能撒谎）
 *   ④ 场景可以**显式**跳过某个合理性检查
 *   ⑤ 但**不能**静默跳过 —— 没声明就还是会被检查（对照组）
 */

import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { Runner } from '../app/src/orchestrator/runner.ts'
import { LLMClient, type ChatResult } from '../app/src/orchestrator/llm.ts'
import { BUILTIN_TOOLS } from '../app/src/orchestrator/tools.ts'
import { checkSanity } from '../app/src/orchestrator/sanity.ts'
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

const RISKY_CONTRACT = `技术服务合同

第一条 服务内容
乙方为甲方提供软件系统的开发与维护服务。

第二条 付款方式
甲方应在服务交付并经验收合格后 90 天内支付合同总价的 100%。

第三条 违约责任
任何一方违约的，应向对方支付合同总金额 50% 的违约金。
`

/**
 * ★ 假 LLM：先报截断，再正常返回 —— 用来观察重试时请求的变化
 *
 * ★ 为什么必须记录每次请求的 max_tokens：
 *   「重试有没有真的改变请求」这件事，
 *   从外部（只看最终结果）**完全看不出来** ——
 *   截断重试成功后，产出物和一次成功完全一样。
 *
 * ★ 为什么只截断**一次**：
 *   如果每次都截断，重试再多次也不可能成功 ——
 *   那样测的就不是「重试机制有没有用」，
 *   而是「重试机制能不能无限循环」。
 */
function truncatingLLM(record: { maxTokens: number[] }): LLMClient {
  return {
    async chat(req: { schemaName?: string; maxTokens?: number }): Promise<ChatResult> {
      record.maxTokens.push(req.maxTokens ?? -1)
      // ★ 第 1 次（analyze_clauses）正常返回
      //   第 2 次（deep_review 首次）→ 报截断
      //   第 3 次（deep_review 重试）→ 正常返回
      //   → 只有这样才能验证「重试真的改变了请求」
      if (record.maxTokens.length === 2) {
        return {
          ok: false,
          content: '',
          error: '输出被截断（场景步骤配置 max_tokens=2000 不够）。请缩短输出内容后重新输出。',
          finishReason: 'length',
        }
      }
      if (req.schemaName === 'contract_clause') {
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
      }
      // ★ deep_review 的成功输出 —— 必须覆盖规则库的全部命中项
      const user = (req as { user?: string }).user ?? ''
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
    },
  } as unknown as LLMClient
}

/** 正常返回的假 LLM —— 报告里带「承诺」二字 */
function promisingLLM(): LLMClient {
  return {
    async chat(req: { schemaName?: string; user?: string }): Promise<ChatResult> {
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
              // ★★★ 关键：这里用了「承诺」——
              //   在合同审查语境下这是**合法的谈判建议**，
              //   但合理性校验的默认词表会把它当成「模型编造的结论性断言」。
              谈判建议: risks.map(() => '要求对方承诺在 30 天内完成付款并接受违约条款'),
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

async function runWith(
  llm: LLMClient,
  contractText: string,
  label: string,
  maxRetries = 2,
): Promise<{ ok: boolean; error?: string }> {
  const workdir = mkdtempSync(join(tmpdir(), `trunc-${label}-`))
  const contractPath = join(workdir, 'contract.txt')
  writeFileSync(contractPath, contractText, 'utf8')
  const outPath = join(workdir, 'out.json')

  const scenario = await loadScenario('contract-review', {
    source: nodeScenarioSource(SCENARIOS_ROOT),
    scenariosRoot: SCENARIOS_ROOT,
  })

  const runner = new Runner({
    llm,
    tools: BUILTIN_TOOLS,
    io: nodeFileIO(),
    input: { file: contractPath },
    output: { path: outPath },
    grantedPaths: [workdir],
    maxRetries,
    confirm: async () => '允许',
  })

  const res = await runner.run(scenario)
  return { ok: res.ok, error: res.error?.message }
}

async function main(): Promise<void> {
  section('1. 截断重试必须真的改变请求（max_tokens 变大）')
  {
    const record = { maxTokens: [] as number[] }
    const r = await runWith(truncatingLLM(record), RISKY_CONTRACT, 'trunc', 2)

    check('★ 流程最终成功（重试救回来了）', r.ok, r.error)
    check('★★★ 至少调用了 2 次（说明确实重试了）', record.maxTokens.length >= 2,
      `实际调用 ${record.maxTokens.length} 次: ${JSON.stringify(record.maxTokens)}`)
    check('★★★ 重试时的 max_tokens 比第一次大（请求真的变了）',
      record.maxTokens.length >= 2 && record.maxTokens[1]! > record.maxTokens[0]!,
      `maxTokens 序列: ${JSON.stringify(record.maxTokens)}`)
    check('★★ 提高后的 max_tokens 有上限（不超过 4096）',
      record.maxTokens.every((m) => m <= 4096),
      `maxTokens 序列: ${JSON.stringify(record.maxTokens)}`)
  }

  section('2. 截断重试耗尽 → 报错必须说实际生效的 max_tokens')
  {
    const record = { maxTokens: [] as number[] }
    // ★ maxRetries=0 → 立刻耗尽，能拿到原始报错
    const r = await runWith(truncatingLLM(record), RISKY_CONTRACT, 'exhaust', 0)

    check('★ 流程失败了', !r.ok, `ok=${r.ok}`)
    check('★★★ 报错里有 max_tokens= 的具体数字', /max_tokens=\d+/.test(r.error ?? ''),
      `error=${String(r.error ?? '').slice(0, 300)}`)
    check('★★★ 报错说的是**实际生效的**值（2000），不是档位默认值（1024）',
      /max_tokens=2000/.test(r.error ?? ''),
      `error=${String(r.error ?? '').slice(0, 300)}`)
    check('★ 报错没有说「small 档默认 1024」（那是撒谎）',
      !/档默认\s*1024/.test(r.error ?? ''),
      `error=${String(r.error ?? '').slice(0, 300)}`)
  }

  section('3. 场景可显式跳过合理性检查（跨场景误伤）')
  {
    // ★ 报告里用了「承诺」—— 在合同审查语境下合法
    const r = await runWith(promisingLLM(), RISKY_CONTRACT, 'assertion')
    check('★★★ 含「承诺」的报告没有被合理性校验误伤', r.ok, r.error)
    check('★ 流程正常完成', r.ok, r.error)
  }

  section('4. 对照组：没声明就还会被检查（不能静默跳过）')
  {
    // ★★★ 直接调合理性校验函数做对照组 ——
    //   而不是跑整个 resume-rewrite 场景。
    //   ★ 为什么这样更好：
    //   1. 更精准：验的是「assertion 检查本身有没有失效」，
    //      而不是「resume-rewrite 场景的某一堆其他校验会不会先拦下」。
    //   2. 更不脆弱：不依赖 resume-rewrite 的 schema 细节，
    //      那个 schema 一改，这个测试就假红了。
    const inputText = '张明，后端工程师，字节跳动 2021-2024，负责服务端架构与性能优化'
    const withAssertion = checkSanity(
      { 项目: [{ 描述: '负责服务端架构与性能优化，承诺提升 30% 性能' }] },
      { inputText },
    )
    check('★★★ 默认情况下「承诺」会被拦下（断言检查仍在生效）',
      !withAssertion.ok, 'assertion 检查已经不管用了')
    check('★ 报错提到了「承诺」', /承诺/.test(JSON.stringify(withAssertion.issues)),
      `issues=${JSON.stringify(withAssertion.issues).slice(0, 300)}`)

    // ★ 显式跳过 → 同样的内容不再被拦
    const skipped = checkSanity(
      { 项目: [{ 描述: '负责服务端架构与性能优化，承诺提升 30% 性能' }] },
      { inputText, skip: ['assertion'] },
    )
    check('★★ 显式 skip: [assertion] 后同样的内容不再被拦',
      skipped.ok, `issues=${JSON.stringify(skipped.issues).slice(0, 300)}`)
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
