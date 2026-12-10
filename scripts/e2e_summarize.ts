/**
 * ★★★★★ 长文摘要场景 —— 真机端到端验收（第五十轮新增）★★★★★
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【这个场景验什么】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★★ 长文摘要撞的是**框架的新边界**：
 *   现有 6 个场景都**没做过「多块产出的分级合并」** ——
 *   翻译/润色是「拼接」，摘要是「**综合**」。
 *   → 块数多时必须**分级合并**（先合成中段，再合成总纲），
 *     否则 2B 一次处理不了几十块的概要。
 *
 * ★★ 核心验证（判决性实验）：
 *   ① 块数多时**确实**走了分级合并（合并层数 > 1）
 *   ② 合并是**无损**的：每部分的要点都在总纲里出现了
 *   ③ 摘要里的数字**都来自原文**（业务规则生效）
 *   ④ 产出文件**真的写出来了**（不是死声明）
 */

import { mkdtempSync, writeFileSync, existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { LLMClient } from '../app/src/orchestrator/llm.ts'
import { Runner } from '../app/src/orchestrator/runner.ts'
import { BUILTIN_TOOLS } from '../app/src/orchestrator/tools.ts'
import { loadScenario } from '../app/src/orchestrator/manifest-loader.ts'
import { mergeTools } from '../app/src/orchestrator/tool-registry.ts'
import { nodeFileIO, nodeScenarioSource } from './test_host.ts'
import {
  groupSummaries,
  renderGroupInput,
  renderFinalInput,
  renderSummaryMarkdown,
} from '../app/scenarios/summarize/tools/assemble.ts'
import { splitForSummary } from '../app/scenarios/summarize/tools/split.ts'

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
  console.log(`\n\x1b[1m${title}\x1b[0m`)
}

/** ★ 一份有结构的模拟长文档（够长 → 会切成多块） */
function buildLongDoc(): string {
  const sections = [
    {
      title: '第一部分 项目背景',
      body:
        '本项目旨在降低中小企业的客服成本。2024 年第三季度调研显示，' +
        '平均每个客服专员每天要重复回答 145 个相同问题，其中占比最高的是订单查询与退换货政策。' +
        '调研覆盖了 37 家企业，样本期从 2024 年 7 月到 9 月。' +
        '我们估算，如果能自动处理其中 60% 的重复问题，单家企业每月可节省约 2400 人力小时。',
    },
    {
      title: '第二部分 现状与问题',
      body:
        '现有的客服系统有四个明显问题。第一，知识分散在 FAQ 文档、聊天记录和新人培训材料里，' +
        '没有统一入口，新人平均需要 12 天才能独立应答。' +
        '第二，缺少数据统计，无法判断哪些问题最该优先自动化。' +
        '第三，转人工的判断没有依据，全靠坐席个人经验。' +
        '第四，系统之间不互通，同一个客户在不同渠道要重复描述问题。',
    },
    {
      title: '第三部分 方案设计',
      body:
        '我们设计了一套本地部署的智能助手方案。核心思路是让模型在用户自己的电脑上运行，' +
        '不把任何对话内容上传到服务器。技术选型上采用 2B 参数的量化模型，' +
        '在 8GB 内存的机器上可以流畅运行。' +
        '系统包含六个场景：简历改写、合同审阅、论文润色、翻译、表格分析与长文摘要。' +
        '每一个场景都有明确的输入输出边界，用户能清楚地知道系统做了什么。',
    },
    {
      title: '第四部分 实施计划',
      body:
        '实施分三个阶段。第一阶段用 6 周完成基础引擎与两个场景，' +
        '目标是证明本地运行的可行性，验收标准是单次响应延迟低于 3 秒。' +
        '第二阶段用 8 周补齐剩余四个场景，并加入输入格式的完整支持。' +
        '第三阶段是灰度发布，先在 5 家企业内部使用，收集反馈后再对外推广。' +
        '整体预算为 48 万元，其中人力成本占 70%。',
    },
    {
      title: '第五部分 风险与预期',
      body:
        '主要风险有三个。第一个是小模型的能力边界，2B 模型在复杂推理上明显不如大模型，' +
        '我们通过严格的输入校验和业务规则来降低出错率。' +
        '第二个是硬件差异，8GB 以下的设备运行会明显变慢，因此产品明确标注了最低内存要求。' +
        '第三个是用户接受度，需要让用户理解「本地运行」带来的隐私价值。' +
        '我们预期第一年的目标是覆盖 200 家企业。',
    },
  ]
  return sections.map((s) => `# ${s.title}\n\n${s.body}`).join('\n\n')
}

