/**
 * 编排执行器端到端测试
 *
 * 用假 LLM（不连真实模型）+ 假脚本工具，验证执行器的行为契约：
 *
 *   1. 模板变量渲染（含 {{input.x}} / {{steps.y.value}} / 扁平兜底）
 *   2. 未解析变量必须在执行前报错（而不是把 {{xxx}} 传给模型）
 *   3. upstream 上下文正确传给业务规则
 *   4. 业务规则命中 → 回灌重试 → 二次通过
 *   5. 重试耗尽 → 明确失败，**不返回空壳**
 *   6. Markdown 代码块包裹能被剥离（MiniCPM5 系的习惯）
 *   7. 空值传播塌陷能被业务规则拦下
 *   8. branch 跳转
 *   9. 真实 manifest.yaml 能被加载器正确解析（schema/prompt/规则）
 *
 * 用法：
 *   node --experimental-strip-types scripts/test_runner.ts
 */

import { resolve } from 'node:path'

import {
  compileRuleForTest,
  loadScenario,
  listScenarios,
  renderTemplate,
  routeScenario,
} from '../app/src/orchestrator/manifest-loader.ts'
import { Runner, type ScriptTool } from '../app/src/orchestrator/runner.ts'
import { BUILTIN_TOOLS, isPathGranted } from '../app/src/orchestrator/tools.ts'
import { nodeFileIO, nodeScenarioSource } from './test_host.ts'
import type { ChatOptions, ChatResult } from '../app/src/orchestrator/llm.ts'
import type { LoadedScenario } from '../app/src/orchestrator/manifest-loader.ts'

const ROOT = resolve(import.meta.dirname, '..')
const SCENARIOS_ROOT = resolve(ROOT, 'app/scenarios')

let pass = 0
let fail = 0

function check(name: string, cond: boolean, detail = '') {
  if (cond) {
    pass++
    console.log(`  ✓ ${name}`)
  } else {
    fail++
    console.log(`  ✗ ${name}  ${detail}`)
  }
}

function section(title: string) {
  console.log(`\n=== ${title} ===`)
}

// ─────────────────────────────────────────────────────────────
// 假 LLM
// ─────────────────────────────────────────────────────────────

/** 假 LLM：按脚本依次返回内容，并记录收到的 prompt */
class FakeLLM {
  calls: { user: string; system?: string }[] = []
  private queue: (string | ((user: string) => string))[]
  private idx = 0

  constructor(queue: (string | ((user: string) => string))[]) {
    this.queue = queue
  }

  async chat(opts: ChatOptions): Promise<ChatResult> {
    this.calls.push({ user: opts.user, system: opts.system })
    const item = this.queue[Math.min(this.idx, this.queue.length - 1)]
    this.idx++
    const content = typeof item === 'function' ? item(opts.user) : item
    return {
      ok: true,
      content,
      reasoningLength: 0,
      finishReason: 'stop',
      latencyMs: 1,
    }
  }
}

// ─────────────────────────────────────────────────────────────
// 场景 1：模板渲染
// ─────────────────────────────────────────────────────────────

section('场景 1：模板变量渲染')

{
  const vars = {
    input: { file: '/tmp/a.txt', target_role: '后端工程师' },
    stepOutputs: { read_resume: 'raw_text' },
    stepValues: { read_resume: '张三简历原文' },
    output: { path: '/tmp/out.md' },
  }

  const r1 = renderTemplate('读 {{input.file}} 目标 {{target_role}}', vars)
  check('input 命名空间与扁平兜底都能解析', r1.text === '读 /tmp/a.txt 目标 后端工程师', r1.text)
  check('无缺失', r1.missing.length === 0, r1.missing.join(','))

  const r2 = renderTemplate('原文：{{steps.read_resume.value}}', vars)
  check('steps.<id>.value 能解析', r2.text === '原文：张三简历原文', r2.text)

  const r3 = renderTemplate('写出到 {{output.path}}', vars)
  check('output 命名空间能解析', r3.text === '写出到 /tmp/out.md', r3.text)

  const r4 = renderTemplate('不存在的 {{nope}}', vars)
  check('未解析变量保留原文', r4.text === '不存在的 {{nope}}', r4.text)
  check('未解析变量进入 missing 名单', r4.missing.length === 1 && r4.missing[0] === 'nope', r4.missing.join(','))

  const r5 = renderTemplate('{{steps.unknown.value}}', vars)
  check('未知步骤不报错但计入 missing', r5.missing.length === 1, r5.missing.join(','))
}

