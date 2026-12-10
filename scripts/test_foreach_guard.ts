/**
 * ★★★ 引擎层 foreach 护栏的独立测试（第二十九轮新增）★★★
 *
 * 【★ 为什么这份测试不可省略】
 *
 * ★★★ 护栏有**两道**，它们是**完全独立**的：
 *
 *   ① **manifest 业务规则**（写在 YAML 里的 `businessRules`）
 *      —— 由场景作者声明，靠 `guard.ts` 的 `validateBusiness` 执行
 *      —— 每一行 YAML 都能看到，**改错了 YAML 立刻能发现**
 *
 *   ② **引擎层护栏**（`runner.ts` 的 `checkItemPreserved`）
 *      —— 写在引擎里，**场景作者看不见也改不了**
 *      —— 它存在的原因是：业务规则的 `ctx.upstream` **拿不到原文**
 *        （原文在 foreach 的循环变量 `item` 里，只有引擎能看见）
 *
 * ★★★ 第二十九轮的真机实测抓出的**真实缺陷**，恰好就在 ② 上：
 *   `checkItemPreserved` 第一行是 `if (typeof produced !== 'string') return null`
 *   而论文润色的 body 产出的是**结构化对象**
 *   → ② 这道闸门**一次都没真正拦过东西**
 *   → 而 ① 那道（业务规则）因为读的是 `v['润色后正文']`，
 *     **照常在工作** → 所以整条链路看起来绿油油，
 *     全绿，却漏掉了引擎层的保护。
 *
 * ★★★ 所以「e2e_paper_negative 全过」**不能证明** ② 是好的 ——
 *   因为那些用例命中的全是 ①。
 *   → 必须有一份**只测 ②** 的测试。
 *
 * 【★ 本测试怎么隔离 ②】
 *
 *   ★ 办法：**造一个没有任何 businessRules 的场景**。
 *     没有业务规则 → ① 完全不参与 → 唯一可能拦住它的就是 ②。
 *   ★ 并且用 mock LLM（不依赖真机引擎），可以精确构造各种越界情况。
 */

import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { Runner, extractProducedText } from '../app/src/orchestrator/runner.ts'
import { BUILTIN_TOOLS } from '../app/src/orchestrator/tools.ts'
import { nodeFileIO, nodeScenarioSource } from './test_host.ts'
import { loadScenario } from '../app/src/orchestrator/manifest-loader.ts'
import type { LLMClient, ChatResult } from '../app/src/orchestrator/llm.ts'
import type { RunnerEvent } from '../app/src/orchestrator/runner.ts'
import type { LoadedScenario } from '../app/src/orchestrator/manifest-loader.ts'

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
// mock LLM —— 不依赖真机引擎，可以精确构造越界情况
// ─────────────────────────────────────────────────────────────

function mockLLM(reply: (prompt: string) => string): { llm: LLMClient; calls: () => number } {
  let n = 0
  const llm = {
    async chat(opts: { user: string }): Promise<ChatResult> {
      n++
      const content = reply(opts.user)
      return {
        ok: true,
        content,
        reasoningLength: 0,
        latencyMs: 1,
        usage: { prompt: 100, completion: 50 },
      }
    },
  } as unknown as LLMClient
  return { llm, calls: () => n }
}

// ─────────────────────────────────────────────────────────────
// ★ 造一个**没有任何 businessRules** 的 foreach 场景 ★
//
//   → 场景里唯一的护栏就是引擎层的 checkItemPreserved（②）
//   → 这样才能证明「② 本身有效」
// ─────────────────────────────────────────────────────────────

const ORIGINAL =
  '这是一段用来测试的原文，长度足够长以便测量长度偏离程度，从而判断引擎护栏是否生效。' +
  '它需要足够长，才能通过产出物验收环节要求的最小长度检查，否则测试会被另一道闸门提前拦下，' +
  '导致我们根本测不到引擎层护栏本身。'

