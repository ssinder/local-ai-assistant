/**
 * ★★★★★ 票据录入场景的行为测试（第三十五轮新增）★★★★★
 *
 * ★★ 重点验两件**这个场景特有**的事：
 *   ① **金额由程序抽、程序算**（不是模型口算）
 *   ② **识别不出的票不按 0 记**（否则汇总看起来对、实际少了一张）
 */

import {
  parseInvoice,
  summarizeByCategory,
  totalAmount,
  renderInvoiceList,
  mergeCategories,
  renderBookingMarkdown,
  type Invoice,
} from '../app/scenarios/invoice-booking/tools/parse.ts'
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

const TICKET = `增值税普通发票
商户：星巴克咖啡
日期：2024-03-15
金额：128.50
商品：拿铁 x 3`

const TICKET2 = `增值税普通发票
商户：滴滴出行
日期：2024-03-16
价税合计：1,280.00
行程：机场往返`

async function main(): Promise<void> {
  // ══════════════════════════════════════════════════════
  // §1 票据字段抽取（★ 程序做）
  // ══════════════════════════════════════════════════════
  section('§1 票据字段抽取')

  {
    const r = parseInvoice(TICKET, '票1.txt')
    check('★ 商户抽出来', r.vendor === '星巴克咖啡', `实际「${r.vendor}」`)
    check('★ 金额抽出来（精确）', r.amount === 128.5, `实际 ${r.amount}`)
    check('★ 日期抽出来', r.date === '2024-03-15', `实际「${r.date}」`)
    check('★ 原始金额文本保留', r.amountText === '128.50', `实际「${r.amountText}」`)
    check('★ 没报错', r.problems.length === 0, `实际：${r.problems.join('；')}`)
  }

  {
    // ★ 各种金额标签
    const a = parseInvoice('金额：100元', 'a')
    const b = parseInvoice('价税合计：1,280.00', 'b')
    const c = parseInvoice('合计: ¥88.88', 'c')
    check('★ 「金额」标签', a.amount === 100, `实际 ${a.amount}`)
    check('★ 「价税合计」标签 + 千分位', b.amount === 1280, `实际 ${b.amount}`)
    check('★ 「合计」标签 + 货币符号', c.amount === 88.88, `实际 ${c.amount}`)
  }

  {
    // ★ 没有金额标签 → 兜底取最大的数，并**如实报告**
    const r = parseInvoice('总计 456 元整\n编号 12345', 'x.txt')
    check('★ 兜底取最大的数', r.amount === 456, `实际 ${r.amount}`)
    check(
      '★ ★ 兜底时**如实报告**（要用户核对）',
      r.problems.some((p) => p.includes('核对')),
      `实际：${r.problems.join('；')}`,
    )
  }

  {
    // ★★★ 完全没有数字 → 识别不出，且**不按 0 记**
    const r = parseInvoice('这是一张手写便条，没有任何金额', 'y.txt')
    check('★ 识别不出时 amount 为 null（不是 0）', r.amount === null, `实际 ${r.amount}`)
    check(
      '★ ★ 如实报告「没法录入」',
      r.problems.some((p) => p.includes('没法录入')),
      `实际：${r.problems.join('；')}`,
    )
  }

  {
    check('空文本不崩', parseInvoice('', 'z').amount === null)
  }

  // ══════════════════════════════════════════════════════
  // §2 汇总（★ 程序算，精确）
  // ══════════════════════════════════════════════════════
  section('§2 汇总（★ 程序算）')

  const mk = (vendor: string, amount: number, category: string): Invoice => ({
    source: `${vendor}.txt`,
    vendor,
    amount,
    amountText: String(amount),
    date: '2024-03-15',
    category,
    note: '',
  })

  {
    const invoices = [
      mk('星巴克', 128.5, '餐饮'),
      mk('滴滴', 1280, '交通'),
      mk('星巴克', 45.5, '餐饮'),
    ]
    const byCat = summarizeByCategory(invoices)
    check('★ 按科目分组', byCat.length === 2, `实际 ${byCat.length} 组`)
    const food = byCat.find((c) => c.category === '餐饮')
    check('★ 餐饮合计精确（128.5+45.5=174）', food?.total === 174, `实际 ${food?.total}`)
    check('★ 张数正确', food?.count === 2, `实际 ${food?.count}`)
    check('★ 总额精确（1454）', totalAmount(invoices) === 1454, `实际 ${totalAmount(invoices)}`)
    check(
      '★ 按金额降序',
      byCat[0]!.total >= byCat[1]!.total,
    )
  }

  {
    // ★★ 浮点精度：0.1 + 0.2 必须等于 0.3
    const invoices = [mk('a', 0.1, '杂'), mk('b', 0.2, '杂')]
    check(
      '★ 浮点误差被消掉（0.1+0.2 = 0.3）',
      totalAmount(invoices) === 0.3,
      `实际 ${totalAmount(invoices)}`,
    )
  }

  {
    check('空数组不崩', totalAmount([]) === 0 && summarizeByCategory([]).length === 0)
    check(
      '★ 没分类的进「未分类」',
      summarizeByCategory([mk('x', 10, '')])[0]?.category === '未分类',
    )
  }

  // ══════════════════════════════════════════════════════
  // §3 清单渲染与分类合并
  // ══════════════════════════════════════════════════════
  section('§3 清单渲染与分类合并')

  {
    const invoices = [mk('星巴克', 128.5, ''), mk('滴滴', 1280, '')]
    const list = renderInvoiceList(invoices)
    check('★ 清单含每张票', list.includes('星巴克') && list.includes('滴滴'))
    check('★ 清单含金额（分类的重要线索）', list.includes('128.5'))
    check('★ 清单不是 JSON', !list.startsWith('['))

    // ★★ 合并：模型只给分类与摘要，金额保持程序那份
    const merged = mergeCategories(invoices, [
      { 序号: 1, 科目: '餐饮', 摘要: '咖啡' },
      { 序号: 2, 科目: '交通', 摘要: '打车' },
    ])
    check('★ 分类合并上了', merged[0]?.category === '餐饮' && merged[1]?.category === '交通')
    check('★ 摘要合并上了', merged[0]?.note === '咖啡')
    check('★ ★ 金额没被改', merged[0]?.amount === 128.5 && merged[1]?.amount === 1280)
    check(
      '★ 模型给错序号也不影响（按序号对）',
      mergeCategories(invoices, [{ 序号: 99, 科目: '乱', 摘要: '乱' }])[0]?.category === '',
    )
  }

  {
    // ★★ 判决性实验：让模型直接返回整个数组 → 金额可能被改
    const invoices = [mk('星巴克', 128.5, '餐饮')]
    const modelOutput = [{ ...invoices[0], amount: 999 }] // 模型擅自改了金额
    const merged = mergeCategories(invoices, [
      { 序号: 1, 科目: '餐饮', 摘要: '咖啡' },
    ])
    check(
      '反向验证：合并机制让金额**不可能**被模型改',
      modelOutput[0]!.amount === 999 && merged[0]!.amount === 128.5,
      `模型那份 ${modelOutput[0]!.amount}｜合并后 ${merged[0]!.amount}`,
    )
  }

  // ══════════════════════════════════════════════════════
  // §4 表格渲染
  // ══════════════════════════════════════════════════════
  section('§4 汇总表渲染')

  {
    const invoices = [mk('星巴克', 128.5, '餐饮'), mk('滴滴', 1280, '交通')]
    const md = renderBookingMarkdown({
      invoices,
      byCategory: summarizeByCategory(invoices),
      total: totalAmount(invoices),
      count: 2,
      problems: ['某张票没找到金额'],
    })
    check('★ 含明细表', md.includes('| 商户 | 日期 | 金额 | 科目 | 摘要 |'))
    check('★ 含按科目汇总', md.includes('## 按科目汇总'))
    check('★ 总额写进表头', md.includes('1408.5'), `实际：${md.slice(0, 200)}`)
    check('★ 问题如实列出', md.includes('某张票没找到金额'))
    check(
      '★ 没问题时不留空节',
      !renderBookingMarkdown({
        invoices, byCategory: [], total: 1, count: 1, problems: [],
      }).includes('需要你核对'),
    )
  }

  // ══════════════════════════════════════════════════════
  // §5 场景包声明
  // ══════════════════════════════════════════════════════
  section('§5 场景包声明')
  {
    const source = nodeScenarioSource(SCENARIOS_ROOT)
    const loaded = await loadScenario('invoice-booking', {
      source,
      scenariosRoot: SCENARIOS_ROOT,
    })
    check('场景加载成功', loaded.manifest.id === 'invoice-booking')
    check(
      '★ ★ 有 files 输入（多文件）',
      loaded.manifest.inputs?.some((i) => i.type === 'files'),
      `实际：${loaded.manifest.inputs?.map((i) => i.type).join(',')}`,
    )
    check(
      '★ 有业务规则（金额不被改）',
      loaded.steps.some(
        (s) => s.type === 'llm' && (s.businessRules?.length ?? 0) > 0,
      ),
    )
    check(
      '★ 规则是 amounts_unchanged',
      loaded.steps.some((s) =>
        (s.businessRules ?? []).some((r) => r.id === 'amounts_unchanged'),
      ),
    )
    check(
      '★ 有合并步骤（模型的分类并回程序的数据）',
      loaded.steps.some((s) => s.id === 'merge'),
    )
    check(
      '★ 没有 foreach（所以不需要 guard 声明）',
      !loaded.steps.some((s) => s.type === 'foreach'),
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
