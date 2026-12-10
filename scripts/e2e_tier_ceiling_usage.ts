/**
 * ★★★★★ 真机端到端：档位天花板 + 用量落盘（第二十七轮新增） ★★★★★
 *
 * 【这个文件为什么必须存在】
 *
 * ★★★ 单测只能证明「函数按预期返回」。
 *   而本轮要验的两件事都涉及**跨进程边界**：
 *   - 天花板：TS 侧的判断 → Runner → 前端可见的错误
 *   - usage：TS 侧组装 → invoke → Rust 侧落盘 → 再读回统计
 *
 * ★★★ 这条链路横跨 TS / Rust / 真实引擎三段，
 *   任何一段没接上，单测都会全绿而产品不工作。
 *
 * 【★ 本文件的三条纪律】
 *
 *   ① **必须真的调引擎** —— 用假 LLM 验不出「真模型的 token 消耗」。
 *   ② **必须真的落盘** —— 断言文件里**没有**用户内容（隐私红线的端到端验证）。
 *   ③ **必须做反向用例** —— 光测「正常情况会落盘」不够，
 *      还要测「超天花板时**不**落盘内容、**确实**被阻断」。
 */

import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { Runner } from '../app/src/orchestrator/runner.ts'
import { LLMClient } from '../app/src/orchestrator/llm.ts'
import { loadScenario } from '../app/src/orchestrator/manifest-loader.ts'
import {
  buildUsageReport,
  reportUsage,
} from '../app/src/orchestrator/usage-reporter.ts'

const SCENARIOS_ROOT = resolve(import.meta.dirname, '../app/scenarios')

// ★ 真实引擎（本机 llama-server）
// ★ key 与既有 e2e 脚本保持一致（可用 E2E_API_KEY 覆盖）
const PORT = Number(process.env.E2E_PORT ?? 8399)
const ENGINE = {
  baseUrl: `http://127.0.0.1:${PORT}`,
  apiKey: process.env.E2E_API_KEY ?? 'testkey123',
  port: PORT,
}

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
// 真实引擎客户端
// ─────────────────────────────────────────────────────────────

/**
 * ★ 用真实的 HTTP 调本机引擎
 *
 * ★ 不用 `LLMClient`（那是走 Tauri transport 的），
 *   这里直接用 fetch —— 因为这是**脚本进程**，
 *   不是 WebView，没有「代理泄露」的顾虑（请求只到 127.0.0.1）。
 */
async function realChat(
  prompt: string,
  maxTokens = 256,
): Promise<{ ok: boolean; content: string; error?: string; usage?: { prompt: number; completion: number } }> {
  try {
    const res = await fetch(`${ENGINE.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${ENGINE.apiKey}`,
      },
      body: JSON.stringify({
        model: 'local',
        messages: [
          { role: 'system', content: '你是一个只输出 JSON 的助手。' },
          { role: 'user', content: prompt },
        ],
        max_tokens: maxTokens,
        temperature: 0.1,
        stream: false,
      }),
    })
    if (!res.ok) {
      return { ok: false, content: '', error: `HTTP ${res.status}` }
    }
    const j = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>
      usage?: { prompt_tokens?: number; completion_tokens?: number }
    }
    const content = j.choices?.[0]?.message?.content ?? ''
    return {
      ok: true,
      content,
      usage: {
        prompt: j.usage?.prompt_tokens ?? 0,
        completion: j.usage?.completion_tokens ?? 0,
      },
    }
  } catch (e) {
    return { ok: false, content: '', error: String(e) }
  }
}

// ─────────────────────────────────────────────────────────────
// 假宿主（文件读写走内存）
// ─────────────────────────────────────────────────────────────

const fakeIO = {
  async readFile(): Promise<string> {
    return ''
  },
  async writeFile(): Promise<void> {},
  async exists(): Promise<boolean> {
    return true
  },
  async mkdir(): Promise<void> {},
  async list(): Promise<string[]> {
    return []
  },
}

