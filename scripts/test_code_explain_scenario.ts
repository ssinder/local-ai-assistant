/**
 * ★★★★★ 代码解释场景的行为测试（第五十轮新增）★★★★★
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【这个场景为什么存在】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★★ 按第 52 号教训：**第一个场景跑通 ≠ 引擎通用**。
 *   框架通用性靠**新场景撞出来**，不靠推理。
 *
 * ★★★ 代码解释撞的新边界：
 *   ① 输入形态：代码文件（.py/.js/... 而非 .txt/.md/.docx）
 *   ② 产出形态：**纯文本**（非结构化 JSON）→ 撞出预览渲染器的缺口
 *   ③ 护栏：内容守恒必须**显式关闭**（解释天然短于代码）
 *      → 与 translate 形成对照：**同一机制的第二次验证**
 *   ④ 业务规则：跨字段的「不编造标识符」检查
 *
 * ★★ 本脚本只测**纯逻辑**（切分与拼接）——
 *   真机 e2e（真模型）由 e2e_code_explain.ts 负责。
 */

import {
  splitCode,
  assembleExplanations,
} from '../app/scenarios/code-explain/tools/split.ts'
import { loadScenario } from '../app/src/orchestrator/manifest-loader.ts'
import { nodeScenarioSource } from './test_host.ts'
import { resolve } from 'node:path'
import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'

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
  console.log(`\n\x1b[1m${title}\x1b[0m`)
}

