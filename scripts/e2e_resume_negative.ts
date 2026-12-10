/**
 * ★★★★★ 第二十轮：端到端**反向**验收 ★★★★★
 *
 * 【为什么必须有这个文件】
 *
 * 第十八轮最重要的教训：
 *   `readAfterWrite` **定义了却从未被调用**，而**所有测试都是绿的**。
 *   原因很简单 —— 那些测试只测「通过路径」。
 *
 *   一个只会放行的自检是**假保护**：
 *   它在你希望它拦住的时候不会拦，你却因为「测试全绿」而相信它。
 *
 * → 所以每个关口都必须有一条「构造它该拒绝的输入」的测试。
 *
 * 【本文件验的是什么】
 *
 *   用**真实模型 + 真实链路**，构造四类坏输入，验证关口真的会拦：
 *     ① 空文件       → 输入预检（关口⑤）应拦
 *     ② 乱码文件     → 输入预检（关口⑤）应拦
 *     ③ 内容空洞的原文 → 合理性校验（关口④）应拦
 *     ④ 越权路径     → 授权检查应拦
 *
 * 用法：
 *   cd app && node --experimental-strip-types ../scripts/e2e_resume_negative.ts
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

/**
 * 跑一次场景，返回事件与结果
 *
 * ★ 刻意**不 mock 任何东西** —— 真实模型、真实文件、真实关口。
 */
async function runScenario(
  scenario: Awaited<ReturnType<typeof loadScenario>>,
  inputPath: string,
  outPath: string,
  grantedPaths: string[],
): Promise<{ events: RunnerEvent[]; ok: boolean; error?: string; value?: unknown }> {
  const llm = new LLMClient({ baseUrl: BASE_URL, apiKey: API_KEY, modelTier: 'small' })
  const io = nodeFileIO()
  const events: RunnerEvent[] = []

  const runner = new Runner({
    // ★ 2026-12-10：门禁收紧后必须显式给出确认通道（本测试验的不是权限）
    confirm: async () => '允许',
    llm,
    tools: BUILTIN_TOOLS,
    io,
    input: { file: inputPath, target_role: '后端开发工程师' },
    output: { path: outPath },
    grantedPaths,
    maxRetries: 1, // ★ 反向测试要快：重试 1 次就够看关口是否触发
  })

  try {
    const r = await runner.run(scenario, (e) => events.push(e))
    return { events, ok: r.ok, error: r.error?.message, value: r.finalValue }
  } catch (e) {
    return { events, ok: false, error: String(e) }
  }
}

function hasBlock(events: RunnerEvent[]): boolean {
  return (
    events.some((e) => e.type === 'step_fail') ||
    events.some((e) => e.type === 'check_fail') ||
    events.some((e) => e.type === 'step_retry')
  )
}