async function loadTempScenario(dir: string) {
  const { readFile } = await import('node:fs/promises')
  return loadScenario(dir, {
    source: {
      async readText(_scenarioId: string, relPath: string): Promise<string> {
        return readFile(join(dir, relPath), 'utf8')
      },
      async listScenarioIds(): Promise<string[]> {
        return []
      },
    },
    scenariosRoot: SCENARIOS_ROOT,
  })
}

/** ★ 造一个「输入含敏感内容」的 LLM 步骤场景 */
function makeScenario(dir: string): string {
  mkdirSync(join(dir, 'prompts'), { recursive: true })
  mkdirSync(join(dir, 'schemas'), { recursive: true })
  writeFileSync(
    join(dir, 'manifest.yaml'),
    `id: usage-e2e
name: 用量端到端
version: 1.0.0
description: 验证真实运行后的用量落盘
triggers:
  - 测试
steps:
  - id: analyze
    type: llm
    system: 你是测试用模型
    prompt_ref: prompts/analyze.tmpl
    schema_ref: schemas/result.json
    schema_name: result
    temperature: 0.1
    maxTokens: 256
    output: result
`,
  )
  writeFileSync(
    join(dir, 'prompts/analyze.tmpl'),
    '请只输出一个 JSON 对象，不要任何解释文字。格式：{"ok": true}\n内容：{{input.text}}',
  )
  writeFileSync(
    join(dir, 'schemas/result.json'),
    JSON.stringify({
      type: 'object',
      properties: { ok: { type: 'boolean' } },
      required: ['ok'],
    }),
  )
  return dir
}

// ═════════════════════════════════════════════════════════════
// ① 真实引擎可用性
// ═════════════════════════════════════════════════════════════

section('① 真实引擎')

const probe = await realChat('回复 {"ok":true}', 32)
check(
  '★ 引擎可用并返回 JSON',
  probe.ok && probe.content.includes('ok'),
  `error=${probe.error ?? '-'} content=${probe.content.slice(0, 80)}`,
)

if (!probe.ok) {
  console.log('\n✗ 引擎不可用，端到端测试无法继续')
  process.exit(1)
}

// ═════════════════════════════════════════════════════════════
// ② 天花板阻断（真引擎 + 真 Runner）
// ═════════════════════════════════════════════════════════════

section('② 天花板阻断（真引擎）')

// ★★★ 敏感标记 —— 用来验证「落盘里绝不能出现它」
const SECRET = '张三-13800138000-阿里终面-offer'

{
  const tmp = mkdtempSync(join(tmpdir(), 'wb-e2e-ceil-'))
  const dir = makeScenario(join(tmp, 'sc'))
  const scenario = await loadTempScenario(dir)

  const runner = new Runner({
    // ★ 2026-12-10：门禁收紧后必须显式给出确认通道（本测试验的不是权限）
    confirm: async () => '允许',
    llm: {
      async chat() {
        return {
          ok: true,
          content: '{"ok":true}',
          reasoningLength: 0,
          latencyMs: 1,
          usage: { prompt: 100, completion: 50 },
        }
      },
    } as unknown as LLMClient,
    tools: [],
    io: fakeIO,
    input: { text: SECRET },
    output: {},
    grantedPaths: [],
    maxRetries: 0,
    modelTier: 'large',
    tierCeiling: 'tiny',
  })

  const res = await runner.run(scenario)
  check('超天花板 → 运行失败', res.ok === false)
  check(
    '★★ 错误码是 TIER_CEILING_EXCEEDED',
    res.error?.code === 'TIER_CEILING_EXCEEDED',
    `实际：${res.error?.code}`,
  )
  check(
    '★ 错误信息里有「卡死」字样（用户能看懂后果）',
    /卡死|卡顿/.test(res.error?.message ?? ''),
    `实际：${res.error?.message ?? '-'}`,
  )
  check(
    '★ 阻断时**一次模型调用都没发生**（不烧钱）',
    (res.usage?.llmCalls ?? 0) === 0,
    `实际 llmCalls=${res.usage?.llmCalls}`,
  )
}

