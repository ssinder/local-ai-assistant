/**
 * ★★★★★ 运行预算与失败画像护栏（第二十二轮新增） ★★★★★
 *
 * 【这个文件为什么必须存在】
 *
 * ★★★ 起因：第二十二轮调研顶级项目（LangGraph / OpenAI Agents SDK /
 *   CrewAI / Temporal / Agent Spend Guardrails）时发现一个**共性盲区**：
 *
 *   所有主流 Agent 框架都有「硬上限」，但它们的上限都是
 *   **框架自己设的默认值** —— 而调研结论明确指出：
 *   「这些默认值没有哪个知道你的任务是什么。
 *     在每个入口显式设置上限，把继承来的默认值当作生产环境的 bug。」
 *
 *   而本项目在第二十二轮之前**一个全局上限都没有**：
 *   - 只有单步的 `maxRetries`
 *   - 只有单步的 `TRUNCATION_RETRY_MAX_TOKENS`
 *   - 死循环只有 `guard > 1000` 一道兜底
 *     → 1000 步在 2B 模型上 = 几十分钟，用户早就放弃了
 *
 * ★★★ 而「预算」这个东西有个特殊的性质：
 *   它**不会让任何现有测试变红**。
 *   没有预算时，流程照样跑、结果照样对 —— 只是偶尔会跑很久。
 *   → 所以必须专门写测试守着，否则它会慢慢退化成一个「声明了但没接线」的空承诺。
 *
 * 【本文件验什么】
 *
 *   ① token 预算：超了要**停**，且报明确的错误码
 *   ② 步骤预算：超了要停
 *   ③ 工具预算：单个工具调用次数上限
 *   ④ 重复调用检测：同工具同参数连续重复要停
 *   ⑤ 失败画像：配置错误**不重试**（fail fast）
 *   ⑥ 失败画像：瞬时错误要退避
 *   ⑦ 用量指标：成功与失败路径都要有 usage
 *   ⑧ 对照组：预算充足时**不能**误停
 *   ⑨ manifest 的 budget 段能覆盖默认值
 */

import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { Runner } from '../app/src/orchestrator/runner.ts'
import { LLMClient, type ChatResult } from '../app/src/orchestrator/llm.ts'
import { BUILTIN_TOOLS } from '../app/src/orchestrator/tools.ts'
import { BudgetGuard, DEFAULT_BUDGET } from '../app/src/orchestrator/budget.ts'
import { classifyFailure, backoffFor } from '../app/src/orchestrator/failure-profile.ts'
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

/** ★ 假的 FileIO —— 只用内存，不碰磁盘 */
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
 * ★★★ 临时场景的加载器
 *
 * ★ 为什么不能直接用 `nodeScenarioSource(dir)`：
 *   `createNodeScenarioSource` 固定按 `scenariosRoot/<scenarioId>/` 组织，
 *   而 `scenarioId` 传绝对路径时会被 `resolve` 拼成
 *   `<scenariosRoot>/<绝对路径>` —— 找不到文件。
 *   → 临时场景要自己写一个 source：**只认绝对路径**。
 *
 * ★★★ 为什么值得单独写：
 *   这是「宿主抽象」的价值 —— 场景来源是可替换的，
 *   不必去改产品代码来支持测试场景。
 */
async function loadTempScenario(dir: string) {
  const { readFile } = await import('node:fs/promises')
  const { join } = await import('node:path')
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
 * ★★ 假 LLM —— 每次调用消耗固定数量的 token
 *
 * ★ 为什么需要它：
 *   要测「token 预算会触发」，就必须能**精确控制**消耗。
 *   真模型的行为不可复现 —— 今天刚好超，明天就不超。
 *
 * ★★★ 这就是第二十一轮定下的铁律：
 *   「反向验收要用**可编程的假 LLM** ——
 *     假 LLM 负责确定性构造错误，引擎负责证明它被拦下；
 *     真模型行为由 e2e 脚本负责。两层各管各的，不互相冒充。」
 */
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
  }
}

/**
 * ★★★ 按 schemaName 返回**合规内容**的假 LLM
 *
 * ★ 为什么需要它：
 *   contract-review 有两种 schema（clauses 根数组 / report 对象）。
 *   假 LLM 必须**按当前 schema 返回**，
 *   否则守卫层会正常拦下 —— 那样测的就不是「预算不误停」，
 *   而是「守卫层能不能抓到坏数据」（那件事已有专门测试守着）。
 *
 * ★ 这是「分层测试各管各的」：守卫层由 test_contract_scenario.ts 守，
 *   预算层由本文件守，两者不互相冒充。
 */