// ─────────────────────────────────────────────────────────────
// 场景 2：业务规则编译
// ─────────────────────────────────────────────────────────────

section('场景 2：业务规则编译')

{
  const ok = compileRuleForTest('t1', '(value, ctx) => { return null }')
  check('合法箭头函数编译成功', ok.check({}, {}) === null)

  let threw = false
  try {
    compileRuleForTest('bad', '(value, ctx) => { this is not js')
  } catch {
    threw = true
  }
  check('语法错误在加载期就抛出来（而不是运行时静默失效）', threw)

  let notFn = false
  try {
    compileRuleForTest('bad2', '"just a string"')
  } catch {
    notFn = true
  }
  check('非函数表达式被拒绝', notFn)
}

// ─────────────────────────────────────────────────────────────
// 场景 3：加载真实 manifest
// ─────────────────────────────────────────────────────────────

section('场景 3：加载真实场景包 resume-rewrite')

let realScenario: LoadedScenario | null = null
{
  const ids = await listScenarios({
    scenariosRoot: SCENARIOS_ROOT,
    source: nodeScenarioSource(SCENARIOS_ROOT),
  })
  check('能列出场景', ids.includes('resume-rewrite'), ids.join(','))

  realScenario = await loadScenario('resume-rewrite', {
    scenariosRoot: SCENARIOS_ROOT,
    source: nodeScenarioSource(SCENARIOS_ROOT),
  })
  const s = realScenario
  check('manifest id 正确', s.manifest.id === 'resume-rewrite', s.manifest.id)
  check('步骤数 = 4', s.steps.length === 4, String(s.steps.length))

  const ids2 = s.steps.map((x) => x.id).join(',')
  check('步骤顺序正确', ids2 === 'read_resume,extract_profile,rewrite,export', ids2)

  const extract = s.steps[1] as never as {
    resolvedSchema: { properties: Record<string, unknown> }
    resolvedPrompt: string
    businessRules: { id: string }[]
  }
  check('schema 已从 JSON 文件解析', typeof extract.resolvedSchema.properties === 'object')
  check('schema 含 12 个字段', Object.keys(extract.resolvedSchema.properties).length === 12,
    String(Object.keys(extract.resolvedSchema.properties).length))
  check('prompt 模板已加载', extract.resolvedPrompt.includes('{{raw_text}}'))
  check('业务规则已编译成函数', extract.businessRules.length === 4,
    String(extract.businessRules.length))
  check('规则 id 正确',
    extract.businessRules.map((r) => r.id).join(',') ===
    'no_fabricated_projects,skill_count_sane,array_items_from_source,detect_empty_propagation_collapse',
    extract.businessRules.map((r) => r.id).join(','))

  // 路由
  const routed = routeScenario([{ manifest: s.manifest }], '帮我改一下简历')
  check('触发词能路由到场景', routed?.id === 'resume-rewrite', routed?.id ?? 'null')
}

// ─────────────────────────────────────────────────────────────
// 场景 4：端到端 —— 模板 + upstream + 规则 + 重试
// ─────────────────────────────────────────────────────────────

section('场景 4：端到端执行（upstream 上下文 + 规则触发重试）')

