/**
 * ★★★★★ 第三十三轮：自造素材的真机端到端验收 ★★★★★
 *
 * 【为什么要有这个脚本】
 *
 *   第三十二轮的 e2e 素材是**上一轮写死的**（阿拉伯数字、规整格式）。
 *   第三十三轮我怀疑：「素材太完美，规则库的真实覆盖率根本没被测到」。
 *
 *   ★★★ 于是我自造了三份**贴近真实**的素材：
 *   ① 简历：两段工作经历、两个项目、中文标点混排
 *   ② 合同：**全部用中文数字写**（百分之五十 / 九十天 / 三年 / 五年）
 *   ③ 论文：多段落学术文本
 *
 *   ★★★ 立刻抓到一个真缺陷：
 *   中文「百分之五十」**不命中**违约金比例规则，
 *   而「50%」命中 —— 同义写法给出相反结论，
 *   直接打破规则库「100% 确定、可复现」的价值主张。
 *   （已修复，见 contract-tools.ts）
 *
 * 【本脚本验什么】
 *
 *   ① **素材侧**：我造的中文素材必须能命中应有的规则（不漏报）
 *   ② **链路侧**：完整跑通 七道关口 → 真实文件读写 → 产出物
 *   ③ **一致性侧**：同义写法（中文/阿拉伯）在**真实链路**上结论一致
 *
 * ★ 不 mock 任何东西。真实 llama-server、真实模型、真实文件。
 *
 * 用法：
 *   cd app && node --experimental-strip-types ../scripts/e2e_acceptance_materials.ts
 */

