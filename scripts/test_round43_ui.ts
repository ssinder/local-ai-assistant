/**
 * ★★★★★ 第四十三轮：前端通用渲染器的行为级测试 ★★★★★
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【这个文件验什么】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★ 第四十二轮把前端从「硬编码 3 个场景」改成「声明驱动」，
 *   第四十三轮做前端通用渲染器（去掉 6 处硬编码）。
 *
 * ★★★ 本轮的核心命题：
 *   「**加一个场景不改前端一行代码**」
 *   → 这件事**不会让任何现有测试变红**：
 *     场景包跑通了、e2e 全绿，只是每加一个场景还要改 6 个文件。
 *   → 必须把「场景能自助」变成**可执行断言**。
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【测什么】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ① **视图模型转换**（`scenario-view.ts`，纯函数）
 *    声明 → 视图模型：字段、能力对照、产出、界面文案
 * ② **必填判定** —— 不再有 if/else
 * ③ **降级纪律** —— 声明缺失/形状不对时**不许崩**
 * ④ **真实场景包** —— 三个内置场景的声明都能正确转换
 * ⑤ **反向断言** —— 前端**不该**再有场景 id 的硬编码
 *
 * ★ 第 ⑤ 条是本文件最重要的：
 *   它守的是「**声明驱动**」这个**架构性质**，
 *   而不是某个具体行为 —— 断言「前端源码里没有 `paper-polish` 这个字符串」。
 */

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import {
  buildScenarioView,
  canRunScenario,
  missingRequiredFields,
  renderSimpleMarkdown,
  type ScenarioView,
} from '../app/src/ui/scenario-view.ts'
import { loadScenario } from '../app/src/orchestrator/manifest-loader.ts'
import { nodeScenarioSource } from './test_host.ts'
import type { ScenarioManifest } from '../app/src/orchestrator/types.ts'

const ROOT = resolve(import.meta.dirname, '..')
const SCENARIOS_ROOT = resolve(ROOT, 'app/scenarios')
const APP_SRC = resolve(ROOT, 'app/src')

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


/**
 * ★ 剥掉源码里的注释 —— 只留代码
 *
 * ★★★ 为什么断言前要剥注释：
 *   注释里提到旧字段名是**必要的**（解释「为什么改成这样」）。
 *   → 连注释一起断言 = 逼人删掉解释性注释 = 损害可读性。
 *   → 与「断言写意图而非实现细节」的精神相反。
 */
function stripComments(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')      // 块注释
    .replace(/^\s*\/\/.*$/gm, '')                 // 行注释
}

// ══════════════════════════════════════════════════════════════
// 1. 视图模型转换
// ══════════════════════════════════════════════════════════════

section('1. 声明 → 视图模型')

{
  const manifest = {
    id: 'demo',
    name: '演示场景',
    ui: { tab: '演示', title: '演示标题', runLabel: '开始演示', intro: '一句话介绍' },
    inputs: [
      { name: 'file', type: 'file', label: '文件', required: true, accept: ['.txt'] },
      { name: 'role', type: 'text', label: '岗位', required: false, placeholder: '例如：后端' },
      { name: 'mode', type: 'enum', label: '模式', choices: [{ value: 'a', label: '甲' }, { value: 'b', label: '乙' }], default: 'b' },
    ],
    outputs: [{ name: 'result', label: '结果已保存到：', file: '结果.json', kind: 'json' }],
    capabilities: [
      { kind: 'does', text: '会做的事' },
      { kind: 'not', text: '不会做的事' },
      { kind: 'guard', text: '有护栏' },
    ],
  } as unknown as ScenarioManifest

  const view = buildScenarioView(manifest)

  check('★★ tab 名取自 ui.tab', view.tab === '演示', view.tab)
  check('★★ 卡片标题取自 ui.title', view.title === '演示标题', view.title)
  check('★★ 按钮文案取自 ui.runLabel', view.runLabel === '开始演示', view.runLabel)
  check('★★ 一句话介绍取自 ui.intro', view.intro === '一句话介绍', view.intro)
  check('★★★ 三个输入字段都被转换', view.fields.length === 3, String(view.fields.length))
  check('★★ file 字段被识别为文件类型',
    view.fields[0]?.kind === 'file', view.fields[0]?.kind)
  check('★★ enum 字段带上了选项',
    view.fields[2]?.choices?.length === 2, JSON.stringify(view.fields[2]?.choices))
  check('★★ enum 的默认值被保留',
    view.fields[2]?.defaultValue === 'b', view.fields[2]?.defaultValue)
  check('★★ 必填标记被保留', view.fields[0]?.required === true)
  check('★★★ 三个能力对照都被转换', view.capabilities.length === 3, String(view.capabilities.length))
  check('★★ 能力对照的语义分类被保留',
    view.capabilities[0]?.kind === 'does' && view.capabilities[1]?.kind === 'not',
    JSON.stringify(view.capabilities.map((c) => c.kind)))
  check('★★ 产出被转换', view.outputs.length === 1 && view.outputs[0]?.file === '结果.json')
}

