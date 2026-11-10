/**
 * ★★★★ contract-review 场景包的契约测试（第二十一轮新增） ★★★★
 *
 * 【为什么需要这个文件】
 *
 * ★★★ 第二十轮的方法论：「一个场景跑通」≠「引擎通用」。
 *   二十轮里，场景引擎只被 `resume-rewrite` 一个场景检验过 ——
 *   而那个场景的 script 步骤参数**全是路径字符串**，
 *   从来没有传递过结构化对象。
 *
 * ★★★ 于是 contract-review 一上手就撞到一个**真实缺陷**：
 *   模板渲染只对字符串参数生效，
 *   `clauses: "{{steps.read_contract.value}}"` 会被 stringify 成 JSON 字符串，
 *   而下游工具期望的是数组 —— 参数类型在步骤之间「变形」了。
 *
 *   ★ 这个缺陷在 resume-rewrite 里**永远不会暴露**，
 *     因为它压根没有「script 消费 script 结构化输出」这种用法。
 *
 * 【本文件的定位】
 *
 *   不是「测一个场景跑不跑得通」，而是**测引擎的三条通用能力**：
 *     ① script 步骤能消费上游的结构化输出（参数类型不变形）
 *     ② branch 步骤的互斥路径真的互斥
 *     ③ 规则库扫描是确定性的（同输入必同输出）
 *
 *   这三条一旦成立，**新增场景包就不需要改引擎** ——
 *   那才是「基础 agent 模块可复用」这个主张的真正含义。
 */

import { strict as assert } from 'node:assert'

import {
  splitContract,
  scanContractRules,
  CONTRACT_RULES,
  type ContractClause,
} from '../app/src/orchestrator/contract-tools.ts'
import { renderTemplate, type TemplateVars } from '../app/src/orchestrator/manifest-loader.ts'
import { checkScenarioOffline, toolNetworkScope } from '../app/src/orchestrator/offline.ts'
import { BUILTIN_TOOLS } from '../app/src/orchestrator/tools.ts'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'

const __dirname = dirname(fileURLToPath(import.meta.url))
const SCENARIO_DIR = resolve(__dirname, '../app/scenarios/contract-review')

let passed = 0
let failed = 0

function check(name: string, cond: boolean, detail?: string): void {
  if (cond) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.log(`  ✗ ${name}`)
    if (detail) console.log(`      ${detail}`)
  }
}

function section(title: string): void {
  console.log(`\n=== ${title} ===`)
}

// ─────────────────────────────────────────────────────────────
// §1 分条 —— 纯函数，必须可独立测
// ─────────────────────────────────────────────────────────────
section('§1 合同分条（纯函数，无 IO）')

const SAMPLE_CONTRACT = `技术服务合同

第一条 服务内容
乙方为甲方提供软件系统的开发与维护服务，具体范围见附件一。

第二条 付款方式
甲方应在服务交付并经验收合格后 90 天内支付合同总价的 100%。

第三条 违约责任
任何一方违约的，应向对方支付合同总金额 50% 的违约金。

第四条 合同变更
乙方有权单方面变更服务内容，无需事先征得甲方同意。

第五条 保密义务
双方对因履行本合同知悉的商业秘密承担保密义务，保密期限为三年。

第六条 竞业限制
乙方离职后三年内不得从事与甲方业务相关的经营活动。
`

{
  const clauses = splitContract(SAMPLE_CONTRACT)
  check('★ 分出 6 条', clauses.length === 6, `实际 ${clauses.length} 条`)
  check('★ 第一条标题正确', clauses[0]?.title === '服务内容', `实际「${clauses[0]?.title}」`)
  check('★ 条款序号连续', clauses.every((c, i) => c.index === i + 1))
  check('★ 条款正文不含下一条的编号', !clauses[0]?.body.includes('第二条'))

  const noMark = splitContract('这是一段没有任何条款编号的文本。')
  check('★ 没有编号时整段当一条', noMark.length === 1 && noMark[0]?.title === '合同正文')

  const empty = splitContract('   \n  \n ')
  check('★ 空白输入返回空数组', empty.length === 0)

  check('★ 原文含「甲方」「乙方」等关键词（供预检用）',
    SAMPLE_CONTRACT.includes('甲方') && SAMPLE_CONTRACT.includes('乙方'))
}

