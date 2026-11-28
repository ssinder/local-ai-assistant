/**
 * ★★★★★ 表格分析场景 —— 真机端到端验收（第五十轮新增）★★★★★
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【这个场景验什么】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★★ 表格分析是**框架通用性的第二个靶子**：
 *   code-explain 撞的是「代码输入 + 纯文本产出」，
 *   本场景撞的是**另一个新边界**：
 *     ★ **产出形态的「双轨」** ——
 *       程序算的**精确统计** 与 模型写的**自然语言解读** 并存。
 *     ★ **工具自己读文件**（统计需要结构化，
 *       而 read_file 返回的是给模型看的扁平文本）
 *     ★ **业务规则跨字段校验数字**（结论里的数字必须在表里）
 *
 * ★★ 最核心的一条：**数字必须精确**。
 *   2B 模型求和会错 → 所以统计由**程序**算。
 *   → 判决性实验：程序算出的合计 必须 等于 手工算的值。
 *
 * 用法：
 *   cd app && node --experimental-strip-types ../scripts/e2e_table_analyze.ts
 */

import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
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

/**
 * ★ 一份真实感的销售表
 *
 * ★ 刻意包含：
 *   - 一个**带逗号**的字段（测试引号转义）
 *   - 缺失值（测试数据问题报告）
 *   - 重复行（测试重复检测）
 *   - 数字与文本混排（测试数值列判据）
 */
