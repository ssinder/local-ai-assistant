/**
 * ★★★★★ 票据录入场景 —— 真机端到端验收（第三十五轮新增）★★★★★
 *
 * ★★ 核心验证：
 *   ① **多文件**能一起处理（框架扩展的验证）
 *   ② **金额精确**（程序抽 + 程序算，不是模型口算）
 *   ③ 分类合回程序的数据 → 金额不可能被模型改
 *   ④ 产出文件真的写出来了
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

/** ★ 三张真实感的票据 */
const TICKETS: Array<{ name: string; content: string }> = [
  {
    name: '咖啡.txt',
    content: `增值税普通发票
商户：星巴克咖啡（国贸店）
日期：2024-03-15
金额：128.50
商品：拿铁 x 3`,
  },
  {
    name: '打车.txt',
    content: `电子行程单
商户：滴滴出行
日期：2024-03-16
价税合计：1,280.00
行程：机场往返`,
  },
  {
    name: '文具.txt',
    content: `增值税普通发票
商户：得力办公用品
纳税人识别号：91310000MA1FL1234X
日期：2024-03-18
金额：456.00
商品：打印纸 5 箱`,
  },
]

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

  const workdir = mkdtempSync(join(tmpdir(), 'e2e-invoice-'))
  for (const t of TICKETS) {
    writeFileSync(join(workdir, t.name), t.content, 'utf8')
  }
  const outPath = join(workdir, '票据汇总.md')

  // ══════════════════════════════════════════════════
  // §1 真机全链路
  // ══════════════════════════════════════════════════
  section('§1 真机全链路（★ 多文件）')
  {
    const source = nodeScenarioSource(SCENARIOS_ROOT)
    const loaded = await loadScenario('invoice-booking', {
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
      // ★★★ **多文件**输入（换行分隔 —— 与界面的存储方式一致）
      input: {
        files: TICKETS.map((t) => join(workdir, t.name)).join('\n'),
      },
      output: { path: outPath },
      grantedPaths: [workdir],
      maxRetries: 1,
      exposeOutputs: ['booking'],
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
    check('★ 走了读票', executed.includes('parse'), `实际：${executed.join(', ')}`)
    check('★ 走了分类', executed.includes('categorize'), `实际：${executed.join(', ')}`)
    check('★ 走了合并', executed.includes('merge'), `实际：${executed.join(', ')}`)
    check('★ 走了汇总', executed.includes('summarize'), `实际：${executed.join(', ')}`)

    // ── 产出文件 ──
    check('★ 汇总表写出来了', existsSync(outPath), `路径：${outPath}`)
    if (existsSync(outPath)) {
      const md = readFileSync(outPath, 'utf8')
      check('★ 有实质内容', md.trim().length > 60, `长度 ${md.length}`)
      check('★ 含明细表', md.includes('| 商户 | 日期 | 金额 | 科目 | 摘要 |'))
      check('★ 含按科目汇总', md.includes('## 按科目汇总'))
      // ★★★ 总额精确：128.50 + 1280.00 + 456.00 = 1864.50
      check('★ ★ 总额精确（1864.5）', md.includes('1864.5'), `实际：${md.slice(0, 250)}`)
      check('★ ★ 税号没被当成金额（91310000MA1FL1234X）', !md.includes('91310000'))
      console.log(`  · 汇总前 350 字：${md.slice(0, 350).replace(/\n/g, ' / ')}`)
    }

    // ── 产出结构 ──
    const booking = outputs['booking'] as
      | {
          invoices?: Array<{ amount?: number; vendor?: string; category?: string }>
          total?: number
          count?: number
          byCategory?: Array<{ category: string; total: number }>
        }
      | undefined
    if (booking) {
      check('★ ★ 三张票都读到了', booking.count === 3, `实际 ${booking.count} 张`)
      check('★ ★ 总额精确（程序算）', booking.total === 1864.5, `实际 ${booking.total}`)
      const amounts = (booking.invoices ?? []).map((i) => i.amount).sort((a, b) => (a ?? 0) - (b ?? 0))
      check(
        '★ ★ 每张金额精确',
        JSON.stringify(amounts) === JSON.stringify([128.5, 456, 1280]),
        `实际 ${JSON.stringify(amounts)}`,
      )
      check(
        '★ 商户抽出来了',
        (booking.invoices ?? []).every((i) => (i.vendor ?? '').length > 0),
        `实际：${JSON.stringify((booking.invoices ?? []).map((i) => i.vendor))}`,
      )
      check(
        '★ 模型给了科目',
        (booking.invoices ?? []).some((i) => (i.category ?? '').length > 0),
        `实际：${JSON.stringify((booking.invoices ?? []).map((i) => i.category))}`,
      )
      check(
        '★ 按科目分了两组以上',
        (booking.byCategory?.length ?? 0) >= 2,
        `实际：${JSON.stringify(booking.byCategory)}`,
      )
    }
  }

  // ══════════════════════════════════════════════════
  // §2 判决性实验
  // ══════════════════════════════════════════════════
  section('§2 判决性实验')
  {
    const source = nodeScenarioSource(SCENARIOS_ROOT)
    const loaded = await loadScenario('invoice-booking', {
      source,
      scenariosRoot: SCENARIOS_ROOT,
    })
    const rule = loaded.steps
      .find((s) => s.type === 'llm')
      ?.businessRules?.find((r) => r.id === 'amounts_unchanged')
    check('规则已加载', !!rule)
    if (rule) {
      const ctx = {
        upstream: {
          parsed: { invoices: [{ source: 'a.txt', amount: 128.5 }] },
        },
      }
      const changed = rule.check(
        { 分类: [{ 序号: 1, 科目: '餐饮', 摘要: 'x', 金额: 999 }] },
        ctx,
      )
      check(
        '★ 金额被改动时拦下',
        typeof changed === 'string' && changed.length > 0,
        `实际返回：${String(changed)}`,
      )
      const same = rule.check(
        { 分类: [{ 序号: 1, 科目: '餐饮', 摘要: 'x', 金额: 128.5 }] },
        ctx,
      )
      check('★ 金额原样时放行（防过度拦截）', same === null, `实际返回：${String(same)}`)
    }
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
