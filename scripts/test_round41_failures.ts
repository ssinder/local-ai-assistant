/**
 * ★★★★★ 第四十一轮：失败路径与引擎通用性缺陷的行为级测试 ★★★★★
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【这个文件为什么必须存在】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★★ 第四十一轮审计抓出三个「看起来对但其实错了」的缺陷，
 *   而**每一个都不会让任何现有测试变红**：
 *
 *   ① **异常逃逸（D1）**
 *      `runner.run()` 内部有路径会 `throw`（如分支指向不存在的步骤），
 *      绕过 `fail()` → **usage 上报 / trace 轨迹 / scenario_end 终止事件**
 *      三者同时丢失。
 *      → 失败运行在「使用统计」里彻底消失，进度条永远转下去。
 *      → **没有任何测试会红** —— 因为「抛异常」本身是合法行为。
 *
 *   ② **foreach 内 branch 静默失效（D2）**
 *      `applyBranch()` 改写的是**顶层队列**，而 foreach 的循环体是另一个队列
 *      → body 里的 branch **两条路都跑**，而且 `ok = true`（流程报成功）。
 *      → 产出「每张发票都填了所有类别的表」，金额科目全错，界面显示「完成」。
 *
 *   ③ **失败语义坍缩（D3/D4/D5）**
 *      `check_fail` 下有**六种完全不同的失败语义**，
 *      翻译层却只有一句「不会给你一份不合格的结果」
 *      → 4GB 机器的用户会去检查**内容质量**，
 *        而真正该做的是**关掉占内存的程序**。**建议完全指错方向。**
 *
 * ★★★ 本文件的做法：
 *   全部走**真实执行路径**，断言**用户实际看到的行为**，
 *   而不是断言「源码里有某个字符串」。
 *
 * ★★ 每个缺陷都配**反向用例** ——
 *   「护栏要看它拦不拦，不看它被调用过」。
 */

import { resolve, join } from 'node:path'

import { Runner } from '../app/src/orchestrator/runner.ts'
import { loadScenario } from '../app/src/orchestrator/manifest-loader.ts'
import { nodeFileIO, nodeScenarioSource } from './test_host.ts'
import {
  describeFailureAction,
  renderFailureMessage,
  describeErrorCode,
} from '../app/src/orchestrator/diagnostic-view.ts'
import { translateEvent } from '../app/src/orchestrator/scenario-bridge.ts'
import type { ChatResult, LLMClient } from '../app/src/orchestrator/llm.ts'
import type { LoadedScenario } from '../app/src/orchestrator/types.ts'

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

const okLLM = (content = '{"ok":true}'): LLMClient =>
  ({
    async chat(): Promise<ChatResult> {
      return { ok: true, content, reasoningLength: 0, latencyMs: 1 }
    },
  }) as unknown as LLMClient

// ══════════════════════════════════════════════════════════════
// 1. 异常逃逸：runner.run() 内部抛错时，三样东西都不能丢
// ══════════════════════════════════════════════════════════════

section('1. 异常逃逸不再丢三样东西（usage / trace / 终止事件）')

{
  // ★ 用**真实场景包**做基底，只把分支目标改成不存在的步骤
  const base = await loadScenario('contract-review', {
    source: nodeScenarioSource(SCENARIOS_ROOT),
    scenariosRoot: SCENARIOS_ROOT,
  })
  const steps = JSON.parse(JSON.stringify(base.steps)) as Array<Record<string, unknown>>
  const judge = steps.find((s) => s.id === 'judge_risk') as Record<string, unknown>
  const branches = judge.branches as Record<string, string>
  branches.default = 'NO_SUCH_STEP'
  branches['0'] = 'NO_SUCH_STEP'

  const scenario = { ...base, steps } as unknown as LoadedScenario

  const events: string[] = []
  const runner = new Runner({
    // ★ 2026-12-10：门禁收紧后必须显式给出确认通道（本测试验的不是权限）
    confirm: async () => '允许',
    llm: okLLM(),
    tools: {
      read_contract: async () => '第一条 付款\n第二条 违约',
      split_contract: async () => [{ id: 'c1', text: '第一条 付款' }],
      scan_contract_rules: async () => ({ highCount: 0, hits: [] }),
      collect_flagged_clauses: async () => [],
      write_file: async () => '/tmp/out.json',
    } as never,
    io: nodeFileIO(),
    input: { file: '/tmp/fake.txt' },
    output: { dir: '/tmp', files: {} },
    grantedPaths: ['/tmp'],
  })

  let thrown: unknown = null
  let res: Awaited<ReturnType<typeof runner.run>> | null = null
  try {
    res = await runner.run(scenario, (e) => events.push(e.type))
  } catch (e) {
    thrown = e
  }

  check('★★ 异常不再逃逸（返回标准结果而不是抛出）', thrown === null,
    thrown ? `抛出了: ${(thrown as Error).message}` : '')
  check('★★ 结果标记为失败', res?.ok === false, `ok=${res?.ok}`)
  check('★★★ 终止事件 scenario_end 已补发', events.includes('scenario_end'),
    `事件序列: ${events.join(' → ')}`)
  check('★★★ 错误码是 CONFIG_FAILED（不是笼统的 STEP_EXCEPTION）',
    res?.error?.code === 'CONFIG_FAILED', `code=${res?.error?.code}`)
  check('★★ 错误消息里点明了是「分支指向了不存在的步骤」',
    (res?.error?.message ?? '').includes('分支指向了不存在的步骤'),
    res?.error?.message?.slice(0, 120) ?? '')
}