{
  // 构造一个最小场景（不用 YAML，直接用对象）
  const scenario: LoadedScenario = {
    dir: '/tmp',
    manifest: {
      id: 'test-scn',
      name: '测试',
      version: '1.0.0',
      triggers: ['x'],
      steps: [],
    },
    steps: [
      {
        id: 'read',
        type: 'script',
        tool: 'read_file',
        args: { path: '{{input.file}}' },
        output: 'raw_text',
      } as never,
      {
        id: 'extract',
        type: 'llm',
        system: '你是抽取器',
        user: '原文：{{raw_text}}',
        schema: {
          type: 'object',
          properties: {
            姓名: { type: 'string' },
            学校: { type: 'array', items: { type: 'string' } },
          },
          required: ['姓名', '学校'],
          additionalProperties: false,
        },
        resolvedSchema: {
          type: 'object',
          properties: {
            姓名: { type: 'string' },
            学校: { type: 'array', items: { type: 'string' } },
          },
          required: ['姓名', '学校'],
          additionalProperties: false,
        },
        resolvedPrompt: '原文：{{raw_text}}',
        output: 'profile',
        businessRules: [
          {
            id: 'no_collapse',
            description: '原文含就读于但学校为空 → 塌陷',
            source: 'x',
            check: (value: unknown, ctx?: { upstream?: Record<string, unknown> }) => {
              const v = value as Record<string, unknown>
              const raw = String(ctx?.upstream?.['raw_text'] ?? '')
              if (!raw.includes('就读于')) return null
              const arr = Array.isArray(v?.['学校']) ? (v['学校'] as unknown[]) : []
              if (arr.length === 0) return '检测到空值传播塌陷：学校被清空'
              return null
            },
          },
        ],
      } as never,
    ],
  }

  const readTool: ScriptTool = async (args) => {
    check('脚本工具收到了渲染后的路径', args['path'] === '/tmp/x.txt', String(args['path']))
    return '李文静。2012-2016 就读于四川大学。'
  }

  // 第一次返回塌陷输出（学校为空），第二次返回正确输出
  const llm = new FakeLLM([
    JSON.stringify({ 姓名: '李文静', 学校: [] }),
    JSON.stringify({ 姓名: '李文静', 学校: ['四川大学'] }),
  ])

  const runner = new Runner({
    llm: llm as never,
    tools: { read_file: readTool },
    io: nodeFileIO(),
    input: { file: '/tmp/x.txt' },
  })

  const res = await runner.run(scenario)
  check('整体成功', res.ok, res.error?.message ?? '')
  check('重试了 1 次后通过', res.steps[1]?.attempts === 2, String(res.steps[1]?.attempts))
  check('最终值正确',
    JSON.stringify((res.finalValue as never as Record<string, unknown>)['学校']) === '["四川大学"]',
    JSON.stringify(res.finalValue))

  // 第二次请求的 prompt 必须带上错误原因
  const second = llm.calls[1]?.user ?? ''
  check('重试时回灌了错误原因', second.includes('空值传播塌陷'), second.slice(0, 200))
  check('重试时保留了原始 prompt', second.includes('原文：李文静'), second.slice(0, 200))
}

// ─────────────────────────────────────────────────────────────
// 场景 5：Markdown 代码块包裹
// ─────────────────────────────────────────────────────────────

section('场景 5：Markdown 代码块包裹被剥离')

{
  const scenario: LoadedScenario = {
    dir: '/tmp',
    manifest: { id: 's5', name: 's5', version: '1', triggers: [], steps: [] },
    steps: [
      {
        id: 'extract',
        type: 'llm',
        system: 's',
        user: 'u',
        schema: {
          type: 'object',
          properties: { 姓名: { type: 'string' } },
          required: ['姓名'],
          additionalProperties: false,
        },
        resolvedSchema: {
          type: 'object',
          properties: { 姓名: { type: 'string' } },
          required: ['姓名'],
          additionalProperties: false,
        },
        resolvedPrompt: 'u',
        output: 'profile',
        businessRules: [],
      } as never,
    ],
  }

  const llm = new FakeLLM(['```json\n{"姓名":"张三"}\n```'])
  const runner = new Runner({ llm: llm as never, tools: {}, io: nodeFileIO() })
  const res = await runner.run(scenario)
  check('代码块包裹不会导致失败', res.ok, res.error?.message ?? '')
  check('解析出了值',
    (res.finalValue as never as Record<string, unknown>)['姓名'] === '张三',
    JSON.stringify(res.finalValue))
}

// ─────────────────────────────────────────────────────────────
// 场景 6：重试耗尽 → 明确失败，不返回空壳
// ─────────────────────────────────────────────────────────────

section('场景 6：重试耗尽 → 明确失败')

{
  const scenario: LoadedScenario = {
    dir: '/tmp',
    manifest: { id: 's6', name: 's6', version: '1', triggers: [], steps: [] },
    steps: [
      {
        id: 'extract',
        type: 'llm',
        system: 's',
        user: 'u',
        schema: {
          type: 'object',
          properties: { 姓名: { type: 'string' } },
          required: ['姓名'],
          additionalProperties: false,
        },
        resolvedSchema: {
          type: 'object',
          properties: { 姓名: { type: 'string' } },
          required: ['姓名'],
          additionalProperties: false,
        },
        resolvedPrompt: 'u',
        output: 'profile',
        businessRules: [
          {
            id: 'always_fail',
            description: '永远失败',
            source: 'x',
            check: () => '故意的失败',
          },
        ],
      } as never,
    ],
  }

  const llm = new FakeLLM([JSON.stringify({ 姓名: '张三' })])
  const runner = new Runner({ llm: llm as never, tools: {}, io: nodeFileIO(), maxRetries: 2 })
  const res = await runner.run(scenario)
  check('整体失败', !res.ok)
  check('错误码是 VALIDATION_FAILED', res.error?.code === 'VALIDATION_FAILED', res.error?.code ?? '')
  check('错误信息指出了具体规则', (res.error?.message ?? '').includes('always_fail'),
    res.error?.message ?? '')
  check('finalValue 不应是空壳对象', !res.finalValue || Object.keys(res.finalValue as object).length === 0,
    JSON.stringify(res.finalValue))
  check('尝试了 3 次（1 + 2 次重试）', res.steps[0]?.attempts === 3, String(res.steps[0]?.attempts))
}