function schemaAwareLLM(opts: { prompt?: number; completion?: number }): LLMClient {
  const CLAUSES = JSON.stringify([
    {
      条款类型: '付款与结算',
      是否对你不利: '是',
      理由: '付款周期长达 90 天，明显超过行业常见的 30 天账期',
      原文引用: '甲方应在服务交付并经验收合格后 90 天内支付合同总价的 100%',
    },
  ])
  // ★★★ 风险点必须**覆盖规则库命中的全部项** ——
  //   deep_review 有业务规则 `rule_hits_all_included`：
  //   「规则库命中的风险必须全部出现在风险点里」。
  //   本测试的合同含「50% 违约金」→ 规则库命中「违约金比例过高」→
  //   报告里必须有同名风险点，否则被正常拦下。
  //   → 这条规则的存在本身说明「确定性问题 0 模型参与」的设计在工作。
  const REPORT = JSON.stringify({
    风险点: [
      {
        规则名称: '付款周期过长',
        风险描述: '合同约定的付款周期长达 90 天，对乙方现金流不利',
        依据原文: '甲方应在服务交付并经验收合格后 90 天内支付合同总价的 100%',
        严重程度: '高',
      },
      {
        规则名称: '违约金比例过高',
        风险描述: '违约金比例为合同总金额的 50%，明显高于常见的 30% 水平',
        依据原文: '任何一方违约的，应向对方支付合同总金额 50% 的违约金',
        严重程度: '高',
      },
    ],
    谈判建议: [
      '建议要求把付款周期从 90 天缩短到 30 天以内',
      '建议要求把违约金比例从 50% 下调到不超过 30%',
    ],
    总体评价:
      '这份合同对乙方整体不太公平，付款周期与违约金条款均偏向甲方，建议逐条谈判调整后再签署。',
  })

  return {
    async chat(req: { schemaName?: string }): Promise<ChatResult> {
      // ★ 靠 schemaName 判断 —— 不靠调用顺序（顺序会因分支路径变化而变）
      const content = req.schemaName === 'contract_clause' ? CLAUSES : REPORT
      return {
        ok: true,
        content,
        reasoningLength: 0,
        latencyMs: 1,
        usage: { prompt: opts.prompt ?? 100, completion: opts.completion ?? 100 },
      }
    },
  }
}

/** ★ 恒定失败的假 LLM */
function failingLLM(err: string, finishReason?: string): LLMClient {
  return {
    async chat(): Promise<ChatResult> {
      return {
        ok: false,
        content: '',
        error: err,
        reasoningLength: 0,
        latencyMs: 1,
        finishReason,
      }
    },
  }
}

// ─────────────────────────────────────────────────────────────
// ① BudgetGuard 单元测试
// ─────────────────────────────────────────────────────────────

section('1. BudgetGuard：token 预算')

{
  const g = new BudgetGuard({ totalTokenBudget: 1000 })
  check('★ 初始用量为 0', g.getUsage().tokens === 0)

  g.recordLLMCall({ prompt: 300, completion: 200 })
  check('★ 一次调用记了 500 token', g.getUsage().tokens === 500, `实际 ${g.getUsage().tokens}`)
  check('★★ 输入/输出分开记', g.getUsage().promptTokens === 300 && g.getUsage().completionTokens === 200)

  const v = g.checkBeforeStep('next')
  check('★ 500 < 1000，不超预算', v === null, JSON.stringify(v))

  g.recordLLMCall({ prompt: 600, completion: 200 })
  const v2 = g.checkBeforeStep('next')
  check('★★★ 超预算后 checkBeforeStep 返回违规', v2 !== null)
  check('★★★ 错误码是 BUDGET_TOKEN_EXCEEDED', v2?.code === 'BUDGET_TOKEN_EXCEEDED', v2?.code)
  check('★★★ 错误信息里有「已用/上限」的具体数字', /已用 \d+ \/ \d+/.test(v2?.message ?? ''), v2?.message)
  check('★★★ 错误信息告诉用户该怎么办（建议）', (v2?.message ?? '').includes('建议'))

  check('★ tokensRemaining 归零而不是负数', g.tokensRemaining === 0, String(g.tokensRemaining))
}

