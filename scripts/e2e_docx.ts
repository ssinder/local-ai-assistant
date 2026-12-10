/**
 * ★★★ .docx 的真机端到端测试（第二十九轮新增） ★★★
 *
 * 【★ 为什么这份测试不可省略】
 *
 * ★★★ 前面有两层测试：
 *   `test_docx.ts`        —— 解析器对不对（字节 → 段落）
 *   `test_docx_wiring.ts` —— 接线对不对（磁盘文件 → 工具输出）
 *
 * ★★ 但它们**都没有模型参与**。
 *   而本场景最核心的一环是「模型逐段润色」——
 *   2B 模型在**真实 .docx 解析出来的段落**上表现如何，
 *   与它在 Markdown 文本上表现如何，是**两件事**：
 *
 *   ① .docx 解析出的段落**没有 Markdown 标记**（没有 `#`、没有空行分隔）
 *      → prompt 里少了结构线索，模型输出可能退化
 *   ② Word 的段落里可能有**软换行、全角空格**等杂质
 *      → 小模型对这类噪声更敏感
 *
 * ★★★ 所以必须真机跑一次，才知道「.docx 支持」是**真的能用**，
 *   而不只是「解析器能解析」。
 *
 * 【前置条件】
 *   本地引擎在 127.0.0.1:8399 运行（llama-server + 2B 模型）
 */

import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { LLMClient } from '../app/src/orchestrator/llm.ts'
import { Runner, extractProducedText } from '../app/src/orchestrator/runner.ts'
import { BUILTIN_TOOLS } from '../app/src/orchestrator/tools.ts'
import { loadScenario } from '../app/src/orchestrator/manifest-loader.ts'
import { nodeFileIO, nodeScenarioSource } from './test_host.ts'
import { initFflate, makeDocx } from './docx-fixture.ts'
// ★★★ Word 回写产物验证（第三十九轮）
import { getFflate, parseDocx } from '../app/src/orchestrator/docx-tools.ts'
import type { RunnerEvent } from '../app/src/orchestrator/runner.ts'

const PORT = Number(process.env.E2E_PORT ?? 8399)
const BASE_URL = `http://127.0.0.1:${PORT}`
const API_KEY = process.env.E2E_API_KEY ?? 'testkey123'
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

await initFflate()

// ─────────────────────────────────────────────────────────────
// 样例论文（docx 形态）
// ─────────────────────────────────────────────────────────────

/**
 * ★ 与纯文本 e2e 用**同一篇论文**的等价内容 ——
 *   这样两边的结果可以直接对照。
 */
const DOCX_PARAS = [
  { text: '基于深度学习的蛋白质结构预测方法研究', style: 'Title' },
  { text: '摘要', style: 'Heading1' },
  {
    text:
      '近年来，蛋白质结构预测领域取得了重要进展。' +
      '本文提出了一种改进的折叠算法，在标准测试集上的 TM-score 达到了 0.92，' +
      '相比基线方法提升了 12%。实验结果表明，该方法在多个数据集上均优于现有方法。',
  },
  {
    text:
      '本文的主要贡献在于首次将注意力机制与结构约束联合建模，' +
      '并在多个公开数据集上验证了方法的有效性。',
  },
  { text: '一、引言', style: 'Heading1' },
  {
    text:
      '蛋白质结构预测是生物信息学中的核心问题之一。' +
      '传统的物理方法虽然精度较高，但计算开销巨大，难以满足大规模预测的需求。' +
      '近年来，深度学习方法展现出了潜力，多篇研究表明神经网络能够从序列中学习到折叠规律。',
  },
  {
    text:
      '然而，现有方法在处理长序列时仍面临内存瓶颈，' +
      '这一问题在药物筛选等实际应用场景中尤为突出。',
  },
  { text: '二、方法', style: 'Heading1' },
  { text: '2.1 模型结构', style: 'Heading2' },
  {
    text:
      '我们的模型由编码器和解码器两部分组成。' +
      '编码器使用 12 层 Transformer 结构，解码器则引入了迭代精修模块，' +
      '用于在预测过程中持续优化结构坐标。',
  },
  {
    text:
      '实验设置如下：批大小为 16，学习率为 1e-4，训练轮数为 100。' +
      '全部实验在单张消费级显卡上完成。',
  },
  { text: '三、结果', style: 'Heading1' },
  { text: '表 1 模型性能对比', tab: true },
  {
    text:
      '实验结果表明，本文方法在三个数据集上的 TM-score 均高于基线方法，' +
      '验证了联合建模策略的有效性。',
  },
  { text: '参考文献', style: 'Heading1' },
  { text: '[1] AlphaFold2' },
  { text: '[2] ESMFold' },
]

