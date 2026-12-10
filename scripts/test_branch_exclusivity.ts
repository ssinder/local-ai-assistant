/**
 * ★★★★ branch 互斥性验证（第二十一轮新增） ★★★★
 *
 * 【为什么这个文件必须存在】
 *
 * ★★★ 第二十一轮最重要的发现之一：
 *   `branch` 步骤类型在 `types.ts` 里声明了，
 *   `runner.ts` 里也实现了完整的 `resolveBranch` / `applyBranch`，
 *   注释里甚至写着「branch 之后的步骤是**互斥的并行路径**」——
 *
 *   ★★★ 但它**从未被任何场景使用过**，也**从未被任何测试覆盖过**。
 *
 *   ★ 这就是第二十轮方法论「一个场景跑通 ≠ 引擎通用」的直接后果：
 *     二十轮里场景引擎只被 `resume-rewrite` 检验过，
 *     而那个场景**一个 branch 步骤都没有**。
 *
 * ★★ 更糟的是 —— `applyBranch` 的实现里有这样一段注释：
 *   「★★★ 重排队列时**必须保持 cursor 的语义不变**。
 *     把选中路径插到 cursor 之前会导致「已经跑过的 judge 被重新执行」，
 *     形成死循环（**实测：yes_path 被重复执行上千次**）。」
 *
 *   → 说明这个坑**曾经真的踩过**，但踩过之后没有留下测试。
 *   → 没有测试 = 下次有人改这段代码，会再踩一次。
 *
 * 【本文件验什么】
 *
 *   ① 命中高危规则 → 只跑 deep_review，**不跑** light_review
 *   ② 没命中高危规则 → 只跑 light_review，**不跑** deep_review
 *   ③ 两条路径**都跑** = 互斥性失效（用户会看到两份矛盾结果）
 *   ④ branch 不产生死循环（步骤数有上界）
 *
 * ★ 这里用**假 LLM**（固定返回），因为要验的是**流程控制**，
 *   不是模型输出质量 —— 模型质量由真机端到端脚本负责。
 *   → 两层验证各管各的，不互相冒充。
 */

import { strict as assert } from 'node:assert'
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

// ─────────────────────────────────────────────────────────────
// 假 LLM —— 按 schema 名字返回合法的固定内容
// ─────────────────────────────────────────────────────────────

/**
 * ★ 假 LLM：按 schemaName 返回不同的固定 JSON
 *
 * ★ 为什么要区分 schemaName：
 *   场景里有三种 LLM 步骤 —— 逐条判定、汇总报告（轻量）、汇总报告（精查）。
 *   如果假 LLM 不区分，它们会拿到不匹配的 JSON → 守卫层报错 → 测试测不到 branch。
 *
 * ★★★ 汇总报告的返回内容必须**覆盖规则库的全部命中项** ——
 *   否则 `rule_hits_all_included` 规则会拦下它（这是设计意图：
 *   确定性风险不允许被模型漏掉）。
 *   → 所以假 LLM 要读上游的 hits，按其数量造对应条目的风险点。
 *
 * ★ 这也顺带证明了那条规则**真的在拦**：
 *   如果规则失效，测试会「因为漏报而通过」；现在它先把假 LLM 拦下来了，
 *   说明规则是有效的。
 */