// ─────────────────────────────────────────────────────────────
// §2 规则库 —— 确定性是硬要求
// ─────────────────────────────────────────────────────────────
section('§2 规则扫描（确定性，0 模型参与）')

{
  const clauses = splitContract(SAMPLE_CONTRACT)
  const hits = scanContractRules(clauses)

  const byId = new Map(hits.map((h) => [h.ruleId, h]))
  check('★ 命中「付款周期过长」（第二条 90 天）', byId.has('payment-cycle-too-long'),
    `实际命中: ${[...byId.keys()].join(', ')}`)
  check('★ 命中「违约金比例过高」（第三条 50%）', byId.has('penalty-ratio-too-high'))
  check('★ 命中「对方可单方变更」（第四条）', byId.has('unilateral-modification'))
  check('★ 命中「竞业限制期限过长」（第六条 三年）', byId.has('non-compete-too-long'))
  check('★ 命中「保密」不在规则库（常规条款不该被乱报）', !byId.has('confidentiality'))
  check('★ 命中项都带原文证据', hits.every((h) => h.evidence.length > 0))
  check('★ 命中项都有中文说明', hits.every((h) => h.reason.length >= 10))

  // ★★ 竞业限制的阈值边界 —— 恰好 2 年**合法**，不命中；3 年才命中
  //   （《劳动合同法》第24条：竞业限制期限不得超过二年）
  check('★★ 竞业限制恰好 2 年不命中（法律允许的上限）',
    !scanContractRules(splitContract(`第六条 竞业限制
乙方离职后两年内不得从事与甲方业务相关的经营活动。`)).some((h) => h.ruleId === 'non-compete-too-long'))
  check('★★ 竞业限制 3 年命中（中文数字也解析）',
    scanContractRules(splitContract(`第六条 竞业限制
乙方离职后三年内不得从事与甲方业务相关的经营活动。`)).some((h) => h.ruleId === 'non-compete-too-long'))

  // ★★★ 确定性：同输入必同输出
  const again = scanContractRules(splitContract(SAMPLE_CONTRACT))
  check('★★ 同样输入两次扫描结果完全一致（确定性）',
    JSON.stringify(hits) === JSON.stringify(again))

  // ★ 反向：不该命中的一律不命中
  const benign = splitContract(`第一条 付款方式
甲方应在交付后 30 天内支付合同总价的 100%。`)
  const benignHits = scanContractRules(benign)
  check('★ 30 天付款周期不该命中「过长」', !benignHits.some((h) => h.ruleId === 'payment-cycle-too-long'))
  check('★ 30% 违约金不该命中「过高」',
    !scanContractRules(splitContract(`第一条 违约责任
违约金为合同总额的 20%。`)).some((h) => h.ruleId === 'penalty-ratio-too-high'))

  // ★ 阈值边界：正好 60 天不命中，超过才命中
  check('★ 恰好 60 天不命中（阈值边界不含）',
    !scanContractRules(splitContract(`第一条 付款方式
甲方应在验收后 60 天内支付。`)).some((h) => h.ruleId === 'payment-cycle-too-long'))
  check('★ 61 天命中',
    scanContractRules(splitContract(`第一条 付款方式
甲方应在验收后 61 天内支付。`)).some((h) => h.ruleId === 'payment-cycle-too-long'))

  // ★ 保守：解析不了的数量不命中，宁可漏报不误报
  check('★ 「三个月」这类无法精确解析的写法不命中（宁漏勿误）',
    !scanContractRules(splitContract(`第一条 付款方式
甲方应在验收后三个月内支付。`)).some((h) => h.ruleId === 'payment-cycle-too-long'))

  check('★ 规则库非空且每条都有 id/name/reason',
    CONTRACT_RULES.length >= 5 && CONTRACT_RULES.every((r) => r.id && r.name && r.reason))
}