// ══════════════════════════════════════════════════════════════
// 2. foreach 内 branch / 嵌套 foreach —— 绝不静默产出错误结果
// ══════════════════════════════════════════════════════════════

section('2. foreach 循环体里的 branch / 嵌套 foreach 被拒绝')

{
  const makeScenario = (body: unknown[]): LoadedScenario =>
    ({
      manifest: { id: 'g2', name: 'G2 探针', version: '1.0', steps: [] },
      steps: [
        { id: 'src', type: 'script', tool: 'src', args: {}, output: 'src' },
        {
          id: 'loop',
          type: 'foreach',
          items: 'src.items',
          itemVar: 'it',
          body,
        },
      ],
      schemas: {},
      prompts: {},
    }) as unknown as LoadedScenario

  const calls: string[] = []
  const tools = {
    src: async () => ({ items: [{ kind: 'travel' }, { kind: 'office' }] }),
    pathTravel: async () => {
      calls.push('pathTravel')
      return 'TRAVEL_FORM'
    },
    pathOffice: async () => {
      calls.push('pathOffice')
      return 'OFFICE_FORM'
    },
  }

  // ── 2a：body 里有 branch + 两个分支目标步骤 ──
  {
    calls.length = 0
    const scenario = makeScenario([
      {
        id: 'inner',
        type: 'branch',
        basedOn: 'it.kind',
        branches: { travel: 'pathTravel', office: 'pathOffice' },
      },
      { id: 'pathTravel', type: 'script', tool: 'pathTravel', args: {} },
      { id: 'pathOffice', type: 'script', tool: 'pathOffice', args: {} },
    ])
    const runner = new Runner({
    // ★ 2026-12-10：门禁收紧后必须显式给出确认通道（本测试验的不是权限）
    confirm: async () => '允许',
      llm: okLLM(),
      tools: tools as never,
      io: nodeFileIO(),
      input: {},
      output: {},
      grantedPaths: [],
    })
    const res = await runner.run(scenario)

    check('★★★ body 里有 branch → 流程失败（不是静默跑两条路）',
      res.ok === false, `ok=${res.ok}`)
    check('★★★ body 里有 branch → 错误码是 FOREACH_BODY_INVALID',
      res.error?.code === 'FOREACH_BODY_INVALID', `code=${res.error?.code}`)
    check('★★★ body 里有 branch → 一个工具都没被调用（没产出错误结果）',
      calls.length === 0, `实际调用: ${JSON.stringify(calls)}`)
    check('★★ 错误消息说清了「循环体里不能放 branch」',
      (res.error?.message ?? '').includes('不允许出现 branch'),
      res.error?.message?.slice(0, 120) ?? '')
  }

  // ── 2b：body 里嵌套 foreach ──
  {
    calls.length = 0
    const scenario = makeScenario([
      {
        id: 'inner',
        type: 'foreach',
        items: 'it.children',
        body: [{ id: 'deep', type: 'script', tool: 'pathTravel', args: {} }],
      },
    ])
    const runner = new Runner({
    // ★ 2026-12-10：门禁收紧后必须显式给出确认通道（本测试验的不是权限）
    confirm: async () => '允许',
      llm: okLLM(),
      tools: tools as never,
      io: nodeFileIO(),
      input: {},
      output: {},
      grantedPaths: [],
    })
    const res = await runner.run(scenario)

    check('★★★ body 里嵌套 foreach → 流程失败',
      res.ok === false, `ok=${res.ok}`)
    check('★★★ body 里嵌套 foreach → 错误码是 FOREACH_BODY_INVALID',
      res.error?.code === 'FOREACH_BODY_INVALID', `code=${res.error?.code}`)
    check('★★ 错误消息说清了「不能嵌套」',
      (res.error?.message ?? '').includes('嵌套'), res.error?.message?.slice(0, 120) ?? '')
  }
}