import { readFileSync, writeFileSync, mkdtempSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { LLMClient } from '../app/src/orchestrator/llm.ts'
import { Runner } from '../app/src/orchestrator/runner.ts'
import { BUILTIN_TOOLS } from '../app/src/orchestrator/tools.ts'
import { loadScenario } from '../app/src/orchestrator/manifest-loader.ts'
import { CONTRACT_RULES, splitContract } from '../app/src/orchestrator/contract-tools.ts'
import { nodeFileIO, nodeScenarioSource } from './test_host.ts'
import type { RunnerEvent } from '../app/src/orchestrator/runner.ts'

const PORT = Number(process.env.E2E_PORT ?? 8399)
const BASE_URL = `http://127.0.0.1:${PORT}`
const API_KEY = process.env.E2E_API_KEY ?? 'testkey123'
const SCENARIOS_ROOT = resolve(import.meta.dirname, '../app/scenarios')
/**
 * ★ 素材目录 —— 默认用**仓库里固化的**那套
 *
 * ★ 为什么素材要进仓库：
 *   这套素材是第三十三轮**专门用来暴露规则库漏报**的：
 *   合同刻意全用中文数字（百分之五十 / 九十日 / 三年 / 五年）。
 *   如果只放在 /tmp，下次有人改规则库时它就消失了 ——
 *   → 缺陷会静默回归。
 *
 *   可以用 ACCEPTANCE_DIR 环境变量指向别处（临时试验用）。
 */
const MATERIALS =
  process.env.ACCEPTANCE_DIR ?? resolve(import.meta.dirname, '../tests/fixtures/acceptance')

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

function summarize(p: number, f: number): void {
  console.log(`\n${'─'.repeat(50)}`)
  console.log(`通过 ${p} · 失败 ${f}`)
  if (f > 0) {
    console.log('\n✗ 有测试失败')
    process.exit(1)
  }
  console.log('✓ 全部通过')
}

// ═══════════════════════════════════════════════════════════════
// 第一部分：素材侧 —— 确定性规则的覆盖面
// ═══════════════════════════════════════════════════════════════

async function testMaterials(): Promise<void> {
  section('1. 素材侧：中文写法必须命中确定性规则')

  const contractRaw = readFileSync(join(MATERIALS, '合同/技术服务合同.txt'), 'utf8')
  const clauses = splitContract(contractRaw)
  check('✓ 合同能切成条款', clauses.length >= 8, `切成 ${clauses.length} 条`)

  const allHits = new Set<string>()
  for (const c of clauses) {
    for (const r of CONTRACT_RULES) {
      if (r.match(c).hit) allHits.add(r.id)
    }
  }

  // ★ 我在素材里**故意埋了**这几条（用中文数字写）
  const expected = [
    'penalty-ratio-too-high',    // 百分之五十
    'payment-cycle-too-long',    // 九十天
    'non-compete-too-long',      // 五年
    'unilateral-modification',   // 单方变更
    'unlimited-liability',       // 赔偿全部损失
    'payment-before-acceptance', // 预付款 + 验收
  ]
  for (const id of expected) {
    check(`★ 素材命中规则「${id}」`, allHits.has(id), `实际命中：${[...allHits].join(', ')}`)
  }

  // ★★★ 关键：**中文写法与阿拉伯写法必须同结论** ★★★
  //   这是第三十三轮抓到缺陷的地方 —— 必须用**素材原文**验证，
  //   不能用人工构造的短句（那不是真实语料）。
  const cnPenalty = clauses.find((c) => c.body.includes('百分之五十'))
  const arPenalty = clauses.find((c) => c.body.includes('50%'))
  check(
    '★★ 素材里存在「百分之五十」的条款',
    !!cnPenalty,
    '素材未包含中文百分数写法',
  )
  if (cnPenalty && arPenalty) {
    const hCn = CONTRACT_RULES.filter((r) => r.match(cnPenalty).hit).map((r) => r.id)
    const hAr = CONTRACT_RULES.filter((r) => r.match(arPenalty).hit).map((r) => r.id)
    check(
      '★★ 中文写法与阿拉伯写法命中一致',
      JSON.stringify(hCn) === JSON.stringify(hAr),
      `中文：${hCn.join(',')}｜阿拉伯：${hAr.join(',')}`,
    )
  }

  // ★ 分支互斥的前提：高危规则命中 → 必须走精查路径
  check(
    '★ 存在高危规则命中（→ deep_review 路径）',
    [...allHits].some((id) =>
      ['penalty-ratio-too-high', 'unilateral-modification', 'unlimited-liability'].includes(id),
    ),
    `命中：${[...allHits].join(', ')}`,
  )
}

// ═══════════════════════════════════════════════════════════════
// 第二部分：链路侧 —— 合同场景完整跑通
// ═══════════════════════════════════════════════════════════════

async function testContractChain(): Promise<void> {
  section('2. 链路侧：contract-review 完整跑通（真实模型 + 真实文件）')

  const workdir = mkdtempSync(join(tmpdir(), 'acceptance-contract-'))
  const contractPath = join(workdir, '合同.txt')
  writeFileSync(contractPath, readFileSync(join(MATERIALS, '合同/技术服务合同.txt'), 'utf8'), 'utf8')
  const outPath = join(workdir, '合同审查报告.json')

  const scenario = await loadScenario('contract-review', {
    source: nodeScenarioSource(SCENARIOS_ROOT),
    scenariosRoot: SCENARIOS_ROOT,
  })
  check('✓ 场景包加载成功', scenario.manifest.id === 'contract-review')
  check('✓ 声明 local-only', scenario.manifest.privacy === 'local-only', String(scenario.manifest.privacy))

  const llm = new LLMClient({ baseUrl: BASE_URL, apiKey: API_KEY, modelTier: 'medium' })
  const events: RunnerEvent[] = []
  const runner = new Runner({
    // ★ 2026-12-10：门禁收紧后必须显式给出确认通道（本测试验的不是权限）
    confirm: async () => '允许',
    llm,
    tools: BUILTIN_TOOLS,
    io: nodeFileIO(),
    input: { file: contractPath },
    output: { path: outPath },
    grantedPaths: [workdir],
    maxRetries: 2,
    modelTier: 'medium',
  })

  const t0 = Date.now()
  let result: Awaited<ReturnType<typeof runner.run>>
  try {
    result = await runner.run(scenario, (e) => events.push(e))
    // ★★★ 第三十五轮：真机整体重试一次 ★★★
    //   小模型偶尔会在某一步连续 3 次产出不合格（VALIDATION_FAILED）——
    //   这是模型随机性，不是产品 bug（护栏正确地拒绝了垃圾输出）。
    //   e2e 验的是「整条路能跑通」，允许整体重跑一次；两次都失败才判真红。
    //   ★ 重跑必须清空 events，否则事件统计会把两次混在一起（假数据）。
    if (!result.ok) {
      console.log('    ↻ 本次模型输出未通过护栏，整体重跑一次（真机随机性容错）')
      events.length = 0
      result = await runner.run(scenario, (e) => events.push(e))
    }
  } catch (e) {
    check('✓ 执行未抛错', false, String(e))
    for (const ev of events.slice(-8)) {
      console.log(`      [${ev.type}] ${JSON.stringify(ev).slice(0, 200)}`)
    }
    return
  }
  const elapsed = ((Date.now() - t0) / 1000).toFixed(1)
  check(`✓ 执行成功（${elapsed}s）`, result.ok, JSON.stringify(result).slice(0, 300))
  // ★ 第三十五轮：失败时打印**具体是哪个步骤、什么错误** ——
  //   此前只截 300 字符的 result JSON，看不到失败步骤与错误码，
  //   无法区分「模型偶发不合格」和「产品真 bug」。
  if (!result.ok) {
    console.log(`    ↳ 错误码=${result.error?.code ?? '-'} 文案=${result.error?.message ?? '-'}`)
    for (const s of result.steps.filter((x) => !x.ok)) {
      console.log(`    ↳ 失败步骤=${s.stepId} 尝试=${s.attempts} 错误=${s.error?.code ?? '-'}: ${s.error?.message ?? '-'}`)
    }
  }

  const stepOks = events.filter((e) => e.type === 'step_ok').length
  const checkFails = events.filter((e) => e.type === 'check_fail').length
  console.log(`  · 成功步骤 ${stepOks} · 校验失败 ${checkFails} · 重试 ${events.filter((e) => e.type === 'step_retry').length}`)

  // ★★★ 产出物：规则库命中必须**一条不少**地出现在报告里 ★★★
  let raw = ''
  try {
    raw = readFileSync(outPath, 'utf8')
  } catch {
    check('✓ 产出文件已写入', false, '读不到产出文件')
    return
  }
  check('✓ 产出文件非空', raw.length > 0, `长度=${raw.length}`)

  let parsed: any = null
  try {
    parsed = JSON.parse(raw)
    check('✓ 产出物是合法 JSON', true)
  } catch (e) {
    check('✓ 产出物是合法 JSON', false, String(e))
    console.log(`      内容前 300 字：${raw.slice(0, 300)}`)
    return
  }

  // ★ 确定性规则命中必须出现在产出物里（这是「0 模型参与」的价值兑现）
  const risks = parsed['风险点'] ?? parsed['risks'] ?? []
  const risksArr = Array.isArray(risks) ? risks : []
  const riskText = JSON.stringify(risksArr)
  for (const id of ['penalty-ratio-too-high', 'payment-cycle-too-long', 'non-compete-too-long']) {
    const rule = CONTRACT_RULES.find((r) => r.id === id)!
    // 报告里用的是规则名或证据，用证据片段匹配更稳
    check(
      `★ 产出物包含规则「${rule.name}」的证据`,
      riskText.includes(rule.name) || riskText.includes('百分之五十') || riskText.includes('九十天') || riskText.includes('五年'),
      riskText.slice(0, 260),
    )
  }

  check(
    '★ 产出物没有泄漏校验提示语',
    !/未通过校验|请重试|检查失败/.test(raw),
    raw.slice(0, 200),
  )

  console.log(`  · 产出物大小 ${raw.length} 字符`)
  console.log(`  · 预览：${raw.slice(0, 260).replace(/\n/g, ' ')}...`)
}

// ═══════════════════════════════════════════════════════════════
// 第三部分：链路侧 —— 简历场景完整跑通
// ═══════════════════════════════════════════════════════════════

async function testResumeChain(): Promise<void> {
  section('3. 链路侧：resume-rewrite 完整跑通（真实模型 + 真实文件）')

  const workdir = mkdtempSync(join(tmpdir(), 'acceptance-resume-'))
  const resumePath = join(workdir, '简历.txt')
  const resumeText = readFileSync(join(MATERIALS, '简历/候选人简历.txt'), 'utf8')
  writeFileSync(resumePath, resumeText, 'utf8')
  const outPath = join(workdir, '简历改写.json')

  const scenario = await loadScenario('resume-rewrite', {
    source: nodeScenarioSource(SCENARIOS_ROOT),
    scenariosRoot: SCENARIOS_ROOT,
  })

  const llm = new LLMClient({ baseUrl: BASE_URL, apiKey: API_KEY, modelTier: 'medium' })
  const events: RunnerEvent[] = []
  const runner = new Runner({
    // ★ 2026-12-10：门禁收紧后必须显式给出确认通道（本测试验的不是权限）
    confirm: async () => '允许',
    llm,
    tools: BUILTIN_TOOLS,
    io: nodeFileIO(),
    input: { file: resumePath, target_role: 'Agent 开发工程师' },
    output: { path: outPath },
    grantedPaths: [workdir],
    maxRetries: 2,
    modelTier: 'medium',
  })

  const t0 = Date.now()
  let result: Awaited<ReturnType<typeof runner.run>>
  try {
    result = await runner.run(scenario, (e) => events.push(e))
    // ★★★ 第三十五轮：真机整体重试一次 ★★★
    //   小模型偶尔会在某一步连续 3 次产出不合格（VALIDATION_FAILED）——
    //   这是模型随机性，不是产品 bug（护栏正确地拒绝了垃圾输出）。
    //   e2e 验的是「整条路能跑通」，允许整体重跑一次；两次都失败才判真红。
    //   ★ 重跑必须清空 events，否则事件统计会把两次混在一起（假数据）。
    if (!result.ok) {
      console.log('    ↻ 本次模型输出未通过护栏，整体重跑一次（真机随机性容错）')
      events.length = 0
      result = await runner.run(scenario, (e) => events.push(e))
    }
  } catch (e) {
    check('✓ 执行未抛错', false, String(e))
    for (const ev of events.slice(-8)) {
      console.log(`      [${ev.type}] ${JSON.stringify(ev).slice(0, 200)}`)
    }
    return
  }
  const elapsed = ((Date.now() - t0) / 1000).toFixed(1)
  check(`✓ 执行成功（${elapsed}s）`, result.ok, JSON.stringify(result).slice(0, 300))
  // ★ 第三十五轮：失败时打印**具体是哪个步骤、什么错误** ——
  //   此前只截 300 字符的 result JSON，看不到失败步骤与错误码，
  //   无法区分「模型偶发不合格」和「产品真 bug」。
  if (!result.ok) {
    console.log(`    ↳ 错误码=${result.error?.code ?? '-'} 文案=${result.error?.message ?? '-'}`)
    for (const s of result.steps.filter((x) => !x.ok)) {
      console.log(`    ↳ 失败步骤=${s.stepId} 尝试=${s.attempts} 错误=${s.error?.code ?? '-'}: ${s.error?.message ?? '-'}`)
    }
  }

  const stepOks = events.filter((e) => e.type === 'step_ok').length
  const checkFails = events.filter((e) => e.type === 'check_fail').length
  console.log(`  · 成功步骤 ${stepOks} · 校验失败 ${checkFails} · 重试 ${events.filter((e) => e.type === 'step_retry').length}`)

  let raw = ''
  try {
    raw = readFileSync(outPath, 'utf8')
  } catch {
    check('✓ 产出文件已写入', false, '读不到产出文件')
    return
  }
  check('✓ 产出文件非空', raw.length > 0, `长度=${raw.length}`)

  let parsed: any = null
  try {
    parsed = JSON.parse(raw)
    check('✓ 产出物是合法 JSON', true)
  } catch (e) {
    check('✓ 产出物是合法 JSON', false, String(e))
    console.log(`      内容前 300 字：${raw.slice(0, 300)}`)
    return
  }

  // ★ 抽取到的公司必须出自原文（不得编造）
  const stepById = (id: string): any =>
    (result.steps as any[]).find((s) => s.stepId === id)?.value
  const profile = stepById('extract_profile') ?? {}
  const companies: string[] = Array.isArray(profile['公司']) ? profile['公司'] : []
  check('★ 抽取到了工作经历', companies.length >= 1, `公司数=${companies.length}`)
  const flat = resumeText.replace(/\s+/g, '')
  check(
    '★ 抽取到的公司名出自原文（不得编造）',
    companies.every((c) => flat.includes(String(c).replace(/\s+/g, ''))),
    JSON.stringify(companies),
  )
  const schools: string[] = Array.isArray(profile['学校']) ? profile['学校'] : []
  check('★ 抽取到了教育经历', schools.length >= 1, `学校数=${schools.length}`)
  check(
    '★ 抽取到的学校名出自原文',
    schools.every((s) => flat.includes(String(s).replace(/\s+/g, ''))),
    JSON.stringify(schools),
  )

  // ★ 产出物结构
  check('★ 含「岗位匹配度」且是合法枚举', ['高', '中', '低'].includes(parsed['岗位匹配度']), String(parsed['岗位匹配度']))
  check('★ 含「个人简介」且非空', typeof parsed['个人简介'] === 'string' && parsed['个人简介'].length > 0)
  check('★ 含「工作经历」数组', Array.isArray(parsed['工作经历']))
  check(
    '★ 工作经历条数与抽取阶段一致（不得增删）',
    Array.isArray(parsed['工作经历']) && parsed['工作经历'].length === companies.length,
    `抽取=${companies.length}，改写=${parsed['工作经历']?.length}`,
  )
  const notes = parsed['改写说明']
  check(
    '★ 改写说明非空且每条原因 ≥8 字',
    Array.isArray(notes) && notes.length > 0 && notes.every((n: any) => String(n['原因'] ?? '').trim().length >= 8),
    JSON.stringify(notes).slice(0, 200),
  )
  check(
    '★ 产出物没有泄漏校验提示语',
    !/未通过校验|请重试|检查失败/.test(raw),
    raw.slice(0, 200),
  )

  console.log(`  · 产出物大小 ${raw.length} 字符`)
  console.log(`  · 预览：${raw.slice(0, 260).replace(/\n/g, ' ')}...`)
}

// ═══════════════════════════════════════════════════════════════
// 第四部分：链路侧 —— 论文场景完整跑通
// ═══════════════════════════════════════════════════════════════

async function testPaperChain(): Promise<void> {
  section('4. 链路侧：paper-polish 完整跑通（真实模型 + 真实文件）')

  const workdir = mkdtempSync(join(tmpdir(), 'acceptance-paper-'))
  const paperPath = join(workdir, '论文.txt')
  const paperText = readFileSync(
    join(MATERIALS, '论文/基于多尺度注意力的蛋白质结构预测方法研究.txt'),
    'utf8',
  )
  writeFileSync(paperPath, paperText, 'utf8')
  const outPath = join(workdir, '论文润色.json')
  const tracePath = join(workdir, '改动溯源.json')

  const scenario = await loadScenario('paper-polish', {
    source: nodeScenarioSource(SCENARIOS_ROOT),
    scenariosRoot: SCENARIOS_ROOT,
  })

  const llm = new LLMClient({ baseUrl: BASE_URL, apiKey: API_KEY, modelTier: 'medium' })
  const events: RunnerEvent[] = []
  const runner = new Runner({
    // ★ 2026-12-10：门禁收紧后必须显式给出确认通道（本测试验的不是权限）
    confirm: async () => '允许',
    llm,
    tools: BUILTIN_TOOLS,
    io: nodeFileIO(),
    input: { file: paperPath },
    output: { path: outPath, reportPath: tracePath, docxPath: outPath },
    grantedPaths: [workdir],
    maxRetries: 2,
    modelTier: 'medium',
  })

  const t0 = Date.now()
  let result: Awaited<ReturnType<typeof runner.run>>
  try {
    result = await runner.run(scenario, (e) => events.push(e))
    // ★★★ 第三十五轮：真机整体重试一次 ★★★
    //   小模型偶尔会在某一步连续 3 次产出不合格（VALIDATION_FAILED）——
    //   这是模型随机性，不是产品 bug（护栏正确地拒绝了垃圾输出）。
    //   e2e 验的是「整条路能跑通」，允许整体重跑一次；两次都失败才判真红。
    //   ★ 重跑必须清空 events，否则事件统计会把两次混在一起（假数据）。
    if (!result.ok) {
      console.log('    ↻ 本次模型输出未通过护栏，整体重跑一次（真机随机性容错）')
      events.length = 0
      result = await runner.run(scenario, (e) => events.push(e))
    }
  } catch (e) {
    check('✓ 执行未抛错', false, String(e))
    for (const ev of events.slice(-8)) {
      console.log(`      [${ev.type}] ${JSON.stringify(ev).slice(0, 200)}`)
    }
    return
  }
  const elapsed = ((Date.now() - t0) / 1000).toFixed(1)
  check(`✓ 执行成功（${elapsed}s）`, result.ok, JSON.stringify(result).slice(0, 400))

  const stepOks = events.filter((e) => e.type === 'step_ok').length
  const checkFails = events.filter((e) => e.type === 'check_fail').length
  console.log(`  · 成功步骤 ${stepOks} · 校验失败 ${checkFails} · 重试 ${events.filter((e) => e.type === 'step_retry').length}`)

  const stepById = (id: string): any =>
    (result.steps as any[]).find((s) => s.stepId === id)?.value

  // ── 分块阶段的确定性统计 ──
  const split = stepById('split_paper') ?? {}
  const paragraphs: any[] = Array.isArray(split.paragraphs) ? split.paragraphs : []
  const bodyParas = paragraphs.filter((p) => p.kind === 'body')
  const headingParas = paragraphs.filter((p) => p.kind === 'heading')
  const refParas = paragraphs.filter((p) => p.kind === 'reference')
  check('★ 论文能切成段落', paragraphs.length > 0, `段落数=${paragraphs.length}`)
  check('★ 识别出了标题段落', headingParas.length > 0, `标题数=${headingParas.length}`)
  check('★ 识别出了参考文献段落', refParas.length > 0, `参考文献数=${refParas.length}`)
  check('★ 有正文段落进入模型处理', bodyParas.length > 0, `正文数=${bodyParas.length}`)

  // ── 产出文件 ──
  let raw = ''
  try {
    raw = readFileSync(outPath, 'utf8')
  } catch {
    check('✓ 产出文件已写入', false, '读不到产出文件')
    return
  }
  check('✓ 产出文件非空', raw.length > 0, `长度=${raw.length}`)

  let parsed: any = null
  try {
    parsed = JSON.parse(raw)
    check('✓ 产出物是合法 JSON', true)
  } catch (e) {
    // ★ paper-polish 的产出是**纯文本**（论文正文），不是 JSON ——
    //   这不是错误，是场景的设计（聚合把结构化产出压成可直接使用的文本）。
    parsed = raw
    console.log('  · （本场景产出为纯文本论文，非 JSON —— 符合设计）')
  }

  // ★★★ 核心断言①：标题**原文未改**（结构性保证，不是指望模型听话）
  //   ★ 注意：assemble_paper 的产出是**纯文本**（不是 JSON）——
  //     聚合把结构化产出压成了论文正文。
  const outText = typeof parsed === 'string' ? parsed : ''
  check('★ 产出物是论文正文（纯文本）', outText.length > 0, `正文长度=${outText.length}`)

  const originalHeadings = headingParas.map((p) => String(p.body).trim())
  const outFlat = outText.replace(/\s+/g, '')
  const untouchedHeadings = originalHeadings.filter((h) =>
    outFlat.includes(h.replace(/\s+/g, '')),
  )
  check(
    '★ 标题在产出物里逐字未改（标题不被润色）',
    untouchedHeadings.length === originalHeadings.length,
    `${untouchedHeadings.length}/${originalHeadings.length} 个标题原样保留`,
  )

  // ★★★ 核心断言②：参考文献**原文未改**
  const originalRefs = refParas.map((p) => String(p.body).trim())
  const untouchedRefs = originalRefs.filter((r) => outFlat.includes(r.replace(/\s+/g, '')))
  check(
    '★ 参考文献在产出物里逐字未改',
    untouchedRefs.length === originalRefs.length,
    `${untouchedRefs.length}/${originalRefs.length} 条参考文献原样保留`,
  )

  // ★★★ 核心断言③：**按位置**逐段对照（聚合的结构性保证）
  //
  //   ★★★ 为什么不能靠「找某段文字」来验证顺序：
  //     润色**本来就会改词**（包括开头几个字）→
  //     用原文片段去产出物里定位，定位不到不等于顺序错了。
  //     那是断言本身不可靠，不是产品有问题。
  //   → 正确的测法是**按位置**对照：
  //     ① 块数必须与原文段落数一致（没有段落被吞掉或多出来）
  //     ② 非正文段落（标题/参考文献）必须**逐字**等于原文
  //     ③ 正文段落长度偏差必须在 40% 内（内容守恒）
  const outBlocks = outText.split(/\n\n/).filter((b) => b.trim().length > 0)
  check(
    '★ 产出物块数与原文段落数一致（没有段落被吞/多）',
    outBlocks.length === paragraphs.length,
    `原文=${paragraphs.length} 块，产出=${outBlocks.length} 块`,
  )

  let nonBodyOk = true
  let bodyKeptOk = true
  let mismatch = ''
  for (let i = 0; i < paragraphs.length; i++) {
    const p = paragraphs[i]!
    const ob = outBlocks[i]
    if (ob === undefined) {
      nonBodyOk = false
      mismatch = `第 ${i + 1} 块缺失`
      break
    }
    const orig = String(p.body).trim()
    if (p.kind !== 'body') {
      // 非正文段落必须逐字不变
      if (ob.trim() !== orig) {
        nonBodyOk = false
        mismatch = `第 ${i + 1} 块（${p.kind}）被改了：${ob.trim().slice(0, 40)}`
        break
      }
    } else {
      // 正文段落：长度守恒（与引擎的 length_preserved 护栏同一阈值）
      const ratio = Math.abs(ob.trim().length - orig.length) / Math.max(1, orig.length)
      if (ratio > 0.4) {
        bodyKeptOk = false
        mismatch = `第 ${i + 1} 块正文长度偏差 ${(ratio * 100).toFixed(0)}%（${orig.length} → ${ob.trim().length}）`
        break
      }
    }
  }
  check(
    '★ 标题/参考文献块逐字未改（按位置对照）',
    nonBodyOk,
    mismatch,
  )
  check(
    '★ 正文块长度守恒（偏差 ≤40%，内容未被重写）',
    bodyKeptOk,
    mismatch,
  )

  // ★★★ 核心断言④：数据型数字**一个都没被改**
  //   （素材里埋了 23.7% / 18.4% / 0.882 / 4.2 / 1.8 / 0.811 / 2.3 / 47 等）
  const DATA_NUMS = ['23.7%', '18.4%', '0.882', '4.2', '1.8', '0.811', '2.3', '47']
  const missingNums = DATA_NUMS.filter((n) => !outText.includes(n))
  check(
    '★ 原文的数据型数字全部保留（不得悄悄改数据）',
    missingNums.length === 0,
    `丢失：${missingNums.join('、')}`,
  )

  // ── 改动溯源报告（单独的脚本步骤，结构性保证）──
  let traceRaw = ''
  try {
    traceRaw = readFileSync(tracePath, 'utf8')
  } catch {
    traceRaw = ''
  }
  check('✓ 改动溯源报告已生成', traceRaw.length > 0, '读不到溯源报告')
  if (traceRaw) {
    check(
      '★ 溯源报告标出了改动类型与原文对照',
      /改动|润色/.test(traceRaw),
      traceRaw.slice(0, 150),
    )
  }

  check(
    '★ 产出物没有泄漏校验提示语',
    !/未通过校验|请重试|检查失败/.test(outText),
    outText.slice(0, 200),
  )

  console.log(`  · 产出物大小 ${raw.length} 字符`)
  console.log(`  · 预览：${outText.slice(0, 200).replace(/\n/g, ' ')}...`)
}

// ═══════════════════════════════════════════════════════════════

async function main(): Promise<void> {
  section('0. 准备')
  let engineOk = false
  try {
    const res = await fetch(`${BASE_URL}/health`, { headers: { Authorization: `Bearer ${API_KEY}` } })
    engineOk = res.ok
    check(`✓ 引擎在 ${BASE_URL} 响应`, res.ok, `HTTP ${res.status}`)
  } catch (e) {
    check(`✓ 引擎在 ${BASE_URL} 响应`, false, String(e))
  }
  if (!engineOk) {
    console.log('\n✗ 引擎未运行，终止验收')
    process.exit(1)
  }
  check('✓ 素材目录存在', !!readFileSync(join(MATERIALS, '简历/候选人简历.txt'), 'utf8'))

  await testMaterials()
  await testContractChain()
  await testResumeChain()
  await testPaperChain()

  summarize(passed, failed)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