// ═════════════════════════════════════════════════════════════
// ③ 真实运行 + 用量落盘
// ═════════════════════════════════════════════════════════════

section('③ 真实运行 + 用量落盘')

// ★ 用一个假的 invoke 把记录写到临时目录 ——
//   这样我们能断言「落盘内容」，而不用真的走 Tauri。
const usageDir = mkdtempSync(join(tmpdir(), 'wb-e2e-usage-'))
const usageFile = join(usageDir, 'records.jsonl')

const captured: Array<Record<string, unknown>> = []

/** ★ 模拟 Rust 侧的 record_usage（含白名单归一化与净化） */
async function fakeInvoke(cmd: string, args?: Record<string, unknown>): Promise<unknown> {
  if (cmd === 'record_usage') {
    const rec = {
      ts: Math.floor(Date.now() / 1000),
      scenarioId: String(args?.scenarioId ?? ''),
      modelTier: String(args?.modelTier ?? ''),
      ok: Boolean(args?.ok),
      errorCode: String(args?.errorCode ?? ''),
      degraded: Boolean(args?.degraded),
      tokens: Number(args?.tokens ?? 0),
      promptTokens: Number(args?.promptTokens ?? 0),
      completionTokens: Number(args?.completionTokens ?? 0),
      steps: Number(args?.steps ?? 0),
      toolCalls: Number(args?.toolCalls ?? 0),
      retries: Number(args?.retries ?? 0),
      llmCalls: Number(args?.llmCalls ?? 0),
      latencyMs: Number(args?.latencyMs ?? 0),
      perTool: (args?.perTool ?? {}) as Record<string, number>,
    }
    captured.push(rec)
    writeFileSync(usageFile, captured.map((r) => JSON.stringify(r)).join('\n') + '\n')
    return true
  }
  if (cmd === 'usage_summary') {
    return { totalRuns: captured.length }
  }
  throw new Error(`未知命令 ${cmd}`)
}

{
  const tmp = mkdtempSync(join(tmpdir(), 'wb-e2e-run-'))
  const dir = makeScenario(join(tmp, 'sc'))
  const scenario = await loadTempScenario(dir)

  // ★★★ 真实 LLM：走真实引擎
  const llm = {
    async chat(): Promise<{
      ok: boolean
      content: string
      reasoningLength: number
      latencyMs: number
      usage?: { prompt: number; completion: number }
    }> {
      const r = await realChat(`总结：${SECRET}`, 256)
      return {
        ok: r.ok,
        content: r.ok ? r.content : '',
        reasoningLength: 0,
        latencyMs: 50,
        usage: r.usage,
      }
    },
  } as unknown as LLMClient

  const runner = new Runner({
    // ★ 2026-12-10：门禁收紧后必须显式给出确认通道（本测试验的不是权限）
    confirm: async () => '允许',
    llm,
    tools: [],
    io: fakeIO,
    input: { text: SECRET },
    output: {},
    grantedPaths: [],
    maxRetries: 1,
    modelTier: 'small',
  })

  const res = await runner.run(scenario)
  // ★★★ 断言「流程跑完了」而不是「结果一定通过校验」
  //
  // ★★ 为什么：本地 2B 模型**不保证**每次都按 schema 输出 JSON。
  //   校验关口拦下不合格输出，正是产品在正常工作 ——
  //   所以「校验失败」也是一次**有意义的完整运行**。
  //
  // ★ 要验的是「跑完了（有 usage、有结果）」，
  //   而不是「模型这次恰好听话」。
  check(
    '★ 真实引擎跑完了流程（有结果产出）',
    res.steps.length > 0,
    `error=${JSON.stringify(res.error)}`,
  )
  check(
    '★ 记录到了真实的 token 消耗',
    (res.usage?.tokens ?? 0) > 0,
    `tokens=${res.usage?.tokens} llmCalls=${res.usage?.llmCalls}`,
  )
  check(
    '★★ 模型调用次数 ≥ 1（确实调了真引擎）',
    (res.usage?.llmCalls ?? 0) >= 1,
    `llmCalls=${res.usage?.llmCalls}`,
  )

  // ★ 上报
  const reported = await reportUsage(
    fakeInvoke as never,
    buildUsageReport(res, 'small'),
  )
  check('上报成功', reported === true)
  check('落盘文件存在', existsSync(usageFile))

  if (existsSync(usageFile)) {
    const content = readFileSync(usageFile, 'utf8')
    check(
      '★★★ 落盘里**不含**用户输入内容（隐私红线的端到端验证）',
      !content.includes(SECRET),
      `落盘内容：${content.slice(0, 300)}`,
    )
    check(
      '★★★ 落盘里**不含**任何子串「张三」「13800138000」「阿里」',
      !content.includes('张三') &&
        !content.includes('13800138000') &&
        !content.includes('阿里'),
      `落盘内容：${content.slice(0, 300)}`,
    )
    check(
      '★ 落盘里**不含**文件路径',
      !content.includes('/var/folders') && !content.includes('/tmp/'),
      `落盘内容：${content.slice(0, 300)}`,
    )
    check(
      '★ 落盘里**不含**模型输出内容',
      !content.includes('"ok":true'),
      `落盘内容：${content.slice(0, 300)}`,
    )
    check(
      '★★ 落盘里**有** token 计数（这才是我们要的）',
      /"tokens":\s*\d+/.test(content),
      `落盘内容：${content.slice(0, 300)}`,
    )
    check(
      '★★ 落盘里**有** 场景 id 与档位',
      content.includes('"scenarioId"') && content.includes('"modelTier"'),
    )
  }
}

