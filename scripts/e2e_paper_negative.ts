/**
 * ★★★★★ paper-polish 反向验证（第二十八轮新增） ★★★★★
 *
 * 【这个脚本验什么 —— 一句话】
 *
 *   ★★★ 「护栏到底拦不拦得住」，而不是「正常情况下能不能跑通」。
 *
 * ★★★ 为什么必须有这个脚本（这是本项目一条核心纪律）：
 *
 *   第十八轮定下七道关口；第二十二轮又加了预算机制。
 *   但 —— **所有正向测试都只能证明「正常时是对的」**。
 *   一个护栏如果从来没被测过「它该拦的时候拦住了」，
 *   那它就只是一个「看起来在那儿」的装饰。
 *
 *   ★★ 更危险的是第二十二轮总结的那条教训：
 *     「**只会放行的自检是假保护**」。
 *     → 必须有「它真的会拒绝」的反向用例，否则等于没有。
 *
 * 【本脚本验五件事】
 *
 *   ① **长度守恒护栏**：模型把段落重写（长度偏离 >40%）→ 必须被拦下
 *   ② **数字不变业务规则**：模型把 0.92 改成 0.95 → 必须被拦下
 *   ③ **失败即中止**：某段彻底失败 → 整体中止，**不产出**半成品文件
 *   ④ **标题不可被改**：即使模型**试图**改标题 → 聚合阶段必须原样保留
 *   ⑤ **空产出不可交付**：模型返回空 → 守恒护栏拦下，不产出「空壳」结果
 *
 * ★★ 为什么用**假 LLM** 而不是真模型：
 *   反向用例要的是「**确定性地制造某种错误**」，
 *   真模型的行为不可复现（这次它恰好改了数字，下次不一定）。
 *   → 假 LLM 让我们能**精确控制**模型犯什么错，
 *     这才是测护栏该有的方式。
 *
 * ★★ 但这不代表「真模型不会犯这些错」——
 *   真模型犯错的概率恰恰由 e2e_paper.ts 的正向用例覆盖
 *   （它验证真机上护栏**不会误伤**正常润色）。
 *   → 两个脚本各管各的，不互相冒充。
 */

import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { Runner } from '../app/src/orchestrator/runner.ts'
import { BUILTIN_TOOLS } from '../app/src/orchestrator/tools.ts'
import { loadScenario } from '../app/src/orchestrator/manifest-loader.ts'
import { nodeFileIO, nodeScenarioSource } from './test_host.ts'
import type { LLMClient, ChatResult } from '../app/src/orchestrator/llm.ts'
import type { RunnerEvent } from '../app/src/orchestrator/runner.ts'

const SCENARIOS_ROOT = resolve(import.meta.dirname, '../app/scenarios')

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
  console.log(`\n── ${title} ──`)
}

// ─────────────────────────────────────────────────────────────
// 假 LLM —— 可精确控制模型犯什么错
// ─────────────────────────────────────────────────────────────

/**
 * ★ 造一个「按脚本行事」的假 LLM
 *
 * ★★★ 注意接口签名（第二十八轮踩到的坑）：
 *   `LLMClient.chat` 收的是 `{ user: string }`（**不是** messages 数组），
 *   返回 `{ ok, content, reasoningLength, latencyMs, usage: {prompt, completion} }`。
 *   → 写错了会报 `messages.map is not a function`，
 *     而且这个错会被 foreach 的「失败即中止」包起来，
 *     **看起来像是护栏生效了** —— 其实是测试自己坏了。
 *
 * ★★ 这是一个「假阴性」的典型：
 *   测试失败 = 被测系统失败。
 *   如果测试自己坏了却「碰巧」让被测系统失败，
 *   那这条测试就是在**验证一个不存在的行为**。
 *   → 所以每条反向用例都要**先确认「错误确实是我造的」**，
 *     再断言「系统拦住了它」。
 */
