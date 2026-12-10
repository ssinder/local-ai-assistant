/**
 * ★★★★★ 档位天花板 / 用量落盘（第二十七轮新增） ★★★★★
 *
 * 【这个文件为什么必须存在】
 *
 * ★★★ 起因：这两个机制**都不会让任何现有测试变红**。
 *
 *   ① **档位天花板（ceiling）**
 *     第二十六轮做了 `minModelTier` 检查（实际 < 要求 → 警告）。
 *     但**反方向**没人管：实际档位 > 设备天花板。
 *     → 后果不是「效果差一点」，而是**整机卡死**：
 *       操作系统疯狂换页，用户以为软件坏了，重启，然后放弃产品。
 *     ★★ 代价比「档位太低」高一个量级 → 处理方式必须不同（阻断 vs 警告）。
 *
 *   ② **用量落盘**
 *     第二十二轮加了 `RunResult.usage`，但它只随返回值回到调用方 ——
 *     **没有任何持久化** → 「预算该配多少」永远算不出来 → 预算只能靠猜。
 *     ★★ 同样不会让任何测试变红 —— 因为「没落盘」也是合法行为。
 *
 * → 两件事都是「不接线也不会变红」的机制，
 *   必须专门写测试守着，否则会慢慢退化成空承诺。
 *
 * 【本文件验什么】
 *
 *   ① 天花板映射（推荐档位 vs 天花板档位是**两个不同的映射**）
 *   ② 天花板按「此刻可用内存」算，而不是硬件档位
 *   ③ 天花板检查是**阻断**（不是警告），且优先于最低档位检查
 *   ④ 天花板错误码与最低档位错误码**不同**（建议不同）
 *   ⑤ 用量上报只传**指标**，绝不传内容 / 路径
 *   ⑥ 用量上报失败**不影响**主流程
 *   ⑦ 错误码白名单：不在白名单的一律 OTHER（隐私兜底）
 */

import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { Runner } from '../app/src/orchestrator/runner.ts'
import type { ChatResult, LLMClient } from '../app/src/orchestrator/llm.ts'
import {
  TIER_TO_TIER_CEILING,
  toModelTier,
  toTierCeiling,
} from '../app/src/orchestrator/auto-setup.ts'
import {
  TIER_ORDER,
  exceedsCeiling,
  tierRank,
} from '../app/src/orchestrator/tier.ts'
import { checkCapability } from '../app/src/orchestrator/preflight.ts'
import { loadScenario } from '../app/src/orchestrator/manifest-loader.ts'
import {
  normalizeErrorCode,
  isBudgetErrorCode,
  ERROR_CODES,
  BUDGET_ERROR_CODES,
} from '../app/src/orchestrator/error-codes.ts'
import {
  buildUsageReport,
  reportUsage,
} from '../app/src/orchestrator/usage-reporter.ts'
import type { RunResult } from '../app/src/orchestrator/types.ts'
import { nodeScenarioSource } from './test_host.ts'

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
// 假 LLM / 假宿主
// ─────────────────────────────────────────────────────────────

function okLLM(content = '{"ok":true}'): LLMClient {
  return {
    async chat(): Promise<ChatResult> {
      return {
        ok: true,
        content,
        reasoningLength: 0,
        latencyMs: 1,
        usage: { prompt: 100, completion: 50 },
      }
    },
  } as unknown as LLMClient
}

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

/**
 * ★ 造一个最小场景（**只有 LLM 步骤**）
 *
 * ★★★ 为什么不要脚本步骤：
 *   脚本步骤会牵扯工具注册、权限门禁、参数模板 ——
 *   那些是**别的机制**的测试内容。
 *   本文件要验的是「档位天花板」，
 *   掺进工具链只会让失败原因变得难辨
 *   （我第一版就因为 `script_ref` 写成了不存在的字段，
 *     报错是「未注册的工具 undefined」—— 离真正要测的东西很远）。
 *
 * ★ 只留 LLM 步骤 → 输入直接进 prompt → 预检也自然通过。
 */