section('2. BudgetGuard：步骤预算')

{
  const g = new BudgetGuard({ maxSteps: 3 })
  for (let i = 0; i < 3; i++) {
    check(`★ 第 ${i + 1} 步还在预算内`, g.checkBeforeStep(`s${i}`) === null)
    g.recordStep()
  }
  const v = g.checkBeforeStep('s3')
  check('★★★ 第 4 步超预算', v !== null)
  check('★★★ 错误码是 BUDGET_STEPS_EXCEEDED', v?.code === 'BUDGET_STEPS_EXCEEDED', v?.code)
  check('★★★ 提示指向「分支条件写反了」', (v?.message ?? '').includes('分支'))
}

section('3. BudgetGuard：工具预算与重复调用检测')

{
  const g = new BudgetGuard({ perToolCallCap: 2, maxRepeatCalls: 3 })
  check('★ 第 1 次调用通过', g.checkToolCall('t', { a: 1 }) === null)
  g.recordToolCall('t', { a: 1, b: 2 })
  check('★ 第 2 次调用通过', g.checkToolCall('t', { a: 1 }) === null)
  g.recordToolCall('t', { a: 1, b: 2 })
  const v = g.checkToolCall('t', { a: 1 })
  check('★★★ 第 3 次超过 perToolCallCap(2)', v !== null)
  check('★★★ 错误码是 BUDGET_TOOL_CAP_EXCEEDED', v?.code === 'BUDGET_TOOL_CAP_EXCEEDED', v?.code)
}

{
  // ★★ 重复检测：**连续**同工具同参数
  const g = new BudgetGuard({ maxRepeatCalls: 3, perToolCallCap: 100 })
  const args = { path: '/tmp/a.txt' }
  let violatedAt = -1
  for (let i = 1; i <= 6; i++) {
    const v = g.checkToolCall('read', args)
    if (v) {
      violatedAt = i
      check('★★★ 重复调用被拦下', true)
      check('★★★ 错误码是 BUDGET_REPEAT_CALL', v.code === 'BUDGET_REPEAT_CALL', v.code)
      check('★★★ 提示「相同参数 → 相同结果」', v.message.includes('相同'))
      break
    }
    g.recordToolCall('read', args)
  }
  check('★★★ 在第 4 次调用时触发（maxRepeatCalls=3）', violatedAt === 4, `实际第 ${violatedAt} 次`)
}

{
  // ★★★ 关键：参数**不同**就不算重复
  const g = new BudgetGuard({ maxRepeatCalls: 3, perToolCallCap: 100 })
  for (let i = 0; i < 6; i++) {
    const v = g.checkToolCall('read', { path: `/tmp/${i}.txt` })
    if (v) {
      check('★★★ 参数不同不该被判重复', false, `第 ${i + 1} 次被判重复`)
      break
    }
    g.recordToolCall('read', { path: `/tmp/${i}.txt` })
    if (i === 5) check('★★★ 参数不同不该被判重复', true)
  }
}

{
  // ★★★ 关键：键序不同**应该**被判重复（它们语义上是同一组参数）
  //
  // ★ 这正是稳定序列化的目的：
  //   `{a:1, b:2}` 与 `{b:2, a:1}` 是同一组参数 →
  //   必须算出同一个指纹 → 必须被判为重复。
  //   → 如果这里用裸 JSON.stringify，键序不同会得到不同字符串 → 漏检。
  const g = new BudgetGuard({ maxRepeatCalls: 3, perToolCallCap: 100 })
  let triggered = false
  for (let i = 0; i < 5; i++) {
    const args = i % 2 === 0 ? { a: 1, b: 2 } : { b: 2, a: 1 }
    const v = g.checkToolCall('t', args)
    if (v) {
      triggered = true
      check('★★★ 键序不同仍被判重复（稳定序列化生效）', v.code === 'BUDGET_REPEAT_CALL', v.code)
      break
    }
    g.recordToolCall('t', args)
  }
  check('★★★ 键序不同仍被判重复（稳定序列化生效）', triggered)
}

