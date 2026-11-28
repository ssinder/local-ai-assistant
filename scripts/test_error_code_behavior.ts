/**
 * ★★★★ 错误码**行为级**测试（第四十轮新增）
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【为什么需要这个测试】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★★ `test_error_code_coverage.ts` 查的是「源码里有没有这个字符串」。
 *   它能挡住「加了码但忘了接线」，但**挡不住**下面这种：
 *
 *   ```ts
 *   if (someCondition) {
 *     err.errorCode = 'TIMEOUT'      // ← 扫描器看得见
 *   }
 *   // 但 someCondition 永远为 false → 这个码**永远不会被产出**
 *   ```
 *
 * ★★★ 后果与「僵尸码」完全一样：
 *   诊断面板备好的中文文案永远不出现，用户看到的是笼统的
 *   `STEP_EXCEPTION`（「某一步执行出错」）。
 *   而**扫描测试全绿** —— 虚假安全感。
 *
 * ★★★ 这正是本项目反复踩的坑（R41「声明了不等于生效了」）：
 *   扫描器验证的是「**文本存在**」，
 *   而产品需要的是「**路径可达**」。
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【本测试的做法：走真实执行路径，断言最终错误码】
 * ═══════════════════════════════════════════════════════════════════
 *
 * 每个用例都：
 *   ① 构造一个**真的会触发**该错误的真实场景
 *   ② 真的跑 Runner / loadScenario
 *   ③ 断言最终返回的 `error.code` 就是预期的那个码
 *
 * ★ 断言的是**产品行为**（最终错误码），不是实现细节
 *   （比如不断言「源码里有 errorCode = 'X' 这行」——
 *    换个等价写法就误报）。
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【★ 额外一节：反向用例 —— 每个码必须有「不该命中它」的对照】
 * ═══════════════════════════════════════════════════════════════════
 *
 * 这是本项目的核心纪律：
 *   「护栏要看**它拦不拦**，不看**它被调用过**」。
 *   如果只有正向用例，一个恒真的条件也能让测试通过。
 *   → 每个码都配一个**不该命中该码**的对照场景。
 */

import { resolve } from 'node:path'
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Runner, type ScriptTool } from '../app/src/orchestrator/runner.ts'
import { loadScenario } from '../app/src/orchestrator/manifest-loader.ts'
import { nodeFileIO, nodeScenarioSource } from './test_host.ts'
import type { ChatOptions, ChatResult } from '../app/src/orchestrator/llm.ts'
import type { LoadedScenario } from '../app/src/orchestrator/manifest-loader.ts'

const ROOT = resolve(import.meta.dirname, '..')
const SCENARIOS_ROOT = resolve(ROOT, 'app/scenarios')

let pass = 0
let fail = 0

function check(name: string, cond: boolean, detail = ''): void {
  if (cond) {
    pass++
    console.log(`  ✓ ${name}`)
  } else {
    fail++
    console.log(`  ✗ ${name}${detail ? `\n      ${detail}` : ''}`)
  }
}

function section(title: string): void {
  console.log(`\n=== ${title} ===`)
}

// ─────────────────────────────────────────────────────────────
// 假 LLM
// ─────────────────────────────────────────────────────────────

/**
 * ★ 可控失败的假 LLM
 *
 * ★ 关键：它返回的 `errorKind` 必须与真实 llm.ts 一致 ——
 *   测试自己造一个与产品不同的形态，就会「测试测错东西」。
 */
class StubLLM {
  calls = 0
  // ★ 不用 TS 参数属性（constructor(private x)）——
  //   本项目的 --experimental-strip-types 不支持，会 ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX。
  private readonly result: (attempt: number) => ChatResult
  constructor(result: (attempt: number) => ChatResult) {
    this.result = result
  }

  async chat(_opts: ChatOptions): Promise<ChatResult> {
    this.calls++
    return this.result(this.calls)
  }
}