// ─────────────────────────────────────────────────────────────
// §3 ★★★ 引擎能力：script 步骤能消费上游结构化输出 ★★★
// ─────────────────────────────────────────────────────────────
section('§3 引擎能力：参数类型在步骤之间不变形')

{
  // 模拟 runner 的模板渲染：参数是字符串且整体是一个占位符
  const vars: TemplateVars = {
    input: {},
    stepOutputs: { read_contract: 'clauses' },
    stepValues: {
      read_contract: [
        { index: 1, title: '付款方式', body: '90 天内支付', offset: 0 },
      ],
    },
    output: {},
  }

  const rendered = renderTemplate('{{steps.read_contract.value}}', vars)
  check('★ 模板变量能解析到', rendered.missing.length === 0, `缺失: ${rendered.missing.join(', ')}`)
  check('★★ 渲染结果保留了原始数组（不是 JSON 字符串）',
    Array.isArray(rendered.raw),
    `实际类型: ${Array.isArray(rendered.raw) ? 'array' : typeof rendered.raw}`)
  check('★★ 原始数组内容完整',
    Array.isArray(rendered.raw) && rendered.raw[0]?.title === '付款方式')

  // 非占位符的字符串仍然走 stringify（不能被这个改动破坏）
  const mixed = renderTemplate('前缀 {{steps.read_contract.value}}', vars)
  check('★ 混合文本仍然渲染成字符串',
    typeof mixed.text === 'string' && mixed.text.startsWith('前缀'))
  check('★ 混合文本的 raw 为 undefined（不改变既有语义）', mixed.raw === undefined)

  // ★★★ 嵌套路径 —— 场景作者要能引用上游结构化输出的**某个字段**
  const objVars: TemplateVars = {
    input: {},
    stepOutputs: { scan_rules: 'rule_scan' },
    stepValues: {
      scan_rules: { hits: [{ ruleName: '付款周期过长' }], hitCount: 1, highCount: 0 },
    },
    output: {},
  }
  const nested = renderTemplate('{{steps.scan_rules.value.hits}}', objVars)
  check('★★ 嵌套路径能取到上游结构化输出的字段',
    nested.missing.length === 0 && nested.text.includes('付款周期过长'),
    `缺失: ${nested.missing.join(', ')}`)
  const nestedNum = renderTemplate('{{steps.scan_rules.value.highCount}}', objVars)
  check('★★ 嵌套路径能取到数值字段', nestedNum.text === '0')

  const badPath = renderTemplate('{{steps.scan_rules.value.nope}}', objVars)
  check('★★ 不存在的嵌套路径记为 missing（而不是渲染成 undefined）',
    badPath.missing.length === 1 && badPath.missing[0] === 'steps.scan_rules.value.nope')
}

// ─────────────────────────────────────────────────────────────
// §4 工具注册与离线作用域
// ─────────────────────────────────────────────────────────────
section('§4 工具注册与离线边界')

{
  check('★ split_contract 已注册', typeof BUILTIN_TOOLS['split_contract'] === 'function')
  check('★ scan_contract_rules 已注册', typeof BUILTIN_TOOLS['scan_contract_rules'] === 'function')

  check('★★ split_contract 在离线白名单里（否则 local-only 场景加载即失败）',
    toolNetworkScope('split_contract') === 'none')
  check('★★ scan_contract_rules 在离线白名单里',
    toolNetworkScope('scan_contract_rules') === 'none')

  // ★ 未登记的工具默认按 network 处理 —— 白名单语义
  check('★ 未登记工具默认视为 network（白名单语义）',
    toolNetworkScope('some_new_unknown_tool') === 'network')
}

// ─────────────────────────────────────────────────────────────
// §5 场景清单自身
// ─────────────────────────────────────────────────────────────
section('§5 场景清单的离线声明与结构')