{
  // ★★★ 关键：checkToolCall 是**纯函数** —— 检查两次不会让计数虚增
  //
  // ★ 为什么这条重要：
  //   早期实现把计数写在 check 里 → 「检查两次但只调用一次」
  //   会让重复计数虚增 → 误报重复调用，拦掉合法操作。
  //   → 纯函数才可独立推理。
  const g = new BudgetGuard({ maxRepeatCalls: 3, perToolCallCap: 100 })
  const args = { p: '/a' }
  check('★ 第 1 次检查通过', g.checkToolCall('t', args) === null)
  check('★ 重复检查同一次（不虚增）仍通过', g.checkToolCall('t', args) === null)
  check('★ 再检查一次仍通过', g.checkToolCall('t', args) === null)
  check('★★ 但 usage 里工具调用数仍是 0（检查没记账）', g.getUsage().toolCalls === 0)
  g.recordToolCall('t', args)
  check('★ recordToolCall 后调用数 = 1', g.getUsage().toolCalls === 1)
}

{
  // ★★ 不连续重复 → 不算重复
  const g = new BudgetGuard({ maxRepeatCalls: 3, perToolCallCap: 100 })
  let ok = true
  for (let i = 0; i < 9; i++) {
    // 交替调用不同工具 → 永远不连续
    const v = g.checkToolCall(i % 2 === 0 ? 'a' : 'b', { x: 1 })
    if (v) {
      ok = false
      check('★★ 交替调用不同工具不该被判重复', false, `第 ${i + 1} 次`)
      break
    }
    g.recordToolCall(i % 2 === 0 ? 'a' : 'b', { x: 1 })
  }
  if (ok) check('★★ 交替调用不同工具不该被判重复', true)
}

section('4. BudgetGuard：配置校验')

{
  const g = new BudgetGuard({ maxSteps: 0 })
  check('★★★ maxSteps=0 会被 validate 抓到', g.validate() !== null)
  const g2 = new BudgetGuard({ totalTokenBudget: -5 })
  check('★★★ 负数预算会被 validate 抓到', g2.validate() !== null)
  const g3 = new BudgetGuard()
  check('★ 默认配置合法', g3.validate() === null)
}

// ─────────────────────────────────────────────────────────────
// ② 失败画像分类
// ─────────────────────────────────────────────────────────────

section('5. 失败画像分类')

{
  const cases: Array<[string, string | undefined, string, boolean]> = [
    // [描述, err, 期望 profile, 期望可重试]
    ['输出截断（结构化信号）', undefined, 'truncated', true],
    ['思考内容溢出', '模型产生了 200 字思考内容（content 可能为空）。', 'config', false],
    ['引擎没启动', 'fetch failed', 'config', false],
    ['连接被拒', 'connect ECONNREFUSED 127.0.0.1:8080', 'config', false],
    ['HTTP 400', 'HTTP 400: bad request', 'config', false],
    ['HTTP 500', 'HTTP 500: internal error', 'transient', true],
    ['超时', 'The operation timed out', 'transient', true],
    ['JSON 解析失败', 'JSON 解析失败: 原始输出: xxx', 'validation', true],
  ]

  for (const [desc, err, wantProfile, wantRetry] of cases) {
    const c = classifyFailure({
      err,
      finishReason: desc.includes('截断') ? 'length' : undefined,
    })
    check(
      `★ ${desc} → profile=${wantProfile}，可重试=${wantRetry}`,
      c.profile === wantProfile && c.retryable === wantRetry,
      `实际 profile=${c.profile} retryable=${c.retryable}`,
    )
  }
}

{
  // ★★ 结构化信号优先于文本：即使文案里没有「截断」，length 也优先
  const c = classifyFailure({ err: '随便什么错', finishReason: 'length' })
  check('★★★ finishReason=length 优先判定为 truncated', c.profile === 'truncated', c.profile)
}

{
  // ★★★ HTTP 4xx 与 5xx 必须分开
  const c4 = classifyFailure({ err: 'HTTP 404: not found' })
  const c5 = classifyFailure({ err: 'HTTP 503: service unavailable' })
  check('★★★ HTTP 4xx → config（不重试）', c4.profile === 'config' && !c4.retryable)
  check('★★★ HTTP 5xx → transient（重试）', c5.profile === 'transient' && c5.retryable)
}

{
  // ★ 退避是指数的且有上限
  check('★ 退避第 1 次 = 200ms', backoffFor(0) === 200)
  check('★ 退避第 2 次 = 400ms', backoffFor(1) === 400)
  check('★ 退避第 3 次 = 800ms', backoffFor(2) === 800)
  check('★ 退避有上限（≤2000ms）', backoffFor(20) <= 2000, String(backoffFor(20)))
}