// ══════════════════════════════════════════════════════════════
// 3. 加载期也拦（场景包从 YAML 加载时）
// ══════════════════════════════════════════════════════════════

section('3. 加载期就拦下非法循环体（场景作者开发时就撞到）')

{
  const { mkdtempSync, writeFileSync, mkdirSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const dir = mkdtempSync(join(tmpdir(), 'r41-'))
  mkdirSync(join(dir, 'bad-foreach'))
  writeFileSync(
    join(dir, 'bad-foreach', 'manifest.yaml'),
    [
      'id: bad-foreach',
      'name: 非法循环体',
      'version: "1.0"',
      'steps:',
      '  - id: src',
      '    type: script',
      '    tool: src',
      '  - id: loop',
      '    type: foreach',
      '    items: src.items',
      '    body:',
      '      - id: inner',
      '        type: branch',
      '        basedOn: it.kind',
      '        branches:',
      '          travel: pathTravel',
    ].join('\n'),
  )

  let caught: (Error & { message: string }) | null = null
  try {
    await loadScenario('bad-foreach', {
      source: nodeScenarioSource(dir),
      scenariosRoot: dir,
    })
  } catch (e) {
    caught = e as Error
  }

  check('★★★ 加载期就报错（而不是运行时静默失效）', caught !== null)
  check('★★★ 报错点名了是哪个场景的哪个步骤',
    (caught?.message ?? '').includes('bad-foreach') &&
    (caught?.message ?? '').includes('loop'),
    caught?.message?.slice(0, 160) ?? '')
  check('★★ 报错说清了原因与改法',
    (caught?.message ?? '').includes('改法'),
    caught?.message?.slice(0, 160) ?? '')
}

// ══════════════════════════════════════════════════════════════
// 4. 失败语义：不同错误码给不同的建议
// ══════════════════════════════════════════════════════════════

section('4. 失败按「用户该做什么」分类（六种 check_fail 语义不坍缩）')

{
  // ★ 能力类：用户该做的是「关程序 / 换小模型」，不是「检查内容质量」
  const cap = describeFailureAction('CAPABILITY_INSUFFICIENT')
  check('★★ 内存不够 → 建议关掉占内存的程序',
    cap.action.includes('内存') || cap.action.includes('程序'),
    cap.action)
  check('★★★ 内存不够 → **不**建议「检查内容质量」',
    !cap.action.includes('内容质量') && !cap.action.includes('不合格'),
    cap.action)

  // ★ 预算类：用户该做的是「缩短输入」
  const budget = describeFailureAction('BUDGET_TOKEN_EXCEEDED')
  check('★★ 内容太长 → 建议缩短输入',
    budget.action.includes('缩短'), budget.action)

  // ★ 输入类：用户该做的是「换文件」
  const pre = describeFailureAction('PREFLIGHT_FAILED')
  check('★★ 文件有问题 → 建议换个文件',
    pre.action.includes('文件'), pre.action)

  // ★ 内容类：用户该做的是「换模型」
  const val = describeFailureAction('VALIDATION_FAILED')
  check('★★ 内容不合格 → 建议换模型档位',
    val.action.includes('模型'), val.action)

  // ★ 配置类：用户该做的是「改配置 / 启动引擎」
  const cfg = describeFailureAction('CONFIG_FAILED')
  check('★★ 配置错 → 建议检查模型服务',
    cfg.action.includes('模型服务') || cfg.action.includes('启动'), cfg.action)

  // ★ 服务类：用户该做的是「查引擎」
  const llm = describeFailureAction('LLM_ERROR')
  check('★★ 模型服务故障 → 建议检查服务是否在运行',
    llm.action.includes('运行'), llm.action)

  // ★ 超时：用户该做的是「缩短输入 / 换小模型」
  const to = describeFailureAction('TIMEOUT')
  check('★★ 超时 → 建议缩短输入或换小模型',
    to.action.includes('缩短') || to.action.includes('更小'), to.action)

  // ★ 反向用例：六种失败的建议**互不相同**
  const actions = [
    cap.action, budget.action, pre.action, val.action, cfg.action, llm.action, to.action,
  ]
  check('★★★ 七种失败的处置建议互不相同（没有坍缩成一句）',
    new Set(actions).size === actions.length,
    `去重后只有 ${new Set(actions).size} 种`)

  // ★ 未知码要降级，不能显示裸英文
  const unknown = describeFailureAction('SOME_CODE_WE_DO_NOT_KNOW')
  check('★★ 未知码 → 降级成中文兜底（不显示裸英文码）',
    unknown.title.length > 0 && !unknown.title.includes('SOME_CODE'),
    unknown.title)
}

// ══════════════════════════════════════════════════════════════
// 5. 翻译层：事件 → 用户看到的话
// ══════════════════════════════════════════════════════════════

section('5. 翻译层按错误码给文案（不再一句打天下）')

{
  // ★ 能力类 check_fail —— 绝不能显示「不会给你一份不合格的结果」
  const capFail = translateEvent({
    type: 'check_fail',
    code: 'CAPABILITY_INSUFFICIENT',
    message: '当前设备配置不足以运行这个场景，已中止',
    detail: '这个场景需要至少 6 GB 内存，而这台电脑的总内存是 4 GB。',
  })
  check('★★★ 内存不够 → 不显示「不会给你一份不合格的结果」',
    !capFail.message.includes('不合格'),
    `实际文案: ${capFail.message}`)
  check('★★★ 内存不够 → 建议提到「内存」或「程序」',
    (capFail.detail ?? '').includes('内存') || (capFail.detail ?? '').includes('程序'),
    `实际 detail: ${capFail.detail}`)
  check('★★ 能力类失败 → level 是 error',
    capFail.level === 'error', `level=${capFail.level}`)

  // ★ 场景_end 的三种终态
  const okEnd = translateEvent({ type: 'scenario_end', outcome: 'ok', message: '场景执行完成' })
  check('★★★ 成功 → 绿色「全部完成」', okEnd.level === 'ok' && okEnd.message === '全部完成',
    `${okEnd.level} / ${okEnd.message}`)

  const degradedEnd = translateEvent({
    type: 'scenario_end',
    outcome: 'degraded',
    message: '已停止，但前面的结果仍然可用',
    detail: '已完成 1 个步骤',
  })
  check('★★★ 降级 → **不是**绿色「全部完成」',
    degradedEnd.level !== 'ok' && degradedEnd.message !== '全部完成',
    `${degradedEnd.level} / ${degradedEnd.message}`)
  check('★★★ 降级 → 明确说「部分完成」',
    degradedEnd.message.includes('部分完成'), degradedEnd.message)

  const failedEnd = translateEvent({
    type: 'scenario_end',
    outcome: 'failed',
    code: 'TIMEOUT',
    message: '场景执行失败',
    detail: '[TIMEOUT] 等待模型响应超时',
  })
  check('★★★ 失败 → 红色（不是绿色）',
    failedEnd.level === 'error', `level=${failedEnd.level}`)
  check('★★★ 失败 → 不是「全部完成」',
    failedEnd.message !== '全部完成', failedEnd.message)
  check('★★★ 失败 → 建议针对超时（缩短输入）',
    (failedEnd.detail ?? '').includes('缩短') || (failedEnd.detail ?? '').includes('更小'),
    failedEnd.detail ?? '')
}

// ══════════════════════════════════════════════════════════════
// 6. 错误码到界面「最后一米」不再被丢掉
// ══════════════════════════════════════════════════════════════

section('6. 错误码到界面：不再被丢掉')

{
  // ★ renderFailureMessage 必须同时给出「码 + 发生了什么 + 该做什么」
  const msg = renderFailureMessage('TIMEOUT', '等待模型响应超时')
  check('★★★ 文案里保留了错误码（供排障）', msg.includes('TIMEOUT'), msg)
  check('★★★ 文案里给出了中文标题', msg.includes('超时'), msg)
  check('★★★ 文案里给出了可执行的建议', msg.includes('→') || msg.includes('。'), msg)

  // ★ 关键回归：**异常路径**也必须保留 errorCode
  //   （原先是裸 String(e)，Error 的自定义属性根本不在输出里）
  const err = new Error('用户拒绝了步骤「export」的权限请求') as Error & { errorCode?: string }
  err.errorCode = 'CANCELLED'
  const rendered = renderFailureMessage(err.errorCode, err.message)
  check('★★★ 异常上的 errorCode 被保留下来了', rendered.includes('CANCELLED'), rendered)
  check('★★★ 异常的建议是针对「取消」的', rendered.includes('重新点一次'), rendered)

  // ★ 未知码：降级但不崩
  const unknown = renderFailureMessage('TOTALLY_UNKNOWN', '某个技术细节')
  check('★★ 未知码 → 不崩、给出兜底文案', unknown.length > 0, unknown)
  check('★★ 未知码 → 技术细节仍然保留（供排障）',
    unknown.includes('某个技术细节'), unknown)

  // ★ 无错误码：也不能崩
  const noCode = renderFailureMessage(undefined, undefined)
  check('★★ 没有错误码时也不崩', noCode.length > 0, noCode)

  // ★ 技术细节要**短** —— 界面上的错误信息是用来指导行动的
  const long = 'x'.repeat(500)
  const truncated = renderFailureMessage('TIMEOUT', long)
  check('★★ 超长技术细节被截断（界面信息是用来指导行动的）',
    truncated.length < 400, `长度 ${truncated.length}`)
}

// ══════════════════════════════════════════════════════════════
// 7. 内容守恒护栏可以由场景显式关闭（摘要类场景不再被拦死）
// ══════════════════════════════════════════════════════════════

section('7. 内容守恒护栏可由场景显式关闭（摘要/提炼类场景）')

{
  const longBody = '这是一段很长的正文内容，用来测试摘要场景。'.repeat(25)

  const makeSummaryScenario = (guard?: { mode?: string; maxRatio?: number }): LoadedScenario =>
    ({
      manifest: { id: 'summary', name: '长文摘要', version: '1.0', steps: [] },
      steps: [
        { id: 'src', type: 'script', tool: 'src', args: {}, output: 'src' },
        {
          id: 'loop',
          type: 'foreach',
          items: 'src.chunks',
          itemVar: 'chunk',
          ...(guard ? { guard } : {}),
          body: [
            {
              id: 'sum',
              type: 'llm',
              system: '总结',
              resolvedPrompt: '总结这段内容：{{chunk.body}}',
              resolvedSchema: {
                type: 'object',
                properties: { 摘要: { type: 'string' } },
                required: ['摘要'],
              },
              maxTokens: 512,
            },
          ],
        },
      ],
      schemas: {},
      prompts: {},
    }) as unknown as LoadedScenario

  const run = async (scenario: LoadedScenario) => {
    const runner = new Runner({
    // ★ 2026-12-10：门禁收紧后必须显式给出确认通道（本测试验的不是权限）
    confirm: async () => '允许',
      llm: okLLM(JSON.stringify({ 摘要: '这是一段很长的正文内容，用来测试摘要场景。'.slice(0, 12) })),
      tools: { src: async () => ({ chunks: [{ body: longBody }] }) } as never,
      io: nodeFileIO(),
      input: { file: '/tmp/fake.txt' },
      output: {},
      grantedPaths: [],
    })
    return runner.run(scenario)
  }

  // ── 默认：守恒护栏生效（润色类场景必须被守）──
  {
    const res = await run(makeSummaryScenario())
    check('★★ 默认：守恒护栏生效（摘要被判失败）',
      res.ok === false, `ok=${res.ok}`)
    check('★★ 默认：错误码是 FOREACH_ITEM_GUARD_FAILED',
      res.error?.code === 'FOREACH_ITEM_GUARD_FAILED', `code=${res.error?.code}`)
  }

  // ── 显式关闭：摘要类场景能跑通 ──
  {
    const res = await run(makeSummaryScenario({ mode: 'none' }))
    check('★★★ 显式 guard.mode=none → 摘要场景能跑通',
      res.ok === true, `ok=${res.ok} code=${res.error?.code}`)
  }

  // ── 自定义阈值 ──
  {
    const res = await run(makeSummaryScenario({ mode: 'ratio', maxRatio: 0.99 }))
    check('★★★ guard.mode=ratio + 宽阈值 → 能跑通',
      res.ok === true, `ok=${res.ok} code=${res.error?.code}`)
  }

  // ── 窄阈值：守恒检查仍然拦得住 ──
  {
    const res = await run(makeSummaryScenario({ mode: 'ratio', maxRatio: 0.01 }))
    check('★★★ guard.mode=ratio + 窄阈值 → 仍然拦得住',
      res.ok === false, `ok=${res.ok}`)
  }
}

// ══════════════════════════════════════════════════════════════
// 8. sanity 的比对基准不是文件路径（否则会误伤 + 尺度检查失效）
// ══════════════════════════════════════════════════════════════

section('8. sanity 的比对基准不是文件路径')

{
  const { looksLikeFilePath } = await import('../app/src/orchestrator/paths.ts')

  check('★★ POSIX 绝对路径 → 判定为路径', looksLikeFilePath('/Users/张三/Desktop/论文.docx'))
  check('★★ Windows 绝对路径 → 判定为路径', looksLikeFilePath('C:\\Users\\a\\b.txt'))
  check('★★ 相对路径 → 判定为路径', looksLikeFilePath('docs/readme.md'))
  check('★★ 带扩展名的文件名 → 判定为路径', looksLikeFilePath('report.docx'))
  check('★★ 中文正文 → **不**判定为路径',
    !looksLikeFilePath('这是一段中文正文，用于说明实验设计严谨可靠。'))
  check('★★ 英文正文 → **不**判定为路径',
    !looksLikeFilePath('This is a paragraph of English text describing the experiment.'))

  // ★★ 关键回归：真实的场景 input 里只有路径 → 基准不能是路径
  const body = '本文档证明该方法必然优于基线，因为实验设计严谨。'.repeat(20)
  const scenario = {
    manifest: { id: 'assert', name: '断言检查', version: '1.0', steps: [] },
    steps: [
      { id: 'read', type: 'script', tool: 'read_file', args: { path: '/tmp/x.txt' }, output: 'raw_text' },
      {
        id: 'rewrite',
        type: 'llm',
        system: '润色',
        resolvedPrompt: '润色：{{raw_text}}',
        resolvedSchema: {
          type: 'object',
          properties: { 正文: { type: 'string' } },
          required: ['正文'],
        },
        maxTokens: 2048,
      },
    ],
    schemas: {},
    prompts: {},
  } as unknown as LoadedScenario

  const runner = new Runner({
    // ★ 2026-12-10：门禁收紧后必须显式给出确认通道（本测试验的不是权限）
    confirm: async () => '允许',
    llm: okLLM(JSON.stringify({ 正文: body })),
    tools: { read_file: async () => body } as never,
    io: nodeFileIO(),
    input: { file: '/Users/张三/Desktop/我的毕业论文.docx' },
    output: {},
    grantedPaths: [],
  })
  const events: string[] = []
  const res = await runner.run(scenario, (e) => {
    if (e.type === 'check_fail' || e.type === 'step_retry') {
      events.push(`${e.type}: ${e.detail ?? ''}`)
    }
  })

  check('★★★ 原文里本来就有的词**不**被判「凭空断言」（无误伤）',
    events.length === 0, events.slice(0, 2).join(' | '))
  check('★★★ 流程跑通', res.ok === true, `ok=${res.ok} code=${res.error?.code}`)
}

// ══════════════════════════════════════════════════════════════
// 9. 新增错误码的文案与白名单一致性
// ══════════════════════════════════════════════════════════════

section('9. 新增错误码有中文文案')

{
  check('★★★ FOREACH_BODY_INVALID 有中文文案',
    describeErrorCode('FOREACH_BODY_INVALID') !== 'FOREACH_BODY_INVALID',
    describeErrorCode('FOREACH_BODY_INVALID'))
  check('★★★ FOREACH_BODY_INVALID 在处置建议表里',
    describeFailureAction('FOREACH_BODY_INVALID').action.length > 0)
}

// ══════════════════════════════════════════════════════════════
// 汇总
// ══════════════════════════════════════════════════════════════

console.log(`\n${'─'.repeat(60)}`)
console.log(`通过 ${pass} 项，失败 ${fail} 项`)
if (fail > 0) {
  console.log('\n✗ 有断言未通过')
  process.exit(1)
}
console.log('✓ 全部通过')