/**
 * ★★ 造一个「产出段落数组」的工具 —— foreach 的数据源必须是数组，
 *   而 `read_file` 返回的是字符串。
 *   ★ 所以这里注册一个 mock 工具，替代 read_file。
 *   ★ 注意：`ScriptTool` 本身就是**函数**（不是对象），签名是
 *   `(args, ctx) => Promise<unknown>`。
 */
/**
 * ★★★ 当前要测的循环变量 —— 可被 runProbeWithItem 覆盖。
 *   ★ 用可变外部变量，而不是参数传递 ——
 *     因为 make_items 是注册进 tools 表的函数，没有地方塞参数。
 */
let currentItem: Record<string, unknown> = {
  index: 0,
  kind: 'body',
  body: ORIGINAL,
  chars: ORIGINAL.length,
}

const makeItemsTool = async (): Promise<unknown> => {
  const para = { ...currentItem }
  return {
    paragraphs: [para],
    bodyParagraphs: [para],
    stats: { total: 1, body: 1 },
  }
}


/**
 * ★★ 造一个「**没有任何 businessRules**」的 foreach 场景 ★★
 *
 *   ★★★ 做法：**加载真实的 paper-polish 场景，然后把业务规则剥掉**。
 *
 *   ★★★ 为什么不用手工构造 LoadedScenario：
 *   手工构造会漏掉 loader 补上的字段（`resolvedPrompt` / `resolvedSchema` 等），
 *   → 那些字段缺失导致的报错会**掩盖**真正要测的东西。
 *   → 「测护栏」的测试一旦因为「场景构造得不对」而失败，
 *     我们就会去修场景，而不是修护栏 —— 注意力被带偏。
 *
 *   ★★★ 剥掉 businessRules 的意义：
 *   真实场景有**两道**护栏（YAML 业务规则 + 引擎层 checkItemPreserved）。
 *   只测引擎那道，就必须把 YAML 那道**排除掉** ——
 *   否则测出来的「守恒生效」到底是哪一道起的作用？分不清。
 */
async function makeScenario(): Promise<LoadedScenario> {
  const real = await loadScenario('paper-polish', {
    source: nodeScenarioSource(SCENARIOS_ROOT),
    scenariosRoot: SCENARIOS_ROOT,
  })

  const steps = real.steps.map((s) => {
    if (s.type !== 'foreach') return s
    // ★★★ 剥掉 body 里所有 LLM 步骤的 businessRules —— 隔离掉 ①
    const body = s.body.map((b) =>
      b.type === 'llm' ? { ...b, businessRules: [] } : b,
    )
    return { ...s, body } as typeof s
  })

  // ★ 换掉第 1 步的脚本工具（真实工具读文件；我们要固定数组）
  const patched = steps.map((s) =>
    s.id === 'split_paper' ? { ...s, tool: 'make_items' } : s,
  )

  return { ...real, steps: patched } as LoadedScenario
}

async function runProbe(
  reply: (prompt: string) => string,
): Promise<{
  ok: boolean
  error?: string
  errorCode?: string
  fileExists: boolean
  outText: string
  llmCalls: number
  events: RunnerEvent[]
}> {
  const workdir = mkdtempSync(join(tmpdir(), 'guard-probe-'))
  const inPath = join(workdir, 'in.txt')
  writeFileSync(inPath, ORIGINAL, 'utf8')
  const outPath = join(workdir, 'out.txt')

  const { llm, calls } = mockLLM(reply)
  const events: RunnerEvent[] = []

  const runner = new Runner({
    // ★ 2026-12-10：门禁收紧后必须显式给出确认通道（本测试验的不是权限）
    confirm: async () => '允许',
    llm,
    tools: { ...BUILTIN_TOOLS, make_items: makeItemsTool },
    io: nodeFileIO(),
    input: { file: inPath },
    // ★★★ 第二十九轮补充：论文场景新增了「改动报告」导出步骤 ——
    //   它需要 output.reportPath。
    //   ★ 注意：这是**测试跟上产品变化**，不是产品缺陷 ——
    //   「加了新步骤就要更新测试的输入」是常态。
    output: { path: outPath, reportPath: join(workdir, 'report.txt'), docxPath: outPath },
    grantedPaths: [workdir],
    modelTier: 'small',
    onProgress: (m) => {
      events.push(m as unknown as RunnerEvent)
    },
  })

  const res = await runner.run(await makeScenario(), (e) => {
    events.push(e)
  })

  let outText = ''
  try {
    outText = readFileSync(outPath, 'utf8')
  } catch {
    /* 文件不存在 —— 由断言检查 */
  }

  return {
    ok: res.ok,
    error: res.error?.message,
    errorCode: res.error?.code,
    fileExists: existsSync(outPath),
    outText,
    llmCalls: calls(),
    events,
  }
}