// ─────────────────────────────────────────────────────────────
// 场景 7：branch 跳转
// ─────────────────────────────────────────────────────────────

section('场景 7：branch 跳转')

{
  const scenario: LoadedScenario = {
    dir: '/tmp',
    manifest: { id: 's7', name: 's7', version: '1', triggers: [], steps: [] },
    steps: [
      {
        id: 'judge',
        type: 'llm',
        system: 's',
        user: 'u',
        schema: {
          type: 'object',
          properties: { 匹配: { type: 'string', enum: ['是', '否'] } },
          required: ['匹配'],
          additionalProperties: false,
        },
        resolvedSchema: {
          type: 'object',
          properties: { 匹配: { type: 'string', enum: ['是', '否'] } },
          required: ['匹配'],
          additionalProperties: false,
        },
        resolvedPrompt: 'u',
        output: 'verdict',
        businessRules: [],
      } as never,
      {
        id: 'yes_path',
        type: 'script',
        tool: 'mark',
        args: { tag: 'yes' },
        output: 'r1',
      } as never,
      {
        id: 'no_path',
        type: 'script',
        tool: 'mark',
        args: { tag: 'no' },
        output: 'r2',
      } as never,
    ],
  }
  // branch 步骤插在 judge 之后
  const withBranch = {
    ...scenario,
    steps: [
      scenario.steps[0]!,
      {
        id: 'branch',
        type: 'branch',
        basedOn: 'judge.匹配',
        branches: { 是: 'yes_path', 否: 'no_path' },
      } as never,
      scenario.steps[1]!,
      scenario.steps[2]!,
    ],
  }

  const seen: string[] = []
  const mark: ScriptTool = async (args) => {
    seen.push(String(args['tag']))
    return args['tag']
  }

  const llm = new FakeLLM([JSON.stringify({ 匹配: '是' })])
  const runner = new Runner({ llm: llm as never, tools: { mark }, io: nodeFileIO() })
  const res = await runner.run(withBranch as never)
  check('分支走向 yes_path', seen.length === 1 && seen[0] === 'yes', seen.join(','))
  check('被跳过的步骤不执行', !seen.includes('no'))
  check('整体成功', res.ok, res.error?.message ?? '')
}

// ─────────────────────────────────────────────────────────────
// 场景 8：模板变量缺失时必须报错（不能把 {{xxx}} 传给模型）
// ─────────────────────────────────────────────────────────────

section('场景 8：模板变量缺失 → 执行前报错')

{
  const scenario: LoadedScenario = {
    dir: '/tmp',
    manifest: { id: 's8', name: 's8', version: '1', triggers: [], steps: [] },
    steps: [
      {
        id: 'extract',
        type: 'llm',
        system: 's',
        user: 'u',
        schema: { type: 'object', properties: {}, required: [] },
        resolvedSchema: { type: 'object', properties: {}, required: [] },
        resolvedPrompt: '原文：{{raw_text}}',
        output: 'profile',
        businessRules: [],
      } as never,
    ],
  }
  const llm = new FakeLLM(['{}'])
  const runner = new Runner({ llm: llm as never, tools: {}, io: nodeFileIO() })
  const res = await runner.run(scenario)
  check('执行失败', !res.ok)
  check('错误信息点名缺失变量', (res.error?.message ?? '').includes('raw_text'), res.error?.message ?? '')
  check('模型一次都没被调用', llm.calls.length === 0, String(llm.calls.length))
}

// ─────────────────────────────────────────────────────────────
// 场景 9：塌陷检测用真实 manifest 的规则 + 真实模型输出
// ─────────────────────────────────────────────────────────────

section('场景 9：真实 manifest 规则拦下真实塌陷输出')