{
  const manifestRaw = readFileSync(resolve(SCENARIO_DIR, 'manifest.yaml'), 'utf8')
  check('★ 声明 privacy: local-only', manifestRaw.includes('privacy: local-only'))
  check('★ 声明了 branch 步骤（验证引擎互斥路径）', /type:\s*branch/.test(manifestRaw))
  check('★ branch 指向 light_review / deep_review 两条互斥路径',
    manifestRaw.includes('light_review') && manifestRaw.includes('deep_review'))
  check('★ 用了 split_contract 与 scan_contract_rules 两个脚本工具',
    manifestRaw.includes('split_contract') && manifestRaw.includes('scan_contract_rules'))

  // ★ 离线校验必须能通过（用的是同一个函数）
  const steps = [
    { id: 'read_contract', type: 'script', tool: 'split_contract' },
    { id: 'scan_rules', type: 'script', tool: 'scan_contract_rules' },
    { id: 'export', type: 'script', tool: 'write_file' },
  ]
  const violations = checkScenarioOffline({
    id: 'contract-review',
    privacy: 'local-only',
    steps,
  })
  check('★★ 本场景通过离线校验（无违规）',
    violations.length === 0,
    violations.map((v) => `${v.stepId}:${v.reason}`).join(' | '))

  // ★ 反向：把联网工具塞进 local-only 场景必须被拦
  const violations2 = checkScenarioOffline({
    id: 'bad',
    privacy: 'local-only',
    steps: [{ id: 'leak', type: 'script', tool: 'http_post' }],
  })
  check('★★★ 联网工具混进 local-only 场景会被拦下',
    violations2.length === 1 && violations2[0]?.tool === 'http_post')
}

// ─────────────────────────────────────────────────────────────
// §6 工具层：scan_contract_rules 的入参契约
// ─────────────────────────────────────────────────────────────
section('§6 scan_contract_rules 工具的入参契约')

{
  const tool = BUILTIN_TOOLS['scan_contract_rules']!
  const clauses: ContractClause[] = splitContract(SAMPLE_CONTRACT)

  const res = (await tool({ clauses }, {
    grantedPaths: [],
    io: {} as never,
  })) as { hits: unknown[]; hitCount: number; highCount: number; scannedClauses: number }

  check('★ 返回命中项数组', Array.isArray(res.hits))
  check('★ 命中数 > 0', res.hitCount > 0)
  check('★ 高危项数 > 0', res.highCount > 0)
  check('★ 统计了扫描条款数', res.scannedClauses === clauses.length)

  // ★ 契约错误必须给出可读报错，而不是崩掉
  let msg = ''
  try {
    await tool({ clauses: 'not-an-array' }, { grantedPaths: [], io: {} as never })
  } catch (e) {
    msg = (e as Error).message
  }
  check('★★ 传入非数组时报错说清原因', msg.includes('clauses'), `实际: ${msg}`)
}

// ─────────────────────────────────────────────────────────────
// §6.5 collect_flagged_clauses —— 把命中条款的完整正文取回来
// ─────────────────────────────────────────────────────────────
section('§6.5 collect_flagged_clauses（完整正文回收）')

{
  const tool = BUILTIN_TOOLS['collect_flagged_clauses']!
  const clauses = splitContract(SAMPLE_CONTRACT)
  const scan = await BUILTIN_TOOLS['scan_contract_rules']!({ clauses }, {
    grantedPaths: [], io: {} as never,
  })

  const res = (await tool({ clauses, scan }, {
    grantedPaths: [], io: {} as never,
  })) as { flagged: Array<Record<string, unknown>>; text: string; count: number }

  check('★ 整理出待判定条款', res.count > 0)
  check('★ 每条都带完整正文（不是截断片段）',
    res.flagged.every((f) => String(f['body'] ?? '').length > 20))
  check('★ 每条都带命中的规则名',
    res.flagged.every((f) => Array.isArray(f['ruleNames']) && (f['ruleNames'] as string[]).length > 0))
  check('★ 拼好的文本包含全部待判定条款',
    res.flagged.every((f) => res.text.includes(String(f['title']))))
  check('★ 同一条款被多条规则命中时只出现一次（去重）',
    new Set(res.flagged.map((f) => f['clauseIndex'])).size === res.flagged.length)

  // ★ 参数契约错误必须给出可读报错
  let msg = ''
  try {
    await tool({ clauses, scan: 'x' }, { grantedPaths: [], io: {} as never })
  } catch (e) {
    msg = (e as Error).message
  }
  check('★★ scan 参数类型错误时报错说清原因', msg.includes('scan'), `实际: ${msg}`)
}