/** 构造一个只有单个 llm 步骤的最小场景（不走磁盘，直接构造对象） */
function llmScenario(id: string): LoadedScenario {
  return {
    dir: '/tmp',
    manifest: { id, name: id, version: '1', triggers: [], steps: [] } as never,
    steps: [
      {
        id: 's1',
        type: 'llm',
        system: 's',
        user: 'u',
        schema: {
          type: 'object',
          properties: { ok: { type: 'boolean' } },
          required: ['ok'],
          additionalProperties: false,
        },
        resolvedSchema: {
          type: 'object',
          properties: { ok: { type: 'boolean' } },
          required: ['ok'],
          additionalProperties: false,
        },
        resolvedPrompt: 'u',
        businessRules: [],
      } as never,
    ],
  }
}

/** 构造一个只有单个 script 步骤的最小场景 */
function scriptScenario(id: string, tool: string): LoadedScenario {
  return {
    dir: '/tmp',
    manifest: { id, name: id, version: '1', triggers: [], steps: [] } as never,
    steps: [
      {
        id: 's1',
        type: 'script',
        tool,
        args: {},
      } as never,
    ],
  }
}

/**
 * ★ 给场景加上内存门槛
 *
 * ★ 为什么用「在已有场景上加」而不是「重新构造一个空场景」：
 *   空步骤列表会撞上「一致性审计：场景没有任何步骤产出结果」——
 *   那是审计在正常工作，与内存门槛无关，
 *   但会让本测试测不到真正想测的东西。
 */
function withMinRam(scenario: LoadedScenario, minRamGB: number): LoadedScenario {
  scenario.manifest = { ...scenario.manifest, minRamGB } as never
  return scenario
}

// ═══════════════════════════════════════════════════════════
// 1. TOOL_NOT_FOUND —— 场景配置里写了不存在的工具
// ═══════════════════════════════════════════════════════════

section('1. TOOL_NOT_FOUND：场景配置里写了不存在的工具')

{
  const runner = new Runner({
    llm: new StubLLM(() => ({ ok: true, content: '{}', reasoningLength: 0, latencyMs: 1 })) as never,
    tools: {},
    io: nodeFileIO(),
    maxRetries: 0,
  })
  const res = await runner.run(scriptScenario('t-notfound', 'no_such_tool'))

  check('★ 流程失败', !res.ok)
  check('★★★ 错误码是 TOOL_NOT_FOUND', res.error?.code === 'TOOL_NOT_FOUND', res.error?.code ?? '(无)')
  check('★★ 报错点名了缺失的工具名', (res.error?.message ?? '').includes('no_such_tool'),
    res.error?.message ?? '')
  check('★★ 报错点名了是哪个场景/步骤（场景作者能定位）',
    (res.error?.message ?? '').includes('t-notfound') && (res.error?.message ?? '').includes('s1'),
    res.error?.message ?? '')
}

// ═══════════════════════════════════════════════════════════
// 2. TOOL_FAILED —— 工具执行时抛错
// ═══════════════════════════════════════════════════════════

section('2. TOOL_FAILED：工具执行时抛错')

{
  const boom: ScriptTool = async () => {
    throw new Error('文件不存在')
  }
  const runner = new Runner({
    llm: new StubLLM(() => ({ ok: true, content: '{}', reasoningLength: 0, latencyMs: 1 })) as never,
    tools: { boom_tool: boom },
    io: nodeFileIO(),
    maxRetries: 0,
  })
  const res = await runner.run(scriptScenario('t-toolfailed', 'boom_tool'))

  check('★ 流程失败', !res.ok)
  check('★★★ 错误码是 TOOL_FAILED', res.error?.code === 'TOOL_FAILED', res.error?.code ?? '(无)')
  check('★★ 不是被压成 STEP_EXCEPTION', res.error?.code !== 'STEP_EXCEPTION', res.error?.code ?? '')
  check('★★ 报错保留了原始原因', (res.error?.message ?? '').includes('文件不存在'),
    res.error?.message ?? '')
}

// ── 反向用例：工具**没抛错**时，绝不能是 TOOL_FAILED ──
{
  const ok: ScriptTool = async () => ({ done: true })
  const runner = new Runner({
    llm: new StubLLM(() => ({ ok: true, content: '{}', reasoningLength: 0, latencyMs: 1 })) as never,
    tools: { ok_tool: ok },
    io: nodeFileIO(),
    maxRetries: 0,
  })
  const res = await runner.run(scriptScenario('t-toolfailed-ok', 'ok_tool'))
  check('★ 对照组：工具成功时流程成功', res.ok, res.error?.message ?? '')
}