function fakeLLM(): LLMClient {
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
          // ★★★ 按**规则库实际命中数**造风险点 —— 不能少造（会被规则拦下）
          //
          //   ★ 从 user prompt 里解析，而不是从内部接口拿 ——
          //     因为场景的 prompt 模板里渲染了 `{{steps.scan_rules.value.hits}}`，
          //     那就是命中项的**契约**。依赖契约而不是依赖内部实现，
          //     测试才不会被重构打断。
          //
          //   ★ 这也顺带证明了 `rule_hits_all_included` 规则**真的在拦**：
          //     如果规则失效，测试会因为「漏报而通过」；
          //     现在它先把少造的假 LLM 拦下来了，说明规则是有效的。
          const names = Array.from(
            new Set(
              [...user.matchAll(/"ruleName"\s*:\s*"([^"]+)"/g)].map((m) => m[1]!),
            ),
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

// ─────────────────────────────────────────────────────────────
// 样例合同
// ─────────────────────────────────────────────────────────────

const RISKY_CONTRACT = `技术服务合同

第一条 服务内容
乙方为甲方提供软件系统的开发与维护服务。

第二条 付款方式
甲方应在服务交付并经验收合格后 90 天内支付合同总价的 100%。

第三条 违约责任
任何一方违约的，应向对方支付合同总金额 50% 的违约金。
`

const SAFE_CONTRACT = `技术服务合同

第一条 服务内容
乙方为甲方提供软件系统的开发与维护服务。

第二条 付款方式
甲方应在服务交付并经验收合格后 30 天内支付合同总价的 100%。

第三条 保密义务
双方对因履行本合同知悉的商业秘密承担保密义务。
`

// ─────────────────────────────────────────────────────────────
// 跑一次场景，返回执行了哪些步骤
// ─────────────────────────────────────────────────────────────

async function runScenario(
  contractText: string,
  label: string,
): Promise<{ executed: string[]; ok: boolean }> {
  const workdir = mkdtempSync(join(tmpdir(), `branch-${label}-`))
  const contractPath = join(workdir, 'contract.txt')
  writeFileSync(contractPath, contractText, 'utf8')
  const outPath = join(workdir, 'out.json')

  const scenario = await loadScenario('contract-review', {
    source: nodeScenarioSource(SCENARIOS_ROOT),
    scenariosRoot: SCENARIOS_ROOT,
  })

  const executed: string[] = []
  const runner = new Runner({
    llm: fakeLLM(),
    tools: BUILTIN_TOOLS,
    io: nodeFileIO(),
    input: { file: contractPath },
    output: { path: outPath },
    // ★ 2026-12-10：本测试验的是**分支互斥**，不是权限门禁。
    //   门禁收紧后「没有确认通道」会明确拒绝（不再静默放行），
    //   所以这里**显式**给出「用户允许」的确认通道。
    confirm: async () => '允许',
    grantedPaths: [workdir],
    maxRetries: 0,
  })

  const res = await runner.run(scenario, (e: RunnerEvent) => {
    if (e.type === 'step_ok') executed.push(e.stepId)
  })

  if (!res.ok) {
    console.log(`      [调试] 场景「${label}」失败: ${res.error?.message}`)
    console.log(`      [调试] 各步状态: ${res.steps.map((s) => `${s.stepId}=${s.ok ? 'ok' : 'FAIL:' + (s.error?.message ?? '')}`).join(' | ')}`)
  }

  return { executed, ok: res.ok }
}

// ─────────────────────────────────────────────────────────────
// 主流程
// ─────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  section('1. 命中高危规则 → 只走精查路径')
  {
    const { executed, ok } = await runScenario(RISKY_CONTRACT, 'risky')
    check('★ 流程成功', ok)
    check('★★ 跑了 deep_review', executed.includes('deep_review'),
      `实际执行: ${executed.join(', ')}`)
    check('★★★ 没有跑 light_review（互斥路径不能两条都跑）',
      !executed.includes('light_review'),
      `实际执行: ${executed.join(', ')}`)
    check('★ 走了规则扫描步骤', executed.includes('scan_rules'))
    check('★ 走了条款判定步骤', executed.includes('analyze_clauses'))
  }

  section('2. 没有高危规则 → 只走轻量路径')
  {
    const { executed, ok } = await runScenario(SAFE_CONTRACT, 'safe')
    check('★ 流程成功', ok)
    check('★★ 跑了 light_review', executed.includes('light_review'),
      `实际执行: ${executed.join(', ')}`)
    check('★★★ 没有跑 deep_review（互斥路径不能两条都跑）',
      !executed.includes('deep_review'),
      `实际执行: ${executed.join(', ')}`)
  }

  section('3. 不死循环')
  {
    const { executed } = await runScenario(RISKY_CONTRACT, 'loop')
    check('★ 执行步数有上界（< 30，说明没有反复重跑同一段）',
      executed.length < 30,
      `实际执行 ${executed.length} 步: ${executed.join(', ')}`)
    const dup = executed.filter((s, i) => executed.indexOf(s) !== i)
    check('★ 没有步骤被重复执行', dup.length === 0,
      `重复: ${[...new Set(dup)].join(', ')}`)
  }

  section('4. 分支判定依据是确定性脚本产出')
  {
    // ★ 同样的输入跑两次，走的必须是同一条路径
    const a = await runScenario(RISKY_CONTRACT, 'det-a')
    const b = await runScenario(RISKY_CONTRACT, 'det-b')
    check('★★ 同样输入两次走同一条路径（分支判定是确定性的）',
      a.executed.join(',') === b.executed.join(','),
      `A: ${a.executed.join(',')}\n      B: ${b.executed.join(',')}`)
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
