/**
 * ★★★★★ 档位化预算 / 最低档位检查 / 降级交付（第二十六轮新增） ★★★★★
 *
 * 【这个文件为什么必须存在】
 *
 * ★★★ 起因：第二十六轮要解决三个问题，而它们**没有一个会被现有测试发现**：
 *
 *   ① **预算按档位分档**
 *     原来 `totalTokenBudget = 120000` 是**按 2B（small）标定**的单一值。
 *     → 在 9B 机器上太松（一次失控的运行能烧掉 12 万 token，
 *       在 8GB 机器上就是几分钟的卡死）；
 *     → 在 0.8B 机器上太紧（0.8B 的 maxTokens=768 本身就跑不完合同精查）。
 *     ★★ 而「预算没分档」**不会让任何测试变红** ——
 *       没有分档时流程照样跑、结果照样对，只是「在某些设备上体验很差」。
 *
 *   ② **minModelTier 是「从未生效的约束」**
 *     两个场景包的 manifest 里都写了 `minModelTier: small`，
 *     但 grep 全项目 → **没有任何一处代码消费它**。
 *     → 这是第九轮 R19「从未生效的约束比没有约束更危险」的典型形态。
 *     ★★ 同样不会让任何测试变红 —— 因为没有任何测试断言「低档位会被拦住」。
 *
 *   ③ **预算超限的降级交付**
 *     原来撞预算 = 整次运行作废 → 用户等了几分钟，什么都拿不到。
 *     ★★ 同样不会让任何测试变红 —— 因为「什么都没拿到」也是一个合法结果。
 *
 * → 三者都是「**不接线也不会变红**」的机制，
 *   所以必须专门写测试守着，否则它们会慢慢退化成空承诺。
 *
 * 【本文件验什么】
 *
 *   ① 档位顺序与比较（tier.ts）
 *   ② 预算按档位分档的解析优先级
 *   ③ 各档位预算是「够用但不失控」
 *   ④ minModelTier 真正被接线（低档位 → 警告；strict → 阻断）
 *   ⑤ 降级交付：预算类失败交付已完成的部分
 *   ⑥ 降级交付：**非**预算类失败**绝不**降级（对照组）
 *   ⑦ 预算错误码不再被压成 STEP_EXCEPTION
 */

import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { Runner } from '../app/src/orchestrator/runner.ts'
import type { ChatResult, LLMClient } from '../app/src/orchestrator/llm.ts'
import {
  DEFAULT_BUDGET,
  TIER_BUDGET_PRESETS,
  resolveBudget,
} from '../app/src/orchestrator/budget.ts'
import {
  TIER_ORDER,
  parseTier,
  tierAtLeast,
  tierRank,
} from '../app/src/orchestrator/tier.ts'
import { checkCapability } from '../app/src/orchestrator/preflight.ts'
import { loadScenario } from '../app/src/orchestrator/manifest-loader.ts'
import { nodeFileIO } from './test_host.ts'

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

/** ★ 假 LLM —— 每次调用消耗固定数量的 token */
function spendingLLM(opts: {
  perCall?: { prompt?: number; completion?: number }
  content?: string
  record?: { calls: number }
}): LLMClient {
  const perCall = opts.perCall ?? { prompt: 100, completion: 50 }
  return {
    async chat(): Promise<ChatResult> {
      if (opts.record) opts.record.calls += 1
      return {
        ok: true,
        content: opts.content ?? '{"ok":true}',
        reasoningLength: 0,
        latencyMs: 1,
        usage: perCall,
      }
    },
  } as unknown as LLMClient
}

/** ★ 恒定失败的假 LLM */
function failingLLM(err: string): LLMClient {
  return {
    async chat(): Promise<ChatResult> {
      return {
        ok: false,
        content: '',
        error: err,
        reasoningLength: 0,
        latencyMs: 1,
      }
    },
  } as unknown as LLMClient
}

/** ★ 内存 FileIO */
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

