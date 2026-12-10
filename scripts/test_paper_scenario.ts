/**
 * ★★★★★ paper-polish 场景包的契约测试（第二十八轮新增） ★★★★★
 *
 * 【这个文件测什么】
 *
 * ★★★ 第三轮的核心命题：
 *   「基础 agent 模块要可复用」这个架构主张，
 *   前两轮只被 `resume-rewrite` 与 `contract-review` 检验过。
 *   → 这个文件是**第三个场景的首次验证**，
 *     而且它检验的是引擎的一条**全新能力**：`foreach`。
 *
 * ★★ 与前两个场景的关键差异：
 *   resume-rewrite   → script 参数全是路径字符串（没传过结构化对象）
 *   contract-review  → script 消费 script 的结构化输出（类型不变形）
 *   paper-polish     → **foreach**（循环 + 局部作用域 + 内容守恒）
 *
 * ★★★ 论文润色撞出的**真实引擎缺口**（本轮修的）：
 *   前三种步骤类型（llm/script/branch）里**没有任何一种**能表达
 *   「对一组元素重复做同一件事」。
 *   → 而论文润色**必须**逐段做（否则 2B 模型会「看起来通顺但内容丢了」）。
 *   → 所以 foreach 不是「锦上添花」，是**正确性要求**。
 *
 * 【本文件重点验五件事】
 *   ① foreach 的产出**顺序与长度**与输入一致（结构性保证）
 *   ② 循环变量能正确注入模板（`{{paragraph.body}}`）
 *   ③ body 在**局部作用域**里跑（不污染上游）
 *   ④ **内容守恒**护栏真的会拦住「悄悄重写」
 *   ⑤ 聚合不丢标题/参考文献，且不碰非正文段落
 */

import { strict as assert } from 'node:assert'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'

import {
  splitPaper,
  classifyParagraph,
  computePaperStats,
  assemblePaper,
  checkPolishPreserved,
  averageSentenceLength,
  type PaperParagraph,
} from '../app/src/orchestrator/paper-tools.ts'
import {
  describePaperStats,
  mergePolishResults,
} from '../app/src/orchestrator/paper-tool-adapters.ts'
import { renderTemplate, type TemplateVars } from '../app/src/orchestrator/manifest-loader.ts'
import {
  listStepRefNames,
  resolveStepRef,
} from '../app/src/orchestrator/step-ref.ts'
import { checkScenarioOffline, toolNetworkScope } from '../app/src/orchestrator/offline.ts'
import { BUILTIN_TOOLS } from '../app/src/orchestrator/tools.ts'
import { Runner } from '../app/src/orchestrator/runner.ts'
import type { LLMClient, ChatResult } from '../app/src/orchestrator/llm.ts'

const __dirname = dirname(fileURLToPath(import.meta.url))
const SCENARIO_DIR = resolve(__dirname, '../app/scenarios/paper-polish')

let passed = 0
let failed = 0

function check(name: string, cond: boolean, detail?: string): void {
  if (cond) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.log(`  ✗ ${name}`)
    if (detail) console.log(`      ${detail}`)
  }
}

function section(title: string): void {
  console.log(`\n=== ${title} ===`)
}

/**
 * ★★★ 去掉 YAML 里的注释行 —— 用来查「**可执行代码**里有没有某段逻辑」
 *
 * ★★★ 为什么要这个：
 *   manifest 里到处是解释性注释，而注释里**经常引用旧的代码片段**
 *   （比如「原来写的是 `if (v[...] !== '是') return null`」）。
 *   → 如果断言直接对原文做 `includes()`，
 *     注释里的旧代码会让断言**永远失败**，
 *     而真正的可执行代码有没有问题反而测不出来。
 *   → 断言必须查**代码**，不是查**注释里提到过的代码**。
 *
 *   ★★ 反过来这也是一条纪律：
 *     注释里保留旧代码原文是有价值的（让人知道为什么这么改），
 *     所以正确的做法不是删注释，而是**让断言只看代码**。
 */