// ─────────────────────────────────────────────────────────────
// §7 场景包能被真实加载（离线校验 + 规则编译 + 模板解析）
// ─────────────────────────────────────────────────────────────
section('§7 场景包真实加载')

{
  const { loadScenario } = await import('../app/src/orchestrator/manifest-loader.ts')
  const { nodeScenarioSource } = await import('./test_host.ts')

  const scenariosRoot = resolve(__dirname, '../app/scenarios')
  const source = nodeScenarioSource(scenariosRoot)
  const scenario = await loadScenario('contract-review', {
    source,
    scenariosRoot,
  })

  check('★ 场景加载成功', scenario.manifest.id === 'contract-review')
  // ★★★ 断言要断言到**具体值**，不是「看起来对就行」
  //   实际是 9 步：读/扫描/整理/判定(branch)/轻量/导出(轻)/精查/导出(精)
  //   —— 两条互斥路径各自带一个 export，所以是 9 而不是 8。
  const expectedStepIds = [
    'read_contract', 'scan_rules', 'collect_flagged', 'judge_risk',
    'light_review', 'export_light',
    'analyze_clauses', 'deep_review', 'export_deep',
  ]
  check('★ 步骤数正确（9 步：读/扫描/整理/分支/轻量+导出/精查×3）',
    scenario.steps.length === expectedStepIds.length, `实际 ${scenario.steps.length} 步`)
  check('★★ 步骤 id 与顺序完全一致（防止步骤被悄悄删改）',
    JSON.stringify(scenario.steps.map((s) => s.id)) === JSON.stringify(expectedStepIds),
    `实际 ${JSON.stringify(scenario.steps.map((s) => s.id))}`)
  check('★ 含 branch 步骤',
    scenario.steps.some((s) => s.type === 'branch'))
  check('★ 输入预检配置已解析', !!scenario.preflight && scenario.preflight!.minChars === 100)

  const llmSteps = scenario.steps.filter((s) => s.type === 'llm')
  check('★ 三个 LLM 步骤的 schema 都解析成功',
    llmSteps.every((s) => s.type !== 'llm' || !!(s as never as { resolvedSchema?: unknown }).resolvedSchema))
  check('★ 业务规则全部编译成功',
    llmSteps.every((s) => s.type !== 'llm' || (s as never as { businessRules?: unknown[] }).businessRules!.length > 0))

  // ★★★ 最关键的一条：所有 prompt 模板的变量必须都能解析
  //   （引擎会在运行时才报错 —— 那是「运行时才发现」的典型）
  const vars = {
    input: { file: '/tmp/x.txt' },
    stepOutputs: {
      collect_flagged: 'flagged',
      scan_rules: 'rule_scan',
      clause_finding: 'clause_finding',
      deep_review: 'report',
    },
    stepValues: {
      collect_flagged: { flagged: [], text: '条款正文', count: 1 },
      scan_rules: { hits: [{ ruleName: '付款周期过长' }], hitCount: 1, highCount: 1 },
      clause_finding: [{ 条款类型: '付款与结算' }],
      deep_review: { 风险点: [], 谈判建议: [], 总体评价: 'x' },
    },
    output: { path: '/tmp/out.json' },
  }
  let unresolved: string[] = []
  for (const s of scenario.steps) {
    if (s.type !== 'llm') continue
    const r = renderTemplate(s.resolvedPrompt, vars)
    if (r.missing.length) unresolved.push(`${s.id}: ${r.missing.join(', ')}`)
  }
  check('★★★ 所有 prompt 模板变量都能解析（否则运行时才炸）',
    unresolved.length === 0, unresolved.join(' | '))
}
console.log('\n====================================================')
console.log(`通过 ${passed} / 失败 ${failed}`)
console.log('====================================================')

if (failed > 0) {
  console.error(`\n✗ ${failed} 项未通过`)
  process.exit(1)
}
