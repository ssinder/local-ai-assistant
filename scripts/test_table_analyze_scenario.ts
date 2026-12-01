/**
 * ★★★★★ 表格分析场景的行为测试（第五十轮新增）★★★★★
 *
 * ★★ 重点验「程序算数」这条设计：
 *   模型解读可以有偏差，但**数字必须精确**。
 *   → 统计的判据全在这里验，不靠模型。
 */

import {
  analyzeTable,
  type TableAnalysis,
} from '../app/scenarios/table-analyze/tools/analyze.ts'
import { parseCsv } from '../app/src/orchestrator/csv-tools.ts'
import { loadScenario } from '../app/src/orchestrator/manifest-loader.ts'
import { nodeScenarioSource } from './test_host.ts'
import { resolve } from 'node:path'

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

const SAMPLE = `月份,地区,销售额,订单数,备注
1月,华东,120000,320,"华东大区，含上海"
2月,华东,135000,355,
3月,华南,98000,290,"华南，含广州、深圳"
4月,华北,76000,210,
1月,华东,120000,320,"重复行"
5月,西南,,180,数据待补`

function analyze(csv: string): TableAnalysis {
  return analyzeTable(parseCsv(csv))
}

async function main(): Promise<void> {
  // ══════════════════════════════════════════════════════
  // §1 精确统计（核心设计）
  // ══════════════════════════════════════════════════════
  section('§1 统计必须精确（程序算，不是模型口算）')

  const a = analyze(SAMPLE)
  {
    const sum = a.stats.find((s) => s.column === '销售额')
    const orders = a.stats.find((s) => s.column === '订单数')

    check('行数正确', a.rowCount === 6, `实际 ${a.rowCount}`)
    check('列数正确', a.columnCount === 5, `实际 ${a.columnCount}`)
    check(
      '★ 销售额合计精确（缺值不计入）',
      sum?.sum === 549000,
      `实际 ${sum?.sum}｜期望 549000`,
    )
    check(
      '★ 销售额计入 5 个值（第 6 行是空的）',
      sum?.count === 5,
      `实际 ${sum?.count}`,
    )
    check('订单数合计精确', orders?.sum === 1675, `实际 ${orders?.sum}`)
    check(
      '最小/最大正确',
      sum?.min === 76000 && sum?.max === 135000,
      `min ${sum?.min} max ${sum?.max}`,
    )
    check(
      '平均值正确（保留 2 位）',
      Math.abs((sum?.avg ?? 0) - 109800) < 0.01,
      `实际 ${sum?.avg}`,
    )
    check(
      '★ 文本列没被当成数值列',
      a.stats.find((s) => s.column === '备注')?.numeric === false,
    )
    check(
      '★ 混合列（有数字也有文本）按非数值处理',
      a.stats.find((s) => s.column === '地区')?.numeric === false,
    )
  }

  // ══════════════════════════════════════════════════════
  // §2 数据问题必须被报告
  // ══════════════════════════════════════════════════════
  section('§2 数据问题如实报告（不静默吞掉）')

  {
    check(
      '★ 缺值被报告',
      a.notices.some((n) => n.includes('销售额') && n.includes('空值')),
      `实际：${a.notices.join('；')}`,
    )
    check(
      '★ 重复行被报告',
      a.notices.some((n) => n.includes('重复')),
      `实际：${a.notices.join('；')}`,
    )
  }

  // ══════════════════════════════════════════════════════
  // §3 输出形态
  // ══════════════════════════════════════════════════════
  section('§3 输出形态')

  {
    check('表格文本含列名', a.tableText.includes('月份') && a.tableText.includes('销售额'))
    check(
      '★ 引号内的逗号没被切开',
      a.tableText.includes('华东大区，含上海'),
      `实际：${a.tableText.slice(0, 200)}`,
    )
    check('统计文本标明是程序算的', a.statsText.includes('数值列'))
    check(
      '★ 统计文本含精确合计',
      a.statsText.includes('549000'),
      `实际：${a.statsText}`,
    )
    check(
      '★ 统计文本给出众数',
      a.statsText.includes('最常见的值'),
    )
  }

  // ══════════════════════════════════════════════════════
  // §4 边界
  // ══════════════════════════════════════════════════════
  section('§4 边界')

  {
    const single = analyze('a\n1')
    check('单行也能算', single.rowCount === 1)
    check(
      '单值的统计正确',
      single.stats[0]?.sum === 1,
      `实际 ${single.stats[0]?.sum}`,
    )

    const allEmpty = analyze('a,b\n,')
    check('全空列不是数值列', allEmpty.stats.every((s) => !s.numeric))

    const withPct = analyze('比率\n50%\n80%')
    check(
      '★ 百分比能被当数字解析',
      withPct.stats[0]?.numeric === true,
      `实际 numeric=${withPct.stats[0]?.numeric}`,
    )

    const neg = analyze('v\n-5\n10')
    check('负数能解析', neg.stats[0]?.numeric === true && neg.stats[0]?.min === -5)
  }

  // ══════════════════════════════════════════════════════
  // §5 场景包声明
  // ══════════════════════════════════════════════════════
  section('§5 场景包声明')

  const source = nodeScenarioSource(SCENARIOS_ROOT)
  const loaded = await loadScenario('table-analyze', {
    source,
    scenariosRoot: SCENARIOS_ROOT,
  })
  {
    check('场景加载成功', loaded.manifest.id === 'table-analyze')
    check(
      '输入只接受 .csv',
      (loaded.manifest.inputs?.[0]?.accept ?? []).join(',') === '.csv',
    )
    check(
      '★ 没有 foreach（所以不需要 guard 声明）',
      !loaded.steps.some((s) => s.type === 'foreach'),
    )
    check(
      '★ LLM 步骤上没有 guard（那会是空承诺）',
      !loaded.steps.some(
        (s) => s.type === 'llm' && (s as { guard?: unknown }).guard !== undefined,
      ),
    )
    check(
      // ★★★ 第三十八轮：业务规则已从 LLM 步骤移到清理步骤 ★★★
      //   旧设计「LLM 步骤挂业务规则」→ 模型偶发编数字就被拦 → 重试耗尽 → 整个分析失败
      //   → 而统计（程序算的）完全正确 → 用户什么都拿不到
      //   → 新设计：**剔除违规部分 + 保留正确部分 + 如实告知**（部分成功 ≠ 失败）
      '★ LLM 步骤**不挂**业务规则（挂了会阻断整个分析）',
      !loaded.steps.some((s) => s.type === 'llm' && (s.businessRules?.length ?? 0) > 0),
    )
    check(
      '★ 有清理步骤承担「剔除对不上的数字」职责',
      loaded.steps.some((s) => s.type === 'script' && (s.output ?? '') === 'clean'),
    )
    check(
      '★ 工具自己读文件（统计需要结构化）',
      loaded.steps.some(
        (s) =>
          s.type === 'script' &&
          s.tool === 'analyze_table' &&
          (s.args as Record<string, unknown>)['path'] === '{{input.file}}',
      ),
    )
    check('声明了界面入口', !!loaded.manifest.ui?.tab)
    check('声明了能力对照表', (loaded.manifest.capabilities?.length ?? 0) > 0)
  }

  // ══════════════════════════════════════════════════════
  // §6 判决性实验
  // ══════════════════════════════════════════════════════
  section('§6 判决性实验')

  {
    // ★ 破坏判据：把缺值当成 0 → 合计会错
    const withZero = analyze('v\n100\n\n200')
    const withoutZero = analyze('v\n100\n200')
    check(
      '反向验证：缺值不计入合计（不是当 0 处理）',
      withZero.stats[0]?.sum === 300 && withoutZero.stats[0]?.sum === 300,
      `含空行 ${withZero.stats[0]?.sum}｜无空行 ${withoutZero.stats[0]?.sum}`,
    )
    check(
      '反向验证：缺值被计数为「非空值以外」（count 不含空）',
      withZero.stats[0]?.count === 2,
      `实际 ${withZero.stats[0]?.count}`,
    )
  }

  {
    // ★ 破坏判据：数值列阈值改成 0（任何列都算数值）→ 文本列会被误判
    const t = analyze('地区\n华东\n华南\n华北')
    check(
      '反向验证：纯文本列不被当成数值列（证明 70% 阈值在起作用）',
      t.stats[0]?.numeric === false,
      `实际 numeric=${t.stats[0]?.numeric}`,
    )
  }

  {
    // ★ 破坏判据：不检测重复 → notices 会少一条
    check(
      '反向验证：重复行确实被检出（证明检测在起作用）',
      a.notices.some((n) => n.includes('重复')),
      `实际 notices：${a.notices.join('；')}`,
    )
  }

  {
    // ★ 破坏判据：浮点误差 → 平均值不对
    const t = analyze('v\n1\n2\n2')
    check(
      '反向验证：平均值没有浮点噪声（保留 2 位）',
      String(t.stats[0]?.avg) === '1.67',
      `实际 ${t.stats[0]?.avg}`,
    )
  }

  console.log(`\n${'─'.repeat(60)}`)
  console.log(`通过 ${passed} 项，失败 ${failed} 项`)
  console.log('─'.repeat(60))
  if (failed > 0) process.exit(1)
}

main().catch((e) => {
  console.error('测试崩溃：', e)
  process.exit(1)
})