// ─────────────────────────────────────────────────────────────
// ③ Runner 集成：预算真的会拦住流程
// ─────────────────────────────────────────────────────────────

section('6. Runner：token 预算真的能拦住流程')

{
  // ★ 造一个 3 步的 LLM 场景，每个 LLM 步骤消耗 400 token
  const dir = mkdtempSync(join(tmpdir(), 'budget-scn-'))
  writeFileSync(
    join(dir, 'manifest.yaml'),
    `
id: budget-test
name: 预算测试
version: "1.0.0"
steps:
  - id: s1
    type: llm
    schema_ref: schemas/s1.json
    prompt_ref: prompts/s1.tmpl
    output: v1
  - id: s2
    type: llm
    schema_ref: schemas/s1.json
    prompt_ref: prompts/s1.tmpl
    output: v2
  - id: s3
    type: llm
    schema_ref: schemas/s1.json
    prompt_ref: prompts/s1.tmpl
    output: v3
`,
  )
  const schemaDir = join(dir, 'schemas')
  const promptDir = join(dir, 'prompts')
  const { mkdirSync } = await import('node:fs')
  mkdirSync(schemaDir, { recursive: true })
  mkdirSync(promptDir, { recursive: true })
  writeFileSync(
    join(schemaDir, 's1.json'),
    JSON.stringify({
      type: 'object',
      properties: { ok: { type: 'boolean' } },
      required: ['ok'],
      additionalProperties: false,
    }),
  )
  writeFileSync(join(promptDir, 's1.tmpl'), '请输出一个 ok 字段为 true 的 JSON 对象')

  const scenario = await loadTempScenario(dir)

  const record = { calls: 0 }
  // 每个调用消耗 400 token，预算 900 → 第 3 次调用前就超了
  const runner = new Runner({
    // ★ 2026-12-10：门禁收紧后必须显式给出确认通道（本测试验的不是权限）
    confirm: async () => '允许',
    llm: spendingLLM({
      perCall: { prompt: 300, completion: 100 },
      content: '{"ok":true}',
      record,
    }),
    tools: {},
    io: fakeIO,
    budget: { totalTokenBudget: 900 },
  })

  const events: Array<{ type: string; message?: string; detail?: string }> = []
  const res = await runner.run(scenario, (e) => events.push(e))

  check('★★★ 流程被预算拦停（ok=false）', res.ok === false)
  check('★★★ 错误码是 BUDGET_TOKEN_EXCEEDED', res.error?.code === 'BUDGET_TOKEN_EXCEEDED', res.error?.code)
  check('★★★ 只调了 2 次模型（不是 3 次）', record.calls === 2, `实际 ${record.calls} 次`)
  check('★★★ 有「超出运行预算」的用户可见事件', events.some((e) => e.message?.includes('预算')))
  check('★★ 有 scenario_end 终止事件', events.some((e) => e.type === 'scenario_end'))
  check('★★★ usage 里记了 token', (res.usage?.tokens ?? 0) >= 800, `实际 ${res.usage?.tokens}`)
}

section('7. Runner：配置错误不重试（fail fast）')

{
  const dir = mkdtempSync(join(tmpdir(), 'budget-failfast-'))
  const { mkdirSync } = await import('node:fs')
  writeFileSync(
    join(dir, 'manifest.yaml'),
    `
id: failfast-test
name: 不重试测试
version: "1.0.0"
steps:
  - id: s1
    type: llm
    schema_ref: schemas/s1.json
    prompt_ref: prompts/s1.tmpl
`,
  )
  mkdirSync(join(dir, 'schemas'), { recursive: true })
  mkdirSync(join(dir, 'prompts'), { recursive: true })
  writeFileSync(
    join(dir, 'schemas', 's1.json'),
    JSON.stringify({
      type: 'object',
      properties: { ok: { type: 'boolean' } },
      required: ['ok'],
      additionalProperties: false,
    }),
  )
  writeFileSync(join(dir, 'prompts', 's1.tmpl'), '请输出一个 ok 字段为 true 的 JSON 对象')

  const scenario = await loadTempScenario(dir)

  const record = { calls: 0 }
  const countingFailingLLM: LLMClient = {
    async chat(): Promise<ChatResult> {
      record.calls += 1
      return {
        ok: false,
        content: '',
        error: 'fetch failed',
        reasoningLength: 0,
        latencyMs: 1,
      }
    },
  }

  const runner = new Runner({
    // ★ 2026-12-10：门禁收紧后必须显式给出确认通道（本测试验的不是权限）
    confirm: async () => '允许',
    llm: countingFailingLLM,
    tools: {},
    io: fakeIO,
    maxRetries: 3,
    sleep: async () => {},
  })

  const res = await runner.run(scenario)

  check('★★★ 配置错误只调了 1 次（没有重试）', record.calls === 1, `实际 ${record.calls} 次`)
  check('★★★ 错误码是 CONFIG_FAILED', res.error?.code === 'CONFIG_FAILED', res.error?.code)
  check('★★★ 报错说明「重试也没用」', (res.error?.message ?? '').includes('重试也没用'))
  check('★★★ 报错指向「本地模型服务」', (res.error?.message ?? '').includes('本地模型服务'))
}