// ═══════════════════════════════════════════════════════════
// 3. CANCELLED —— 用户拒绝权限
// ═══════════════════════════════════════════════════════════

section('3. CANCELLED：用户拒绝权限请求')

{
  const runner = new Runner({
    llm: new StubLLM(() => ({ ok: true, content: '{}', reasoningLength: 0, latencyMs: 1 })) as never,
    tools: { some_tool: async () => ({}) },
    io: nodeFileIO(),
    maxRetries: 0,
    confirm: async () => '拒绝',
  })
  const scenario: LoadedScenario = {
    dir: '/tmp',
    manifest: { id: 't-cancel', name: 't-cancel', version: '1', triggers: [], steps: [] } as never,
    steps: [
      {
        id: 's1',
        type: 'script',
        tool: 'some_tool',
        args: { path: '/tmp/x.txt' },
        requiresPermission: true,
        permission: 'write',
      } as never,
    ],
  }
  const res = await runner.run(scenario)

  check('★ 流程失败', !res.ok)
  check('★★★ 错误码是 CANCELLED', res.error?.code === 'CANCELLED', res.error?.code ?? '(无)')
  check('★★ 不是被压成 STEP_EXCEPTION', res.error?.code !== 'STEP_EXCEPTION', res.error?.code ?? '')
}

// ── 反向用例：用户**允许**时，绝不能是 CANCELLED ──
{
  const runner = new Runner({
    llm: new StubLLM(() => ({ ok: true, content: '{}', reasoningLength: 0, latencyMs: 1 })) as never,
    tools: { some_tool: async () => ({}) },
    io: nodeFileIO(),
    maxRetries: 0,
    confirm: async () => '允许',
  })
  const scenario: LoadedScenario = {
    dir: '/tmp',
    manifest: { id: 't-cancel-ok', name: 't-cancel-ok', version: '1', triggers: [], steps: [] } as never,
    steps: [
      {
        id: 's1',
        type: 'script',
        tool: 'some_tool',
        args: { path: '/tmp/x.txt' },
        requiresPermission: true,
        permission: 'write',
      } as never,
    ],
  }
  const res = await runner.run(scenario)
  check('★ 对照组：用户允许时流程成功', res.ok, res.error?.message ?? '')
}

// ═══════════════════════════════════════════════════════════
// 4. LLM_ERROR —— 模型服务本身出错（transport 类）
// ═══════════════════════════════════════════════════════════

section('4. LLM_ERROR：模型服务临时故障（已重试仍失败）')

{
  // ★ 模拟「服务端临时故障」—— 真实 llm.ts 会把它标为 transport 类，
  //   而 failure-profile 判为 transient（HTTP 5xx）。
  // ★★ 为什么不是用「fetch failed」：
  //   「引擎没启动」在 failure-profile 里被判为 **config**（重试无用，
  //   该去启动引擎）→ 错误码是 CONFIG_FAILED，不是 LLM_ERROR。
  //   两者给用户的建议完全不同 —— 这正是要分开的理由。
  const llm = new StubLLM(() => ({
    ok: false,
    content: '',
    error: 'HTTP 503: 服务暂时不可用',
    errorKind: 'transport',
    reasoningLength: 0,
    latencyMs: 1,
  }))
  const runner = new Runner({
    llm: llm as never,
    tools: {},
    io: nodeFileIO(),
    maxRetries: 0,
    sleep: async () => {},
  })
  const res = await runner.run(llmScenario('t-llmerr'))

  check('★ 流程失败', !res.ok)
  check('★★★ 错误码是 LLM_ERROR', res.error?.code === 'LLM_ERROR', res.error?.code ?? '(无)')
  check('★★ 不是被压成 STEP_EXCEPTION', res.error?.code !== 'STEP_EXCEPTION', res.error?.code ?? '')
  check('★★ 不是被压成 CONFIG_FAILED（两者建议不同）', res.error?.code !== 'CONFIG_FAILED',
    res.error?.code ?? '')
}

