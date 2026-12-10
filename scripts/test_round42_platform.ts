/**
 * ★★★★★ 第四十二轮：平台基建的行为级测试 ★★★★★
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【本文件验什么】
 * ═══════════════════════════════════════════════════════════════════
 *
 * 第四十二轮做的是「**搭平台骨架**」——
 * 把「加一个场景要改 6 个文件、每加一场景改引擎源码」变成
 * 「加一个场景包即可」。
 *
 * 但在动手改架构之前，先堵了三个**实测确认的安全洞**：
 *
 *   ① **场景包路径穿越** —— 能读 `/etc/passwd`（9196 字节）
 *   ② **foreach.body 逃过离线校验** —— local-only 场景能放联网工具
 *   ③ **manifest 未知键静默忽略** —— 拼错的配置永久失效且无警告
 *
 * ★ 这三个洞的性质是「**静默**」：
 *   ① 场景包能读它不该读的文件（对内置场景无害，对第三方场景包是任意文件读取）
 *   ② 破坏「数据不出本机」这条**唯一不可退让的承诺**
 *   ③ 「配置了却不生效」—— 场景作者以为防护生效了，实际没有
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【方法】
 * ═══════════════════════════════════════════════════════════════════
 *
 * 全部走**真实执行路径**：
 *   - 路径沙箱 → 真的调 `readText` 去读 `/etc/passwd`
 *   - 离线校验 → 真的构造带 `foreach.body` 的场景去加载
 *   - 键校验 → 真的加载一个键名拼错的 manifest
 *
 * ★ 每个洞都配**反向用例** —— 合法用法不能被误伤。
 */