/**
 * ★★★ 临时场景加载器 —— 只认绝对路径
 * （与 test_budget_guard.ts 同理，见那里的注释）
 */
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
 * ★★ 造一个「脚本步骤 + LLM 步骤」的最小场景
 *
 * ★ 为什么要有脚本步骤：
 *   降级交付要验证「已完成的脚本步骤产出物仍可用」，
 *   必须有一个**确定性脚本**先跑成功。
 */
function makeScenario(opts: {
  dir: string
  minModelTier?: string
  budget?: Record<string, number>
  llmTokens?: number
  /** ★ LLM 步骤的数量 —— 用于构造「第二次调用撞预算」的场景 */
  llmSteps?: number
}): string {
  const dir = opts.dir
  mkdirSync(dir, { recursive: true })

  const budgetYaml = opts.budget
    ? `\nbudget:\n${Object.entries(opts.budget)
        .map(([k, v]) => `  ${k}: ${v}`)
        .join('\n')}\n`
    : ''

  const llmCount = opts.llmSteps ?? 1
  const llmSteps = Array.from({ length: llmCount }, (_, i) => {
    return `  - id: analyze_${i}
    type: llm
    system: 你是测试用模型
    prompt_ref: prompts/analyze.tmpl
    schema_ref: schemas/result.json
    schema_name: result
    temperature: 0.1
    maxTokens: 512
    output: result_${i}`
  })

  writeFileSync(
    join(dir, 'manifest.yaml'),
    `id: tier-test
name: 档位测试
version: 1.0.0
description: 用于验证档位化预算与降级交付的最小场景
triggers:
  - 测试
${opts.minModelTier ? `minModelTier: ${opts.minModelTier}\n` : ''}${budgetYaml}steps:
  - id: read_input
    type: script
    tool: read_file
    args:
      path: "{{input.file}}"
    permission: read
    output: raw_text
${llmSteps.join('\n')}
`,
    'utf8',
  )

  mkdirSync(join(dir, 'prompts'), { recursive: true })
  mkdirSync(join(dir, 'schemas'), { recursive: true })
  writeFileSync(
    join(dir, 'prompts', 'analyze.tmpl'),
    '请分析以下内容：{{steps.read_input.value}}\n只输出符合 schema 的 JSON。\n',
    'utf8',
  )
  writeFileSync(
    join(dir, 'schemas', 'result.json'),
    JSON.stringify(
      {
        type: 'object',
        properties: { 结论: { type: 'string' } },
        required: ['结论'],
        additionalProperties: false,
      },
      null,
      2,
    ),
    'utf8',
  )
  return dir
}

/** ★ 造一个临时输入文件 */
function makeInputFile(): { dir: string; file: string } {
  const dir = mkdtempSync(join(tmpdir(), 'tier-input-'))
  const file = join(dir, 'input.txt')
  writeFileSync(file, '这是一段用于测试的输入内容，用来让读文件步骤产生有效的产出物。'.repeat(6), 'utf8')
  return { dir, file }
}

// ─────────────────────────────────────────────────────────────
// ① 档位顺序与比较
// ─────────────────────────────────────────────────────────────

section('1. 档位顺序与比较（tier.ts）')

{
  check('★★★ 档位顺序是 tiny < small < medium < large',
    tierRank('tiny') < tierRank('small') &&
      tierRank('small') < tierRank('medium') &&
      tierRank('medium') < tierRank('large'))

  check('★★ TIER_ORDER 的长度是 4', TIER_ORDER.length === 4, String(TIER_ORDER.length))

  check('★★★ 够档判断：small 达到 small', tierAtLeast('small', 'small'))
  check('★★★ 够档判断：small 不达到 medium', !tierAtLeast('small', 'medium'))
  check('★★★ 够档判断：large 达到 tiny', tierAtLeast('large', 'tiny'))
  check('★★★ 够档判断：tiny 不达到 small', !tierAtLeast('tiny', 'small'))

  // ★★ 非法档位必须保守处理（当成最低档）
  check('★★ 非法档位 rank 为 0', tierRank('gigantic' as never) === 0)

  check('★★ parseTier 正常解析', parseTier('small', 'medium') === 'small')
  check('★★ parseTier 非法值走兜底', parseTier('huge', 'medium') === 'medium')
  check('★★ parseTier 空值走兜底', parseTier(undefined, 'medium') === 'medium')
  check('★★ parseTier 大小写不敏感', parseTier('SMALL', 'medium') === 'small')
}