async function main(): Promise<void> {
  const workdir = mkdtempSync(join(tmpdir(), 'e2e-neg-'))
  const scenario = await loadScenario('resume-rewrite', {
    source: nodeScenarioSource(SCENARIOS_ROOT),
    scenariosRoot: SCENARIOS_ROOT,
  })

  section('0. 引擎连通性')
  try {
    const res = await fetch(`${BASE_URL}/health`, { headers: { Authorization: `Bearer ${API_KEY}` } })
    check(`✓ 引擎在 ${BASE_URL} 响应`, res.ok, `HTTP ${res.status}`)
  } catch (e) {
    check(`✓ 引擎在 ${BASE_URL} 响应`, false, String(e))
    console.log('\n✗ 引擎未运行，终止')
    process.exit(1)
  }

  // ─────────────────────────────────────────────────────────────
  // ① 空文件 → 输入预检应拦
  // ─────────────────────────────────────────────────────────────
  section('① 空文件必须被拦下（关口⑤ 输入预检）')
  {
    const p = join(workdir, 'empty.txt')
    writeFileSync(p, '', 'utf8')
    const r = await runScenario(scenario, p, join(workdir, 'o1.json'), [workdir])
    const blocked = !r.ok || hasBlock(r.events)
    check(
      '★ 空文件被拦下（没有静默产出空壳）',
      blocked,
      `ok=${r.ok} error=${r.error ?? '无'} events=${r.events.map((e) => e.type).join(',')}`,
    )
    const msg = r.error ?? r.events.map((e) => e.detail ?? '').join(' | ')
    check(
      '★ 报错信息说清了「文件是空的」',
      /空|0\s*字节|没有内容/.test(msg),
      msg.slice(0, 220),
    )
  }

  // ─────────────────────────────────────────────────────────────
  // ② 乱码文件 → 输入预检应拦
  // ─────────────────────────────────────────────────────────────
  section('② 乱码文件必须被拦下（关口⑤ 输入预检）')
  {
    const p = join(workdir, 'garbage.txt')
    // 大量不可打印字符 + 少量中文，乱码占比远超 30%
    const junk = '\u0001\u0002\u0003\uFFFD\uFFFE'.repeat(60) + '工作 教育 项目'
    writeFileSync(p, junk, 'utf8')
    const r = await runScenario(scenario, p, join(workdir, 'o2.json'), [workdir])
    const blocked = !r.ok || hasBlock(r.events)
    check(
      '★ 乱码文件被拦下',
      blocked,
      `ok=${r.ok} error=${r.error ?? '无'} events=${r.events.map((e) => e.type).join(',')}`,
    )
  }

  // ─────────────────────────────────────────────────────────────
  // ③ 内容空洞 → 合理性校验应拦
  // ─────────────────────────────────────────────────────────────
  section('③ 内容空洞必须被拦下（关口④ 合理性校验）')
  {
    const p = join(workdir, 'hollow.txt')
    // 满足 minChars=30，但不满足 expectKeywords 的语义（全是无关内容）
    // 且长度与原文比例失衡 —— 检验「合理性校验」真的会看内容
    writeFileSync(
      p,
      'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      'utf8',
    )
    const r = await runScenario(scenario, p, join(workdir, 'o3.json'), [workdir])
    const blocked = !r.ok || hasBlock(r.events)
    check(
      '★ 空洞内容被拦下（没有产出「格式完美但内容为零」的结果）',
      blocked,
      `ok=${r.ok} error=${r.error ?? '无'} events=${r.events.map((e) => e.type).join(',')}`,
    )
    const msg = r.error ?? r.events.map((e) => e.detail ?? '').join(' | ')
    console.log(`    拦截信息: ${msg.slice(0, 200)}`)
  }

  // ─────────────────────────────────────────────────────────────
  // ④ 越权路径 → 授权检查应拦
  // ─────────────────────────────────────────────────────────────
  section('④ 未授权路径必须被拦下（Rust 侧授权检查）')
  {
    // 在授权目录之外造一个文件
    const outside = join(tmpdir(), `e2e-outside-${Date.now()}.txt`)
    writeFileSync(outside, '工作经历 教育经历 项目经历 公司 学校 学历 专业'.repeat(3), 'utf8')
    const r = await runScenario(scenario, outside, join(workdir, 'o4.json'), [workdir])
    const blocked = !r.ok || hasBlock(r.events)
    check(
      '★ 未授权目录的文件被拦下',
      blocked,
      `ok=${r.ok} error=${r.error ?? '无'} events=${r.events.map((e) => e.type).join(',')}`,
    )
    const msg = r.error ?? r.events.map((e) => e.detail ?? '').join(' | ')
    check(
      '★ 报错信息提到了授权',
      /授权|允许|granted|范围/.test(msg),
      msg.slice(0, 220),
    )
  }

  // ─────────────────────────────────────────────────────────────
  // ⑤ 对照组：正常输入必须仍然通过
  // ─────────────────────────────────────────────────────────────
  section('⑤ 对照组：正常输入必须仍然通过（防止「什么都拦」）')
  {
    const p = join(workdir, 'good.txt')
    writeFileSync(
      p,
      [
        '张伟',
        '所在城市：北京',
        '',
        '教育经历',
        '2018-2022 就读于清华大学 计算机科学与技术专业，本科，2022年毕业',
        '',
        '工作经历',
        '2022-至今 任职于字节跳动 高级后端开发工程师',
        '负责推荐召回优化项目，使用 Go 与 Redis 提升召回率 30%',
        '',
        '项目经历',
        '推荐召回优化项目：基于向量检索的混合召回方案',
        '',
        '专业技能',
        'Go、Python、MySQL、Redis、Kafka',
      ].join('\n'),
      'utf8',
    )
    const r = await runScenario(scenario, p, join(workdir, 'o5.json'), [workdir])
    check('★ 正常输入没有被误拦', r.ok, `error=${r.error ?? '无'}`)
    const out = join(workdir, 'o5.json')
    let ok = false
    try {
      ok = readFileSync(out, 'utf8').length >= 50
    } catch {
      ok = false
    }
    check('★ 正常输入产出了合格产出物', ok)
  }

  console.log(`\n${'─'.repeat(50)}`)
  console.log(`通过 ${passed} · 失败 ${failed}`)
  if (failed > 0) {
    console.log('\n✗ 有测试失败 —— 说明有关口**没有**拦住它该拦的输入')
    process.exit(1)
  }
  console.log('✓ 全部通过 —— 各道关口确实在拦')
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