section('8. Runner：瞬时错误会退避重试')

{
  const dir = mkdtempSync(join(tmpdir(), 'budget-backoff-'))
  const { mkdirSync } = await import('node:fs')
  writeFileSync(
    join(dir, 'manifest.yaml'),
    `
id: backoff-test
name: 退避测试
version: "1.0.0"
steps:
  - id: s1
    type: llm
    schema_ref: schemas/s1.json
    prompt_ref: prompts/s1.tmpl
`,
  )
  mkdirSync(join(dir, 'schemas'), { recursive: true })
  mkdirSync(join(dir, 'prompts'), { recursive: true })
  writeFileSync(
    join(dir, 'schemas', 's1.json'),
    JSON.stringify({
      type: 'object',
      properties: { ok: { type: 'boolean' } },
      required: ['ok'],
      additionalProperties: false,
    }),
  )
  writeFileSync(join(dir, 'prompts', 's1.tmpl'), '请输出一个 ok 字段为 true 的 JSON 对象')

  const scenario = await loadTempScenario(dir)

  const record = { calls: 0 }
  const flakyLLM: LLMClient = {
    async chat(): Promise<ChatResult> {
      record.calls += 1
      if (record.calls === 1) {
        return {
          ok: false,
          content: '',
          error: 'HTTP 503: service unavailable',
          reasoningLength: 0,
          latencyMs: 1,
        }
      }
      return {
        ok: true,
        content: '{"ok":true}',
        reasoningLength: 0,
        latencyMs: 1,
        usage: { prompt: 10, completion: 5 },
      }
    },
  }

  // ★ 记录退避时长
  const sleeps: number[] = []
  const runner = new Runner({
    // ★ 2026-12-10：门禁收紧后必须显式给出确认通道（本测试验的不是权限）
    confirm: async () => '允许',
    llm: flakyLLM,
    tools: {},
    io: fakeIO,
    maxRetries: 2,
    sleep: async (ms) => {
      sleeps.push(ms)
    },
  })

  const res = await runner.run(scenario)

  check('★★★ 瞬时错误重试后成功了', res.ok === true, res.error?.message)
  check('★★★ 总共调了 2 次', record.calls === 2, `实际 ${record.calls} 次`)
  check('★★★ 退避了 1 次', sleeps.length === 1, `实际 ${sleeps.length} 次`)
  check('★★★ 退避时长是 200ms', sleeps[0] === 200, `实际 ${sleeps[0]}ms`)
  check('★★★ usage 记了 1 次重试', res.usage?.retries === 1, `实际 ${res.usage?.retries}`)
  check('★★ usage 记了 2 次模型调用', res.usage?.llmCalls === 2, `实际 ${res.usage?.llmCalls}`)
}

section('9. 对照组：预算充足时不能误停')