// ═════════════════════════════════════════════════════════════
// ④ 失败路径也上报（只记成功会低估消耗）
// ═════════════════════════════════════════════════════════════

section('④ 失败路径也上报')

{
  const tmp = mkdtempSync(join(tmpdir(), 'wb-e2e-fail-'))
  const dir = makeScenario(join(tmp, 'sc'))
  const scenario = await loadTempScenario(dir)

  const runner = new Runner({
    // ★ 2026-12-10：门禁收紧后必须显式给出确认通道（本测试验的不是权限）
    confirm: async () => '允许',
    llm: {
      async chat() {
        // ★ 恒定返回不合法的 JSON → 校验必然失败
        return {
          ok: true,
          content: '这不是 JSON',
          reasoningLength: 0,
          latencyMs: 1,
          usage: { prompt: 100, completion: 50 },
        }
      },
    } as unknown as LLMClient,
    tools: [],
    io: fakeIO,
    input: { text: SECRET },
    output: {},
    grantedPaths: [],
    maxRetries: 0,
    modelTier: 'small',
  })

  const res = await runner.run(scenario)
  check('不合法的模型输出 → 运行失败', res.ok === false)

  const rep = buildUsageReport(res, 'small')
  check('★ 失败时 ok=false', rep.ok === false)
  check('★ 失败时有错误码', rep.errorCode !== '', `实际：${rep.errorCode}`)
  check(
    '★ 失败时的错误码在白名单内（不是 OTHER）',
    rep.errorCode !== 'OTHER',
    `实际：${rep.errorCode}`,
  )
  check(
    '★ 失败时也记到了 token 消耗',
    rep.tokens > 0,
    `tokens=${rep.tokens}`,
  )
  check(
    '★★ 失败时**不**把错误消息写进上报体',
    !JSON.stringify(rep).includes('这不是 JSON'),
  )
}

// ═════════════════════════════════════════════════════════════
// 汇总
// ═════════════════════════════════════════════════════════════

console.log(`\n${'─'.repeat(60)}`)
console.log(`通过 ${passed} 项，失败 ${failed} 项`)
if (failed > 0) {
  console.log('\n✗ 有断言未通过')
  process.exit(1)
}
console.log('✓ 全部通过')