const SAMPLE_CSV = `月份,地区,销售额,订单数,备注
1月,华东,120000,320,"华东大区，含上海"
2月,华东,135000,355,
3月,华南,98000,290,"华南，含广州、深圳"
4月,华北,76000,210,
1月,华东,120000,320,"重复行"
5月,西南,,180,数据待补`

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

  const workdir = mkdtempSync(join(tmpdir(), 'e2e-table-'))
  const csvPath = join(workdir, '销售表.csv')
  writeFileSync(csvPath, SAMPLE_CSV, 'utf8')
  const outPath = join(workdir, '表格分析结果.md')

  // ══════════════════════════════════════════════════
  // §1 场景加载
  // ══════════════════════════════════════════════════
  section('§1 场景加载')
  const source = nodeScenarioSource(SCENARIOS_ROOT)
  const loaded = await loadScenario('table-analyze', {
    source,
    scenariosRoot: SCENARIOS_ROOT,
  })
  {
    check('场景加载成功', loaded.manifest.id === 'table-analyze')
    check(
      '声明了 CSV 输入',
      (loaded.manifest.inputs?.[0]?.accept ?? []).includes('.csv'),
    )
    check(
      // ★★ 本场景**不需要** guard: none ——
      //   内容守恒护栏住在 **foreach** 里（逐项处理时比对长度），
      //   而本场景是**单个 LLM 步骤** → 压根不走那条护栏。
      //   → 声明 `guard: none` 反而是**空承诺**（配在了不存在的地方）——
      //     而加载期现在会**报错**（步骤级未知键校验，第五十轮新增）。
      '★ 没有 foreach → 不需要（也不该有）guard 声明',
      !loaded.steps.some(
        (s) => s.type === 'llm' && (s as { guard?: unknown }).guard !== undefined,
      ),
      'LLM 步骤上的 guard 是空承诺 —— 加载期会报错',
    )
    check(
      '★ 有业务规则（结论里的数字必须在表里）',
      loaded.steps.some(
        (s) => s.type === 'llm' && (s.businessRules?.length ?? 0) > 0,
      ),
    )
  }

  // ══════════════════════════════════════════════════
  // §2 判决性实验：程序算的数字必须精确
  // ══════════════════════════════════════════════════
  section('§2 判决性实验：统计由程序算（不是模型口算）')
  {
    // ★★ 手工算：销售额 120000 + 135000 + 98000 + 76000 + 120000 = 549000
    //    （第 6 行的销售额是空的，不计入）
    //    订单数 320 + 355 + 290 + 210 + 320 + 180 = 1675
    const EXPECTED_SUM = 549000
    const EXPECTED_ORDERS = 1675

    // 走真实场景路径
    const llm = new LLMClient({ baseUrl: BASE_URL, apiKey: API_KEY })
    const runner = new Runner({
      llm,
      tools: mergeTools(
        BUILTIN_TOOLS,
        loaded.tools ?? {},
        (n) => loaded.toolScopes?.[n] ?? 'network',
      ) as never,
      io: nodeFileIO(),
      input: { file: csvPath },
      output: { path: outPath },
      grantedPaths: [workdir],
      maxRetries: 1,
      exposeOutputs: ['stats'],
    })

    const res = await runner.run(loaded, () => {})
    check('场景跑通', res.ok, `错误：${res.error?.message ?? '未知'}`)

    const stats = (res.outputs?.['stats'] ?? {}) as {
      stats?: Array<{ column: string; sum?: number; count?: number; numeric?: boolean }>
      statsText?: string
      tableText?: string
      notices?: string[]
      rowCount?: number
      columnCount?: number
    }

    const sumStat = stats.stats?.find((s) => s.column === '销售额')
    const orderStat = stats.stats?.find((s) => s.column === '订单数')

    check(
      '★ 销售额合计**精确**（程序算的，不是模型口算）',
      sumStat?.sum === EXPECTED_SUM,
      `实际 ${sumStat?.sum}｜期望 ${EXPECTED_SUM}`,
    )
    check(
      '★ 订单数合计**精确**',
      orderStat?.sum === EXPECTED_ORDERS,
      `实际 ${orderStat?.sum}｜期望 ${EXPECTED_ORDERS}`,
    )
    check(
      '★ 缺失值不算进合计（西南那行销售额是空的）',
      sumStat?.count === 5,
      `实际计入 ${sumStat?.count} 个（期望 5）`,
    )
    check(
      '★ 文本列没被当成数值列',
      !stats.stats?.find((s) => s.column === '备注')?.numeric,
    )
    check('行数正确（含重复行）', stats.rowCount === 6, `实际 ${stats.rowCount}`)
    check('列数正确', stats.columnCount === 5, `实际 ${stats.columnCount}`)
    check(
      '★ 数据问题被报告出来（缺值 + 重复行）',
      (stats.notices?.length ?? 0) >= 2,
      `实际：${stats.notices?.join('；') || '（无）'}`,
    )
    check(
      '★ 引号内的逗号没被切开（华东大区，含上海）',
      (stats.tableText ?? '').includes('华东大区，含上海'),
      `实际表格文本：${(stats.tableText ?? '').slice(0, 200)}`,
    )
  }

  // ══════════════════════════════════════════════════
  // §3 产出物与模型解读
  // ══════════════════════════════════════════════════
  section('§3 产出物与模型解读')
  {
    check('产出物文件写出来了', existsSync(outPath), `路径：${outPath}`)
    const text = existsSync(outPath) ? readFileSync(outPath, 'utf8') : ''
    check('产出物有内容', text.trim().length > 50, `长度 ${text.length}`)
    check(
      '★ 产出物里有精确统计（程序算的那部分）',
      text.includes('549000') || text.includes('合计'),
      `实际前 300 字：${text.slice(0, 300)}`,
    )
    check(
      '★ 产出物里有原始表格（方便核对）',
      text.includes('月份') && text.includes('销售额'),
    )
  }

  // ══════════════════════════════════════════════════
  // §4 业务规则：结论里的数字必须在表里
  // ══════════════════════════════════════════════════
  section('§4 业务规则：不编数字')
  {
    const llmStep = loaded.steps.find((s) => s.type === 'llm')
    const rule = llmStep?.businessRules?.[0]
    check('规则已加载', !!rule, `实际规则数：${llmStep?.businessRules?.length ?? 0}`)

    if (rule) {
      const statsObj = {
        stats: [
          { column: '销售额', sum: 549000, min: 76000, max: 135000, avg: 109800 },
        ],
        statsText: '「销售额」：数值列，5 个有效值，最小 76000，最大 135000，合计 549000，平均 109800',
        tableText: '月份，地区，销售额，订单数，备注\n1月，华东，120000，320，华东大区，含上海',
      }
      const ctx = { upstream: { stats: statsObj } }

      // ★ 编造的数字必须被拦
      const fake = {
        结论: '这个季度销售额达到了 999999 元。',
        发现: ['华东地区贡献了 888888 元'],
        注意: [],
      }
      const verdict = rule.check(fake, ctx)
      check(
        '★ 编造的数字被拦下（999999 / 888888）',
        typeof verdict === 'string' && verdict.length > 0,
        `实际返回：${String(verdict)}`,
      )

      // ★ 真实的数字不该被拦
      const real = {
        结论: '五个月里销售额合计 549000 元。',
        发现: ['单月最高是 135000 元，出现在 2 月'],
        注意: ['西南地区的销售额缺失'],
      }
      const okVerdict = rule.check(real, ctx)
      check(
        '★ 引用真实数字不被拦（防过度拦截）',
        okVerdict === null,
        `实际返回：${String(okVerdict)}`,
      )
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