// ─────────────────────────────────────────────────────────────
// ② 预算按档位分档的解析
// ─────────────────────────────────────────────────────────────

section('2. 预算按档位分档的解析优先级')

{
  // ★★★ 档位预设必须真的不同 —— 否则「分档」是空承诺
  check('★★★ 四档预设互不相同（token 预算）',
    new Set(Object.values(TIER_BUDGET_PRESETS).map((p) => p.totalTokenBudget)).size === 4,
    JSON.stringify(Object.fromEntries(Object.entries(TIER_BUDGET_PRESETS).map(([k, v]) => [k, v.totalTokenBudget]))))

  check('★★ tiny 档预算比 small 紧（小模型输出更短，但要防反复重试）',
    TIER_BUDGET_PRESETS.tiny.totalTokenBudget < TIER_BUDGET_PRESETS.small.totalTokenBudget)
  check('★★ large 档预算比 small 松（单次调用更贵）',
    TIER_BUDGET_PRESETS.large.totalTokenBudget > TIER_BUDGET_PRESETS.small.totalTokenBudget)

  // ★★★ 优先级链
  const byTier = resolveBudget(null, null, 'tiny')
  check('★★★ 只给档位 → 用该档预设', byTier.totalTokenBudget === TIER_BUDGET_PRESETS.tiny.totalTokenBudget)
  check('★★★ 只给档位 → maxSteps 也来自预设',
    byTier.maxSteps === TIER_BUDGET_PRESETS.tiny.maxSteps, String(byTier.maxSteps))

  const withScenario = resolveBudget(null, { totalTokenBudget: 777 }, 'tiny')
  check('★★★ manifest 预算覆盖档位预设', withScenario.totalTokenBudget === 777, String(withScenario.totalTokenBudget))

  const withCaller = resolveBudget({ totalTokenBudget: 888 }, { totalTokenBudget: 777 }, 'tiny')
  check('★★★ 调用方预算覆盖 manifest', withCaller.totalTokenBudget === 888, String(withCaller.totalTokenBudget))

  const onlyManifest = resolveBudget(null, { maxSteps: 5 }, 'large')
  check('★★★ manifest 只覆盖它声明的字段，其余仍走档位预设',
    onlyManifest.maxSteps === 5 && onlyManifest.totalTokenBudget === TIER_BUDGET_PRESETS.large.totalTokenBudget)

  check('★★★ 缺省档位是 small（与引擎默认一致）',
    resolveBudget().totalTokenBudget === DEFAULT_BUDGET.totalTokenBudget)

  // ★★★ 各档位预设必须自洽（不能出现「预算比上限还小」这种荒谬配置）
  for (const tier of TIER_ORDER) {
    const p = TIER_BUDGET_PRESETS[tier]
    check(`★★ ${tier} 档预设自身合法（全部为正数）`,
      p.totalTokenBudget > 0 && p.maxSteps > 0 && p.maxToolCalls > 0 &&
      p.maxRepeatCalls > 0 && p.perToolCallCap > 0)
  }
}

// ─────────────────────────────────────────────────────────────
// ③ minModelTier 真正被接线
// ─────────────────────────────────────────────────────────────

section('3. 设备能力预检（checkCapability）')