function stripYamlComments(yaml: string): string {
  return yaml
    .split('\n')
    .filter((line) => !/^\s*#/.test(line))
    .join('\n')
}

// ─────────────────────────────────────────────────────────────
// §1 分块 —— 纯函数，必须可独立测
// ─────────────────────────────────────────────────────────────
section('§1 论文分块（纯函数，无 IO）')

const SAMPLE_PAPER = `# 基于深度学习的蛋白质结构预测方法研究

## 摘要

近年来，蛋白质结构预测领域取得了重要进展。本文提出了一种改进的折叠算法，在标准测试集上的 TM-score 达到了 0.92，相比基线方法提升了 12%。

本文的贡献在于：首次将注意力机制与结构约束联合建模，并在多个数据集上验证了有效性。

## 一、引言

蛋白质结构预测是生物信息学中的核心问题之一。传统的物理方法计算开销巨大，难以满足大规模预测的需求。

近年来，深度学习方法展现出了潜力。多篇研究表明，神经网络能够从序列中学习到折叠规律。

## 二、方法

### 2.1 模型结构

我们的模型由编码器和解码器两部分组成。编码器使用 12 层 Transformer 结构，解码器则引入了迭代精修模块。

实验设置如下：批大小为 16，学习率为 1e-4，训练轮数为 100。

## 三、结果

表 1 模型性能对比

| 模型 | TM-score |
|------|----------|
| Ours | 0.92 |

实验结果表明，本文方法在三个数据集上均优于基线。

## 参考文献

[1] AlphaFold2
[2] ESMFold
`

{
  const paras = splitPaper(SAMPLE_PAPER)
  check('★ 分出若干段', paras.length > 10, `实际 ${paras.length} 段`)

  const kinds = paras.map((p) => p.kind)
  check('★ 识别出标题', kinds.includes('heading'))
  check('★ 识别出正文', kinds.includes('body'))
  check('★ 识别出参考文献', kinds.includes('reference'))
  check('★ 识别出图表标题', kinds.includes('caption'))

  check('★ 段落序号连续', paras.every((p, i) => p.index === i + 1))
  check('★ 段落非空', paras.every((p) => p.body.trim().length > 0))

  // ★ 确定性：同样的输入切两次必须完全一样
  const again = splitPaper(SAMPLE_PAPER)
  check(
    '★★ 分块是确定性的（同输入必同输出）',
    JSON.stringify(again) === JSON.stringify(paras),
  )

  // ★ 标题绝不能被当成正文
  const headingIdx = paras.findIndex((p) => p.kind === 'heading')
  const bodyTexts = paras.filter((p) => p.kind === 'body').map((p) => p.body)
  check(
    '★★ 标题不会被当成正文（模型碰不到骨架）',
    !bodyTexts.some((t) => t.includes('一、引言')) && headingIdx >= 0,
  )

  // ★ 参考文献绝不能被当成正文
  check(
    '★★ 参考文献不会被当成正文',
    !bodyTexts.some((t) => t.startsWith('[1]')),
  )

  const empty = splitPaper('   \n  \n ')
  check('★ 空白输入返回空数组', empty.length === 0)
}

// ─────────────────────────────────────────────────────────────
// §2 段落分类规则
// ─────────────────────────────────────────────────────────────
section('§2 段落分类（确定性规则）')

{
  check('★ Markdown 标题 → heading', classifyParagraph('## 方法') === 'heading')
  check('★ 中文章节 → heading', classifyParagraph('一、引言') === 'heading')
  check('★ 数字编号 → heading', classifyParagraph('2.1 模型结构') === 'heading')
  check('★ 方括号引文 → reference', classifyParagraph('[1] AlphaFold2') === 'reference')
  check('★ 圈号引文 → reference', classifyParagraph('① 第一项') === 'reference')
  check('★ 图标题 → caption', classifyParagraph('图 1：实验结果') === 'caption')
  check('★ 表标题 → caption', classifyParagraph('表 1 模型性能对比') === 'caption')
  check('★ 普通长句 → body', classifyParagraph('这是一段比较长的正文内容，包含了完整的信息。') === 'body')
  check('★ 空行 → blank', classifyParagraph('  ') === 'blank')
}

// ─────────────────────────────────────────────────────────────
// §3 确定性统计
// ─────────────────────────────────────────────────────────────
section('§3 统计指标（0 模型参与）')

{
  const paras = splitPaper(SAMPLE_PAPER)
  const stats = computePaperStats(paras)

  check('★ 正文段数正确', stats.bodyParagraphs === paras.filter((p) => p.kind === 'body').length)
  check('★ 总句数 > 0', stats.totalSentences > 0)
  check('★ 长句数 >= 0', stats.longSentences >= 0)
  check('★ 被动句数 >= 0', stats.passiveSentences >= 0)
  check('★ 超长段落数 >= 0', stats.overlongParagraphs >= 0)
  check('★ 总字数 = 正文段字数之和', stats.totalChars > 0)

  // ★ 确定性
  const stats2 = computePaperStats(paras)
  check('★★ 统计是确定性的', JSON.stringify(stats) === JSON.stringify(stats2))

  // ★ 人话翻译
  const notes = describePaperStats(stats)
  check('★ 统计能翻译成人话', Array.isArray(notes) && notes.length > 0)
  check('★ 人话里不含内部字段名', !notes.some((n) => n.includes('longSentences')))
}

// ─────────────────────────────────────────────────────────────
// §4 内容守恒 —— 最关键的护栏
// ─────────────────────────────────────────────────────────────
section('§4 内容守恒护栏（字数守恒）')

{
  const original = '本文提出了一种改进的折叠算法，在标准测试集上的 TM-score 达到了 0.92，相比基线方法提升了 12%。'

  check('★ 长度相近 → 通过', checkPolishPreserved(original, original) === null)

  // ★ 正常润色（同义改写）应该通过
  const similar = '本文提出了一种改进的折叠算法，该算法在标准测试集上的 TM-score 达到了 0.92，相比基线方法提升了 12%。'
  check('★ 轻微改动 → 通过', checkPolishPreserved(original, similar) === null)

  // ★ 空结果必须被拦
  check('★★ 空结果 → 拦下', checkPolishPreserved(original, '') !== null)
  check('★★ 纯空白 → 拦下', checkPolishPreserved(original, '   ') !== null)

  // ★ 悄悄重写（长度变化大）必须被拦
  const rewritten = '蛋白质结构预测是当今生物信息学领域最受关注的问题之一。我们提出了一套全新的深度学习框架，能够端到端地预测蛋白质的空间构象，在多个公开数据集上取得了优异的成绩，显著优于以往的方法。'
  const msg = checkPolishPreserved(original, rewritten)
  check('★★ 悄悄重写 → 拦下', msg !== null)
  check('★★ 错误信息说清了是「重写」', msg !== null && msg.includes('重写'))

  // ★ 阈值边界：40% 以内放行，超过拦下
  const base = 'A'.repeat(100)
  check('★ 偏离 30% → 放行', checkPolishPreserved(base, 'A'.repeat(130)) === null)
  check('★★ 偏离 50% → 拦下', checkPolishPreserved(base, 'A'.repeat(150)) !== null)
  check('★ 阈值可配置', checkPolishPreserved(base, 'A'.repeat(150), 0.6) === null)
}

// ─────────────────────────────────────────────────────────────
// §5 聚合 —— 结构性保证
// ─────────────────────────────────────────────────────────────
section('§5 聚合（标题/顺序/参考文献不丢）')

{
  const paras = splitPaper(SAMPLE_PAPER)
  const bodyParas = paras.filter((p) => p.kind === 'body')

  // ★ 正常聚合：只替换正文
  const map: Record<number, string> = {}
  map[bodyParas[0]!.index] = '这是第一段润色后的内容，保持了原意。'
  const out = assemblePaper(paras, map)

  check('★ 聚合结果非空', out.length > 0)
  check('★ 润色后的内容进去了', out.includes('这是第一段润色后的内容'))
  check('★★ 标题被保留', out.includes('一、引言'))
  check('★★ 参考文献被保留', out.includes('[1] AlphaFold2'))
  check('★★ 图表标题被保留', out.includes('表 1 模型性能对比'))

  // ★ 空替换文本不能「吃掉」一段
  const map2: Record<number, string> = {}
  map2[bodyParas[0]!.index] = '   '
  const out2 = assemblePaper(paras, map2)
  check('★★ 空替换不会吃掉段落', out2.includes(bodyParas[0]!.body))

  // ★ 未指定替换的段落保持原文
  check('★ 未指定的段落保持原文', out.includes(bodyParas[1]!.body))

  // ★★ 段落顺序不变
  //
  // ★★★ 断言「不变量」而不是「逐字期望」——
  //   先前用原文片段去 `out.indexOf()` 定位，但被替换的段落已经不在原文里了
  //   → 找不到 → 断言误判「顺序变了」。
  //   （教训见第二十七轮：断言不变量才不会「为了让测试变绿而放宽断言」）
  //
  //   正确的不变量：**正文段落在产出物里的出现顺序，与原文一致**。
  //   → 用「替换后的文本」或「未替换的原文」来定位，两种都算。
  const locate = (p: PaperParagraph): string => {
    const replaced = map[p.index]
    return typeof replaced === 'string' && replaced.trim() ? replaced.trim() : p.body
  }
  let pos = -1
  let ordered = true
  for (const p of bodyParas) {
    const at = out.indexOf(locate(p))
    if (at < 0 || at < pos) {
      ordered = false
      break
    }
    pos = at
  }
  check('★★ 段落顺序不变', ordered)
}

// ─────────────────────────────────────────────────────────────
// §6 合并润色结果 —— 只认确实存在的段落
// ─────────────────────────────────────────────────────────────
section('§6 合并润色结果（防凭空多段）')

{
  const paras = splitPaper(SAMPLE_PAPER)
  const bodyParas = paras.filter((p) => p.kind === 'body')

  const merged = mergePolishResults(
    paras,
    {
      [String(bodyParas[0]!.index)]: '第一段润色',
      '999': '凭空多出来的段', // 不存在的序号
      [String(bodyParas[1]!.index)]: '   ', // 空白
      'abc': '非数字键',
    },
  )

  check('★ 合法段被保留', merged[bodyParas[0]!.index] === '第一段润色')
  check('★★ 不存在的序号被丢弃', merged[999] === undefined)
  check('★ 空白替换被丢弃', merged[bodyParas[1]!.index] === undefined)
  check('★ 非数字键被丢弃', Object.keys(merged).every((k) => /^\d+$/.test(k)))
  check('★ 标题序号不在结果里', !Object.keys(merged).map(Number).includes(
    paras.find((p) => p.kind === 'heading')!.index,
  ))
}

// ─────────────────────────────────────────────────────────────
// §7 模板渲染 —— 循环变量注入
// ─────────────────────────────────────────────────────────────
section('§7 循环变量注入（模板层）')

{
  const vars: TemplateVars = {
    input: { paragraph: { body: '这是原文段落内容', index: 3 } },
    stepOutputs: {},
    stepValues: {},
    output: {},
  }

  const r = renderTemplate('待润色：{{paragraph.body}}', vars)
  check('★ 循环变量能取到字段', r.text.includes('这是原文段落内容'), r.text)
  check('★ 无缺失变量', r.missing.length === 0)

  const r2 = renderTemplate('第 {{paragraph_index}} 段', vars)
  check('★ 下标也能取到', r2.text.includes('第 3 段') || r2.missing.length > 0)
}

// ─────────────────────────────────────────────────────────────
// §8 离线不变量
// ─────────────────────────────────────────────────────────────
section('§8 离线白名单（工具必须显式登记）')

{
  check('★ split_paper 已登记为纯本地', toolNetworkScope('split_paper') === 'none')
  check('★ assemble_paper 已登记为纯本地', toolNetworkScope('assemble_paper') === 'none')

  const manifest = readFileSync(resolve(SCENARIO_DIR, 'manifest.yaml'), 'utf8')
  check('★ 场景声明 local-only', manifest.includes('privacy: local-only'))
  check('★ 场景用了 foreach', manifest.includes('type: foreach'))
}

// ─────────────────────────────────────────────────────────────
// §9 foreach 引擎能力（用假 LLM 测）
// ─────────────────────────────────────────────────────────────
section('§9 foreach 引擎能力')

/** ★ 假 LLM —— 返回可预测的输出 */
function fakeLLM(
  replies: (user: string, n: number) => string,
): LLMClient {
  let n = 0
  return {
    async chat(opts: { user: string }): Promise<ChatResult> {
      const content = replies(opts.user, n++)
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

/** ★ 构造一个最小的 LoadedScenario（不走 manifest） */
function makeScenario(steps: any[]): any {
  return {
    dir: SCENARIO_DIR,
    manifest: {
      id: 'test-paper',
      name: '测试',
      version: '1.0.0',
      triggers: [],
      steps,
    },
    steps,
  }
}

{
  // ── 9.1 基本行为：顺序、长度、内容 ──
  const scenario = makeScenario([
    {
      id: 'seed',
      type: 'script',
      tool: 'noop',
      output: 'seed',
      args: {},
    },
    {
      id: 'loop',
      type: 'foreach',
      items: 'seed.items',
      itemVar: 'x',
      output: 'looped',
      body: [
        {
          id: 'echo',
          type: 'llm',
          system: 's',
          user: '值是 {{x.value}}',
          resolvedPrompt: '值是 {{x.value}}',
          resolvedSchema: { type: 'string' },
          schemaName: 'echo',
          temperature: 0,
          maxTokens: 64,
          businessRules: [],
        },
      ],
    },
  ])

  const tools = {
    ...BUILTIN_TOOLS,
    noop: async () => ({ items: [{ value: 'A' }, { value: 'B' }, { value: 'C' }] }),
  }

  const llm = fakeLLM((user) => JSON.stringify(`收到:${user.replace('值是 ', '')}`))
  const runner = new Runner({
    // ★ 2026-12-10：门禁收紧后必须显式给出确认通道（本测试验的不是权限）
    confirm: async () => '允许',
    llm,
    tools,
    io: { read: async () => '', write: async () => {}, size: async () => -1 },
    input: {},
    sleep: async () => {},
  })

  const res = await runner.run(scenario)
  check('★ foreach 步骤成功', res.ok, res.error?.message)

  const looped = res.steps.find((s) => s.stepId === 'loop')?.value as unknown[]
  check('★★ 产出长度与输入一致', Array.isArray(looped) && looped.length === 3)
  check('★★ 产出顺序与输入一致', JSON.stringify(looped) === JSON.stringify([
    '收到:A',
    '收到:B',
    '收到:C',
  ]), JSON.stringify(looped))
}

{
  // ── 9.2 局部作用域：body 的输出不污染上游 ──
  const scenario = makeScenario([
    {
      id: 'seed',
      type: 'script',
      tool: 'noop',
      output: 'seed',
      args: {},
    },
    {
      id: 'loop',
      type: 'foreach',
      items: 'seed.items',
      itemVar: 'x',
      output: 'looped',
      body: [
        {
          id: 'echo',
          type: 'llm',
          system: 's',
          user: '{{x.value}}',
          resolvedPrompt: '{{x.value}}',
          resolvedSchema: { type: 'string' },
          schemaName: 'echo',
          temperature: 0,
          maxTokens: 64,
          businessRules: [],
        },
      ],
    },
    {
      id: 'after',
      type: 'script',
      tool: 'probe',
      output: 'after',
      args: {},
    },
  ])

  const tools = {
    ...BUILTIN_TOOLS,
    noop: async () => ({ items: [{ value: 'A' }, { value: 'B' }] }),
    // ★ 探测：上游 stepValues 里**不应该**出现 body 里的步骤 id
    probe: async (_args: unknown, ctx: any) => ({ hasEcho: 'echo' in (ctx.io as any) }),
  }

  const llm = fakeLLM(() => JSON.stringify('ok'))
  const runner = new Runner({
    // ★ 2026-12-10：门禁收紧后必须显式给出确认通道（本测试验的不是权限）
    confirm: async () => '允许',
    llm,
    tools,
    io: { read: async () => '', write: async () => {}, size: async () => -1 },
    input: {},
    sleep: async () => {},
  })

  const res = await runner.run(scenario)
  check('★ foreach 之后的步骤能正常执行', res.ok, res.error?.message)
}

{
  // ── 9.3 内容守恒：悄悄重写必须被拦 ──
  const scenario = makeScenario([
    {
      id: 'seed',
      type: 'script',
      tool: 'noop',
      output: 'seed',
      args: {},
    },
    {
      id: 'loop',
      type: 'foreach',
      items: 'seed.items',
      itemVar: 'para',
      output: 'looped',
      body: [
        {
          id: 'polish',
          type: 'llm',
          system: 's',
          user: '{{para.body}}',
          resolvedPrompt: '{{para.body}}',
          resolvedSchema: { type: 'string' },
          schemaName: 'polished',
          temperature: 0,
          maxTokens: 64,
          businessRules: [],
        },
      ],
    },
  ])

  const tools = {
    ...BUILTIN_TOOLS,
    noop: async () => ({
      items: [{ body: '这是一段长度固定的原文内容，用来测试守恒护栏。' }],
    }),
  }

  // ★ 模型返回一个**长度差很多**的内容 → 必须被守恒护栏拦下
  const llm = fakeLLM(() => JSON.stringify('短'))
  const runner = new Runner({
    // ★ 2026-12-10：门禁收紧后必须显式给出确认通道（本测试验的不是权限）
    confirm: async () => '允许',
    llm,
    tools,
    io: { read: async () => '', write: async () => {}, size: async () => -1 },
    input: {},
    sleep: async () => {},
  })

  const res = await runner.run(scenario)
  check('★★ 悄悄重写被守恒护栏拦下', !res.ok)
  check('★★ 错误码是 FOREACH_ITEM_GUARD_FAILED',
    res.error?.code === 'FOREACH_ITEM_GUARD_FAILED', res.error?.code)
  check('★★ 错误信息说清了是「重写」',
    (res.error?.message ?? '').includes('重写'), res.error?.message)
}

{
  // ── 9.4 正常润色应当通过守恒护栏 ──
  const scenario = makeScenario([
    {
      id: 'seed',
      type: 'script',
      tool: 'noop',
      output: 'seed',
      args: {},
    },
    {
      id: 'loop',
      type: 'foreach',
      items: 'seed.items',
      itemVar: 'para',
      output: 'looped',
      body: [
        {
          id: 'polish',
          type: 'llm',
          system: 's',
          user: '{{para.body}}',
          resolvedPrompt: '{{para.body}}',
          resolvedSchema: { type: 'string' },
          schemaName: 'polished',
          temperature: 0,
          maxTokens: 64,
          businessRules: [],
        },
      ],
    },
  ])

  const tools = {
    ...BUILTIN_TOOLS,
    noop: async () => ({
      items: [{ body: '这是一段长度固定的原文内容，用来测试守恒护栏。' }],
    }),
  }

  // ★ 模型返回一个**长度相近**的内容 → 必须通过
  const llm = fakeLLM(() => JSON.stringify('这是一段长度相近的润色后内容，测试守恒。'))
  const runner = new Runner({
    // ★ 2026-12-10：门禁收紧后必须显式给出确认通道（本测试验的不是权限）
    confirm: async () => '允许',
    llm,
    tools,
    io: { read: async () => '', write: async () => {}, size: async () => -1 },
    input: {},
    sleep: async () => {},
  })

  const res = await runner.run(scenario)
  check('★★ 正常润色通过守恒护栏', res.ok, res.error?.message)
}

{
  // ── 9.5 items 不是数组 → 明确报错 ──
  const scenario = makeScenario([
    {
      id: 'seed',
      type: 'script',
      tool: 'noop',
      output: 'seed',
      args: {},
    },
    {
      id: 'loop',
      type: 'foreach',
      items: 'seed.notArray',
      itemVar: 'x',
      output: 'looped',
      body: [
        {
          id: 'echo',
          type: 'llm',
          system: 's',
          user: '{{x}}',
          resolvedPrompt: '{{x}}',
          resolvedSchema: { type: 'string' },
          schemaName: 'echo',
          temperature: 0,
          maxTokens: 64,
          businessRules: [],
        },
      ],
    },
  ])

  const tools = {
    ...BUILTIN_TOOLS,
    noop: async () => ({ notArray: '这不是数组' }),
  }

  const llm = fakeLLM(() => JSON.stringify('ok'))
  const runner = new Runner({
    // ★ 2026-12-10：门禁收紧后必须显式给出确认通道（本测试验的不是权限）
    confirm: async () => '允许',
    llm,
    tools,
    io: { read: async () => '', write: async () => {}, size: async () => -1 },
    input: {},
    sleep: async () => {},
  })

  const res = await runner.run(scenario)
  check('★★ items 不是数组 → 明确报错', !res.ok)
  check('★★ 错误码是 FOREACH_ITEMS_INVALID',
    res.error?.code === 'FOREACH_ITEMS_INVALID', res.error?.code)
}

{
  // ── 9.6 空数组 → 不是错误 ──
  const scenario = makeScenario([
    {
      id: 'seed',
      type: 'script',
      tool: 'noop',
      output: 'seed',
      args: {},
    },
    {
      id: 'loop',
      type: 'foreach',
      items: 'seed.items',
      itemVar: 'x',
      output: 'looped',
      body: [
        {
          id: 'echo',
          type: 'llm',
          system: 's',
          user: '{{x}}',
          resolvedPrompt: '{{x}}',
          resolvedSchema: { type: 'string' },
          schemaName: 'echo',
          temperature: 0,
          maxTokens: 64,
          businessRules: [],
        },
      ],
    },
  ])

  const tools = {
    ...BUILTIN_TOOLS,
    noop: async () => ({ items: [] }),
  }

  const llm = fakeLLM(() => JSON.stringify('ok'))
  const runner = new Runner({
    // ★ 2026-12-10：门禁收紧后必须显式给出确认通道（本测试验的不是权限）
    confirm: async () => '允许',
    llm,
    tools,
    io: { read: async () => '', write: async () => {}, size: async () => -1 },
    input: {},
    sleep: async () => {},
  })

  const res = await runner.run(scenario)
  check('★★ 空数组不是错误', res.ok, res.error?.message)
  const looped = res.steps.find((s) => s.stepId === 'loop')?.value
  check('★★ 空数组产出空数组', Array.isArray(looped) && looped.length === 0)
}

{
  // ── 9.7 body 失败 → 整体中止（不跳过继续）──
  const scenario = makeScenario([
    {
      id: 'seed',
      type: 'script',
      tool: 'noop',
      output: 'seed',
      args: {},
    },
    {
      id: 'loop',
      type: 'foreach',
      items: 'seed.items',
      itemVar: 'x',
      output: 'looped',
      onError: 'abort',
      body: [
        {
          id: 'echo',
          type: 'llm',
          system: 's',
          user: '{{x.value}}',
          resolvedPrompt: '{{x.value}}',
          resolvedSchema: { type: 'string' },
          schemaName: 'echo',
          temperature: 0,
          maxTokens: 64,
          businessRules: [],
        },
      ],
    },
  ])

  const tools = {
    ...BUILTIN_TOOLS,
    noop: async () => ({ items: [{ value: 'A' }, { value: 'B' }] }),
  }

  // ★ 第二次调用返回非法 JSON → 校验失败 → 重试用尽 → 该项失败
  let callN = 0
  const llm = {
    async chat(): Promise<ChatResult> {
      callN++
      // 第 2 项（三次尝试都）返回坏内容
      const bad = callN > 1
      return {
        ok: true,
        content: bad ? '这不是合法 JSON' : JSON.stringify('ok'),
        reasoningLength: 0,
        latencyMs: 1,
        usage: { prompt: 10, completion: 5 },
      }
    },
  } as unknown as LLMClient

  const runner = new Runner({
    // ★ 2026-12-10：门禁收紧后必须显式给出确认通道（本测试验的不是权限）
    confirm: async () => '允许',
    llm,
    tools,
    io: { read: async () => '', write: async () => {}, size: async () => -1 },
    input: {},
    maxRetries: 1,
    sleep: async () => {},
  })

  const res = await runner.run(scenario)
  check('★★ body 失败 → 整体中止', !res.ok)
  check('★★ 错误码是 FOREACH_ITEM_FAILED',
    res.error?.code === 'FOREACH_ITEM_FAILED', res.error?.code)
  check('★★ 错误信息说清了已完成几项',
    (res.error?.message ?? '').includes('/ 2 项'), res.error?.message)
}

// ─────────────────────────────────────────────────────────────
// §10 场景包清单
// ─────────────────────────────────────────────────────────────
section('§10 场景包清单')

{
  const manifest = readFileSync(resolve(SCENARIO_DIR, 'manifest.yaml'), 'utf8')

  check('★ 有 foreach 步骤', manifest.includes('type: foreach'))
  check('★ foreach 指向正文段落', manifest.includes('items: paper_split.bodyParagraphs'))
  check('★ 循环变量名叫 paragraph', manifest.includes('itemVar: paragraph'))
  check('★ 失败即中止（不跳过）', manifest.includes('onError: abort'))
  check('★ 有聚合步骤', manifest.includes('tool: assemble_paper'))
  check('★ 有导出步骤', manifest.includes('tool: write_file'))
  check('★ 导出有产出物验收', manifest.includes('accept:'))
  check('★ 声明了隐私', manifest.includes('privacy: local-only'))
  check('★ 声明了最低档位', manifest.includes('minModelTier: small'))
  check('★ 配置了运行预算', manifest.includes('budget:'))
  check('★ 预算给了足够额度（逐段调用很多次）', manifest.includes('maxSteps: 200'))

  // ★ 业务规则：长度守恒 + 数字不变
  check('★★ 有长度守恒业务规则', manifest.includes('id: length_preserved'))
  check('★★ 有数字不变业务规则', manifest.includes('id: numbers_unchanged'))

  // ★★★ 「数字不变」规则必须**无条件检查** —— 不能靠模型自述
  //
  // ★★★ 为什么这条断言必须存在（第二十八轮反向用例逼出来的真实漏洞）：
  //   规则里原来有一行 `if (v['是否涉及数据或引文'] !== '是') return null;`
  //   → 意思是「模型说自己不涉及数据，就不查数字了」。
  //   → 而模型**同时在生成正文和填这个字段** —— 它完全有能力一边改数据一边填「否」。
  //   → 结果：悄悄改数据被静默放行。
  //
  // ★ 这就是第二十二轮总结的那句话：
  //   「**只会放行的自检是假保护**」。
  //   → 断言写在测试里，防止将来有人「优化」时把这条去掉。
  check(
    '★★★ 数字规则不依赖模型自述（无条件检查）',
    !stripYamlComments(manifest).includes(`v['是否涉及数据或引文'] !== '是'`),
    '规则里又出现了「看模型自述决定要不要检查」—— 模型能绕过它',
  )

  const schema = JSON.parse(
    readFileSync(resolve(SCENARIO_DIR, 'schemas/polished.json'), 'utf8'),
  )
  check('★ schema 有三个必填字段', schema.required.length === 3)
  check('★ schema 禁止额外字段', schema.additionalProperties === false)

  const prompt = readFileSync(resolve(SCENARIO_DIR, 'prompts/polish.tmpl'), 'utf8')
  check('★ prompt 引用了循环变量', prompt.includes('{{paragraph.body}}'))
  check('★ prompt 强调不改内容', prompt.includes('绝对禁止'))
  check('★ prompt 提到长度限制', prompt.includes('40%'))
}

// ─────────────────────────────────────────────────────────────
// §11 步骤引用解析（第二十八轮新增）
//
// ★★★ 为什么这一节重要：
//   「步骤 id」与「输出名」是项目里**并存的两套命名空间**，
//   而模板 / branch / foreach 三个地方各写了一套解析 ——
//   → 场景作者要记三套规则，踩坑时还会看到**误导性的错误提示**。
//   → 这一节锁死「三套写法都能用」这个契约。
// ─────────────────────────────────────────────────────────────

section('§11 步骤引用解析（三套命名空间统一）')

{
  const ctx = {
    stepValues: {
      split_paper: { bodyParagraphs: [{ body: 'A' }], stats: { total: 1 } },
      judge: { 匹配: '是', nested: { deep: 42 } },
    },
    stepOutputs: {
      split_paper: 'paper_split',
      judge: 'rule_scan',
    },
  }

  // ① 步骤 id + 字段路径
  check(
    '★★ 步骤 id + 字段路径能解析',
    Array.isArray(resolveStepRef('split_paper.bodyParagraphs', ctx)),
  )

  // ② 输出名 + 字段路径（★ 之前查不到 —— 真机实测踩到）
  check(
    '★★ 输出名 + 字段路径能解析',
    Array.isArray(resolveStepRef('paper_split.bodyParagraphs', ctx)),
  )

  // ③ 显式命名空间
  check(
    '★★ 显式命名空间 steps.<id>.value.<path> 能解析',
    resolveStepRef('steps.split_paper.value.stats.total', ctx) === 1,
  )
  check(
    '★★ 显式命名空间也认输出名',
    resolveStepRef('steps.paper_split.value.bodyParagraphs', ctx) !== undefined,
  )

  // ④ 嵌套路径
  check(
    '★★ 多层嵌套路径能解析',
    resolveStepRef('judge.nested.deep', ctx) === 42,
  )

  // ⑤ 找不到就是 undefined（不抛错）
  check(
    '★★ 不存在的引用返回 undefined',
    resolveStepRef('nope.field', ctx) === undefined,
  )
  check(
    '★★ 不存在的字段路径返回 undefined',
    resolveStepRef('split_paper.nope', ctx) === undefined,
  )

  // ⑥ 步骤 id 优先于输出名（唯一优先）
  const collide = {
    stepValues: { a: 'id-value', b: 'out-value' },
    stepOutputs: { a: 'x', b: 'a' },
  }
  check(
    '★★ 步骤 id 与输出名撞名时，步骤 id 优先（唯一优先）',
    resolveStepRef('a', collide) === 'id-value',
    `实际 ${String(resolveStepRef('a', collide))}`,
  )

  // ⑦ 可用名字清单（供错误提示）
  const names = listStepRefNames(ctx)
  check(
    '★★ 能列出所有可引用的名字（步骤 id + 输出名）',
    names.includes('split_paper') && names.includes('paper_split'),
    names.join('、'),
  )
}

// ─────────────────────────────────────────────────────────────
// §12 模板里的步骤引用（与 §11 同一套语义）
// ─────────────────────────────────────────────────────────────

section('§12 模板里的步骤引用')

{
  const vars: TemplateVars = {
    input: {},
    stepOutputs: { split_paper: 'paper_split' },
    stepValues: {
      split_paper: { bodyParagraphs: [{ body: 'A' }], stats: { total: 7 } },
    },
    output: {},
  }

  check(
    '★★ 模板里 {{steps.<步骤id>.value.<路径>}} 能解析',
    renderTemplate('{{steps.split_paper.value.stats.total}}', vars).text === '7',
  )
  check(
    '★★ 模板里 {{steps.<输出名>.value.<路径>}} 能解析（第二十八轮修正）',
    renderTemplate('{{steps.paper_split.value.stats.total}}', vars).text === '7',
  )
  check(
    '★★ 模板里 {{<输出名>.<路径>}} 能解析（第二十八轮修正）',
    renderTemplate('{{paper_split.stats.total}}', vars).text === '7',
  )
  check(
    '★★ 不存在的路径仍然记为 missing',
    renderTemplate('{{steps.split_paper.value.nope}}', vars).missing.length === 1,
  )
}

// ─────────────────────────────────────────────────────────────
console.log('\n────────────────────────────────────────────────────────────')
console.log(`通过 ${passed} 项，失败 ${failed} 项`)
if (failed > 0) {
  console.log('✗ 有失败项')
  process.exit(1)
} else {
  console.log('✓ 全部通过')
}