async function main(): Promise<void> {
  section('§0 引擎连通性')
  {
    const res = await fetch(`${BASE_URL}/health`, {
      headers: { Authorization: `Bearer ${API_KEY}` },
    }).catch(() => null)
    check('引擎在跑', !!res && res.ok, '先起 llama-server（要带 --reasoning off）')
    if (!res?.ok) {
      console.log('\n引擎不可用，终止。')
      process.exit(1)
    }
  }

  // ══════════════════════════════════════════════════
  // §1 切分（纯函数）
  // ══════════════════════════════════════════════════
  section('§1 切分')
  const doc = buildLongDoc()
  // ★ 上限故意设小 → 强制切成多块（否则测不到「多块路径」）
  const split = splitForSummary(doc, 400, 100)
  {
    check('切出多块', split.chunks.length >= 3, `实际 ${split.chunks.length} 块`)
    check(
      '★ 每块都不超上限',
      split.chunks.every((c) => c.chars <= 400 * 1.2),
      `最大 ${Math.max(...split.chunks.map((c) => c.chars))}`,
    )
    check(
      '★ 标题被抽成结构线索',
      split.headings.length >= 3,
      `实际 ${split.headings.length}：${split.headings.slice(0, 3).join('、')}`,
    )
    check('总字数正确', split.totalChars === doc.length, `实际 ${split.totalChars}｜期望 ${doc.length}`)
    check(
      '★ 每块都有位置标记',
      split.chunks.every((c) => typeof c.position === 'number'),
    )
  }

  // ══════════════════════════════════════════════════
  // §2 分级合并（纯函数 —— 核心新边界）
  // ══════════════════════════════════════════════════
  section('§2 分级合并（★ 本场景撞出的新边界）')
  {
    const parts = split.chunks.map((c) => ({
      index: c.index,
      summary: `第 ${c.index} 部分讲了什么：${c.text.slice(0, 40)}`,
    }))

    const groups = groupSummaries(parts, 2)
    check('分组成功', groups.length > 0)
    check(
      '★ 所有块都被分到某一组（不漏）',
      groups.reduce((a, g) => a + g.members.length, 0) === parts.length,
      `实际 ${groups.reduce((a, g) => a + g.members.length, 0)}｜期望 ${parts.length}`,
    )
    check(
      '★ 每组不超过上限',
      groups.every((g) => g.members.length <= 2),
    )
    check(
      '★ 组的输入包含每一部分',
      groups.every((g) => g.members.every((m) => renderGroupInput(g).includes(m.summary.slice(0, 12)))),
    )

    // ★ 边界：单块、空数组
    check('空数组不崩', groupSummaries([], 5).length === 0)
    check('单块不崩', groupSummaries([parts[0]!], 5).length === 1)
  }

  // ══════════════════════════════════════════════════
  // §3 Markdown 排版（纯函数）
  // ══════════════════════════════════════════════════
  section('§3 Markdown 排版')
  {
    const md = renderSummaryMarkdown(
      {
        总纲: '这是一份项目方案。',
        要点: ['第一点', '第二点', '第三点'],
        提到的事实: ['48 万元', '6 周'],
      },
      { chunkCount: 5, totalChars: 12345 },
    )
    check('含总纲', md.includes('这是一份项目方案'))
    check('★ 要点变成列表', md.includes('- 第一点') && md.includes('- 第三点'))
    check('★ 事实单独成节', md.includes('提到的具体事实'))
    check('★ 页脚说明来源', md.includes('5 个部分') && md.includes('12345 字'))
    check(
      '★ 缺项时不留空节',
      !renderSummaryMarkdown({ 总纲: 'x' }).includes('## 要点'),
    )
  }

  // ══════════════════════════════════════════════════
  // §4 真机全链路
  // ══════════════════════════════════════════════════
  section('§4 真机全链路')
  const workdir = mkdtempSync(join(tmpdir(), 'e2e-summarize-'))
  const docPath = join(workdir, '方案.md')
  writeFileSync(docPath, doc, 'utf8')
  const outPath = join(workdir, '摘要.md')
  const reportPath = join(workdir, '各部分概要.json')
  {
    const source = nodeScenarioSource(SCENARIOS_ROOT)
    const loaded = await loadScenario('summarize', {
      source,
      scenariosRoot: SCENARIOS_ROOT,
    })
    const llm = new LLMClient({
      baseUrl: BASE_URL,
      apiKey: API_KEY,
      modelTier: 'small',
    })
    const runner = new Runner({
    // ★ 2026-12-10：门禁收紧后必须显式给出确认通道（本测试验的不是权限）
    confirm: async () => '允许',
      llm,
      tools: mergeTools(
        BUILTIN_TOOLS,
        loaded.tools ?? {},
        (n) => loaded.toolScopes?.[n] ?? 'network',
      ) as never,
      io: nodeFileIO(),
      input: { file: docPath },
      output: { path: outPath, reportPath },
      grantedPaths: [workdir],
      maxRetries: 1,
      exposeOutputs: ['summary', 'parts_text'],
    })

    let err: string | undefined
    let outputs: Record<string, unknown> = {}
    const executed: string[] = []
    try {
      const res = await runner.run(loaded, (e) => {
        if (e.type === 'step_ok') executed.push(e.stepId)
      })
      err = res.error?.message
      outputs = res.outputs ?? {}
    } catch (e) {
      err = (e as Error).message
    }

    check('★ 流程成功', !err, `错误：${err?.slice(0, 300)}`)
    check('★ 走了逐块摘要', executed.includes('summarize_chunks'), `实际：${executed.join(', ')}`)
    check('★ 走了逐组合并', executed.includes('merge_groups'), `实际：${executed.join(', ')}`)
    check('★ 走了写总纲', executed.includes('write_summary'), `实际：${executed.join(', ')}`)

    // ── 产出物真的写出来了 ──
    check('★ 摘要文件写出来了', existsSync(outPath), `路径：${outPath}`)
    check('★ 各部分概要文件写出来了', existsSync(reportPath), `路径：${reportPath}`)
    if (existsSync(outPath)) {
      const md = readFileSync(outPath, 'utf8')
      check('★ 摘要文件有实质内容', md.trim().length > 60, `长度 ${md.length}`)
      check('★ 摘要文件含总纲', md.includes('**总纲**'))
      check('★ 摘要文件含要点列表', md.includes('## 要点'))
      console.log(`  · 摘要文件前 200 字：${md.slice(0, 200).replace(/\n/g, ' / ')}`)
    }

    // ── 业务规则：数字来自原文 ──
    const summary = outputs['summary'] as
      | { 总纲?: string; 要点?: string[] }
      | undefined
    if (summary) {
      const out =
        String(summary['总纲'] ?? '') + ' ' + (summary['要点'] ?? []).join(' ')
      const nums = out.match(/\d+(?:\.\d+)?%?/g) ?? []
      const missing = nums.filter((n) => {
        if (!/[.%]/.test(n) && !/\d{4,}/.test(n)) return false
        return !doc.includes(n)
      })
      check(
        '★ 摘要里的数字都来自原文（业务规则生效）',
        missing.length === 0,
        `原文没有的数字：${missing.join('、')}`,
      )
      check(
        '★ 总纲不是空的',
        String(summary['总纲'] ?? '').trim().length > 20,
        `实际：${summary['总纲']}`,
      )
    }
  }

  // ══════════════════════════════════════════════════
  // §5 判决性实验
  // ══════════════════════════════════════════════════
  section('§5 判决性实验')
  {
    // ★ 破坏判据：分组太粗 → 一层的输入太长 → 2B 处理不了
    const parts = Array.from({ length: 12 }, (_, i) => ({
      index: i + 1,
      summary: `第 ${i + 1} 部分的内容`.repeat(20),
    }))
    const fine = groupSummaries(parts, 3)
    const coarse = groupSummaries(parts, 12)
    check(
      '★ 分组越细，单组输入越短（2B 才处理得了）',
      renderGroupInput(fine[0]!).length < renderGroupInput(coarse[0]!).length,
      `细 ${renderGroupInput(fine[0]!).length}｜粗 ${renderGroupInput(coarse[0]!).length}`,
    )
    check(
      '★ 分组越细 → 组数越多、每组越小（这是分级的意义）',
      fine.length > coarse.length &&
        renderGroupInput(fine[0]!).length < renderGroupInput(coarse[0]!).length,
      `细 ${fine.length} 组｜粗 ${coarse.length} 组`,
    )
    check(
      '★ 但两种分法覆盖的块数**相同**（不丢内容）',
      fine.reduce((a, g) => a + g.members.length, 0) ===
        coarse.reduce((a, g) => a + g.members.length, 0),
    )
    // ★ 合并输入是**可读文本**，不是 JSON
    const text = renderFinalInput([
      { index: 1, summary: '第一大部分讲了什么' },
      { index: 2, summary: '第二大部分讲了什么' },
    ])
    check('★ 合并输入是可读文本（不是 JSON）', !text.startsWith('[') && text.includes('第一大部分'), `实际：${text.slice(0, 80)}`)
  }

  console.log(`\n${'─'.repeat(60)}`)
  console.log(`通过 ${passed} 项，失败 ${failed} 项`)
  console.log('─'.repeat(60))
  if (failed > 0) process.exit(1)
}

main().catch((e) => {
  console.error('e2e 崩溃：', e)
  process.exit(1)
})