// ── 反向用例：模型**有响应**但内容不合格 → 必须是 VALIDATION_FAILED，不是 LLM_ERROR ──
{
  const llm = new StubLLM(() => ({
    ok: false,
    content: '',
    error: 'JSON 解析失败: 原始输出: xxx',
    errorKind: 'output',
    reasoningLength: 0,
    latencyMs: 1,
  }))
  const runner = new Runner({
    llm: llm as never,
    tools: {},
    io: nodeFileIO(),
    maxRetries: 0,
    sleep: async () => {},
  })
  const res = await runner.run(llmScenario('t-llmerr-ctl'))

  check('★ 对照组：output 类失败 → 错误码是 VALIDATION_FAILED',
    res.error?.code === 'VALIDATION_FAILED', res.error?.code ?? '(无)')
}

// ── 反向用例：引擎没启动 → 必须是 CONFIG_FAILED（不是 LLM_ERROR） ──
{
  const llm = new StubLLM(() => ({
    ok: false,
    content: '',
    error: 'fetch failed',
    errorKind: 'transport',
    reasoningLength: 0,
    latencyMs: 1,
  }))
  const runner = new Runner({
    llm: llm as never,
    tools: {},
    io: nodeFileIO(),
    maxRetries: 0,
    sleep: async () => {},
  })
  const res = await runner.run(llmScenario('t-llmerr-engine'))
  check('★ 对照组：引擎没启动 → 错误码是 CONFIG_FAILED',
    res.error?.code === 'CONFIG_FAILED', res.error?.code ?? '(无)')
}

// ═══════════════════════════════════════════════════════════
// 5. TIMEOUT —— 请求超时
// ═══════════════════════════════════════════════════════════

section('5. TIMEOUT：请求超时')

{
  const llm = new StubLLM(() => ({
    ok: false,
    content: '',
    error: '请求超时（timeout）',
    errorKind: 'transport',
    reasoningLength: 0,
    latencyMs: 1,
  }))
  const runner = new Runner({
    llm: llm as never,
    tools: {},
    io: nodeFileIO(),
    maxRetries: 0,
    sleep: async () => {},
  })
  const res = await runner.run(llmScenario('t-timeout'))

  check('★ 流程失败', !res.ok)
  check('★★★ 错误码是 TIMEOUT', res.error?.code === 'TIMEOUT', res.error?.code ?? '(无)')
  check('★★ 不是被压成 LLM_ERROR（两者建议不同）', res.error?.code !== 'LLM_ERROR',
    res.error?.code ?? '')
  check('★★ 报错给了「缩短输入」这类可操作建议',
    /缩短输入|更小的模型|更慢/.test(res.error?.message ?? ''),
    (res.error?.message ?? '').slice(0, 200))
}

// ── 反向用例：普通连接失败（不是超时）→ 不能是 TIMEOUT ──
{
  const llm = new StubLLM(() => ({
    ok: false,
    content: '',
    error: 'fetch failed',
    errorKind: 'transport',
    reasoningLength: 0,
    latencyMs: 1,
  }))
  const runner = new Runner({
    llm: llm as never,
    tools: {},
    io: nodeFileIO(),
    maxRetries: 0,
    sleep: async () => {},
  })
  const res = await runner.run(llmScenario('t-timeout-ctl'))
  check('★ 对照组：非超时失败 → 不是 TIMEOUT', res.error?.code !== 'TIMEOUT',
    res.error?.code ?? '')
}

// ═══════════════════════════════════════════════════════════
// 6. SCENARIO_NOT_FOUND —— 场景包不存在
// ═══════════════════════════════════════════════════════════

section('6. SCENARIO_NOT_FOUND：场景包不存在')

{
  let caught: (Error & { errorCode?: string }) | null = null
  try {
    await loadScenario('definitely-not-a-real-scenario', {
      source: nodeScenarioSource(SCENARIOS_ROOT),
      scenariosRoot: SCENARIOS_ROOT,
    })
  } catch (e) {
    caught = e as Error & { errorCode?: string }
  }
  check('★ 加载失败抛了错', caught !== null)
  check('★★★ 错误码是 SCENARIO_NOT_FOUND', caught?.errorCode === 'SCENARIO_NOT_FOUND',
    caught?.errorCode ?? '(无)')
  check('★★ 报错里点名了场景 id', (caught?.message ?? '').includes('definitely-not-a-real-scenario'),
    caught?.message ?? '')
}

