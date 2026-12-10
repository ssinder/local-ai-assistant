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
// ★ 直接 import 场景工具 —— 验「清理机制的实际行为」，而不是验「声明」
//   （旧写法读 llmStep.businessRules → 规则已移除 → 整段静默跳过）
import { sanitizeAnalysisTool } from '../app/scenarios/table-analyze/tools/analyze.ts'

const PORT = Number(process.env.E2E_PORT ?? 8399)
const BASE_URL = `http://127.0.0.1:${PORT}`
const API_KEY = process.env.E2E_API_KEY ?? 'testkey123'
const SCENARIOS_ROOT = resolve(import.meta.dirname, '../app/scenarios')

let passed = 0
let failed = 0
let skipped = 0

/** ★ 跳过一整段（需要引擎但引擎不在）—— 与 test_unit_replay.ts 同一套机制 */
function skipSection(reason: string): void {
  skipped++
  console.log(`  · [skip] ${reason}`)
}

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
  // ★ 引擎连通性 —— 与 test_unit_replay.ts 同一套降级思路（第三十八轮审计）
  //   → 需要引擎的节降级为 [skip]，纯静态的节照常执行
  const res = await fetch(`${BASE_URL}/health`, {
    headers: { Authorization: `Bearer ${API_KEY}` },
  }).catch(() => null)
  const hasEngine = !!res && res.ok
  section('§0 引擎连通性')
  if (!hasEngine) {
    console.log('  · [skip] 未检测到引擎 → 需要引擎的节将跳过')
    console.log('    起法：cd app/src-tauri/binaries && ./llama-server --model <abs.gguf> \\')
    console.log('          --host 127.0.0.1 --port 8399 --api-key testkey123 --reasoning off')
  } else {
    check('引擎在跑', true)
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
      // ★★★ 第三十八轮：**业务规则从 LLM 步骤移到清理步骤** ★★★
      //
      //   ★★ 为什么改（真机 e2e 连续抓到的真缺陷）：
      //     模型**偶发**（约 20~30%）在结论里编一个数字（如「年收入 15000」）
      //     → 旧设计：硬规则拦下 → 重试 → 模型又编 → 重试耗尽 → **整个分析失败**
      //     → ★★ 而**统计（程序算的）完全正确**（合计、均值、极值都对）
      //     → 用户只想看个分析，却什么都没拿到。
      //
      //   ★★ 新设计：**剔除违规部分、保留正确部分，并如实告知用户剔了什么**
      //     → 与「部分成功 ≠ 失败」的既有立场一致（第二十六轮）
      //     → 所以 LLM 步骤**不该**挂业务规则（挂了会阻断整个流程）
      //
      //   ★ 断言写**意图**（数字不得凭空出现）而非实现细节：
      //     → 「有清理步骤」+「LLM 步骤不挂规则」= 意图的等价物
      //     → 不硬编码工具名（那是实现细节，工具名可改）
      '★ LLM 步骤**不挂**业务规则（挂了会阻断整个分析）',
      !loaded.steps.some((s) => s.type === 'llm' && (s.businessRules?.length ?? 0) > 0),
      'LLM 步骤挂了规则 → 模型偶发编数字就会导致整个分析失败',
    )
    check(
      '★ 有清理步骤负责剔除对不上的数字（部分成功而非全盘失败）',
      loaded.steps.some(
        (s) => s.type === 'script' && (s.output ?? '') === 'clean',
      ),
      '找不到 output=clean 的 script 步骤承担清理职责',
    )
    check(
      '★ 清理结果会流向最终产出（剔除后仍要交给用户）',
      loaded.steps.some(
        (s) => s.type === 'script' && (s.output ?? '') === 'markdown',
      ),
      '找不到 output=markdown 的排版步骤',
    )
  }

  // ══════════════════════════════════════════════════
  // §2 判决性实验：程序算的数字必须精确
  // ══════════════════════════════════════════════════
  section('§2 判决性实验：统计由程序算（不是模型口算）')
  if (!hasEngine) {
    skipSection('§2 判决性实验需要引擎')
  } else {
    // ★★ 手工算：销售额 120000 + 135000 + 98000 + 76000 + 120000 = 549000
    //    （第 6 行的销售额是空的，不计入）
    //    订单数 320 + 355 + 290 + 210 + 320 + 180 = 1675
    const EXPECTED_SUM = 549000
    const EXPECTED_ORDERS = 1675

    // 走真实场景路径
    const llm = new LLMClient({ baseUrl: BASE_URL, apiKey: API_KEY })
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
  if (!hasEngine) {
    skipSection('§3 产出物检查需要引擎')
  } else {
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
  // §4 不编数字：剔除而非阻断（第三十八轮新机制）
  // ══════════════════════════════════════════════════
  section('§4 不编数字：剔除而非阻断（第三十八轮新机制）')
  {
    // ★★★ 为什么不再验「业务规则」 ★★★
    //   业务规则已从 LLM 步骤移到清理步骤（sanitize）。
    //   ★★ 而**旧写法会静默失效**：
    //     `const rule = llmStep?.businessRules?.[0]` → 规则已移除 → `rule` 为 undefined
    //     → `if (rule)` 为假 → **整段断言被跳过，一个都不跑**
    //     → 看起来「§4 有内容」，实际**什么都没验**（静默失效的经典形态）。
    //   → 现在改为**直接验清理工具的实际行为**。

    const statsObj = {
      stats: [
        { column: '销售额', sum: 549000, min: 76000, max: 135000, avg: 109800 },
      ],
      statsText: '「销售额」：数值列，5 个有效值，最小 76000，最大 135000，合计 549000，平均 109800',
      tableText: '月份，地区，销售额，订单数，备注\n1月，华东，120000，320，华东大区，含上海',
    }

    // ★ 编造的数字必须被**剔除**（而不是让整个分析失败）
    const fake = {
      结论: '这个季度销售额达到了 999999 元。',
      发现: ['华东地区贡献了 888888 元'],
      注意: ['西南地区的销售额缺失'],
    }
    const fakeClean = (await sanitizeAnalysisTool({ analysis: fake, stats: statsObj })) as {
      analysis: { 结论: string; 发现: string[]; 注意: string[] }
      removed: string[]
    }
    check(
      '★ 编造的数字被剔除（999999 / 888888）',
      fakeClean.removed.length >= 1 &&
        fakeClean.removed.some((r) => r.includes('999999') || r.includes('888888')),
      `实际剔除：${JSON.stringify(fakeClean.removed)}`,
    )
    check(
      '★ 编造的结论被清空（而不是留着继续用）',
      fakeClean.analysis.结论 === '',
      `实际结论：${JSON.stringify(fakeClean.analysis.结论)}`,
    )
    check(
      '★ 违规的「发现」被剔除，但**合规的部分保留**（部分成功 ≠ 全盘失败）',
      fakeClean.analysis.发现.length === 0 &&
        fakeClean.analysis.注意.length === 1,
      `发现：${JSON.stringify(fakeClean.analysis.发现)}｜注意：${JSON.stringify(fakeClean.analysis.注意)}`,
    )
    check(
      '★ 被剔除的内容**如实告知用户**（不静默丢弃）',
      fakeClean.removed.every((r) => r.length > 0) &&
        fakeClean.removed.some((r) => r.includes('找不到')),
      `实际剔除记录：${JSON.stringify(fakeClean.removed)}`,
    )

    // ★ 真实的数字不该被剔除（防过度拦截）
    const real = {
      结论: '五个月里销售额合计 549000 元。',
      发现: ['单月最高是 135000 元，出现在 2 月'],
      注意: ['西南地区的销售额缺失'],
    }
    const realClean = (await sanitizeAnalysisTool({ analysis: real, stats: statsObj })) as {
      analysis: { 结论: string; 发现: string[]; 注意: string[] }
      removed: string[]
    }
    check(
      '★ 引用真实数字不被剔除（防过度拦截）',
      realClean.removed.length === 0 &&
        realClean.analysis.结论.includes('549000') &&
        realClean.analysis.发现.length === 1,
      `实际剔除：${JSON.stringify(realClean.removed)}｜结论：${JSON.stringify(realClean.analysis.结论)}`,
    )

    // ★★★ 判决性实验：**推断**不该被当成编造（第三十八轮修掉的真缺陷）★★★
    //   模型写「年收入约 15000」—— 15000 是从表格**推断**的（月均 × 12）
    //   → 旧规则只认原文数字 → 判成「编造」→ **整个分析中止**
    //   → ★★ 而「分析」这个场景的**本质就是推断** → 等于禁掉了核心能力
    const inferred = {
      结论: '预计年收入约 15000 元。',
      发现: ['这一带年均收入约 15000 元'],
      注意: [],
    }
    const inferredClean = (await sanitizeAnalysisTool({
      analysis: inferred,
      stats: { ...statsObj, tableText: '月份,收入\n1月,1250\n2月,1250' },
    })) as {
      analysis: { 结论: string; 发现: string[] }
      removed: string[]
    }
    check(
      '★ 带限定词的推断值**不被剔除**（推断 ≠ 编造）',
      inferredClean.removed.length === 0,
      `实际剔除：${JSON.stringify(inferredClean.removed)}`,
    )
  }

  console.log(`\n${'─'.repeat(60)}`)
  console.log(`通过 ${passed} 项，失败 ${failed} 项${skipped > 0 ? `，跳过 ${skipped} 项` : ''}`)
  if (skipped > 0) {
    console.log('  · 跳过项都是**真机断言**；纯静态断言（§1 声明 / §4 清理机制）已全部执行。')
  }
  console.log('─'.repeat(60))
  if (failed > 0) process.exit(1)
}

main().catch((e) => {
  console.error('e2e 崩溃：', e)
  process.exit(1)
})