{
  check('★★★ 没声明最低档位 → 直接放行',
    checkCapability({ currentTier: 'tiny' }).ok)
  check('★★★ 没声明最低档位 → 没有任何 issue',
    checkCapability({ currentTier: 'tiny' }).issues.length === 0)

  check('★★★ 档位够 → 放行且无 issue',
    checkCapability({ currentTier: 'medium', minModelTier: 'small' }).ok &&
      checkCapability({ currentTier: 'medium', minModelTier: 'small' }).issues.length === 0)

  const low = checkCapability({ currentTier: 'tiny', minModelTier: 'small' })
  check('★★★ 档位不够 → 默认不阻断（警告继续）', low.ok === true)
  check('★★★ 档位不够 → 产生一条 issue', low.issues.length === 1)
  check('★★★ 档位不够 → issue 里有「建议」', (low.issues[0]?.message ?? '').includes('建议'))
  check('★★★ 档位不够 → issue 里同时说出当前档与要求档',
    (low.issues[0]?.message ?? '').includes('tiny') &&
    (low.issues[0]?.message ?? '').includes('small'))

  const strict = checkCapability({ currentTier: 'tiny', minModelTier: 'small', strict: true })
  check('★★★ strict 模式 → 阻断', strict.ok === false)
  check('★★★ strict 模式 → issue 级别是 error', strict.issues[0]?.level === 'error')
}

// ─────────────────────────────────────────────────────────────
// ④ Runner 接线：最低档位检查真的会跑
// ─────────────────────────────────────────────────────────────

section('4. Runner：minModelTier 真的被接线')

{
  const { dir: inDir, file } = makeInputFile()
  const scnDir = join(inDir, 'scn')
  makeScenario({ dir: scnDir, minModelTier: 'small' })

  const scn = await loadTempScenario(scnDir)
  check('★★ manifest 的 minModelTier 被解析出来', scn.manifest.minModelTier === 'small', String(scn.manifest.minModelTier))

  // ★★★ 档位不足 + strict → 应当在流程开始前就阻断
  const strictRunner = new Runner({
    // ★ 2026-12-10：门禁收紧后必须显式给出确认通道（本测试验的不是权限）
    confirm: async () => '允许',
    llm: spendingLLM({ content: JSON.stringify({ 结论: 'ok' }) }) as unknown as LLMClient,
    tools: {},
    io: fakeIO,
    input: { file },
    grantedPaths: [inDir],
    modelTier: 'tiny',
    strictCapability: true,
  })
  const events: Array<{ type: string; detail?: string }> = []
  const strictRes = await strictRunner.run(scn, (e) => events.push(e))
  check('★★★ 档位不足（strict）→ 运行被阻断', strictRes.ok === false)
  check('★★★ 阻断错误码是 CAPABILITY_INSUFFICIENT',
    strictRes.error?.code === 'CAPABILITY_INSUFFICIENT', strictRes.error?.code)
  check('★★★ 阻断时一个模型都没调（省下用户的时间）',
    strictRes.usage?.llmCalls === 0, String(strictRes.usage?.llmCalls))
  check('★★★ 有用户可见的 check_fail 事件',
    events.some((e) => e.type === 'check_fail'))

  // ★★★ 档位不足但非 strict → 警告并继续
  const warnRunner = new Runner({
    // ★ 2026-12-10：门禁收紧后必须显式给出确认通道（本测试验的不是权限）
    confirm: async () => '允许',
    llm: spendingLLM({ content: JSON.stringify({ 结论: 'ok' }) }) as unknown as LLMClient,
    tools: {},
    io: fakeIO,
    input: { file },
    grantedPaths: [inDir],
    modelTier: 'tiny',
  })
  const warnEvents: Array<{ type: string; detail?: string }> = []
  const warnRes = await warnRunner.run(scn, (e) => warnEvents.push(e))
  check('★★★ 档位不足（非 strict）→ 有 check_warn 事件',
    warnEvents.some((e) => e.type === 'check_warn'))
  check('★★★ 档位不足（非 strict）→ 不阻断流程',
    warnRes.error?.code !== 'CAPABILITY_INSUFFICIENT', warnRes.error?.code)

  // ★★★ 档位够 → 不该有 warning
  const okRunner = new Runner({
    // ★ 2026-12-10：门禁收紧后必须显式给出确认通道（本测试验的不是权限）
    confirm: async () => '允许',
    llm: spendingLLM({ content: JSON.stringify({ 结论: 'ok' }) }) as unknown as LLMClient,
    tools: {},
    io: fakeIO,
    input: { file },
    grantedPaths: [inDir],
    modelTier: 'medium',
  })
  const okEvents: Array<{ type: string; detail?: string }> = []
  await okRunner.run(scn, (e) => okEvents.push(e))
  check('★★★ 档位足够 → 没有 check_warn',
    !okEvents.some((e) => e.type === 'check_warn'))
}