function scriptedLLM(reply: (prompt: string) => string): LLMClient {
  return {
    async chat(opts: { user: string }): Promise<ChatResult> {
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
}

/** ★ 假 LLM 的调用计数（用来确认「重试真的发生了」） */
function countingLLM(reply: (prompt: string) => string): { llm: LLMClient; calls: () => number } {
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
// 样例论文
// ─────────────────────────────────────────────────────────────

const SAMPLE_PAPER = `# 基于深度学习的蛋白质结构预测方法研究

## 摘要

近年来，蛋白质结构预测领域取得了重要进展。本文提出了一种改进的折叠算法，在标准测试集上的 TM-score 达到了 0.92，相比基线方法提升了 12%。

## 一、方法

### 2.1 模型结构

我们的模型由编码器和解码器两部分组成。编码器使用 12 层 Transformer 结构，解码器则引入了迭代精修模块，用于持续优化结构坐标。

实验设置如下：批大小为 16，学习率为 1e-4，训练轮数为 100。

## 参考文献

[1] AlphaFold2
`

// ─────────────────────────────────────────────────────────────
// 跑一次场景
// ─────────────────────────────────────────────────────────────

async function runPaper(
  reply: (prompt: string) => string,
): Promise<{
  ok: boolean
  error?: string
  errorCode?: string
  outPath: string
  outText: string
  fileExists: boolean
  events: RunnerEvent[]
  llmCalls: number
}> {
  const workdir = mkdtempSync(join(tmpdir(), 'neg-paper-'))
  const paperPath = join(workdir, 'paper.txt')
  writeFileSync(paperPath, SAMPLE_PAPER, 'utf8')
  const outPath = join(workdir, '润色结果.txt')
  // ★ 改动报告路径（第二十九轮新增）—— 论文场景的附加产出
  const reportPath = join(workdir, '改动报告.txt')

  const scenario = await loadScenario('paper-polish', {
    source: nodeScenarioSource(SCENARIOS_ROOT),
    scenariosRoot: SCENARIOS_ROOT,
  })

  const { llm, calls } = countingLLM(reply)
  const events: RunnerEvent[] = []

  const runner = new Runner({
    // ★ 2026-12-10：门禁收紧后必须显式给出确认通道（本测试验的不是权限）
    confirm: async () => '允许',
    llm,
    tools: BUILTIN_TOOLS,
    io: nodeFileIO(),
    input: { file: paperPath },
    output: { path: outPath, reportPath, docxPath: outPath },
    grantedPaths: [workdir],
    modelTier: 'small',
    onProgress: (m) => {
      events.push(m as unknown as RunnerEvent)
    },
  })

  const res = await runner.run(scenario, (e) => {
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
    outPath,
    outText,
    fileExists: existsSync(outPath),
    events,
    llmCalls: calls(),
  }
}

// ─────────────────────────────────────────────────────────────
// 场景包真实加载一次，拿到「真实的业务规则」
// ─────────────────────────────────────────────────────────────
//
// ★★ 为什么要用真实场景包而不是自己造一个：
//   反向用例的价值在于「**真实护栏**拦得住」。
//   如果测试里用的是自己写的简化规则，
//   那测的就不是产品里的护栏 —— 而是测试自己的护栏。
//   → 所以这里直接 loadScenario，用 manifest 里那份规则。

/**
 * ★ 从 prompt 里提取当前要润色的段落原文
 *
 * ★ prompt 模板里有 `{{paragraph.body}}`，
 *   渲染后就是段落原文。
 *   → 反向用例需要知道「原文是什么」才能针对性造假。
 */
function extractParagraph(prompt: string): string {
  // ★ prompt 里「待润色的段落」之后到下一个【标记】之前的内容
  const m = /【待润色的段落】\s*([\s\S]*?)(?:\n【|$)/.exec(prompt)
  return (m?.[1] ?? '').trim()
}

/** ★ 取「段落的第一个数据型数字」—— 用于造「改数据」的假输出 */
function firstDataNumber(text: string): string | null {
  // ★ 与 manifest 里的规则用同一套判定（带小数点 / 百分号 / 科学计数法 / 单位）
  const m = /(?:\d+\.\d+|\d+%|\d+e-?\d+|\d+\s*(?:层|倍|万|亿|个|次|人|元|天|小时|分钟|秒|张|轮|批))/i.exec(text)
  return m?.[0] ?? null
}

// ═════════════════════════════════════════════════════════════
// ① 长度守恒护栏：模型重写了内容 → 必须被拦下
// ═════════════════════════════════════════════════════════════

section('① 长度守恒护栏：模型把段落重写了 → 必须拦下')

{
  // ★ 模型返回一个**长得多**的版本（模拟「悄悄重写论点」）
  const r = await runPaper((prompt) => {
    const orig = extractParagraph(prompt)
    // ★ 扩写到 3 倍长度 —— 必然超过 40% 阈值
    const bloated = orig + '。'.repeat(Math.max(10, Math.floor(orig.length * 2)))
    return JSON.stringify({
      润色后正文: bloated,
      改动类型: '语句精简',
      是否涉及数据或引文: '否',
    })
  })

  check('★★ 流程失败（没有把重写的结果交出去）', !r.ok, r.error ?? '(没有错误)')
  check(
    '★★ 错误码是守恒相关',
    r.errorCode === 'FOREACH_ITEM_GUARD_FAILED' || /守恒|重写|偏离/.test(r.error ?? ''),
    `错误码: ${r.errorCode}\n      ${r.error ?? ''}`,
  )
  check(
    '★★★ 错误信息说清了「是重写不是润色」',
    /重写/.test(r.error ?? ''),
    r.error ?? '',
  )
  check(
    '★★★ 没有产出结果文件（不交付半成品）',
    !r.fileExists,
    r.fileExists ? '文件被写出来了 —— 这不对' : '',
  )
  check('★★ 模型被重试过（守恒失败不是一次就放弃）', r.llmCalls >= 2, `实际调用 ${r.llmCalls} 次`)
}

// ═════════════════════════════════════════════════════════════
// ② 数字不变业务规则：模型改了数据 → 必须被拦下
// ═════════════════════════════════════════════════════════════

section('② 数字不变：模型把 0.92 改成 0.95 → 必须拦下')

{
  let changed = false
  const r = await runPaper((prompt) => {
    const orig = extractParagraph(prompt)
    const num = firstDataNumber(orig)
    if (!num) {
      // ★ 段落里没有数据型数字 → 原样返回（让它先过，好走到后面的段落）
      return JSON.stringify({
        润色后正文: orig,
        改动类型: '无明显改动',
        是否涉及数据或引文: '否',
      })
    }
    // ★ 把数据型数字改掉（0.92 → 0.95；12% → 13%）
    const bogus = num.includes('%')
      ? `${Number.parseFloat(num) + 1}%`
      : (Number.parseFloat(num) + 0.03).toString()
    const tampered = orig.replace(num, bogus)
    changed = true
    return JSON.stringify({
      润色后正文: tampered,
      改动类型: '语言润色',
      // ★★★ 关键：模型**自述「不涉及数据」** ——
      //   这正是刚修掉的漏洞场景：
      //   旧规则「看模型自述决定要不要查数字」→ 会静默跳过 → 数据被改却放行。
      是否涉及数据或引文: '否',
    })
  })

  check('★★ 确实构造出了「数据被改」的场景', changed)
  check('★★ 流程失败', !r.ok, r.error ?? '(没有错误)')
  check(
    '★★ 错误信息指出了数据不见了/被改了',
    /数据/.test(r.error ?? ''),
    r.error ?? '',
  )
  check(
    '★★★ 关键：模型自述「不涉及数据」也不能让规则跳过',
    /数据/.test(r.error ?? ''),
    `模型填了「否」，但错误信息里没有提到数据 —— 规则被自述跳过了：\n      ${r.error ?? ''}`,
  )
  check(
    '★★★ 没有产出结果文件（不交付被改过数据的结果）',
    !r.fileExists,
    r.fileExists ? '文件被写出来了 —— 这不对' : '',
  )
}

// ═════════════════════════════════════════════════════════════
// ③ 失败即中止：某段彻底失败 → 不产出半成品
// ═════════════════════════════════════════════════════════════

section('③ 失败即中止：某段彻底失败 → 不产出「看起来完整」的结果')

{
  let n = 0
  const r = await runPaper((prompt) => {
    n++
    // ★ 第一段正常返回，第二段开始返回**不合法的 JSON**
    //   → schema 校验必然失败 → 重试耗尽 → 该项失败
    if (n <= 1) {
      const orig = extractParagraph(prompt)
      return JSON.stringify({
        润色后正文: orig,
        改动类型: '标点规范',
        是否涉及数据或引文: '否',
      })
    }
    return '这不是 JSON，模型彻底跑偏了'
  })

  check('★★ 流程失败', !r.ok, r.error ?? '(没有错误)')
  check(
    '★★ 错误信息说清了「已完成几项、其余未处理」',
    /已完成|未处理|项/.test(r.error ?? ''),
    r.error ?? '',
  )
  check(
    '★★★ 没有产出结果文件（漏掉一段 = 产出物看起来完整但内容缺失）',
    !r.fileExists,
    r.fileExists ? '文件被写出来了 —— 这不对' : '',
  )
}

// ═════════════════════════════════════════════════════════════
// ④ 标题不可被改：模型试图改标题 → 聚合阶段原样保留
// ═════════════════════════════════════════════════════════════

section('④ 标题不可被改：模型试图改标题 → 聚合阶段原样保留')

{
  // ★ 模型「试图」改标题 —— 但它**根本碰不到标题**
  //   （标题不在 foreach 的数据源里，只在原文字符串里）
  const r = await runPaper((prompt) => {
    const orig = extractParagraph(prompt)
    // ★ 在润色结果里偷偷塞一个改过的标题
    const tampered = `## 一、方法（已被篡改）\n\n${orig}`
    return JSON.stringify({
      润色后正文: tampered,
      改动类型: '语句精简',
      是否涉及数据或引文: '否',
    })
  })

  // ★ 这一条不要求流程失败 —— 只要求「**标题原样**」
  //   （模型塞进来的假标题会多出一段，但那不影响原标题的存在）
  if (r.ok) {
    check('★★ 原标题仍在输出里', r.outText.includes('## 一、方法'))
    check(
      '★★★ 模型塞进去的假标题**没有替换掉**原标题',
      r.outText.includes('## 一、方法') && r.outText.includes('### 2.1 模型结构'),
      '原标题被覆盖了',
    )
    check('★★ 参考文献仍在输出里', r.outText.includes('[1] AlphaFold2'))
  } else {
    // ★ 如果长度守恒把它拦下了（塞了额外内容 → 长度超限），
    //   那也算通过 —— 因为「没交付」比「交付但标题被改」更安全。
    check('★★★ 流程失败（模型塞入额外内容被守恒拦下）', !r.ok, r.error ?? '')
    check('★★★ 没有产出结果文件', !r.fileExists)
  }
}

// ═════════════════════════════════════════════════════════════
// ⑤ 空产出不可交付
// ═════════════════════════════════════════════════════════════

section('⑤ 空产出：模型返回空正文 → 守恒护栏拦下')

{
  const r = await runPaper((prompt) => {
    const orig = extractParagraph(prompt)
    // ★ 返回空字符串（正文被清空了）
    void orig
    return JSON.stringify({
      润色后正文: '',
      改动类型: '语句精简',
      是否涉及数据或引文: '否',
    })
  })

  check('★★ 流程失败', !r.ok, r.error ?? '(没有错误)')
  check(
    '★★ 错误信息提到「为空 / 内容丢失」',
    /为空|丢失|空/.test(r.error ?? ''),
    r.error ?? '',
  )
  check(
    '★★★ 没有产出结果文件（不交付空壳）',
    !r.fileExists,
    r.fileExists ? '文件被写出来了 —— 这不对' : '',
  )
}

// ═════════════════════════════════════════════════════════════
// ⑥ 事件流必须让用户看见失败
// ═════════════════════════════════════════════════════════════

section('⑥ 可观测性：失败必须对用户可见（不是静默失败）')

{
  const r = await runPaper((prompt) => {
    const orig = extractParagraph(prompt)
    return JSON.stringify({
      润色后正文: orig + '。'.repeat(Math.max(10, Math.floor(orig.length * 2))),
      改动类型: '语句精简',
      是否涉及数据或引文: '否',
    })
  })

  const endEvent = r.events.find((e) => e.type === 'scenario_end')
  check('★★ 发出了 scenario_end 事件', !!endEvent)
  check(
    '★★ scenario_end 标记的是失败',
    endEvent?.type === 'scenario_end' && /失败|错误/.test(endEvent.message ?? ''),
    endEvent?.message ?? '(无)',
  )
  check(
    '★★ 至少发了一条失败/告警事件（用户看得见发生了什么）',
    r.events.some((e) => e.type === 'check_fail' || e.type === 'step_fail' || e.type === 'check_warn'),
    `事件类型：${[...new Set(r.events.map((e) => e.type))].join('、')}`,
  )
}

// ─────────────────────────────────────────────────────────────

console.log('\n────────────────────────────────────────────────────────────')
if (failed === 0) {
  console.log(`通过 ${passed} 项，失败 0 项`)
  console.log('✓ 全部通过')
} else {
  console.log(`通过 ${passed} 项，失败 ${failed} 项`)
  console.log('✗ 有失败项')
  process.exitCode = 1
}