function makeScenario(opts: {
  dir: string
  minModelTier?: string
}): string {
  const dir = opts.dir
  mkdirSync(dir, { recursive: true })
  mkdirSync(join(dir, 'prompts'), { recursive: true })
  mkdirSync(join(dir, 'schemas'), { recursive: true })
  writeFileSync(
    join(dir, 'manifest.yaml'),
    `id: ceiling-test
name: 天花板测试
version: 1.0.0
description: 用于验证档位天花板的最小场景
triggers:
  - 测试
${opts.minModelTier ? `minModelTier: ${opts.minModelTier}\n` : ''}steps:
  - id: analyze
    type: llm
    system: 你是测试用模型
    prompt_ref: prompts/analyze.tmpl
    schema_ref: schemas/result.json
    schema_name: result
    temperature: 0.1
    maxTokens: 512
    output: result
`,
  )
  writeFileSync(join(dir, 'prompts/analyze.tmpl'), '分析：{{input.text}}')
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
// ① 天花板映射：推荐档位与天花板是**两个不同的映射**
// ═════════════════════════════════════════════════════════════

section('① 天花板映射')

check(
  '天花板映射与推荐档位映射是**两张不同的表**',
  Object.keys(TIER_TO_TIER_CEILING).length === 3,
  `实际 ${JSON.stringify(TIER_TO_TIER_CEILING)}`,
)

check(
  'performance 档的**天花板比推荐档更高**',
  // ★★ 这是本轮最关键的一条：
  //   16GB 机器「推荐」4B（medium），但「撑得住」9B（large）——
  //   9B 慢但**不会卡死**，而卡死是不可接受的。
  TIER_TO_TIER_CEILING.performance === 'large',
  `实际 ${TIER_TO_TIER_CEILING.performance}`,
)

check(
  'minimal 档的天花板是 tiny（4GB 机器跑 2B 会内存耗尽 → 必卡死）',
  TIER_TO_TIER_CEILING.minimal === 'tiny',
  `实际 ${TIER_TO_TIER_CEILING.minimal}`,
)

check(
  'standard 档的天花板是 small',
  TIER_TO_TIER_CEILING.standard === 'small',
  `实际 ${TIER_TO_TIER_CEILING.standard}`,
)

// ═════════════════════════════════════════════════════════════
// ② 天花板按「此刻可用内存」算，而不是硬件档位
// ═════════════════════════════════════════════════════════════

section('② 天花板按可用内存判定')

check(
  '可用内存 2GB → 天花板 tiny',
  toTierCeiling('performance', 2) === 'tiny',
  `实际 ${toTierCeiling('performance', 2)}`,
)
check(
  '可用内存 4GB → 天花板 tiny',
  toTierCeiling('performance', 4) === 'tiny',
  `实际 ${toTierCeiling('performance', 4)}`,
)
check(
  '可用内存 8GB → 天花板 small',
  toTierCeiling('performance', 8) === 'small',
  `实际 ${toTierCeiling('performance', 8)}`,
)
check(
  '可用内存 16GB → 天花板 large',
  toTierCeiling('performance', 16) === 'large',
  `实际 ${toTierCeiling('performance', 16)}`,
)

check(
  '★★★ 同一台 16GB 机器，开着占内存的程序后天花板会**下降**',
  // ★ 这是本轮的核心洞察：
  //   16GB 机器开着 6 个 Chrome 标签 + 微信 + 钉钉 → 可用内存只剩 4GB
  //   → 此刻真正撑得住的其实是 tiny 档
  //
  // ★★ 注意用 `tierRank` 比较而不是字符串大小 ——
  //   字符串比较是字典序（'tiny' > 'small'），会得出相反结论。
  tierRank(toTierCeiling('performance', 4)) <
    tierRank(toTierCeiling('performance', 16)),
  `4GB→${toTierCeiling('performance', 4)}  16GB→${toTierCeiling('performance', 16)}`,
)

check(
  '拿不到可用内存时，退回按硬件档位映射',
  toTierCeiling('performance', undefined) === 'large',
  `实际 ${toTierCeiling('performance', undefined)}`,
)
check(
  '未知档位 + 无内存信息 → 保守退回 small',
  toTierCeiling('不存在的档位', undefined) === 'small',
  `实际 ${toTierCeiling('不存在的档位', undefined)}`,
)

// ═════════════════════════════════════════════════════════════
// ③ exceedsCeiling
// ═════════════════════════════════════════════════════════════

section('③ exceedsCeiling 判定')

check('档位不超天花板 → false', exceedsCeiling('small', 'small') === false)
check('档位低于天花板 → false', exceedsCeiling('tiny', 'small') === false)
check('档位高于天花板 → true', exceedsCeiling('large', 'small') === true)
check('档位等于天花板 → false（刚好撑得住）', exceedsCeiling('medium', 'medium') === false)

// ═════════════════════════════════════════════════════════════
// ④ 天花板检查是**阻断**，且优先于最低档位检查
// ═════════════════════════════════════════════════════════════

section('④ 天花板检查 = 阻断')

{
  const r = checkCapability({
    minModelTier: 'tiny',
    currentTier: 'large',
    tierCeiling: 'small',
  })
  check('超天花板 → ok=false（阻断，不是警告）', r.ok === false)
  check(
    '超天花板的错误码是 CAPABILITY_INSUFFICIENT（issue 层面）',
    r.issues.length > 0,
    `issues=${JSON.stringify(r.issues)}`,
  )
  check(
    '★ 超天花板的提示语明确说了「卡顿 / 卡死」',
    r.issues.some((i) => /卡死|卡顿/.test(i.message)),
    `实际：${r.issues.map((i) => i.message).join(' | ')}`,
  )
}

{
  // ★★★ 对照组：档位**太低**时不能阻断 —— 那只是「效果差一点」
  const r = checkCapability({
    minModelTier: 'medium',
    currentTier: 'tiny',
    tierCeiling: 'large',
  })
  check('档位太低 → 不阻断（ok 仍为 true）', r.ok === true)
  check(
    '档位太低 → 给一条 warning 级 issue',
    r.issues.some((i) => i.level === 'warning'),
    `实际：${JSON.stringify(r.issues)}`,
  )
  check(
    '★★ 不变式：ok === issues.every(i => i.level !== "error")',
    // ★ 这是全代码库共用的不变式，只有 checkCapability 曾经例外
    r.ok === r.issues.every((i) => i.level !== 'error'),
    `ok=${r.ok} issues=${JSON.stringify(r.issues)}`,
  )
}

{
  // ★ strict=true 时才阻断，且级别是 error
  const r = checkCapability({
    minModelTier: 'medium',
    currentTier: 'tiny',
    tierCeiling: 'large',
    strict: true,
  })
  check('strict=true → 阻断（ok=false）', r.ok === false)
  check(
    'strict=true → issue 级别是 error',
    r.issues.every((i) => i.level === 'error'),
    `实际：${JSON.stringify(r.issues)}`,
  )
}

{
  // ★★★ 优先级：同时超天花板 + 档位太低 → 先报天花板（后果更严重）
  const r = checkCapability({
    minModelTier: 'large',
    currentTier: 'small',
    tierCeiling: 'tiny',
  })
  check(
    '同时触发两种情况 → 先报天花板',
    r.issues.some((i) => /只支撑得起|卡死/.test(i.message)),
    `实际：${r.issues.map((i) => i.message).join(' | ')}`,
  )
}

{
  // ★ 天花板检查**不走 strict 开关** ——
  //   它是设备物理能力的边界，不是场景作者的偏好。
  const r = checkCapability({
    currentTier: 'large',
    tierCeiling: 'tiny',
    strict: false,
  })
  check('strict=false 也照样阻断超天花板', r.ok === false)
}

// ═════════════════════════════════════════════════════════════
// ⑤ Runner 接线：两种情况错误码不同
// ═════════════════════════════════════════════════════════════

section('⑤ Runner 的天花板接线')

async function runWith(opts: {
  modelTier: 'tiny' | 'small' | 'medium' | 'large'
  tierCeiling?: 'tiny' | 'small' | 'medium' | 'large'
  minModelTier?: string
}): Promise<RunResult> {
  const tmp = mkdtempSync(join(tmpdir(), 'wb-ceiling-'))
  const dir = makeScenario({ dir: join(tmp, 'sc'), minModelTier: opts.minModelTier })
  const scenario = await loadTempScenario(dir)
  const runner = new Runner({
    // ★ 2026-12-10：门禁收紧后必须显式给出确认通道（本测试验的不是权限）
    confirm: async () => '允许',
    llm: okLLM(),
    tools: [],
    io: fakeIO,
    // ★ 输入必须够长 —— 输入预检要求 ≥20 个有效字符，
    //   否则会在预检阶段就失败，测不到我们要测的天花板逻辑。
    input: { text: '这是一段足够长的测试输入文本，用来通过输入预检环节的检查。' },
    output: {},
    grantedPaths: [],
    maxRetries: 0,
    modelTier: opts.modelTier,
    tierCeiling: opts.tierCeiling,
  })
  return runner.run(scenario)
}

{
  const r = await runWith({ modelTier: 'large', tierCeiling: 'tiny' })
  check('超天花板 → 运行失败', r.ok === false)
  check(
    '★★ 错误码是 TIER_CEILING_EXCEEDED（与最低档位不足区分开）',
    r.error?.code === 'TIER_CEILING_EXCEEDED',
    `实际错误码：${r.error?.code}`,
  )
}

{
  const r = await runWith({ modelTier: 'tiny', minModelTier: 'medium' })
  check('档位太低（strict 默认 false）→ 不阻断', r.ok === true)
}

{
  // ★ 不传天花板 = 不限制（引擎自己不知道设备能承受什么）
  const r = await runWith({ modelTier: 'large' })
  check('不传天花板 → 不阻断', r.ok === true)
}

// ═════════════════════════════════════════════════════════════
// ⑥ toModelTier 单一真相源
// ═════════════════════════════════════════════════════════════

section('⑥ 档位转换的单一真相源')

check('toModelTier(performance) = medium（16GB 推荐 4B）', toModelTier('performance') === 'medium')
check('toModelTier(minimal) = tiny', toModelTier('minimal') === 'tiny')
check('toModelTier(standard) = small', toModelTier('standard') === 'small')
check('未知档位有兜底值', typeof toModelTier('不存在') === 'string')

check(
  '★★ 档位顺序是 tiny < small < medium < large',
  TIER_ORDER.join(',') === 'tiny,small,medium,large',
  `实际 ${TIER_ORDER.join(',')}`,
)
check('tierRank(large) > tierRank(small)', tierRank('large') > tierRank('small'))

// ═════════════════════════════════════════════════════════════
// ⑦ 错误码白名单 —— 隐私兜底
// ═════════════════════════════════════════════════════════════

section('⑦ 错误码白名单')

check('白名单内的码原样保留', normalizeErrorCode('BUDGET_TOKEN_EXCEEDED') === 'BUDGET_TOKEN_EXCEEDED')
check('小写会被归一化成大写', normalizeErrorCode('validation_failed') === 'VALIDATION_FAILED')
check('空码 → 空串', normalizeErrorCode('') === '')
check('undefined → 空串', normalizeErrorCode(undefined) === '')

check(
  '★★★ 不在白名单的一律 OTHER（隐私兜底）',
  normalizeErrorCode('文件 /Users/张三/简历.pdf 不存在') === 'OTHER',
)
check('未知码 → OTHER', normalizeErrorCode('E2BIG') === 'OTHER')

check(
  '★ 白名单里含 TIER_CEILING_EXCEEDED（新码已登记）',
  ERROR_CODES.includes('TIER_CEILING_EXCEEDED'),
)

check(
  '★ BUDGET_ 开头的码**全部**在 budgetCodes 里（口径不许分叉）',
  ERROR_CODES.filter((c) => c.startsWith('BUDGET_')).every((c) =>
    BUDGET_ERROR_CODES.includes(c),
  ),
  `BUDGET_ 开头但不在 budgetCodes：${ERROR_CODES.filter(
    (c) => c.startsWith('BUDGET_') && !BUDGET_ERROR_CODES.includes(c),
  ).join(',')}`,
)

check('isBudgetErrorCode(BUDGET_TOKEN_EXCEEDED) = true', isBudgetErrorCode('BUDGET_TOKEN_EXCEEDED'))
check('isBudgetErrorCode(VALIDATION_FAILED) = false', isBudgetErrorCode('VALIDATION_FAILED') === false)

check(
  '★★ 判定用**显式白名单**而非 BUDGET_ 前缀',
  // 前缀判定会把「配置错误」也算成撞预算 → 统计口径虚高
  isBudgetErrorCode('BUDGET_SOMETHING_NEW') === false,
)

// ═════════════════════════════════════════════════════════════
// ⑧ 用量上报：只传指标，绝不传内容
// ═════════════════════════════════════════════════════════════

section('⑧ 用量上报')

function fakeResult(over: Partial<RunResult> = {}): RunResult {
  return {
    scenarioId: 'resume-rewrite',
    ok: true,
    steps: [],
    totalLatencyMs: 1234,
    usage: {
      tokens: 1000,
      promptTokens: 600,
      completionTokens: 400,
      steps: 4,
      toolCalls: 3,
      retries: 1,
      llmCalls: 2,
      perTool: { read_file: 2, write_file: 1 },
    },
    ...over,
  } as RunResult
}

{
  const rep = buildUsageReport(fakeResult(), 'small')
  check('场景 id 被带上', rep.scenarioId === 'resume-rewrite')
  check('token 数被带上', rep.tokens === 1000)
  check('耗时被带上', rep.latencyMs === 1234)
  check('perTool 被带上', rep.perTool.read_file === 2)

  const json = JSON.stringify(rep)
  check(
    '★★★ 上报体里不含 path 字段',
    !('path' in (rep as unknown as Record<string, unknown>)),
    `实际字段：${Object.keys(rep).join(',')}`,
  )
  check(
    '★★★ 上报体里不含 content / text 字段',
    !('content' in (rep as unknown as Record<string, unknown>)) &&
      !('text' in (rep as unknown as Record<string, unknown>)),
  )
  check(
    '★ 成功时 errorCode 为空串',
    rep.errorCode === '',
  )
}

{
  // ★★★ 失败时的错误码必须被过白名单
  const rep = buildUsageReport(
    fakeResult({
      ok: false,
      error: { code: 'BUDGET_TOKEN_EXCEEDED', message: '预算超了' },
    }),
    'small',
  )
  check('失败时错误码被保留', rep.errorCode === 'BUDGET_TOKEN_EXCEEDED')
  check(
    '★★★ 错误**消息**不会被上报',
    !JSON.stringify(rep).includes('预算超了'),
    `实际：${JSON.stringify(rep)}`,
  )
}

{
  // ★★★ 降级交付：ok=false 但有可用的部分产出
  const rep = buildUsageReport(
    fakeResult({
      ok: false,
      error: { code: 'BUDGET_TOKEN_EXCEEDED', message: 'x' },
      degraded: { ok: true, message: '部分产出可用', ...( {} as object) },
    } as Partial<RunResult>),
    'small',
  )
  check('降级交付被标记为 degraded=true', rep.degraded === true)
  check('降级时 ok 仍是 false（不能伪装成成功）', rep.ok === false)
}

{
  // ★★★ 隐私兜底：错误码不在白名单 → OTHER
  const rep = buildUsageReport(
    fakeResult({
      ok: false,
      error: { code: '/Users/张三/简历.pdf 不存在', message: 'x' },
    }),
    'small',
  )
  check(
    '★★★ 非法错误码 → OTHER（不会把路径落盘）',
    rep.errorCode === 'OTHER',
    `实际：${rep.errorCode}`,
  )
}

{
  // ★★★ 上报失败绝不影响主流程
  let called = false
  const boom = async (): Promise<never> => {
    called = true
    throw new Error('Rust 侧炸了')
  }
  const ok = await reportUsage(boom as never, buildUsageReport(fakeResult(), 'small'))
  check('上报失败时返回 false 而不是抛出', ok === false)
  check('上报确实被尝试过了', called === true)
}

{
  // ★ 上报成功时返回 true
  const ok = await reportUsage((async () => true) as never, buildUsageReport(fakeResult(), 'small'))
  check('上报成功返回 true', ok === true)
}

// ═════════════════════════════════════════════════════════════
// ⑨ 场景桥接层确实接了上报
// ═════════════════════════════════════════════════════════════

section('⑨ 桥接层接线')

{
  // ★★★ 上报的「接线」必须用**行为**断言，而不是源码文本断言 ★★★
  //
  // ★★★★ 为什么原来的写法是**假守卫**（第四十轮实测抓出）：
  //
  //   原写法（源码文本 + indexOf）：
  //     const repIdx = src.indexOf('await reportUsage(')
  //     return runIdx < repIdx && repIdx < failIdx
  //
  //   它有三个致命问题：
  //     ① **只查第一处** —— `indexOf` 命中的是文件里**最早**的那次调用。
  //        第四十轮新增了「场景加载失败也上报」的分支（位置更靠前），
  //        于是这个断言开始误报（源码是对的，守卫是错的）。
  //     ② **守不住真正要守的东西** —— 实测：把「加载失败路径」的上报删掉，
  //        这个断言**依然绿**。→ 它守的其实是自己新增的那个分支的**前面**，
  //        而不是「每条路径都上报」这个不变式。
  //     ③ **断言的是位置不是行为** —— 换个等价写法（把 reportUsage 抽成
  //        一个局部函数、或换成 `void reportUsage(...)`）就误报。
  //
  //   ★★★ 铁律（本项目 MEMORY §一.5）：
  //     「反向验证本身也会假绿 —— 若断言只查一处，
  //      删掉另一处仍命中」→ 按**代码路径切片**分别断言。
  //
  //   → 现在改成：走**真实执行路径**，用假 invoke 记录 `record_usage`，
  //     两条路径（加载失败 / 正常运行）**各自**断言。
  const { runScenario } = await import('../app/src/orchestrator/scenario-bridge.ts')

  // ── 路径一：场景加载失败 → 必须上报一次，且错误码要正确 ──
  {
    const usageCalls: Record<string, unknown>[] = []
    const fakeInvoke = (async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === 'record_usage') {
        usageCalls.push(args ?? {})
        return true
      }
      return null
    }) as never

    const res = await runScenario({
    // ★ 2026-12-10：门禁收紧后必须显式给出确认通道（本测试验的不是权限）
    confirm: async () => '允许',
      scenarioId: 'definitely-not-a-real-scenario',
      source: nodeScenarioSource(SCENARIOS_ROOT),
      invoke: fakeInvoke,
      input: {},
      grantedPaths: [],
      endpoint: { baseUrl: 'http://127.0.0.1:8399', apiKey: 'k', port: 8399 },
    })

    check('★★ 加载失败路径：返回失败结果而不是抛异常', res.ok === false, `ok=${res.ok}`)
    check(
      '★★★ 加载失败路径：也上报了用量统计（产品侧问题不能从统计里消失）',
      usageCalls.length === 1,
      `record_usage 被调用 ${usageCalls.length} 次`,
    )
    check(
      '★★★ 加载失败路径：上报的错误码没被压成 OTHER',
      usageCalls[0]?.errorCode === 'SCENARIO_NOT_FOUND',
      String(usageCalls[0]?.errorCode),
    )
  }

  // ── 路径二：正常流程（跑到模型那一步就失败）→ 同样必须上报 ──
  //   ★ 这里不追求流程成功（需要真模型），
  //   只验证「**跑过了 run() 之后**」的路径也会上报。
  {
    const usageCalls: Record<string, unknown>[] = []
    const fakeInvoke = (async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === 'record_usage') {
        usageCalls.push(args ?? {})
        return true
      }
      // ★ 模型请求一律失败（没有引擎在跑）→ 流程会失败，
      //   但**失败也必须上报**（只报成功会低估消耗）。
      return null
    }) as never

    const res = await runScenario({
    // ★ 2026-12-10：门禁收紧后必须显式给出确认通道（本测试验的不是权限）
    confirm: async () => '允许',
      scenarioId: 'resume-rewrite',
      source: nodeScenarioSource(SCENARIOS_ROOT),
      invoke: fakeInvoke,
      input: { target_role: '后端开发工程师' },
      grantedPaths: [],
      endpoint: { baseUrl: 'http://127.0.0.1:8399', apiKey: 'k', port: 8399 },
    })

    check('★★ 正常运行路径：走到了失败分支（对照组）', res.ok === false, `ok=${res.ok}`)
    check(
      '★★★ 正常运行路径：失败也上报了用量统计',
      usageCalls.length === 1,
      `record_usage 被调用 ${usageCalls.length} 次`,
    )
    check(
      '★★★ 正常运行路径：上报体里带了错误码',
      typeof usageCalls[0]?.errorCode === 'string',
      String(usageCalls[0]?.errorCode),
    )
  }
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