// ── 反向用例：**存在**的场景能正常加载 ──
{
  const ok = await loadScenario('resume-rewrite', {
    source: nodeScenarioSource(SCENARIOS_ROOT),
    scenariosRoot: SCENARIOS_ROOT,
  })
  check('★ 对照组：存在的场景能加载', ok.manifest.id === 'resume-rewrite', ok.manifest.id)
}

// ═══════════════════════════════════════════════════════════
// 6.5 桥接层：加载失败必须走统一的结果通路（不能直接抛）
// ═══════════════════════════════════════════════════════════

section('6.5 桥接层：加载失败走统一通路（错误码不丢、统计不丢）')

{
  const { runScenario } = await import('../app/src/orchestrator/scenario-bridge.ts')
  const usageCalls: Record<string, unknown>[] = []
  const progress: { phase: string; message: string }[] = []

  // ★ 假 invoke：只记录 record_usage 调用，不真的调 Rust
  const fakeInvoke = (async (cmd: string, args?: Record<string, unknown>) => {
    if (cmd === 'record_usage') {
      usageCalls.push(args ?? {})
      return true
    }
    return null
  }) as never

  const res = await runScenario({
    scenarioId: 'definitely-not-a-real-scenario',
    source: nodeScenarioSource(SCENARIOS_ROOT),
    invoke: fakeInvoke,
    input: {},
    grantedPaths: [],
    endpoint: { baseUrl: 'http://127.0.0.1:8399', apiKey: 'k', port: 8399 },
    onProgress: (p) => progress.push({ phase: p.phase, message: p.message }),
  })

  check('★ 返回了结果而不是抛异常', res !== undefined && typeof res === 'object')
  check('★ 结果标记为失败', res.ok === false, `ok=${res.ok}`)
  check('★★★ 错误码是 SCENARIO_NOT_FOUND', res.error?.code === 'SCENARIO_NOT_FOUND',
    res.error?.code ?? '(无)')
  check('★★ 用户看到了失败提示（不是静默）',
    progress.some((p) => p.phase === 'failed'), JSON.stringify(progress))
  check('★★ 加载失败也上报了用量统计（否则产品侧问题在统计里看不见）',
    usageCalls.length === 1, `record_usage 被调用 ${usageCalls.length} 次`)
  check('★★★ 上报的统计里错误码是对的（没被压成 OTHER）',
    usageCalls[0]?.errorCode === 'SCENARIO_NOT_FOUND', String(usageCalls[0]?.errorCode))
}

// ═══════════════════════════════════════════════════════════
// 7. 错误码必须能穿过 usage 归一化（不被压成 OTHER）
// ═══════════════════════════════════════════════════════════

section('7. 错误码穿过 usage 归一化后不丢信息')

{
  const { normalizeErrorCode } = await import('../app/src/orchestrator/error-codes.ts')
  const codes = [
    'TOOL_NOT_FOUND', 'TOOL_FAILED', 'CANCELLED',
    'LLM_ERROR', 'TIMEOUT', 'SCENARIO_NOT_FOUND',
  ]
  const lost = codes.filter((c) => normalizeErrorCode(c) !== c)
  check('★★★ 6 个新接线的码全部原样穿过归一化', lost.length === 0,
    lost.length > 0 ? `被压成 OTHER 的：${lost.join('、')}` : '')
}

// ═══════════════════════════════════════════════════════════
// 8. 错误码必须有对应的中文诊断文案
// ═══════════════════════════════════════════════════════════

section('8. 错误码有中文诊断文案（小白不能看到裸英文）')

{
  const { describeErrorCode } = await import('../app/src/orchestrator/diagnostic-view.ts')
  const codes = [
    'TOOL_NOT_FOUND', 'TOOL_FAILED', 'CANCELLED',
    'LLM_ERROR', 'TIMEOUT', 'SCENARIO_NOT_FOUND',
  ]
  for (const c of codes) {
    const label = describeErrorCode(c)
    check(`★ ${c} → 「${label}」`, label !== '运行出错' && label.length > 0, label)
  }
}

// ═══════════════════════════════════════════════════════════
// 9. minRamGB 内存门槛真的拦得住（第四十轮新增的空承诺修复）
// ═══════════════════════════════════════════════════════════

section('9. minRamGB 内存门槛真的拦得住')