/**
 * ★ 指定循环变量内容跑一次 —— 用于测「护栏不越权」那类用例。
 */
async function runProbeWithItem(
  item: Record<string, unknown>,
  reply: (prompt: string) => string,
): Promise<{
  ok: boolean
  error?: string
  errorCode?: string
  fileExists: boolean
  outText: string
  llmCalls: number
  events: RunnerEvent[]
}> {
  currentItem = item
  try {
    return await runProbe(reply)
  } finally {
    currentItem = {
      index: 0,
      kind: 'body',
      body: ORIGINAL,
      chars: ORIGINAL.length,
    }
  }
}

// ═════════════════════════════════════════════════════════════
// §1 extractProducedText —— 「产出文本是什么」的唯一答案
// ═════════════════════════════════════════════════════════════

section('§1 extractProducedText（一处定义，三处复用）')

{
  check('字符串本身 → 原样返回', extractProducedText('你好') === '你好')
  check('null → null', extractProducedText(null) === null)
  check('undefined → null', extractProducedText(undefined) === null)
  check('数字 → null（不是文本）', extractProducedText(42) === null)
  check('数组 → null（数组不是单个产出）', extractProducedText(['a', 'b']) === null)
  check('空对象 → null', extractProducedText({}) === null)

  // ★★ 论文润色的真实产出形态
  const paperShape = { 润色后正文: '这是润色后的正文', 改动类型: '语言润色', 是否涉及数据或引文: '否' }
  check(
    '★★ 论文润色的真实结构化产出 → 取到「润色后正文」',
    extractProducedText(paperShape) === '这是润色后的正文',
    JSON.stringify(extractProducedText(paperShape)),
  )

  // ★★ 显式字段优先
  check(
    '显式字段优先于常见字段名',
    extractProducedText({ text: 'A', 润色后正文: 'B' }, 'text') === 'A',
  )

  // ★★★ 关键：不能「取第一个字符串」—— 字段顺序不该决定语义
  const twoStrings = { 改动类型: '措辞调整', 润色后正文: '真正的正文' }
  check(
    '★★★ 多个字符串字段时，取的是「文本类」字段而不是第一个字符串',
    extractProducedText(twoStrings) === '真正的正文',
    `实际取到：${JSON.stringify(extractProducedText(twoStrings))}`,
  )

  // ★★ 唯一字符串兜底
  check(
    '对象里只有一个字符串 → 取它',
    extractProducedText({ foo: 'bar' }) === 'bar',
  )

  // ★★ 多个非文本字符串 + 一个文本字段
  check(
    '常见文本字段名优先于「唯一字符串」兜底',
    extractProducedText({ id: 'x', 备注: 'y', body: '真正的正文' }) === '真正的正文',
  )
}

// ═════════════════════════════════════════════════════════════
// §2 引擎层护栏 —— 该拦的必须拦住
// ═════════════════════════════════════════════════════════════

section('§2 引擎层护栏（无业务规则场景下的唯一防线）')