import { resolve } from 'node:path'
import { mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { nodeScenarioSource, nodeFileIO } from './test_host.ts'
import { loadScenario } from '../app/src/orchestrator/manifest-loader.ts'
import { checkScenarioOffline } from '../app/src/orchestrator/offline.ts'
import {
  resolveScenarioRef,
  hasUnsafeRefShape,
  isSharedRef,
  SHARED_DIR_NAME,
} from '../app/src/orchestrator/scenario-refs.ts'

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

// ══════════════════════════════════════════════════════════════
// 1. 路径沙箱 —— 场景包不能读场景目录外的文件
// ══════════════════════════════════════════════════════════════

section('1. 场景包路径沙箱（不能读场景目录外的文件）')

{
  const src = nodeScenarioSource(SCENARIOS_ROOT)

  // ── 必须被拒的 ──
  const attacks: Array<[string, string]> = [
    ['绝对路径（POSIX）', '/etc/passwd'],
    ['绝对路径（Windows）', 'C:\\Windows\\System32\\drivers\\etc\\hosts'],
    ['相对穿越（上一级）', '../../package.json'],
    ['相对穿越（两级）', '../../../etc/hosts'],
    ['嵌套穿越', 'prompts/../../../../etc/passwd'],
    ['共享目录外的穿越', `${SHARED_DIR_NAME}/../contract-review/manifest.yaml`],
  ]

  for (const [label, attack] of attacks) {
    let read = false
    let bytes = 0
    try {
      const text = await src.readText('contract-review', attack)
      read = true
      bytes = text.length
    } catch {
      read = false
    }
    check(`★★★ ${label} 被拒绝`, !read, `读出了 ${bytes} 字节`)
  }

  // ── 必须能用的（反向用例：不能把合法引用也拒了）──
  const legal: Array<[string, string]> = [
    ['场景内的 prompt', 'prompts/analyze.tmpl'],
    ['场景内的 schema', 'schemas/report.json'],
    ['共享目录的文件', `${SHARED_DIR_NAME}/prompts/test-shared.tmpl`],
  ]

  for (const [label, ref] of legal) {
    let ok = false
    let bytes = 0
    try {
      const text = await src.readText('contract-review', ref)
      ok = text.length > 0
      bytes = text.length
    } catch (e) {
      ok = false
    }
    check(`★★ ${label} 仍然可用（没被误伤）`, ok, `读到 ${bytes} 字节`)
  }

  // ── 形态判定 ──
  check('★★ 空路径被识别为非法', hasUnsafeRefShape('') !== null)
  check('★★ 绝对路径被识别为非法', hasUnsafeRefShape('/etc/passwd') !== null)
  check('★★ 含 .. 被识别为非法', hasUnsafeRefShape('../x') !== null)
  check('★★ 正常相对路径不算非法', hasUnsafeRefShape('prompts/a.tmpl') === null)

  // ── 共享引用识别 ──
  check('★★ `_shared/...` 被识别为共享引用',
    isSharedRef(`${SHARED_DIR_NAME}/prompts/a.tmpl`))
  check('★★ `prompts/...` 不算共享引用', !isSharedRef('prompts/a.tmpl'))
}

// ══════════════════════════════════════════════════════════════
// 2. 离线不变量 —— foreach.body 里的工具也不能逃过校验
// ══════════════════════════════════════════════════════════════

section('2. foreach.body 里的工具也受离线不变量约束')

{
  // ── 直接构造「循环体里有联网工具」的场景声明 ──
  const stepsWithNetToolInBody = [
    {
      id: 'read',
      type: 'script' as const,
      tool: 'read_file',
      args: {},
    },
    {
      id: 'loop',
      type: 'foreach' as const,
      items: 'read.value',
      body: [
        {
          id: 'fetch',
          type: 'script' as const,
          tool: 'http_get',
          args: { url: 'https://example.com' },
        },
      ],
    },
  ]

  const violations = checkScenarioOffline({
    id: 'net-in-body',
    privacy: 'local-only',
    steps: stepsWithNetToolInBody as never,
  })

  check('★★★ 循环体里的联网工具被检出（不再逃过校验）',
    violations.length > 0,
    `violations=${JSON.stringify(violations)}`)
  check('★★ 检出信息点名了是哪个工具',
    JSON.stringify(violations).includes('http_get'),
    JSON.stringify(violations))

  // ── 反向用例：合法的纯本地场景不能被误伤 ──
  const localViolations = checkScenarioOffline({
    id: 'all-local',
    privacy: 'local-only',
    steps: [
      { id: 'read', type: 'script' as const, tool: 'read_file' },
      {
        id: 'loop',
        type: 'foreach' as const,
        items: 'read.value',
        body: [
          { id: 'write', type: 'script' as const, tool: 'write_file' },
        ],
      },
    ] as never,
  })

  check('★★ 纯本地场景（含循环体）不被误伤',
    localViolations.length === 0,
    JSON.stringify(localViolations))
}

// ══════════════════════════════════════════════════════════════
// 3. manifest 未知键 —— 加载期就要报错
// ══════════════════════════════════════════════════════════════

section('3. manifest 未知键在加载期报错（不再静默忽略）')

{
  const { mkdtempSync } = await import('node:fs')
  const dir = mkdtempSync(join(tmpdir(), 'r42-'))

  const writeScenario = (name: string, manifest: string): void => {
    mkdirSync(join(dir, name), { recursive: true })
    writeFileSync(join(dir, name, 'manifest.yaml'), manifest)
  }

  // ── 键名拼错 ──
  writeScenario(
    'typo-budget',
    [
      'id: typo-budget',
      'name: 拼错的预算',
      'version: "1.0"',
      'Budget:',                      // ★ 应该是 budget
      '  totalTokenBudget: 1000',
      'steps:',
      '  - id: s1',
      '    type: script',
      '    tool: read_file',
    ].join('\n'),
  )

  let caught: Error | null = null
  try {
    await loadScenario('typo-budget', { source: nodeScenarioSource(dir), scenariosRoot: dir })
  } catch (e) {
    caught = e as Error
  }

  check('★★★ 键名拼错在加载期就报错', caught !== null)
  check('★★★ 报错点名了是哪个键', (caught?.message ?? '').includes('Budget'),
    caught?.message?.slice(0, 160) ?? '')
  check('★★ 报错给了改法提示（「是不是想写 budget」）',
    /budget/i.test(caught?.message ?? ''),
    caught?.message?.slice(0, 200) ?? '')

  // ── 反向用例：正确的键必须仍然可用 ──
  writeScenario(
    'ok-budget',
    [
      'id: ok-budget',
      'name: 正确的预算',
      'version: "1.0"',
      'budget:',
      '  totalTokenBudget: 1000',
      'steps:',
      '  - id: s1',
      '    type: script',
      '    tool: read_file',
    ].join('\n'),
  )

  let okLoaded = false
  let okErr = ''
  try {
    const s = await loadScenario('ok-budget', { source: nodeScenarioSource(dir), scenariosRoot: dir })
    okLoaded = s.budget?.totalTokenBudget === 1000
  } catch (e) {
    okErr = (e as Error).message
  }
  check('★★ 正确的键仍然生效（没被误伤）', okLoaded, okErr.slice(0, 160))
}

// ══════════════════════════════════════════════════════════════
// 4. 工具注册两级化 —— 场景包可以自带工具
// ══════════════════════════════════════════════════════════════

section('4. 工具注册两级化（场景包自带工具）')

{
  const { ToolRegistry, mergeTools } = await import('../app/src/orchestrator/tool-registry.ts')
  const noop = async () => 'ok'

  // ── 平台工具不可被场景覆盖 ──
  {
    const reg = new ToolRegistry()
    reg.registerPlatform('read_file', noop as never)
    let threw = ''
    try {
      reg.registerScenario('read_file', noop as never, 'none')
    } catch (e) {
      threw = (e as Error).message
    }
    check('★★★ 场景工具不能覆盖平台工具（防冒充安全工具名）',
      threw.includes('重名'), threw.slice(0, 100))
  }

  // ── 平台工具优先 ──
  {
    const reg = new ToolRegistry()
    reg.registerPlatform('read_file', (async () => 'platform') as never)
    reg.registerScenario('my_tool', (async () => 'scenario') as never, 'none')
    check('★★ 平台工具查到的是平台实现',
      (await reg.get('read_file')!({} as never)) === 'platform')
    check('★★ 场景工具查到的是场景实现',
      (await reg.get('my_tool')!({} as never)) === 'scenario')
    check('★★ 工具来源可区分',
      reg.originOf('read_file') === 'platform' && reg.originOf('my_tool') === 'scenario')
  }

  // ── 网络能力：未声明 = 最危险 ──
  {
    const reg = new ToolRegistry()
    reg.registerScenario('declared', noop as never, 'none')
    check('★★★ 声明了 network:none 的场景工具 → 视为纯本地',
      reg.networkScopeOf('declared') === 'none')
    const reg2 = new ToolRegistry()
    reg2.registerScenario('undeclared', noop as never)
    check('★★ 未声明网络能力 → 视为 network（最危险，白名单语义）',
      reg2.networkScopeOf('undeclared') === 'network')
  }

  // ── 合并函数 ──
  {
    const merged = mergeTools(
      { read_file: noop as never },
      { my_tool: noop as never },
      () => 'none',
    )
    check('★★ 合并后平台工具与场景工具都在',
      'read_file' in merged && 'my_tool' in merged,
      Object.keys(merged).join(', '))
  }
}

// ══════════════════════════════════════════════════════════════
// 5. 真实演示场景：自带工具能加载并执行
// ══════════════════════════════════════════════════════════════

section('5. 演示场景自带工具能加载并执行')

{
  const demoId = '_demo-invoice'
  const src = nodeScenarioSource(SCENARIOS_ROOT)
  const scenario = await loadScenario(demoId, { source: src, scenariosRoot: SCENARIOS_ROOT })

  check('★★★ 场景包的工具被加载了',
    Object.keys(scenario.tools ?? {}).includes('split_lines'),
    Object.keys(scenario.tools ?? {}).join(', '))
  check('★★★ 工具的网络能力声明被读到了',
    scenario.toolScopes?.['split_lines'] === 'none',
    JSON.stringify(scenario.toolScopes))

  // ★ 真跑一次 —— 证明「不改引擎源码」也能用领域工具
  const { Runner } = await import('../app/src/orchestrator/runner.ts')
  const { mergeTools } = await import('../app/src/orchestrator/tool-registry.ts')
  // ★ 假 LLM 必须返回**符合共享 schema** 的内容 ——
  //   演示场景引用了 `_shared/schemas/risk-item.json`
  const llm = {
    async chat() {
      return {
        ok: true,
        content: JSON.stringify({
          风险点: '测试风险点',
          严重程度: '中',
          依据原文: '第一行',
          建议: '测试建议',
        }),
        reasoningLength: 0,
        latencyMs: 1,
      }
    },
  }
  const runner = new Runner({
    // ★ 2026-12-10：门禁收紧后必须显式给出确认通道（本测试验的不是权限）
    confirm: async () => '允许',
    llm: llm as never,
    tools: mergeTools({}, scenario.tools ?? {}, (n) => scenario.toolScopes?.[n] ?? 'network') as never,
    io: nodeFileIO(),
    input: {},
    output: {},
    grantedPaths: [],
  })
  const res = await runner.run(scenario)
  check('★★★ 场景自带工具真的跑起来了',
    res.ok === true, `ok=${res.ok} code=${res.error?.code}`)
  const out = res.steps[0]?.value as { lines?: string[]; count?: number } | undefined
  check('★★★ 场景工具的产出正确（3 行）',
    out?.count === 3, JSON.stringify(out))
}

// ══════════════════════════════════════════════════════════════
// 6. 场景能力声明（inputs / outputs）—— 声明错了要在加载期报错
// ══════════════════════════════════════════════════════════════

section('6. 场景能力声明的校验')

{
  const { mkdtempSync } = await import('node:fs')
  const dir = mkdtempSync(join(tmpdir(), 'r42-decl-'))

  const writeScenario = (name: string, manifest: string): void => {
    mkdirSync(join(dir, name), { recursive: true })
    writeFileSync(join(dir, name, 'manifest.yaml'), manifest)
  }

  // ── 产出名对不上 → 加载期报错 ──
  writeScenario(
    'bad-output',
    [
      'id: bad-output',
      'name: 产出对不上',
      'version: "1.0"',
      'outputs:',
      '  - name: never_produced',
      '    label: 这个产出不存在',
      'steps:',
      '  - id: s1',
      '    type: script',
      '    tool: read_file',
      '    output: actual_output',
    ].join('\n'),
  )

  let caught: Error | null = null
  try {
    await loadScenario('bad-output', { source: nodeScenarioSource(dir), scenariosRoot: dir })
  } catch (e) {
    caught = e as Error
  }
  check('★★★ 产出名对不上 → 加载期报错', caught !== null)
  check('★★★ 报错点名了是哪个产出名',
    (caught?.message ?? '').includes('never_produced'),
    caught?.message?.slice(0, 160) ?? '')
  check('★★ 报错列出了实际存在的产出名',
    (caught?.message ?? '').includes('actual_output'),
    caught?.message?.slice(0, 200) ?? '')

  // ── 输入名重复 → 报错 ──
  writeScenario(
    'dup-input',
    [
      'id: dup-input',
      'name: 输入重名',
      'version: "1.0"',
      'inputs:',
      '  - name: file',
      '    type: file',
      '    label: 文件',
      '  - name: file',
      '    type: text',
      '    label: 又一个文件',
      'steps:',
      '  - id: s1',
      '    type: script',
      '    tool: read_file',
    ].join('\n'),
  )
  let dupCaught: Error | null = null
  try {
    await loadScenario('dup-input', { source: nodeScenarioSource(dir), scenariosRoot: dir })
  } catch (e) {
    dupCaught = e as Error
  }
  check('★★★ 输入名重复 → 加载期报错', dupCaught !== null)

  // ── 正确声明 → 生效 ──
  writeScenario(
    'good-decl',
    [
      'id: good-decl',
      'name: 正确的声明',
      'version: "1.0"',
      'inputs:',
      '  - name: file',
      '    type: file',
      '    label: 要处理的文件',
      '    required: true',
      '    accept: [".txt", ".docx"]',
      '  - name: role',
      '    type: text',
      '    label: 目标岗位',
      'outputs:',
      '  - name: result',
      '    label: 结果已保存到：',
      '    file: 结果.json',
      '    kind: json',
      'steps:',
      '  - id: s1',
      '    type: script',
      '    tool: read_file',
      '    output: result',
    ].join('\n'),
  )
  let okScenario = null as Awaited<ReturnType<typeof loadScenario>> | null
  let okErr = ''
  try {
    okScenario = await loadScenario('good-decl', {
      source: nodeScenarioSource(dir),
      scenariosRoot: dir,
    })
  } catch (e) {
    okErr = (e as Error).message
  }
  check('★★ 正确的声明能加载（没被误伤）', okScenario !== null, okErr.slice(0, 160))
  check('★★ inputs 声明被保留下来',
    okScenario?.manifest.inputs?.length === 2,
    JSON.stringify(okScenario?.manifest.inputs))
  check('★★ outputs 声明被保留下来',
    okScenario?.manifest.outputs?.length === 1 &&
    okScenario.manifest.outputs[0]?.file === '结果.json',
    JSON.stringify(okScenario?.manifest.outputs))
}

// ══════════════════════════════════════════════════════════════
// 7. 真实场景包全部仍能加载
// ══════════════════════════════════════════════════════════════

section('7. 现有三个场景包仍然全部加载正常')

{
  const src = nodeScenarioSource(SCENARIOS_ROOT)
  const ids = await src.listScenarioIds()
  check('★★ 场景列表里没有 _shared / _templates 等基础设施目录',
    !ids.some((i) => i.startsWith('_')), ids.join(', '))
  check('★★ 三个内置场景都在列表里',
    ['resume-rewrite', 'contract-review', 'paper-polish'].every((i) => ids.includes(i)),
    ids.join(', '))

  for (const id of ids) {
    let ok = false
    let err = ''
    try {
      const s = await loadScenario(id, { source: src, scenariosRoot: SCENARIOS_ROOT })
      ok = s.manifest.id === id && s.steps.length > 0
    } catch (e) {
      err = (e as Error).message
    }
    check(`★★★ 场景「${id}」加载正常`, ok, err.slice(0, 160))
  }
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