// ─────────────────────────────────────────────────────────────
// ⑤ 降级交付
// ─────────────────────────────────────────────────────────────

section('5. 降级交付：预算类失败交付已完成的部分')

{
  const { dir: inDir, file } = makeInputFile()
  const scnDir = join(inDir, 'scn')
  // ★★★ 预算设得极小 → 第一次调用花掉 1000 token，第二次调用前被预估拦下
  //
  //   ★ 为什么需要**两个** LLM 步骤：
  //     预算检查是「预估下一次会不会超」——
  //     第一次调用时还没有历史（hasEstimate=false），必然放行。
  //     → 要触发拦截，流程必须走到**第二次**模型调用。
  //   ★ 这正是真实场景的形态：合同精查路径有 4 次模型调用，
  //     前几次正常，第 3~4 次才可能撞顶。
  makeScenario({ dir: scnDir, budget: { totalTokenBudget: 1500 }, llmSteps: 2 })

  const scn = await loadTempScenario(scnDir)

  // ★ 读文件工具：用真实的 nodeFileIO，但把 LLM 换成高消耗的假 LLM
  const { readFile } = await import('node:fs/promises')
  const tools = {
    read_file: async (args: Record<string, unknown>) => {
      const p = String(args['path'] ?? '')
      return readFile(p, 'utf8')
    },
  }

  const runner = new Runner({
    // ★ 2026-12-10：门禁收紧后必须显式给出确认通道（本测试验的不是权限）
    confirm: async () => '允许',
    llm: spendingLLM({
      perCall: { prompt: 500, completion: 500 },
      content: JSON.stringify({ 结论: 'ok' }),
    }) as unknown as LLMClient,
    tools,
    io: fakeIO,
    input: { file },
    grantedPaths: [inDir],
  })

  const res = await runner.run(scn)
  check('★★★ 撞预算 → ok=false（不假装成功）', res.ok === false)
  check('★★★ 撞预算 → 错误码是预算类',
    (res.error?.code ?? '').startsWith('BUDGET_'), res.error?.code)
  check('★★★ 撞预算 → 带降级信息', res.degraded !== undefined)
  check('★★★ 降级信息标记为可交付', res.degraded?.ok === true)
  check('★★★ 降级信息里 completedSteps 非空',
    (res.degraded?.completedSteps.length ?? 0) > 0, JSON.stringify(res.degraded?.completedSteps))
  check('★★★ 降级信息里列出了被跳过的步骤',
    (res.degraded?.skippedSteps.length ?? 0) > 0, JSON.stringify(res.degraded?.skippedSteps))
  check('★★★ 降级信息里带上了已完成的产出物',
    res.degraded?.partialOutputs !== undefined &&
      Object.keys(res.degraded.partialOutputs).length > 0,
    JSON.stringify(res.degraded?.partialOutputs))
  check('★★★ 已完成的脚本步骤在 completedSteps 里',
    (res.degraded?.completedSteps ?? []).includes('read_input'),
    JSON.stringify(res.degraded?.completedSteps))
  check('★★★ 被跳过的正是模型步骤',
    (res.degraded?.skippedSteps ?? []).includes('analyze_1'),
    JSON.stringify(res.degraded?.skippedSteps))
  check('★★★ 降级说明里说清了「拿到了什么」',
    (res.degraded?.message ?? '').includes('可以直接使用') ||
      (res.degraded?.message ?? '').includes('结果'),
    res.degraded?.message)
  check('★★★ 降级说明里说清了「缺了什么」',
    (res.degraded?.message ?? '').includes('跳过'), res.degraded?.message)
  check('★★★ 撞预算前已完成的模型步骤也算数（第一个 LLM 步骤成功）',
    (res.degraded?.completedSteps ?? []).includes('analyze_0'),
    JSON.stringify(res.degraded?.completedSteps))
}