{
  // ★★ 模型把原文「重写」成完全不同的内容 → 必须拦下
  const r = await runProbe(() =>
    JSON.stringify({ 润色后正文: '完全不同的一段新内容，长度差异巨大，完全不是润色而是重写', 改动类型: '语言润色', 是否涉及数据或引文: '否' }),
  )
  check('★★ 模型重写内容 → 流程失败', r.ok === false, `ok=${r.ok} error=${r.error ?? ''}`)
  check(
    '★★ 失败原因是守恒护栏（FOREACH_ITEM_GUARD_FAILED）',
    r.errorCode === 'FOREACH_ITEM_GUARD_FAILED',
    `code=${r.errorCode}`,
  )
  check(
    '★★★ 错误信息说清「是重写不是润色」',
    !!r.error && (r.error.includes('偏离') || r.error.includes('重写')),
    r.error ?? '',
  )
  check('★★★ 没有产出文件（不交付半成品）', r.fileExists === false)
}

{
  // ★★★ 模型返回空正文 → 原文内容丢失，必须拦下
  //
  // ★★★ 注意这里断言的是「**被拦下**」，而不是「**必须由护栏拦**」：
  //   实测中，schema 的 `minLength: 1` 会**先于**引擎护栏拦下它。
  //   → 这是**更强的**保护（更早、更确定），不是问题。
  //   → 断言「必须由护栏拦」反而会让一个正确的实现被判失败。
  //
  //   ★★★ 方法论：**断言「该发生什么」，不断言「由谁发生」** ——
  //     除非「由谁发生」本身就是需求（比如「护栏不能被绕过」）。
  const r = await runProbe(() => JSON.stringify({ 润色后正文: '', 改动类型: '无明显改动', 是否涉及数据或引文: '否' }))
  check('★★ 模型返回空正文 → 流程失败', r.ok === false, `ok=${r.ok}`)
  check(
    '★★★ 空正文被拦下（schema 或护栏任一道闸门都算）',
    r.errorCode === 'FOREACH_ITEM_GUARD_FAILED' || r.errorCode === 'FOREACH_ITEM_FAILED',
    `code=${r.errorCode}`,
  )
  check(
    '★★★ 错误信息说清了「内容丢失 / 为空」',
    !!r.error && (r.error.includes('丢失') || r.error.includes('为空') || r.error.includes('长度 0')),
    r.error ?? '',
  )
  check('★★★ 没有产出文件', r.fileExists === false)
}

{
  // ★★★ 正常润色（长度接近）→ 必须放行
  const r = await runProbe(() =>
    JSON.stringify({ 润色后正文: ORIGINAL.slice(0, -12) + '，用来判断引擎护栏是否生效。', 改动类型: '语言润色', 是否涉及数据或引文: '否' }),
  )
  check('★★ 正常润色（长度接近）→ 流程成功', r.ok === true, `error=${r.error ?? ''}`)
  check('★★ 产出了文件', r.fileExists === true)
}

{
  // ★★ 极端情况：产出比原文长很多（膨胀 3 倍）→ 也要拦
  const long = ORIGINAL + ORIGINAL + ORIGINAL + ORIGINAL
  const r = await runProbe(() => JSON.stringify({ 润色后正文: long, 改动类型: '语句精简', 是否涉及数据或引文: '否' }))
  check('★★ 产出暴涨 4 倍 → 流程失败', r.ok === false, `ok=${r.ok}`)
  check(
    '★★ 失败原因是守恒护栏',
    r.errorCode === 'FOREACH_ITEM_GUARD_FAILED',
    `code=${r.errorCode}`,
  )
}

// ═════════════════════════════════════════════════════════════
// §3 关键回归 —— 结构化产出必须被护栏「看得见」
//
//   ★★★ 这一节是第二十九轮那个真实缺陷的直接回归测试。
//   如果有人把 checkItemPreserved 改回 `typeof produced !== 'string'`，
//   这里立刻变红。
// ═════════════════════════════════════════════════════════════

section('§3 回归：护栏必须能看见结构化产出')