// ══════════════════════════════════════════════════════════════
// 2. 降级纪律 —— 声明缺失/形状不对时**不许崩**
// ══════════════════════════════════════════════════════════════

section('2. 降级纪律（展示层不许抛错）')

{
  const cases: Array<[string, unknown]> = [
    ['完全空的 manifest', {}],
    ['只有 id', { id: 'x' }],
    ['inputs 不是数组', { id: 'x', inputs: 'not-an-array' }],
    ['inputs 里有 null', { id: 'x', inputs: [null] }],
    ['字段缺 name', { id: 'x', inputs: [{ type: 'text', label: '没名字' }] }],
    ['字段 type 是未知值', { id: 'x', inputs: [{ name: 'a', type: 'weird', label: 'l' }] }],
    ['choices 不是数组', { id: 'x', inputs: [{ name: 'a', type: 'enum', choices: 'x' }] }],
    ['capabilities 不是数组', { id: 'x', capabilities: 'x' }],
    ['capability 缺 text', { id: 'x', capabilities: [{ kind: 'does' }] }],
    ['outputs 里有 null', { id: 'x', outputs: [null] }],
    ['ui 是 null', { id: 'x', ui: null }],
    ['manifest 本身是 null', null],
  ]

  let crashed = ''
  for (const [label, m] of cases) {
    try {
      const v = buildScenarioView(m as ScenarioManifest)
      // 关键：不崩 + 仍然给出可用的 id
      if (!v.id) crashed = `${label}: id 为空`
    } catch (e) {
      crashed = `${label}: ${(e as Error).message}`
    }
  }
  check('★★★ 各种畸形声明都不会让渲染崩溃', crashed === '', crashed)
}

// ══════════════════════════════════════════════════════════════
// 3. 必填判定（通用，无 if/else）
// ══════════════════════════════════════════════════════════════

section('3. 必填判定由声明算出')

{
  const view = buildScenarioView({
    id: 'x',
    inputs: [
      { name: 'file', type: 'file', label: '文件', required: true },
      { name: 'role', type: 'text', label: '岗位', required: true },
      { name: 'note', type: 'text', label: '备注', required: false },
    ],
  } as unknown as ScenarioManifest)

  check('★★ 两个都空 → 缺两个', missingRequiredFields(view, {}).length === 2,
    JSON.stringify(missingRequiredFields(view, {})))
  check('★★ 填了一个 → 缺一个', missingRequiredFields(view, { file: '/a.txt' }).length === 1)
  check('★★ 都填了 → 不缺', missingRequiredFields(view, { file: '/a.txt', role: '后端' }).length === 0)
  check('★★ 非必填的字段不算缺失', !missingRequiredFields(view, {}).includes('备注'))
  check('★★ 空白字符串算缺失（不只是 undefined）',
    missingRequiredFields(view, { file: '   ' }).includes('文件'))

  check('★★ 缺项时 canRun 返回 false + 说明缺什么',
    canRunScenario(view, {}).ok === false && !!canRunScenario(view, {}).reason,
    JSON.stringify(canRunScenario(view, {})))
  check('★★ 齐全时 canRun 返回 true',
    canRunScenario(view, { file: '/a.txt', role: '后端' }).ok === true)
}

// ══════════════════════════════════════════════════════════════
// 4. Markdown（折叠区内容）
// ══════════════════════════════════════════════════════════════

section('4. 折叠区的轻量 Markdown')

{
  check('★★ 粗体被转换', renderSimpleMarkdown('**不会做什么**').includes('<strong>不会做什么</strong>'))
  check('★★ 行内代码被转换', renderSimpleMarkdown('支持 `.txt`').includes('<code>.txt</code>'))
  check('★★ 空行分段', renderSimpleMarkdown('第一段\n\n第二段').includes('</p><p>'))
  check('★★ 单换行变 br', renderSimpleMarkdown('第一行\n第二行').includes('<br />'))

  // ★★★ 安全：HTML 必须被转义 —— 场景声明是用户可编辑的
  const escaped = renderSimpleMarkdown('<script>alert(1)</script>')
  check('★★★ HTML 被转义（场景作者写不了标签）',
    !escaped.includes('<script>') && escaped.includes('&lt;script&gt;'),
    escaped.slice(0, 80))

  const attr = renderSimpleMarkdown('**"引号"** & \'单引号\'')
  check('★★★ 引号被转义', !attr.includes('"引号"'), attr.slice(0, 60))
}

// ══════════════════════════════════════════════════════════════
// 5. 真实场景包 —— 声明能被正确转换
// ══════════════════════════════════════════════════════════════

section('5. 三个内置场景的声明都能正确转换')