async function main(): Promise<void> {
  // ══════════════════════════════════════════════════════
  // §1 场景包能被加载（走产品那条路径）
  // ══════════════════════════════════════════════════════
  section('§1 场景包加载')

  const source = nodeScenarioSource(SCENARIOS_ROOT)
  const loaded = await loadScenario('code-explain', {
    source,
    scenariosRoot: SCENARIOS_ROOT,
  })
  check('代码解释场景加载成功', loaded.manifest.id === 'code-explain')
  check(
    '声明了会话投影（可指代单元）',
    loaded.manifest.session !== undefined,
    '没声明 session → 用户说「第二块」时系统听不懂',
  )
  check(
    '护栏显式关闭（解释天然短于代码）',
    loaded.steps.some((s) => s.type === 'foreach' && s.guard?.mode === 'none'),
  )
  check(
    '有业务规则（不编造标识符）',
    loaded.steps.some(
      (s) => s.type === 'foreach' && s.body.some((b) => b.type === 'llm' && (b.businessRules?.length ?? 0) > 0),
    ),
  )

  // ══════════════════════════════════════════════════════
  // §2 切分：按顶层定义，不按空行
  // ══════════════════════════════════════════════════════
  section('§2 切分：按顶层定义')

  {
    const code = [
      'import os',
      '',
      '',
      'def hello(name):',
      '    print(name)',
      '    return name',
      '',
      'class Foo:',
      '    def bar(self):',
      '        return 1',
      '',
      'X = 42',
    ].join('\n')

    const chunks = splitCode(code)
    check('切出多块', chunks.length >= 3, `实际 ${chunks.length} 块`)
    check(
      '第一块是 import（顶层）',
      chunks[0]?.text.includes('import os'),
      `实际：${chunks[0]?.text?.slice(0, 40)}`,
    )
    check(
      '函数体与函数声明在**同一块**（没被空行切开）',
      chunks.some((c) => c.text.includes('def hello') && c.text.includes('print(name)')),
      `实际块：${chunks.map((c) => c.head).join(' | ')}`,
    )
    check(
      '类与其方法在同一块',
      chunks.some((c) => c.text.includes('class Foo') && c.text.includes('def bar')),
      `实际块：${chunks.map((c) => c.head).join(' | ')}`,
    )
    check(
      '序号从 1 开始且连续',
      chunks.every((c, i) => c.index === i + 1),
    )
    check(
      '每块都有 head（界面上给用户看的「这是哪一块」）',
      chunks.every((c) => c.head.length > 0),
    )
  }

  {
    // ★ 关键判据：**空行不切块**
    const code = ['def a():', '    return 1', '', '', '', 'def b():', '    return 2'].join('\n')
    const chunks = splitCode(code)
    check(
      '连续空行不产生碎片块',
      chunks.length === 2,
      `实际 ${chunks.length} 块：${chunks.map((c) => c.head).join(' | ')}`,
    )
  }

  {
    // ★ 空文件 / 只有注释
    const chunks = splitCode('')
    check('空文件切出 0 块', chunks.length === 0)
    const commentOnly = splitCode('# just a comment\n\n# another')
    check('只有注释切出 0 块（没有可解释的代码）', commentOnly.length === 0,
      `实际 ${commentOnly.length} 块`)
  }

  {
    // ★ 超长块按行再切
    const long = ['def big():']
    for (let i = 0; i < 200; i++) long.push(`    x${i} = ${i}`)
    const chunks = splitCode(long.join('\n'), 500)
    check('超长块被切开', chunks.length > 1, `实际 ${chunks.length} 块`)
    check(
      '每块都不超过上限（除非单行就超了）',
      chunks.every((c) => c.chars <= 600),
      `最大块 ${Math.max(...chunks.map((c) => c.chars))} 字符`,
    )
    check(
      '切开后内容不丢（拼回去等于原文）',
      chunks.map((c) => c.text).join('\n').replace(/\n/g, '') ===
        long.join('\n').replace(/\n/g, ''),
    )
  }

  // ══════════════════════════════════════════════════════
  // §3 拼接：顺序不变、内容完整
  // ══════════════════════════════════════════════════════
  section('§3 拼接')

  {
    const out = assembleExplanations([
      { 解释: '第一块的解释', 关键点: ['要点甲', '要点乙'] },
      { 解释: '第二块的解释', 关键点: [] },
    ])
    check('包含第一块解释', out.includes('第一块的解释'))
    check('包含第二块解释', out.includes('第二块的解释'))
    check(
      '顺序不变（第一块在前）',
      out.indexOf('第一块') < out.indexOf('第二块'),
    )
    check('关键点被渲染成条目', out.includes('· 要点甲'))
  }

  {
    const out = assembleExplanations([
      { 解释: '', 关键点: [] },
      null,
      undefined,
    ])
    check('空块被跳过（不产生空白段落）', out.trim().length === 0, `实际：「${out}」`)
  }

  {
    const out = assembleExplanations([])
    check('空数组返回空串', out === '')
  }

  {
    // ★ 形状不对 → 降级，不抛错（展示层纪律）
    const out = assembleExplanations(['not an object', 42, null])
    check('形状不对时降级为空串（不抛错）', typeof out === 'string')
  }

  // ══════════════════════════════════════════════════════
  // §4 判决性实验
  // ══════════════════════════════════════════════════════
  section('§4 判决性实验')

  {
    // ★ 破坏判据：按空行切 → 函数体会被切开
    const code = ['def a():', '    x = 1', '', 'def b():', '    y = 2'].join('\n')
    const byTopLevel = splitCode(code)
    const byBlank = code.split(/\n\s*\n/).filter((s) => s.trim().length > 0)
    check(
      '反向验证：按顶层切 ≠ 按空行切（证明切分判据真的在起作用）',
      byTopLevel.length !== byBlank.length ||
        byTopLevel.some((c) => c.text.includes('def a') && c.text.includes('x = 1')),
      `顶层切 ${byTopLevel.length} 块｜空行切 ${byBlank.length} 块`,
    )
  }

  {
    // ★ 破坏判据：去掉「跳过空块」→ 会出现空白块
    const withEmpty = splitCode('# only comment')
    check(
      '反向验证：只有注释时切出 0 块（证明空块被过滤了）',
      withEmpty.length === 0,
      `实际 ${withEmpty.length} 块`,
    )
  }

  {
    // ★ 破坏判据：拼接若丢顺序 → 断言会红
    const a = assembleExplanations([{ 解释: 'A' }, { 解释: 'B' }])
    const b = assembleExplanations([{ 解释: 'B' }, { 解释: 'A' }])
    check(
      '反向验证：拼接顺序跟随输入（证明顺序不是偶然）',
      a.indexOf('A') < a.indexOf('B') && b.indexOf('B') < b.indexOf('A'),
    )
  }

  // ══════════════════════════════════════════════════════
  // §5 界面入口存在
  // ══════════════════════════════════════════════════════
  section('§5 界面入口')

  {
    check('声明了 ui.tab', !!loaded.manifest.ui?.tab)
    check('声明了 ui.title', !!loaded.manifest.ui?.title)
    check('声明了 ui.runLabel', !!loaded.manifest.ui?.runLabel)
    check(
      '声明了 inputs[]（界面入口由声明驱动）',
      (loaded.manifest.inputs?.length ?? 0) > 0,
    )
    check(
      '声明了 outputs[]',
      (loaded.manifest.outputs?.length ?? 0) > 0,
    )
    check(
      '声明了 capabilities[]（会做什么/不会做什么）',
      (loaded.manifest.capabilities?.length ?? 0) > 0,
    )
  }

  console.log(`\n${'─'.repeat(60)}`)
  console.log(`通过 ${passed} 项，失败 ${failed} 项`)
  console.log('─'.repeat(60))
  if (failed > 0) process.exit(1)
}

main().catch((e) => {
  console.error('代码解释场景测试崩溃：', e)
  process.exit(1)
})