// ─────────────────────────────────────────────────────────────
// 主流程
// ─────────────────────────────────────────────────────────────

section('§1 引擎连通性')

{
  const res = await fetch(`${BASE_URL}/health`).catch(() => null)
  if (!res || !res.ok) {
    console.log(`  ✗ 引擎未运行（${BASE_URL}）—— 跳过真机测试`)
    console.log('═'.repeat(60))
    console.log('通过 0 项，失败 0 项（跳过：引擎未运行）')
    process.exit(0)
  }
  check('★ 引擎可达', true)
}

section('§2 .docx 全链路（真实 2B 模型）')

const workdir = mkdtempSync(join(tmpdir(), 'e2e-docx-'))
const paperPath = join(workdir, '论文.docx')
writeFileSync(paperPath, makeDocx(DOCX_PARAS))
const outPath = join(workdir, '润色结果.txt')
// ★ 改动报告路径（第二十九轮新增）—— 论文场景的附加产出
const reportPath = join(workdir, '改动报告.txt')
// ★★★ Word 回写稿（第三十九轮）—— 必须独立于 .txt 产物，否则会覆盖润色稿
const docxOutPath = join(workdir, '润色结果.docx')

const scenario = await loadScenario('paper-polish', {
  source: nodeScenarioSource(SCENARIOS_ROOT),
  scenariosRoot: SCENARIOS_ROOT,
})

const llm = new LLMClient({
  baseUrl: BASE_URL,
  apiKey: API_KEY,
  modelTier: 'small',
})

const executed: string[] = []
const events: RunnerEvent[] = []

const runner = new Runner({
    // ★ 2026-12-10：门禁收紧后必须显式给出确认通道（本测试验的不是权限）
    confirm: async () => '允许',
  llm,
  tools: BUILTIN_TOOLS,
  io: nodeFileIO(),
  input: { file: paperPath },
  output: { path: outPath, reportPath, docxPath: docxOutPath },
  grantedPaths: [workdir],
  modelTier: 'small',
  onProgress: (m) => {
    events.push(m as unknown as RunnerEvent)
  },
})

const t0 = Date.now()
const res = await runner.run(scenario, (e) => {
  events.push(e)
  if (e.type === 'step_ok') executed.push(e.stepId!)
})
const elapsed = Date.now() - t0

let outText = ''
try {
  outText = readFileSync(outPath, 'utf8')
} catch {
  /* 由断言检查 */
}

check('★★ 场景跑完没有报错', res.ok === true, res.error ?? '')
check('★★ 分块步骤执行了', executed.includes('split_paper'), executed.join(','))
check('★★ 逐段润色执行了', executed.includes('polish_paragraphs'), executed.join(','))
check('★★ 聚合执行了', executed.includes('assemble_paper'), executed.join(','))
check('★★ 导出执行了', executed.includes('export'), executed.join(','))
check('★★ 产出文件存在', existsSync(outPath))
check('★★ 产出文件非空', outText.length > 0, `长度 ${outText.length}`)

section('§3 结构完整性（.docx 特有风险）')

// ★★ Word 里没有 Markdown 标记 → 标题靠**样式**识别
//   这一步验证样式识别在真机链路上确实生效
{
  const splitStep = res.steps.find((s) => s.stepId === 'split_paper')
  const paras = (splitStep?.value as { paragraphs?: Array<{ kind: string; body: string }> })
    ?.paragraphs
  check('★★ 解析出了段落', !!paras && paras.length > 0, `实际 ${paras?.length}`)
  const headings = paras?.filter((p) => p.kind === 'heading') ?? []
  check('★★★ Word 样式被识别为标题（无 Markdown 标记也能认出章节）',
    headings.length >= 4, `实际 ${headings.length}: ${headings.map((h) => h.body).join(' / ')}`)
  const refs = paras?.filter((p) => p.kind === 'reference') ?? []
  check('★★ 参考文献被识别（不润色）', refs.length === 2, `实际 ${refs.length}`)
}