{
  if (!realScenario) throw new Error('场景 3 未加载成功')
  const extract = realScenario.steps[1] as never as {
    businessRules: { id: string; check: (v: unknown, c?: unknown) => string | null }[]
    resolvedSchema: unknown
    resolvedPrompt: string
  }

  const collapsed = {
    姓名: '李文静',
    所在城市: '成都市武侯区',
    学校: [], 专业: [], 学历: [], 毕业时间: [],
    公司: [], 职位: [], 工作时间: [],
    职责描述: '2017-2020 任职于成都某公司出纳岗位，负责日常资金收付与账务登记。',
    专业技能: [], 项目名称: [],
  }
  const rawB = `李文静，女，1993年7月生，现居成都市武侯区。
2012-2016 就读于四川大学会计学专业，本科。
2017-2020 任职于成都某公司出纳岗位，负责日常资金收付与账务登记。
`

  const scenario: LoadedScenario = {
    dir: '/tmp',
    manifest: { id: 's9', name: 's9', version: '1', triggers: [], steps: [] },
    steps: [
      {
        id: 'read',
        type: 'script',
        tool: 'read_file',
        args: { path: '{{input.file}}' },
        output: 'raw_text',
      } as never,
      {
        id: 'extract',
        type: 'llm',
        system: 's',
        user: 'u',
        schema: extract.resolvedSchema,
        resolvedSchema: extract.resolvedSchema,
        resolvedPrompt: '原文：{{raw_text}}',
        output: 'profile',
        businessRules: extract.businessRules,
      } as never,
    ],
  }

  const readTool: ScriptTool = async () => rawB
  const llm = new FakeLLM([JSON.stringify(collapsed)])
  const runner = new Runner({
    llm: llm as never,
    tools: { read_file: readTool },
    io: nodeFileIO(),
    input: { file: '/tmp/b.txt' },
    maxRetries: 0,
  })
  const res = await runner.run(scenario)
  check('塌陷输出被拦截', !res.ok)
  check('错误信息提到空值传播塌陷',
    (res.error?.message ?? '').includes('空值传播塌陷'),
    (res.error?.message ?? '').slice(0, 300))
  check('错误信息点名了被清空的字段',
    (res.error?.message ?? '').includes('学校'),
    (res.error?.message ?? '').slice(0, 300))
}

// ─────────────────────────────────────────────────────────────
// 场景 10：真实场景包 + 真实文件工具端到端
// ─────────────────────────────────────────────────────────────

section('场景 10：真实 resume-rewrite 场景包 + 真实文件工具端到端')