{
  const src = nodeScenarioSource(SCENARIOS_ROOT)
  for (const id of ['resume-rewrite', 'paper-polish', 'contract-review']) {
    const loaded = await loadScenario(id, { source: src, scenariosRoot: SCENARIOS_ROOT })
    const view = buildScenarioView(loaded.manifest)

    check(`★★★ 「${id}」有 tab 名`, view.tab.length > 0, view.tab)
    check(`★★★ 「${id}」有按钮文案`, view.runLabel.length > 0, view.runLabel)
    check(`★★★ 「${id}」有输入字段`, view.fields.length > 0, String(view.fields.length))
    check(`★★★ 「${id}」有文件字段`, view.fields.some((f) => f.kind === 'file'))
    check(`★★★ 「${id}」有能力对照`, view.capabilities.length >= 2, String(view.capabilities.length))
    check(`★★★ 「${id}」有产出声明`, view.outputs.length > 0, String(view.outputs.length))

    // ★ 产出名必须与步骤的 output 对得上（加载期已校验，这里再确认一次）
    const declared = new Set(view.outputs.map((o) => o.name))
    const stepOutputs = new Set(
      loaded.steps
        .map((st) => (st as { output?: string }).output)
        .filter((x): x is string => typeof x === 'string'),
    )
    const allMatch = [...declared].every((n) => stepOutputs.has(n))
    check(`★★★ 「${id}」的产出名与步骤的 output 对得上`, allMatch,
      `声明=${[...declared].join(',')} 步骤=${[...stepOutputs].join(',')}`)
  }
}

// ══════════════════════════════════════════════════════════════
// 6. ★ 反向断言：前端**不该**再有场景 id 的硬编码
// ══════════════════════════════════════════════════════════════

section('6. ★ 反向断言：前端没有场景 id 硬编码')

{
  const mainSrc = readFileSync(resolve(APP_SRC, 'main.ts'), 'utf8')

  // ★★★ 断言要针对**代码**，不是注释 ★★★
  //
  //   注释里提到旧字段名是**必要的** ——
  //   「原来这里是 if (id === 'paper-polish')」这类说明
  //   能让后来的人知道「为什么改成这样」。
  //   → 如果连注释一起断言，那就会逼着人删掉解释性注释。
  //   → 那是「为了让测试变绿而损害可读性」——
  //     与本项目「断言写意图而非实现细节」的精神相反。
  //
  //   → 剥掉注释后再查。
  const code = stripComments(mainSrc)

  // ★★★ 为什么这条最重要：
  //   它守的是**架构性质**（声明驱动），而不是某个具体行为。
  //   如果哪天有人又写回 if (id === 'paper-polish')，这里立刻红。

  const hardcoded = ['resume-rewrite', 'paper-polish', 'contract-review'].filter(
    (id) => code.includes(`'${id}'`),
  )
  check('★★★ main.ts 的**代码**里没有硬编码的场景 id',
    hardcoded.length === 0,
    `仍存在: ${hardcoded.join(', ')}`)

  // ★ 前端的场景专用字段名也不该有了
  const oldFields = ['resumePath', 'paperPath', 'contractPath', 'targetRole'].filter(
    (f) => code.includes(f),
  )
  check('★★★ main.ts 的**代码**里没有「每个场景一组字段」的老结构',
    oldFields.length === 0,
    `仍存在: ${oldFields.join(', ')}`)

  // ★ index.html 不该再有手写面板
  const html = readFileSync(resolve(APP_SRC, 'index.html'), 'utf8')
  check('★★★ index.html 里没有手写的场景面板',
    !html.includes('panel-resume-rewrite') && !html.includes('panel-paper-polish') &&
    !html.includes('panel-contract-review'))
  check('★★★ index.html 里没有手写的场景 tab',
    !html.includes('data-scenario="resume-rewrite"') &&
    !html.includes('data-scenario="paper-polish"'))

  // ★ 但**必须有**动态容器 —— 否则界面会什么都不显示
  check('★★★ index.html 里有动态面板容器', html.includes('id="scenario-panel-host"'))
  check('★★★ index.html 里有动态 tab 容器', html.includes('id="scenario-tabs"'))
}

// ══════════════════════════════════════════════════════════════
// 7. 预览页与产品**共用**渲染器（防止两边分叉）
// ══════════════════════════════════════════════════════════════

section('7. 预览页与产品共用同一套渲染')

{
  const previewHtml = readFileSync(resolve(APP_SRC, 'preview.html'), 'utf8')
  const previewTs = readFileSync(resolve(APP_SRC, 'dev/mock-preview.ts'), 'utf8')

  check('★★★ preview.html 也有动态面板容器',
    previewHtml.includes('id="scenario-panel-host"'))
  check('★★★ preview.html 也有动态 tab 容器',
    previewHtml.includes('id="scenario-tabs"'))
  check('★★★ preview.html 没有手写的场景面板',
    !previewHtml.includes('panel-resume-rewrite'))
  check('★★★ mock 复用产品的渲染器',
    previewTs.includes('scenario-view.ts') && previewTs.includes('scenario-render.ts'))
  check('★★★ mock 复用产品的能力对照表样式',
    previewHtml.includes('cap-table'))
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