{
  // ★ 场景带内存门槛 + 一个成功步骤（见 withMinRam 的注释）
  const ramScenario = (id: string, minRamGB: number): LoadedScenario =>
    withMinRam(llmScenario(id), minRamGB)

  // 4GB 机器 → 必须拦住
  const lowRunner = new Runner({
    llm: new StubLLM(() => ({
      ok: true,
      content: JSON.stringify({ ok: true }),
      reasoningLength: 0,
      latencyMs: 1,
    })) as never,
    tools: {},
    io: nodeFileIO(),
    totalMemoryGB: 4,
  })
  const lowRes = await lowRunner.run(ramScenario('t-ram', 8))
  check('★ 4GB 机器跑 8GB 门槛的场景 → 被拦下', !lowRes.ok, lowRes.error?.message ?? '')
  check('★★★ 错误码是 CAPABILITY_INSUFFICIENT',
    lowRes.error?.code === 'CAPABILITY_INSUFFICIENT', lowRes.error?.code ?? '(无)')
  check('★★ 报错里出现了两个内存数字（门槛 vs 本机）',
    (lowRes.error?.message ?? '').includes('8') && (lowRes.error?.message ?? '').includes('4'),
    (lowRes.error?.message ?? '').slice(0, 200))

  // 16GB 机器 → 必须放行
  const okRunner = new Runner({
    llm: new StubLLM(() => ({
      ok: true,
      content: JSON.stringify({ ok: true }),
      reasoningLength: 0,
      latencyMs: 1,
    })) as never,
    tools: {},
    io: nodeFileIO(),
    totalMemoryGB: 16,
  })
  const okRes = await okRunner.run(ramScenario('t-ram', 8))
  check('★ 对照组：16GB 机器 → 放行', okRes.ok, okRes.error?.message ?? '')
}

// ═══════════════════════════════════════════════════════════
// 10. 内存门槛必须**在第一个 token 之前**拦（不能先跑再拦）
// ═══════════════════════════════════════════════════════════

section('10. 内存门槛在流程开始前就拦（没花任何 token）')

{
  const llm = new StubLLM(() => ({ ok: true, content: '{}', reasoningLength: 0, latencyMs: 1 }))
  const scenario: LoadedScenario = {
    dir: '/tmp',
    manifest: {
      id: 't-ram-early',
      name: 't-ram-early',
      version: '1',
      triggers: [],
      steps: [],
      minRamGB: 32,
    } as never,
    steps: [
      {
        id: 's1',
        type: 'llm',
        system: 's',
        user: 'u',
        schema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false },
        resolvedSchema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false },
        resolvedPrompt: 'u',
        businessRules: [],
      } as never,
    ],
  }
  const runner = new Runner({
    llm: llm as never,
    tools: {},
    io: nodeFileIO(),
    totalMemoryGB: 8,
  })
  const res = await runner.run(scenario)
  check('★ 被拦下', !res.ok)
  check('★★★ 模型一次都没被调用（没浪费用户的时间与 token）', llm.calls === 0,
    `实际调用 ${llm.calls} 次`)
}

// ═══════════════════════════════════════════════════════════
// 11. 没有硬件信息时不做内存检查（不能误伤）
// ═══════════════════════════════════════════════════════════

section('11. 没有硬件信息时不做内存门槛检查')

{
  const scenario = withMinRam(llmScenario('t-ram-unknown'), 64)
  const runner = new Runner({
    llm: new StubLLM(() => ({
      ok: true,
      content: JSON.stringify({ ok: true }),
      reasoningLength: 0,
      latencyMs: 1,
    })) as never,
    tools: {},
    io: nodeFileIO(),
    // ★ 不传 totalMemoryGB —— 模拟「调用方没有硬件信息」
  })
  const res = await runner.run(scenario)
  check('★ 没有硬件信息 → 不拦（不误伤）', res.ok, res.error?.message ?? '')
}

// ═══════════════════════════════════════════════════════════
console.log('\n══════════════════════════════════════════════════════════════')
console.log(`通过 ${pass} · 失败 ${fail}`)
console.log('══════════════════════════════════════════════════════════════')

if (fail > 0) {
  console.log('')
  console.log('✗ 错误码的行为级断言失败 —— 说明产出点接错了，或被压成了通用码')
  process.exit(1)
}
console.log('✓ 全部通过')