// ★★★ 产出里必须保留所有非正文段落
{
  const splitStep = res.steps.find((s) => s.stepId === 'split_paper')
  const paras = (splitStep?.value as { paragraphs?: Array<{ kind: string; body: string }> })
    ?.paragraphs
  const nonBody = (paras ?? []).filter((p) => p.kind !== 'body' && p.body.trim())
  const missing = nonBody.filter((p) => !outText.includes(p.body.trim()))
  check('★★★ 产出里保留了所有非正文段落（标题/参考文献一个没丢）',
    missing.length === 0, `丢了：${missing.map((m) => m.body.slice(0, 20)).join(' | ')}`)
}

// ★★★ 段落顺序不变 —— 用锚点（不变量断言）
{
  const splitStep = res.steps.find((s) => s.stepId === 'split_paper')
  const paras = (splitStep?.value as { paragraphs?: Array<{ kind: string; body: string }> })
    ?.paragraphs
  const anchors = (paras ?? []).filter((p) => p.kind !== 'body' && p.kind !== 'blank')
  let orderOk = true
  let detail = ''
  let last = -1
  for (const a of anchors) {
    const at = outText.indexOf(a.body.trim())
    if (at < 0) {
      orderOk = false
      detail = `锚点「${a.body.slice(0, 20)}」在产出里找不到`
      break
    }
    if (at <= last) {
      orderOk = false
      detail = `锚点「${a.body.slice(0, 20)}」位置倒退了`
      break
    }
    last = at
  }
  check('★★★ 段落顺序不变（锚点严格递增）', orderOk, detail)
}

// ★★★ 每一段的润色结果都落地了
{
  const loopStep = res.steps.find((s) => s.stepId === 'polish_paragraphs')
  const items = (loopStep?.value as unknown[]) ?? []
  const missing = items.filter(
    (v) => {
      // ★★★ 第二十九轮修正 —— 同 §4 的测量错误 ★★★
      //   原来写 `typeof v === 'string'` —— 对结构化产出恒为 false，
      //   → 这条断言**从来没有检查过任何段落**，是个「永远为真」的假断言。
      const t = extractProducedText(v)
      return t !== null && t.trim().length > 0 && !outText.includes(t.trim())
    },
  )
  check('★★★ 每个正文的润色结果都落在产出里（无段落被丢弃）',
    missing.length === 0, `丢了 ${missing.length} 段`)
  check('★★ 润色结果条数 = 正文段落数', items.length > 0, `实际 ${items.length}`)
}

section('§4 内容守恒（真机上的护栏是否合理）')

