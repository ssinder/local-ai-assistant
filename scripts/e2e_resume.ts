/**
 * ★★★★★ 第二十轮：真实端到端验收 ★★★★★
 *
 * 【这个脚本验的是什么】
 *
 * 前十九轮的所有测试都是**分段验证**：
 *   - 单元测试验证「某个函数对某个输入返回什么」
 *   - 契约测试验证「某条接线存在」
 *   - 打包验证「能编译出二进制」
 *
 * 但**没有任何一个测试跑过完整的产品路径**：
 *   真实模型 → 真实 HTTP → 七道关口 → 真实文件读写 → 真实产出物。
 *
 * ★★ 为什么这件事非做不可：
 *   第十九轮已经吃过一次亏 ——
 *   `readAfterWrite` 定义了却从未被调用，**所有测试都绿**，
 *   但产品跑的是一条没有保护的路。
 *   「每段都对」推不出「整条路对」。
 *
 * 【本脚本刻意不做的事】
 *
 *   ★ 不 mock 任何东西。真实 llama-server、真实模型、真实文件。
 *   ★ 所以它需要引擎在跑（默认 http://127.0.0.1:8399）。
 *
 * 用法：
 *   cd app && node --experimental-strip-types ../scripts/e2e_resume.ts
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
// ★★★ 第三十五轮：真机验证 trace 收集（此前只有静态接线断言，运行时没验过）
import { TraceCollector, traceToJSONL } from '../app/src/orchestrator/trace.ts'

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
// 0. 准备：造一份真实的简历
// ─────────────────────────────────────────────────────────────

const RESUME = `张伟
所在城市：北京
邮箱：zhangwei@example.com

教育经历
2018-2022 就读于清华大学 计算机科学与技术专业，本科，2022年毕业
主修课程：数据结构、操作系统、数据库系统

工作经历
2022-至今 任职于字节跳动 高级后端开发工程师
负责推荐召回优化项目，使用 Go 与 Redis 提升召回率 30%
搭建微服务网关，日均处理请求 2 亿次

项目经历
推荐召回优化项目：基于向量检索与向量数据库的混合召回方案
在线特征平台项目：基于 Flink 的实时特征计算

专业技能
Go、Python、Java、MySQL、Redis、Kafka、Elasticsearch、Docker、Kubernetes
`

async function main(): Promise<void> {
  section('0. 准备')

  const workdir = mkdtempSync(join(tmpdir(), 'e2e-resume-'))
  const resumePath = join(workdir, 'resume.txt')
  const outPath = join(workdir, 'rewritten.json')
  writeFileSync(resumePath, RESUME, 'utf8')
  check('✓ 临时简历已就绪', readFileSync(resumePath, 'utf8').length > 30)

  // ── 引擎连通性 ──
  section('1. 引擎连通性')
  let engineOk = false
  try {
    const res = await fetch(`${BASE_URL}/health`, {
      headers: { Authorization: `Bearer ${API_KEY}` },
    })
    engineOk = res.ok
    check(`✓ 引擎在 ${BASE_URL} 响应`, res.ok, `HTTP ${res.status}`)
  } catch (e) {
    check(`✓ 引擎在 ${BASE_URL} 响应`, false, String(e))
  }
  if (!engineOk) {
    console.log('\n✗ 引擎未运行，终止端到端验收')
    process.exit(1)
  }

  // ── 场景包加载 ──
  section('2. 场景包加载')
  const scenario = await loadScenario('resume-rewrite', {
    source: nodeScenarioSource(SCENARIOS_ROOT),
    scenariosRoot: SCENARIOS_ROOT,
  })
  check('✓ 场景包加载成功', scenario.manifest.id === 'resume-rewrite', JSON.stringify(scenario.manifest.id))
  check('✓ 有 4 个步骤', scenario.steps.length === 4, `实际 ${scenario.steps.length}`)
  // ★ 场景包必须声明 local-only —— 「数据不出本机」是这个产品唯一不可退让的承诺
  check(
    '★ 场景包声明 privacy: local-only',
    scenario.manifest.privacy === 'local-only',
    String(scenario.manifest.privacy),
  )

  // ─────────────────────────────────────────────────────────────
  // 3. ★ 核心：跑完整链路（七道关口全部生效）
  // ─────────────────────────────────────────────────────────────
  section('3. 完整链路执行（七道关口）')

  const llm = new LLMClient({
    baseUrl: BASE_URL,
    apiKey: API_KEY,
    modelTier: 'small',
  })

  const io = nodeFileIO()
  const events: RunnerEvent[] = []
  const seen: string[] = []
  const collector = new TraceCollector('resume-rewrite')

  const runner = new Runner({
    // ★ 2026-12-10：门禁收紧后必须显式给出确认通道（本测试验的不是权限）
    confirm: async () => '允许',
    llm,
    tools: BUILTIN_TOOLS,
    io,
    input: { file: resumePath, target_role: '后端开发工程师' },
    output: { path: outPath },
    grantedPaths: [workdir],
    maxRetries: 2,
  })

  const t0 = Date.now()
  let result: Awaited<ReturnType<typeof runner.run>>
  try {
    result = await runner.run(scenario, (e) => {
      events.push(e)
      seen.push(e.type)
      collector.push(e) // ★ 真实运行时同时收集轨迹
    })
  } catch (e) {
    console.log(`  ✗ 执行抛错: ${String(e)}`)
    for (const ev of events) {
      console.log(`      [${ev.type}] ${JSON.stringify(ev).slice(0, 220)}`)
    }
    failed++
    summarize(passed, failed)
    process.exit(1)
  }
  const elapsed = ((Date.now() - t0) / 1000).toFixed(1)

  check(`✓ 执行成功（${elapsed}s）`, result.ok, JSON.stringify(result).slice(0, 300))
  check('✓ 产出了结果', result.finalValue !== undefined || result.steps.length > 0)

  console.log(`\n  事件序列（共 ${events.length} 条）:`)
  for (const ev of events) {
    const d = ev.detail ? ` — ${ev.detail.slice(0, 90)}` : ''
    console.log(`    · ${ev.type}${ev.stepId ? ` [${ev.stepId}]` : ''}${d}`)
  }

  // ── 关口 ①~③：语法 / schema / 业务规则 ──
  section('4. 断言：各道关口的状态')

  const stepStarts = events.filter((e) => e.type === 'step_start').length
  const stepOks = events.filter((e) => e.type === 'step_ok').length
  check('✓ 4 个步骤都启动了', stepStarts === 4, `实际 ${stepStarts}`)
  check('✓ 4 个步骤都成功', stepOks === 4, `实际 ${stepOks}`)

  const retries = events.filter((e) => e.type === 'step_retry').length
  console.log(`  · 重试次数: ${retries}${retries > 0 ? '（说明有关口拦下并重新生成）' : ''}`)

  const checkFails = events.filter((e) => e.type === 'check_fail').length
  const checkWarns = events.filter((e) => e.type === 'check_warn').length
  check(
    '✓ 没有致命校验失败（check_fail = 0）',
    checkFails === 0,
    `check_fail=${checkFails}`,
  )
  console.log(`  · 警告级提示: ${checkWarns}`)

  // ── 第三十五轮：真机轨迹采集验证 ──
  // ★ 此前只在 test_wiring 里静态断言「接线存在」，运行时从没验过
  //   trace 在真实模型 + 真实场景下是否真的产出合法数据。
  section('4.5 真机运行轨迹（trace）')
  const trace = collector.finish(result)
  const traceLine = traceToJSONL(trace)
  check('★ 轨迹事件数与真实事件一致', trace.events.length === events.length,
    `trace=${trace.events.length} events=${events.length}`)
  check('★ 轨迹步骤数与结果一致', trace.summary.steps === result.steps.length,
    `实际 ${trace.summary.steps}`)
  check('★ 轨迹可序列化为单行 JSONL', !traceLine.includes('\n') && traceLine.length > 0)
  // ★ 隐私红线（真机数据上验一次，不能只信单测）：
  //   简历原文、文件路径都不得进轨迹
  check('★ 真机轨迹不含简历原文', !traceLine.includes(RESUME.slice(0, 20)))
  check('★ 真机轨迹不含输出文件绝对路径', !traceLine.includes(outPath))
  console.log(`  · 轨迹摘要: 步骤 ${trace.summary.steps} / 重试 ${trace.summary.retries} / 检查拦下 ${trace.summary.checksFailed}`)

  // ── 关口 ⑤：输入预检 + 抽取阶段不得是空壳 ──
  // ★ 结果结构：RunResult.steps[] 里每步有 { stepId, value }
  const stepById = (id: string): any =>
    (result.steps as any[]).find((s) => s.stepId === id)?.value

  const profileObj = stepById('extract_profile') ?? {}
  const companyCount = Array.isArray(profileObj['公司']) ? profileObj['公司'].length : 0
  check('✓ 抽取到了工作经历（不是空壳）', companyCount >= 1, `公司数=${companyCount}`)

  const schoolCount = Array.isArray(profileObj['学校']) ? profileObj['学校'].length : 0
  check('✓ 抽取到了教育经历（不是空壳）', schoolCount >= 1, `学校数=${schoolCount}`)

  // ★ 断言抽取内容确实来自原文（不是编造）——
  //   这正是业务规则 `array_items_from_source` 在做的事，这里再独立验一次。
  check(
    '★ 抽取到的公司名确实出自原文',
    Array.isArray(profileObj['公司']) &&
      profileObj['公司'].every((c: any) => RESUME.replace(/\s+/g, '').includes(String(c).replace(/\s+/g, ''))),
    JSON.stringify(profileObj['公司']),
  )
  check(
    '★ 抽取到的学校名确实出自原文',
    Array.isArray(profileObj['学校']) &&
      profileObj['学校'].every((c: any) => RESUME.replace(/\s+/g, '').includes(String(c).replace(/\s+/g, ''))),
    JSON.stringify(profileObj['学校']),
  )

  // ── 关口 ⑦：产出物验收 + read-after-write ──
  section('5. 断言：产出物')
  let outRaw = ''
  try {
    outRaw = readFileSync(outPath, 'utf8')
  } catch {
    check('✓ 产出文件已写入', false, '读不到产出文件')
  }
  check('✓ 产出文件存在且非空', outRaw.length > 0, `长度=${outRaw.length}`)
  check('✓ 产出物不少于 50 字符（产出物验收门槛）', outRaw.length >= 50, `长度=${outRaw.length}`)
  check('✓ 产出物是合法 JSON', (() => {
    try {
      JSON.parse(outRaw)
      return true
    } catch {
      return false
    }
  })())

  // ★ 关键断言：产出物里不能有校验提示语泄漏
  check(
    '★ 产出物里没有校验提示语泄漏',
    !/未通过校验|请重试|检查失败|上一次输出/.test(outRaw),
    outRaw.slice(0, 200),
  )

  // ★ 内容层面：工作经历条数必须与原文一致（不能凭空编造或丢失）
  try {
    const parsed = JSON.parse(outRaw)
    const rewritten = parsed['工作经历']
    check('★ 产出物含「工作经历」数组', Array.isArray(rewritten), JSON.stringify(Object.keys(parsed)))
    if (Array.isArray(rewritten)) {
      check(
        '★ 改写后工作经历条数与抽取阶段一致',
        rewritten.length === companyCount,
        `抽取=${companyCount}，改写=${rewritten.length}`,
      )
      check(
        '★ 改写后公司名确实出自原文（不得凭空编造）',
        rewritten.every((w: any) =>
          RESUME.replace(/\s+/g, '').includes(String(w['公司'] ?? '').replace(/\s+/g, '')),
        ),
        JSON.stringify(rewritten.map((w: any) => w['公司'])),
      )
    }
    // ★ 岗位匹配度必须是合法枚举（业务规则 job_match_enum）
    check(
      '★ 岗位匹配度是 高/中/低 之一',
      ['高', '中', '低'].includes(parsed['岗位匹配度']),
      String(parsed['岗位匹配度']),
    )
    // ★ 改写说明不能是空壳（业务规则 explanation_not_empty）
    const notes = parsed['改写说明']
    check(
      '★ 改写说明非空且每条原因不少于 8 字',
      Array.isArray(notes) &&
        notes.length > 0 &&
        notes.every((n: any) => String(n['原因'] ?? '').trim().length >= 8),
      JSON.stringify(notes).slice(0, 200),
    )
  } catch {
    /* 上面已断言 JSON 合法 */
  }

  // ── 关口 ⑥：全局一致性审计（由 runner 在结束时执行）──
  section('6. 断言：全局一致性')
  const sawScenarioEnd = seen.includes('scenario_end')
  check('✓ 流程正常结束（scenario_end）', sawScenarioEnd, seen.join(', '))

  console.log(`\n  最终结果摘要:`)
  console.log(`    输出文件: ${outPath}`)
  console.log(`    文件大小: ${outRaw.length} 字符`)
  if (outRaw) {
    console.log(`    内容预览: ${outRaw.slice(0, 300).replace(/\n/g, ' ')}...`)
  }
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

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