{
  if (!realScenario) throw new Error('场景 3 未加载成功')

  const tmpDir = resolve(import.meta.dirname, '..', '.tmp-test')
  const { mkdirSync, writeFileSync, rmSync } = await import('node:fs')
  mkdirSync(tmpDir, { recursive: true })
  const resumePath = resolve(tmpDir, 'resume.txt')
  const outPath = resolve(tmpDir, 'out.md')
  const rawResume = `李文静，女，1993年7月生，现居成都市武侯区。
2012-2016 就读于四川大学会计学专业，本科。
2017-2020 任职于成都某公司出纳岗位，负责日常资金收付与账务登记。
`
  writeFileSync(resumePath, rawResume, 'utf8')

  const profile = {
    姓名: '李文静',
    所在城市: '成都市武侯区',
    学校: ['四川大学'],
    专业: ['会计学专业'],
    学历: ['本科'],
    毕业时间: ['2016'],
    公司: ['成都某公司'],
    职位: ['出纳岗位'],
    工作时间: ['2017-2020'],
    职责描述: '负责日常资金收付与账务登记',
    专业技能: [],
    项目名称: [],
  }

  const rewritten = {
    岗位匹配度: '中',
    个人简介: '3 年会计经验，熟悉资金收付与账务登记流程。',
    工作经历: [
      {
        公司: '成都某公司',
        职位: '出纳岗位',
        时间: '2017-2020',
        职责描述: '负责日常资金收付与账务登记',
      },
    ],
    技能: ['账务登记'],
    改写说明: [
      {
        改动点: '职责描述重排',
        原因: '原文写明「负责日常资金收付与账务登记」，按动词开头重排',
      },
    ],
    建议补充: ['证书'],
  }

  // 第一次调用返回抽取结果，第二次返回改写结果
  let call = 0
  const llm = {
    calls: [] as { user: string }[],
    async chat(opts: ChatOptions): Promise<ChatResult> {
      llm.calls.push({ user: opts.user })
      const content = call === 0 ? JSON.stringify(profile) : JSON.stringify(rewritten)
      call++
      return { ok: true, content, reasoningLength: 0, finishReason: 'stop', latencyMs: 1 }
    },
  }

  // ★★★ 2026-12-10：写文件步骤**必须**有确认通道 ★★★
  //   原来这个测试不传 confirm → runner 静默放行写文件（门禁被短路），
  //   于是「产品里的确认实现」从未被任何测试执行过 ——
  //   真机上 window.confirm 永久悬空，CI 却全绿。
  //   → 现在显式传 confirm，并**断言它真的被问到了**。
  const confirmCalls: string[] = []
  const runner = new Runner({
    llm: llm as never,
    tools: BUILTIN_TOOLS,
    io: nodeFileIO(),
    input: { file: resumePath, target_role: '会计' },
    output: { path: outPath },
    grantedPaths: [tmpDir],
    maxRetries: 1,
    confirm: async (q) => {
      confirmCalls.push(q)
      return '允许'
    },
  })

  const events: string[] = []
  const res = await runner.run(realScenario, (e) => events.push(`${e.type}:${e.stepId ?? ''}`))

  check('整体成功', res.ok, res.error?.message ?? '')
  check('★ 写文件步骤向用户请求了确认（门禁没有被短路）',
    confirmCalls.some((q) => q.includes('写入')), confirmCalls.join(' | '))
  check('4 个步骤都执行了', res.steps.length === 4, String(res.steps.length))
  check('步骤顺序正确',
    res.steps.map((s) => s.stepId).join(',') === 'read_resume,extract_profile,rewrite,export',
    res.steps.map((s) => s.stepId).join(','))

  // 抽取步骤的 prompt 里必须有原文
  const extractPrompt = llm.calls[0]?.user ?? ''
  check('抽取 prompt 含简历原文', extractPrompt.includes('李文静'), extractPrompt.slice(0, 120))
  check('抽取 prompt 含目标岗位', extractPrompt.includes('会计'), extractPrompt.slice(0, 120))

  // 改写步骤的 prompt 里必须有上游抽取结果
  const rewritePrompt = llm.calls[1]?.user ?? ''
  check('改写 prompt 含抽取结果（profile）', rewritePrompt.includes('四川大学'),
    rewritePrompt.slice(0, 200))
  check('改写 prompt 含原文', rewritePrompt.includes('李文静'), rewritePrompt.slice(0, 200))

  // 导出文件真的写出来了
  const { readFileSync } = await import('node:fs')
  const written = readFileSync(outPath, 'utf8')
  check('导出文件已生成', written.length > 0)
  check('导出内容是改写结果', written.includes('个人简介'), written.slice(0, 100))
  check('事件流包含完成事件', events.some((e) => e.startsWith('scenario_end')), events.join(','))

  try {
    rmSync(tmpDir, { recursive: true, force: true })
  } catch { /* 沙箱可能拦 delete，忽略 */ }
}

// ─────────────────────────────────────────────────────────────
// 场景 11：路径授权与穿越防护
// ─────────────────────────────────────────────────────────────

section('场景 11：文件工具的路径授权与穿越防护')

{
  check('授权目录内的路径被放行',
    isPathGranted('/tmp/x/a.txt', ['/tmp/x']),
    'should be granted')
  check('授权目录外的路径被拒绝',
    !isPathGranted('/tmp/y/a.txt', ['/tmp/x']),
    'should be denied')
  check('相似前缀不算授权（防 /tmp/x2 越界）',
    !isPathGranted('/tmp/x2/a.txt', ['/tmp/x']),
    'should be denied')
  check('授权目录本身被放行',
    isPathGranted('/tmp/x', ['/tmp/x']),
    'should be granted')
  check('未授权任何目录时一律拒绝',
    !isPathGranted('/tmp/x/a.txt', []),
    'should be denied')

  // 实际调用：未授权路径必须抛错
  const { readFileTool } = await import('../app/src/orchestrator/tools.ts')
  let threw = false
  try {
    await readFileTool({ path: '/etc/hosts' }, { grantedPaths: ['/tmp/only-this'] })
  } catch (e) {
    threw = true
    check('未授权路径报错信息可操作',
      (e as Error).message.includes('已授权'),
      (e as Error).message.slice(0, 120))
  }
  check('未授权路径被拒绝', threw)
}

// ─────────────────────────────────────────────────────────────

console.log(`\n${'='.repeat(56)}`)
console.log(`通过 ${pass} / 失败 ${fail}`)
console.log('='.repeat(56))
if (fail > 0) process.exit(1)