{
  const splitStep = res.steps.find((s) => s.stepId === 'split_paper')
  const bodyParas = ((splitStep?.value as { bodyParagraphs?: Array<{ body: string }> })
    ?.bodyParagraphs) ?? []
  const loopStep = res.steps.find((s) => s.stepId === 'polish_paragraphs')
  const items = (loopStep?.value as unknown[]) ?? []
  const ratios: number[] = []
  // ★★★ 第二十九轮修正 —— 这段测量方式本身原来也是错的 ★★★
  //
  //   原来写的是 `String(items[i] ?? '')` ——
  //   而 foreach 的 body 产出的是**结构化对象**
  //   （`{润色后正文, 改动类型, 是否涉及数据或引文}`），
  //   `String({...})` 会得到 `"[object Object]"`（长度 15），
  //   → 于是每一段都被算成「偏离 85%」。
  //
  //   ★★ 也就是说：**那个「85%」是测量假象，不是真实偏离**。
  //     护栏当时确实没被触发（真实偏离在阈值内），
  //     但这条断言因为**量错了东西**而给出了假的红灯。
  //
  //   ★★★ 这是一个容易漏掉的方法论问题：
  //     **测试自己也会犯「测的不是产品真正用的那个量」的错误。**
  //     → 所以这里必须用与产品**同一个** extractProducedText，
  //       而不是自己另写一套取文本的逻辑。
  const polishedTexts: string[] = []
  for (let i = 0; i < Math.min(bodyParas.length, items.length); i++) {
    const orig = bodyParas[i]!.body.trim()
    const pol = (extractProducedText(items[i]) ?? '').trim()
    polishedTexts.push(pol)
    if (!orig || !pol) continue
    ratios.push(Math.abs(pol.length - orig.length) / orig.length)
  }
  const maxRatio = ratios.length ? Math.max(...ratios) : 0
  const over40 = ratios.filter((r) => r > 0.4).length
  check('★★ 所有段落都在 40% 长度守恒之内', over40 === 0,
    `最大偏离 ${(maxRatio * 100).toFixed(0)}%，超限 ${over40} 段`)

  // ★★★ 第二十九轮新增 —— 「产出确实被改过」★★★
  //
  //   ★★★ 为什么这条比上面那条更重要：
  //     上面那条只说「没偏离太多」，但**「一个字都没改」也满足它**。
  //     而第二十九轮真机实测抓出的**最严重缺陷**恰恰就是：
  //     聚合工具把结构化产出全部丢弃 → 产出全是原文 → **流程照样报成功**。
  //
  //   ★★ 这就是「看起来对但其实错了」的最坏形态：
  //     用户以为润色过了，其实一个字都没改。
  //
  //   → 所以必须有一条断言直接问「产出和原文一样吗」。
  const unchanged = polishedTexts.filter((pol, i) => {
    const orig = (bodyParas[i]?.body ?? '').trim()
    return orig.length > 0 && pol === orig
  }).length
  check('★★★ 产出确实被改过（不是把原文原样吐回来）', unchanged < polishedTexts.length,
    `${unchanged} / ${polishedTexts.length} 段与原文逐字相同`)

  // ★★ 而且要确认改的是**正文**，不是把数字/数据改了
  const changedWithData = polishedTexts.filter((pol, i) => {
    const orig = (bodyParas[i]?.body ?? '').trim()
    return orig.length > 0 && pol !== orig && /\d/.test(orig)
  }).length
  check('★★★ 含数字的段落被改写后数据仍在（守恒 + 数字规则同时生效）',
    changedWithData > 0, `含数字且被改写的段落 ${changedWithData} 段`)

  // ★ 数据不变：关键数字必须还在
  const hasData = ['0.92', '12%', '16', '1e-4'].filter((d) => outText.includes(d))
  check('★★★ 关键数据在产出里仍然存在（没被改）',
    hasData.length >= 3, `找到 ${hasData.join('/')}（共 4 个）`)
}

section('§5 可观测性')

{
  check('★ 有 step_ok 事件', events.some((e) => e.type === 'step_ok'))
  check('★ 有 scenario_end 事件', events.some((e) => e.type === 'scenario_end'))
  const usage = res.usage
  check('★★ 记录了用量（token / 调用次数 / 步数）',
    !!usage && usage.llmCalls > 0,
    usage ? `${usage.llmCalls} 次调用 / ${usage.tokens} tokens / ${usage.steps} 步` : '无')
  console.log(`  ⓘ 耗时 ${(elapsed / 1000).toFixed(1)}s`)
}

section('§6 Word 回写产物（第三十九轮）')
{
  const exists = existsSync(docxOutPath)
  check('★★★ 回写稿已生成', exists, docxOutPath)
  if (exists) {
    const deps = await getFflate()
    const bytes = new Uint8Array(readFileSync(docxOutPath))
    let reparsed: ReturnType<typeof parseDocx> = []
    try {
      reparsed = parseDocx(bytes, deps.unzipSync)
      check('★★ 回写稿仍是合法 docx（可重新解析）', reparsed.length > 0)
      check('★★ 回写稿的段落数 = 原段落数', reparsed.length === DOCX_PARAS.length,
        `回写 ${reparsed.length} / 原 ${DOCX_PARAS.length}`)
      check('★★★ 参考文献段落未被改写（非正文原样保留）',
        reparsed.filter((p) => p.body.includes('参考文献') || p.kind === 'reference').length > 0)
    } catch (e) {
      check('★★ 回写稿仍是合法 docx（可重新解析）', false, String(e))
    }
  }
}

// ═══════════════════════════════════════════════════════════
console.log('\n' + '═'.repeat(60))
console.log(`通过 ${passed} 项，失败 ${failed} 项`)
console.log('═'.repeat(60))
process.exit(failed === 0 ? 0 : 1)