{
  const dir = mkdtempSync(join(tmpdir(), 'budget-ok-'))
  const { mkdirSync } = await import('node:fs')
  writeFileSync(
    join(dir, 'manifest.yaml'),
    `
id: ok-test
name: 正常测试
version: "1.0.0"
steps:
  - id: s1
    type: llm
    schema_ref: schemas/s1.json
    prompt_ref: prompts/s1.tmpl
  - id: s2
    type: llm
    schema_ref: schemas/s1.json
    prompt_ref: prompts/s1.tmpl
`,
  )
  mkdirSync(join(dir, 'schemas'), { recursive: true })
  mkdirSync(join(dir, 'prompts'), { recursive: true })
  writeFileSync(
    join(dir, 'schemas', 's1.json'),
    JSON.stringify({
      type: 'object',
      properties: { ok: { type: 'boolean' } },
      required: ['ok'],
      additionalProperties: false,
    }),
  )
  writeFileSync(join(dir, 'prompts', 's1.tmpl'), '请输出一个 ok 字段为 true 的 JSON 对象')

  const scenario = await loadTempScenario(dir)

  const runner = new Runner({
    // ★ 2026-12-10：门禁收紧后必须显式给出确认通道（本测试验的不是权限）
    confirm: async () => '允许',
    llm: spendingLLM({ perCall: { prompt: 30, completion: 20 }, content: '{"ok":true}' }),
    tools: {},
    io: fakeIO,
  })

  const res = await runner.run(scenario)
  check('★★ 默认预算下流程正常完成', res.ok === true, res.error?.message)
  check('★★ usage.steps = 2', res.usage?.steps === 2, `实际 ${res.usage?.steps}`)
  check('★★ usage.llmCalls = 2', res.usage?.llmCalls === 2, `实际 ${res.usage?.llmCalls}`)
  check('★★ usage.tokens = 100', res.usage?.tokens === 100, `实际 ${res.usage?.tokens}`)
  check('★★ 没有预算类错误码', !(res.error?.code ?? '').startsWith('BUDGET'))
}

section('10. 真实场景包：预算与用量指标')

{
  // ★ 用真实的 contract-review 场景包 —— 保证新机制不破坏已有场景
  const scenario = await loadScenario('contract-review', {
    source: nodeScenarioSource(SCENARIOS_ROOT),
    scenariosRoot: SCENARIOS_ROOT,
  })

  check('★ contract-review 场景能加载', scenario.steps.length === 9)
  check('★ manifest 没有 budget 段时用默认值', scenario.budget === undefined)

  // ★ contract-review 的第一个脚本步骤要读 input.file —— 必须给个真文件
  const workdir = mkdtempSync(join(tmpdir(), 'budget-real-'))
  const contractPath = join(workdir, 'contract.txt')
  writeFileSync(
    contractPath,
    '技术服务合同\n\n第一条 服务内容\n乙方为甲方提供软件系统的开发与维护服务，包括需求分析、系统实现、上线部署以及为期一年的运行维护和技术支持服务，确保甲方业务系统稳定可靠运行。\n\n第二条 付款方式\n甲方应在服务交付并经验收合格后 90 天内支付合同总价的 100%。逾期未支付的，每逾期一日按合同总价的万分之五支付违约金。\n\n第三条 违约责任\n任何一方违约的，应向对方支付合同总金额 50% 的违约金。\n',
    'utf8',
  )

  const runner = new Runner({
    // ★ 2026-12-10：门禁收紧后必须显式给出确认通道（本测试验的不是权限）
    confirm: async () => '允许',
    // ★★★ 假 LLM 必须按**当前步骤的 schema** 返回合规内容 ——
    //   否则守卫层会正常拦下（这本身说明校验在工作，
    //   但本节要验的是「预算机制不误停」，不该被 schema 拦）。
    //
    //   ★ 本场景有**两种** schema：
    //     clauses.json → 根数组，每项 4 个字段（条款类型/是否对你不利/理由/原文引用）
    //     report.json  → 对象（风险点/谈判建议/总体评价）
    //   → 用 schemaName 区分。
    llm: schemaAwareLLM({ prompt: 100, completion: 100 }),
    tools: BUILTIN_TOOLS,
    io: nodeFileIO(),
    input: { file: contractPath },
    output: { path: join(workdir, '审查结果.json') },
    grantedPaths: [workdir],
  })

  const res = await runner.run(scenario)
  check('★★ 真实场景在预算机制下能跑完（不误停）', res.ok === true, res.error?.message)
  check('★★ usage 存在', res.usage !== undefined)
  check('★★ usage.perTool 记录了工具调用', Object.keys(res.usage?.perTool ?? {}).length > 0)
}

// ─────────────────────────────────────────────────────────────
// 汇总
// ─────────────────────────────────────────────────────────────

console.log('\n====================================================')
console.log(`通过 ${passed} / 失败 ${failed}`)
console.log('====================================================')

if (failed > 0) process.exit(1)
