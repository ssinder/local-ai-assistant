/**
 * ★★★★★ 第四十五轮：翻译场景 + 护栏下沉机制的判决性验证 ★★★★★
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【这个文件验什么】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★ 本轮的核心命题（**两件事，一次验完**）：
 *
 *   ① **护栏下沉为场景声明**（第四十一轮留下的机制）**真的有效** ——
 *      它写了注释、写了代码，但**从未被任何真实场景验证过**。
 *      翻译场景是它的**靶子**：产出天然短于原文 → 没有开关必然被拦。
 *      → 用**判决性实验**验证：有 guard: none → 通过；无 guard → 被拦。
 *
 *   ② **第四十二～四十四轮的三套新机制**在真实场景上能跑通 ——
 *      场景自带工具 / 声明驱动前端 / 共享层。
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【为什么用「判决性实验」而不是「断言跑通了」】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★ 只断言「翻译场景跑通了」**证明不了护栏开关有效** ——
 *   因为「假译文本来就够长」时，两种配置都会通过。
 * → 必须**同一个输入**在两种配置下给出**不同结果**，
 *   且这个差异**只能**由 guard 解释。
 */

import { mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'

import { loadScenario } from '../app/src/orchestrator/manifest-loader.ts'
import { nodeScenarioSource, nodeFileIO } from './test_host.ts'
import { Runner } from '../app/src/orchestrator/runner.ts'
import { mergeTools } from '../app/src/orchestrator/tool-registry.ts'
import { BUILTIN_TOOLS } from '../app/src/orchestrator/tools.ts'
import { splitForTranslate } from '../app/scenarios/translate/tools/split.ts'
import { assembleTranslation, buildComparison } from '../app/scenarios/translate/tools/assemble.ts'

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
// 1. 翻译场景能加载，且声明齐全
// ══════════════════════════════════════════════════════════════

section('1. 翻译场景包')

const source = nodeScenarioSource(SCENARIOS_ROOT)
const scenario = await loadScenario('translate', { source, scenariosRoot: SCENARIOS_ROOT })

{
  check('★★★ 场景加载正常', scenario.manifest.id === 'translate')
  check('★★★ 场景自带 3 个工具',
    Object.keys(scenario.tools ?? {}).length === 3,
    Object.keys(scenario.tools ?? {}).join(', '))
  check('★★★ 工具的网络能力全部显式声明为 none',
    Object.values(scenario.toolScopes ?? {}).every((v) => v === 'none'),
    JSON.stringify(scenario.toolScopes))
  check('★★★ 有文件输入', scenario.manifest.inputs?.some((i) => i.type === 'file'))
  check('★★★ 有枚举输入（译成什么语言）',
    scenario.manifest.inputs?.some((i) => i.type === 'enum'))
  check('★★★ 有产出声明', (scenario.manifest.outputs?.length ?? 0) >= 2)
  check('★★★ 有能力对照声明', (scenario.manifest.capabilities?.length ?? 0) >= 3)
  check('★★★ 声明了 local-only', scenario.manifest.privacy === 'local-only')
}

// ══════════════════════════════════════════════════════════════
// 2. ★★★ 判决性实验：护栏下沉机制
// ══════════════════════════════════════════════════════════════

section('2. ★★★ 判决性实验：护栏下沉为场景声明')

{
  const dir = join(tmpdir(), 'r45-translate')
  mkdirSync(dir, { recursive: true })
  const inputFile = join(dir, '原文.txt')
  // ★ 原文**长**，译文**短** —— 只有这样才能触发长度守恒
  writeFileSync(
    inputFile,
    [
      '本季度营收增长了 25.4%，达到 1200 万元。这主要得益于新客户签约数量的大幅提升，以及老客户续约率的稳定表现。',
      '第二段落说明产品团队完成了三个核心功能的交付工作，涵盖性能优化、稳定性改进以及新报表能力的建设。',
      '第三段落提到客户满意度提升了 18%，客户反馈集中体现在响应速度更快、文档更清晰这两个方面。',
    ].join('\n\n'),
  )

  // ★ 假 LLM：产出**远短于原文**（长度守恒必然不过），但**数字齐全**（数字规则能过）
  const shortLLM = {
    async chat() {
      return {
        ok: true,
        content: JSON.stringify({ 译文: 'T 25.4% 1200 18%' }),
        reasoningLength: 0,
        latencyMs: 1,
      }
    },
  }

  const runWith = async (guardMode: 'none' | undefined) => {
    // ★ 不能用 structuredClone —— 编译后的业务规则是**函数**，克隆不了
    const s = {
      ...scenario,
      steps: scenario.steps.map((st) => {
        if (st.id !== 'translate_segments') return st
        const c = { ...st } as Record<string, unknown>
        if (guardMode === undefined) delete c['guard']
        else c['guard'] = { mode: guardMode }
        return c
      }),
    }
    const runner = new Runner({
    // ★ 2026-12-10：门禁收紧后必须显式给出确认通道（本测试验的不是权限）
    confirm: async () => '允许',
      llm: shortLLM as never,
      tools: mergeTools(
        BUILTIN_TOOLS,
        s.tools ?? {},
        (n) => s.toolScopes?.[n] ?? 'network',
      ) as never,
      io: nodeFileIO(),
      input: { file: inputFile, target_lang: 'English' },
      // ★ reportPath 也要传 —— 产品 main.ts 会传（附加产出路径）
      //   ★ 不传 → `{{output.reportPath}}` 解析成 undefined → 写文件失败
      //   → 而这**正是**第四十五轮审计发现的 docx 那一类问题的翻版：
      //     「测试只传了它需要的那一个路径」。
      output: {
        path: join(dir, `译文-${guardMode ?? 'none'}.txt`),
        reportPath: join(dir, `对照表-${guardMode ?? 'none'}.json`),
      },
      grantedPaths: [dir],
    })
    return runner.run(s)
  }

  // ★★★★★ 补一条：直接断言**场景包里的声明** ★★★★★
  //
  //   ★★★ 为什么必须补这条：
  //     判决实验是「运行时替换 guard」做的 → 它验的是**引擎机制**，
  //     **不是场景包的声明写没写对**。
  //     → 我把 manifest 里的 `mode: none` 改成 `preserve`，
  //       判决实验**依然绿**（因为它自己注入了 guard）。
  //     ★ 这就是「测试测错了东西」——
  //       测试通过 ≠ 场景包是对的。
  //   → 所以要**直接读场景包的声明**并断言它。
  const manifestSrc = readFileSync(
    join(SCENARIOS_ROOT, 'translate', 'manifest.yaml'),
    'utf8',
  )
  check('★★★ 场景包**自己**声明了 guard: none',
    /guard:\s*\n\s*mode:\s*none/.test(manifestSrc),
    '翻译场景的 manifest 里没有 guard: none —— 它会被长度守恒拦下')

  const withNone = await runWith('none')
  const without = await runWith(undefined)

  check('★★★ 有 guard: none → 翻译场景**通过**',
    withNone.ok === true,
    `ok=${withNone.ok} code=${withNone.error?.code}`)
  check('★★★ 无 guard → 被**长度守恒**拦下',
    without.ok === false,
    `ok=${without.ok}`)
  check('★★★ 拦截用的是长度守恒护栏（FOREACH_ITEM_GUARD_FAILED）',
    without.error?.code === 'FOREACH_ITEM_GUARD_FAILED',
    without.error?.code)

  console.log('\n  ★ 判决：')
  console.log(`    guard: none → ${withNone.ok ? '通过 ✔' : '失败 ✗'}`)
  console.log(`    无 guard   → ${without.ok ? '通过 ✗（护栏没起作用）' : '被拦 ✔'}`)
  console.log(
    withNone.ok && !without.ok
      ? '    ✓✓ 护栏下沉机制**真的有效**（第四十一轮留下、至今首次被真实场景验证）'
      : '    ✗✗ 护栏下沉机制有问题',
  )
}

// ══════════════════════════════════════════════════════════════
// 3. ★ 业务规则：数字必须保留
// ══════════════════════════════════════════════════════════════

section('3. 翻译场景的业务规则（数字不能丢）')

{
  const dir = join(tmpdir(), 'r45-translate')
  const inputFile = join(dir, '原文.txt')

  // ★ 假 LLM：**故意丢掉数字** → 规则应当拦下
  const dropNumbersLLM = {
    async chat() {
      return {
        ok: true,
        content: JSON.stringify({ 译文: 'Revenue grew a lot and satisfaction improved.' }),
        reasoningLength: 0,
        latencyMs: 1,
      }
    },
  }

  const runner = new Runner({
    // ★ 2026-12-10：门禁收紧后必须显式给出确认通道（本测试验的不是权限）
    confirm: async () => '允许',
    llm: dropNumbersLLM as never,
    tools: mergeTools(BUILTIN_TOOLS, scenario.tools ?? {}, (n) => scenario.toolScopes?.[n] ?? 'network') as never,
    io: nodeFileIO(),
    input: { file: inputFile, target_lang: 'English' },
    output: {
      path: join(dir, '译文-丢数字.txt'),
      reportPath: join(dir, '对照表-丢数字.json'),
    },
    grantedPaths: [dir],
  })
  const res = await runner.run(scenario)
  const t = res.steps.find((x) => x.stepId === 'translate_segments')

  check('★★★ 译文丢数字 → 被拦下', res.ok === false, `ok=${res.ok}`)
  check('★★★ 拦截原因是数字规则',
    (t?.error?.message ?? '').includes('numbers_preserved'),
    (t?.error?.message ?? '').split('\n')[0])
  check('★★★ 报错点名了少了哪些数字',
    (t?.error?.message ?? '').includes('1200') || (t?.error?.message ?? '').includes('25.4'),
    (t?.error?.message ?? '').split('\n').slice(0, 4).join(' / '))
}

// ══════════════════════════════════════════════════════════════
// 4. 场景自带工具的行为
// ══════════════════════════════════════════════════════════════

section('4. 场景自带工具')

{
  // ── 切段 ──
  const chunks = splitForTranslate('第一段。\n\n第二段。\n\n第三段。')
  check('★★★ 按空行切段', chunks.length === 3, String(chunks.length))
  check('★★★ 段落序号从 1 开始', chunks[0]?.index === 1)
  check('★★★ 记录了每段字符数', typeof chunks[0]?.chars === 'number')

  // ★ 过短的段落并入上一段
  const merged = splitForTranslate('这是一段比较长的正文内容，足够长不会被合并。\n\n短')
  check('★★★ 过短的段落并入上一段', merged.length === 1, String(merged.length))

  // ★ 过长的段落按句子再切
  const long = 'A'.repeat(600) + '。' + 'B'.repeat(600) + '。'
  const splitLong = splitForTranslate(long, 400)
  check('★★★ 过长的段落被再切', splitLong.length >= 2, String(splitLong.length))
  check('★★★ 再切后每段都不超上限',
    splitLong.every((c) => c.chars <= 400 + 100),
    JSON.stringify(splitLong.map((c) => c.chars)))

  // ★ 空输入
  check('★★★ 空输入返回空数组', splitForTranslate('').length === 0)
  check('★★★ null 输入不崩', splitForTranslate(null as never).length === 0)

  // ── 组装 ──
  const assembled = assembleTranslation(
    [
      { index: 1, text: '原文一', chars: 3 },
      { index: 2, text: '原文二', chars: 3 },
    ],
    [{ 译文: 'Translation one' }, { 译文: 'Translation two' }],
  )
  check('★★★ 组装按段落顺序拼接', assembled === 'Translation one\n\nTranslation two', assembled)
  check('★★★ 组装用空行分隔段落', assembled.includes('\n\n'))

  // ★ 缺译文时**保留位置**（不静默跳过）
  const partial = assembleTranslation(
    [
      { index: 1, text: 'a', chars: 1 },
      { index: 2, text: 'b', chars: 1 },
      { index: 3, text: 'c', chars: 1 },
    ],
    [{ 译文: 'A' }, undefined, { 译文: 'C' }],
  )
  check('★★★ 缺译文时保留位置（不静默跳过）',
    partial.includes('第 2 段未译出'), partial)
  check('★★★ 缺译文的段落数对得上', partial.split('\n\n').length === 3, String(partial.split('\n\n').length))

  // ── 对照表 ──
  const cmp = buildComparison(
    [
      { index: 1, text: '原文一', chars: 3 },
      { index: 2, text: '原文二', chars: 3 },
    ],
    [{ 译文: 'T1' }, { 译文: 'T2' }],
  )
  check('★★★ 对照表逐段对应', cmp.segments.length === 2 && cmp.segments[0]?.原文 === '原文一')
  check('★★★ 对照表记了总段数', cmp.总段数 === 2)
}

// ══════════════════════════════════════════════════════════════
// 5. ★ 反向断言：前端不需要为翻译场景改代码
// ══════════════════════════════════════════════════════════════

section('5. ★ 反向断言（前端零改动）')

{
  const mainSrc = readFileSync(join(ROOT, 'app/src/main.ts'), 'utf8')
  const html = readFileSync(join(ROOT, 'app/src/index.html'), 'utf8')

  const stripComments = (src: string): string =>
    src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')

  // ★ 翻译场景的 id 不该出现在前端代码里
  //
  // ★★★ 断言要**精确**，不能只看「有没有出现 translate 这个词」：
  //   `main.ts` 里合法地有 `'translate'` —— 那是**预览渲染器的 kind**
  //   （`cfg.previewOutput?.kind === 'translate'`），不是场景 id。
  //   → 只查「字符串出现过」会**误报** → 而误报的守卫会被当成噪音关掉。
  //   → 正确的判据：**场景 id 出现在「场景相关的数据结构」里**。
  check('★★★ 前端代码里没有 translate 这个场景 id',
    // ★ 场景 id 会出现在：SCENARIOS 表 / 面板 id / tab 的 data-scenario
    !/data-scenario=["']translate["']/.test(stripComments(mainSrc)) &&
      !/id:\s*["']panel-translate["']/.test(stripComments(mainSrc)) &&
      // ★ 场景表里的 id 形如 `id: 'translate'`
      !/\bid:\s*["']translate["']/.test(stripComments(mainSrc)),
    '前端又硬编码了场景 id')
  check('★★★ index.html 里没有翻译场景的手写面板',
    !html.includes('panel-translate') && !html.includes('data-scenario="translate"'))

  // ★ 但前端必须能自动接住它
  check('★★★ 前端从 manifest 读场景清单',
    mainSrc.includes('listScenarios') && mainSrc.includes('applyScenarioManifests'))
  check('★★★ 有动态 tab 与面板容器',
    html.includes('id="scenario-tabs"') && html.includes('id="scenario-panel-host"'))

  // ★★★★★ mock 也必须用**真实 manifest**（第四十五轮新增）★★★★★
  //
  //   ★★★ 为什么这条重要：
  //     mock 原来**内联**了 3 个场景的声明副本 → 每加一个场景都要记得同步，
  //     而「忘了同步」= **分叉** = 预览页看到的不是产品的样子。
  //     而预览页存在的意义**恰恰是**「看界面长什么样」。
  //   → 现在 mock 用 `import.meta.glob` 读真实场景包 → 永远不可能分叉。
  const mockTs = readFileSync(join(ROOT, 'app/src/dev/mock-preview.ts'), 'utf8')
  check('★★★ mock 用真实场景包而不是内联副本',
    mockTs.includes('import.meta.glob') &&
      mockTs.includes('scenarios/*/manifest.yaml') &&
      // ★★★ 关键：glob 的结果必须**被真正使用** ——
      //   只是「代码里出现过 import.meta.glob」不够：
      //   把它赋值给一个没人用的变量（`_unused`）也能过。
      //   → 断言的是「**赋值目标就是被使用的那份**」。
      /const\s+rawManifests\s*=\s*import\.meta\.glob/.test(mockTs),
    'mock 又开始内联场景声明了')
  check('★★★ mock 与产品用同一个判据过滤下划线场景',
    mockTs.includes("startsWith('_')"),
    'mock 缺少 `_` 前缀过滤 → 会显示演示场景')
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