{
  // ★★★ 产出是结构化对象 + 严重偏离 → 必须拦下
  //   （修 bug 前：typeof produced !== 'string' → return null → 放行）
  const r = await runProbe(() =>
    JSON.stringify({ 润色后正文: '短', 改动类型: '语句精简', 是否涉及数据或引文: '否' }),
  )
  check(
    '★★★ 结构化产出 + 长度严重偏离 → 被拦下（修 bug 前会放行）',
    r.ok === false,
    `ok=${r.ok} —— 如果这里通过，说明护栏又看不见结构化产出了`,
  )
  check(
    '★★★ 失败原因是守恒护栏',
    r.errorCode === 'FOREACH_ITEM_GUARD_FAILED',
    `code=${r.errorCode}`,
  )
}

{
  // ★★ 产出是结构化对象 + 长度正常 → 必须放行
  //   （证明不是「一律拦下」，而是「看得见且按规则判断」）
  const r = await runProbe(() =>
    JSON.stringify({ 润色后正文: ORIGINAL.slice(0, -12) + '，用来判断引擎护栏是否生效。', 改动类型: '语言润色', 是否涉及数据或引文: '否' }),
  )
  check('★★ 结构化产出 + 长度正常 → 放行', r.ok === true, `error=${r.error ?? ''}`)
}

// ═════════════════════════════════════════════════════════════
// §4 护栏不越权 —— 不该拦的不要拦
// ═════════════════════════════════════════════════════════════

section('§4 护栏不越权（没有原文可比时不该乱拦）')

{
  // ★★★ 护栏「不越权」—— 产出里**没有可比对的原文**时，不该乱拦。
  //
  //   ★★★ 这里用一个**不含 body 字段**的循环变量：
  //     item 里没有原文 → 护栏无从判断「偏离多少」→ 应当放行。
  //     ★ 关键：护栏不能「不确定就拦」——
  //       否则所有非文本场景（数字、数组、任意结构）都会被打爆。
  const r = await runProbeWithItem(
    // ★★★ 用**空字符串**而不是「删掉字段」——
    //   ① 删掉字段 → prompt 模板 `{{paragraph.body}}` 解析不了，
    //     测试会因「场景构造不对」失败，注意力被带偏；
    //   ② 空字符串 → 模板能正常渲染，而护栏因为
    //     `v.trim().length > 0` 不成立 → 判定「没有可比对的原文」→ 放行。
    //   ★ 这才是「护栏不越权」真正要测的场景。
    { index: 0, kind: 'body', body: '', chars: 0 } as Record<string, unknown>,
    () =>
      JSON.stringify({
        润色后正文: ORIGINAL.slice(0, -12) + '，用来判断引擎护栏是否生效。',
        改动类型: '语言润色',
        是否涉及数据或引文: '否',
      }),
  )
  check(
    '★★★ 循环变量里没有原文 → 护栏不越权（不拦）',
    r.ok === true,
    `error=${r.error ?? ''}`,
  )
}

// ═════════════════════════════════════════════════════════════
// §5 失败必须对用户可见
// ═════════════════════════════════════════════════════════════

section('§5 失败必须可见')

{
  const r = await runProbe(() => JSON.stringify({ 润色后正文: '完全不同的一段新内容', 改动类型: '语言润色', 是否涉及数据或引文: '否' }))
  const hasFailureEvent = r.events.some(
    (e) => e.type === 'check_fail' || e.type === 'step_fail' || e.type === 'check_warn',
  )
  check('★ 失败有事件可见', hasFailureEvent)
  const end = r.events.find((e) => e.type === 'scenario_end')
  check(
    '★ scenario_end 的消息说明是失败',
    !!end && /失败|错误/.test(end.message ?? ''),
    `message=${end?.message ?? '(无)'}`,
  )
}

// ═════════════════════════════════════════════════════════════

console.log('\n' + '═'.repeat(62))
console.log(`通过 ${passed} 项，失败 ${failed} 项`)
console.log('═'.repeat(62))

if (failed > 0) {
  console.log('✗ 有失败项')
  process.exit(1)
} else {
  console.log('✓ 全部通过')
}