// ─────────────────────────────────────────────────────────────
// ⑥ 对照组：非预算类失败绝不降级
// ─────────────────────────────────────────────────────────────

section('6. 对照组：非预算类失败绝不降级')

{
  const { dir: inDir, file } = makeInputFile()
  const scnDir = join(inDir, 'scn')
  makeScenario({ dir: scnDir })

  const scn = await loadTempScenario(scnDir)

  const { readFile } = await import('node:fs/promises')
  const tools = {
    read_file: async (args: Record<string, unknown>) => {
      const p = String(args['path'] ?? '')
      return readFile(p, 'utf8')
    },
  }

  // ★ 模型恒定失败（配置类错误）→ 必须是硬失败，不降级
  const runner = new Runner({
    // ★ 2026-12-10：门禁收紧后必须显式给出确认通道（本测试验的不是权限）
    confirm: async () => '允许',
    llm: failingLLM('HTTP 500 Internal Server Error') as unknown as LLMClient,
    tools,
    io: fakeIO,
    input: { file },
    grantedPaths: [inDir],
    maxRetries: 0,
  })
  const res = await runner.run(scn)
  check('★★★ 模型失败 → ok=false', res.ok === false)
  check('★★★ 模型失败 → **没有**降级信息', res.degraded === undefined, JSON.stringify(res.degraded))
}

// ─────────────────────────────────────────────────────────────
// ⑦ 预算错误码不再被压成 STEP_EXCEPTION
// ─────────────────────────────────────────────────────────────

section('7. 预算错误码不再被压成 STEP_EXCEPTION')

{
  const { dir: inDir, file } = makeInputFile()
  const scnDir = join(inDir, 'scn')
  makeScenario({ dir: scnDir })

  const scn = await loadTempScenario(scnDir)

  const { readFile } = await import('node:fs/promises')
  let callCount = 0
  const tools = {
    read_file: async (args: Record<string, unknown>) => {
      callCount += 1
      const p = String(args['path'] ?? '')
      return readFile(p, 'utf8')
    },
  }

  // ★★★ 重复调用检测：同一个工具 + 同样的参数连续 4 次
  //   → 第 4 次应被 BUDGET_REPEAT_CALL 拦下
  //   → 错误码必须**原样保留**，不能变成 STEP_EXCEPTION
  const runner = new Runner({
    // ★ 2026-12-10：门禁收紧后必须显式给出确认通道（本测试验的不是权限）
    confirm: async () => '允许',
    llm: spendingLLM({ content: JSON.stringify({ 结论: 'ok' }) }) as unknown as LLMClient,
    tools,
    io: fakeIO,
    input: { file },
    grantedPaths: [inDir],
    budget: { maxRepeatCalls: 2 },
    maxRetries: 0,
  })

  // 手工构造「同一工具重复调用」的步骤序列
  const dupScenario = {
    ...scn,
    steps: [
      scn.steps[0]!,
      scn.steps[0]!,
      scn.steps[0]!,
      scn.steps[0]!,
    ],
  }

  const res = await runner.run(dupScenario as never)
  check('★★★ 重复调用被拦下 → ok=false', res.ok === false)
  check('★★★ 重复调用的错误码是 BUDGET_REPEAT_CALL',
    res.error?.code === 'BUDGET_REPEAT_CALL', res.error?.code)
  check('★★★ 错误码**没有**被压成 STEP_EXCEPTION',
    res.error?.code !== 'STEP_EXCEPTION', res.error?.code)
  check('★★★ 重复调用的工具只被调了 2 次（上限 2，第 3 次被拦下）',
    callCount === 2, String(callCount))
}

// ─────────────────────────────────────────────────────────────

console.log('\n====================================================')
console.log(`通过 ${passed} / 失败 ${failed}`)
console.log('====================================================')

if (failed > 0) {
  process.exit(1)
}
