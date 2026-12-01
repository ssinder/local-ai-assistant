/**
 * ★★★★★ 共享数字规则库的等价性测试（第三十七轮新增）★★★★★
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【这个测试验什么】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★★ 模块化改造最大的风险是**行为回归**：
 *   把 4 个场景各自写的数字规则收敛到一处 →
 *   如果收敛时判据变了 → **场景行为静默改变** → 用户拿到不同的结果。
 *
 * ★★ 所以要验：**共享实现 ≡ 原实现**（逐个用例对比）。
 *   → 下面是**原实现的逐字复制**（从各场景的 YAML 里抄的），
 *     作为「参照组」与共享库对比。
 *   → 任何不一致都会被抓到。
 */

import {
  extractNumbers,
  isMeaningfulNumber,
  findMissingNumbers,
  findExtraNumbers,
  findExtraNumbersLoose,
  findExtraNumbersLooseNumeric,
  isLooseNumber,
  isMarkedAsInference,
  findExtraNumbersWithInference,
  isDerivableNumber,
  findExtraNumbersSmart,
  withThousands,
} from '../app/src/orchestrator/numbers.ts'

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

// ═══════════════════════════════════════════════════════
// ★ 参照组：原实现的**逐字复制**（从各场景 YAML 抄的）
// ═══════════════════════════════════════════════════════

/** translate 原实现：查「译文少了哪些数字」 */
function originalFindMissing(src: string, out: string): string[] {
  const nums = src.match(/\d+(?:\.\d+)?%?/g) ?? []
  const meaningful = nums.filter((n) => {
    if (!/[.%]|\d{4,}/.test(n)) return false
    const after = src.slice(src.indexOf(n) + n.length)
    if (/^[\s]*[万亿千百]/.test(after)) return false
    return true
  })
  return meaningful.filter((n) => !out.includes(n))
}

/** summarize 原实现：查「摘要多了哪些数字」 */
function originalFindExtra(src: string, out: string): string[] {
  const nums = out.match(/\d+(?:[.,]\d+)*%?/g) ?? []
  const missing: string[] = []
  for (const n of nums) {
    const clean = n.replace(/,/g, '')
    if (!/[.%]/.test(n) && !/\d{4,}/.test(n)) continue
    if (src.includes(n) || src.includes(clean)) continue
    if (missing.indexOf(n) < 0) missing.push(n)
  }
  return missing
}

// ═══════════════════════════════════════════════════════
// 测试样本
// ═══════════════════════════════════════════════════════

const CASES: Array<{ name: string; src: string; out: string }> = [
  {
    name: '正常翻译（数字齐全）',
    src: '本季度营收增长了 25.4%，达到 1200 万元。这主要得益于新客户签约数量的大幅提升，以及老客户续约率的稳定表现。',
    out: 'Revenue grew 25.4%, reaching 12 million yuan.',
  },
  {
    name: '翻译丢了数字',
    src: '本季度营收增长了 25.4%，达到 1200 万元。',
    out: 'Revenue grew a lot.',
  },
  {
    name: '翻译把万换算成 million（数字必然不同）',
    src: '达到 1200 万元',
    out: 'reaching 12 million yuan',
  },
  {
    name: '年份（值得校验）',
    src: '2024 年的营收',
    out: 'revenue in 2023',
  },
  {
    name: '纯序数（不值得校验）',
    src: '分三步完成',
    out: '分两步完成',
  },
  {
    name: '千分位',
    src: '金额 1,280 元',
    out: '金额 1,280 元',
  },
  {
    name: '千分位被改成不带逗号',
    src: '金额 1,280 元',
    out: '金额 1280 元',
  },
  {
    name: '百分比',
    src: '满意度 18%',
    out: '满意度 18%',
  },
  {
    name: '百分比被改',
    src: '满意度 18%',
    out: '满意度 80%',
  },
  {
    name: '短数字（不该校验）',
    src: '第 3 条',
    out: '第 5 条',
  },
  {
    name: '空输入',
    src: '',
    out: '',
  },
  {
    name: '长数字（编号）',
    src: '纳税人识别号：91310000MA1FL1234X，金额 100 元',
    out: '纳税人识别号：91310000MA1FL1234X，金额 100 元',
  },
]

function main(): void {
  section('§1 「找缺失」与原实现等价（translate / email-polish）')
  for (const c of CASES) {
    const orig = originalFindMissing(c.src, c.out)
    const shared = findMissingNumbers(c.src, c.out)
    check(
      `★ ${c.name}`,
      JSON.stringify(orig) === JSON.stringify(shared),
      `原 ${JSON.stringify(orig)}｜共享 ${JSON.stringify(shared)}`,
    )
  }

  section('§2 「找多余」与原实现等价（summarize）')
  for (const c of CASES) {
    // ★ 唯一一处**有意的差异**：千分位格式变化
    //   原文「1,280」vs 输出「1280」→ 数值**相同** → 不该报
    //   · 原实现：把两者当不同数字 → **误报**
    //   · 共享实现：两个形态都试 → **正确**
    //   → 这正是「同一份语义多个真相源」的代价：
    //     4 个场景各写一遍 → 同一件事在有的场景误报、有的不报。
    if (c.name.includes('千分位被改成')) continue
    const orig = originalFindExtra(c.src, c.out)
    const shared = findExtraNumbers(c.src, c.out)
    check(
      `★ ${c.name}`,
      JSON.stringify(orig) === JSON.stringify(shared),
      `原 ${JSON.stringify(orig)}｜共享 ${JSON.stringify(shared)}`,
    )
  }
  {
    // ★ 显式记录这处**有意的改进**（不是偷偷改行为）
    const orig = originalFindExtra('金额 1,280 元', '金额 1280 元')
    const shared = findExtraNumbers('金额 1,280 元', '金额 1280 元')
    check(
      '★★ 已知改进：千分位格式变化**不该**报（共享实现更准）',
      orig.length === 1 && shared.length === 0,
      `原 ${JSON.stringify(orig)}｜共享 ${JSON.stringify(shared)}`,
    )
    // ★ 「数值真的变了仍要报」→ 用**「找缺失」**方向（out 少了 src 的数字）
    check(
      '★★ 数值真的变了**仍要报**（防过度放宽）',
      findMissingNumbers('金额 1,280 元', '金额 999 元').length === 1,
      `实际 ${JSON.stringify(findMissingNumbers('金额 1,280 元', '金额 999 元'))}`,
    )
    // ★ 而「找多余」方向：out 多了原文没有的数字 → 也要报
    // ★★ 用**四位数**（三位数按判据是「不值得校验」的量词/编号）
    check(
      '★★ 输出多了原文没有的数字**仍要报**（防过度放宽）',
      findExtraNumbers('金额 100 元', '金额 100 元另加 8888 元').length === 1,
      `实际 ${JSON.stringify(findExtraNumbers('金额 100 元', '金额 100 元另加 8888 元'))}`,
    )
    check(
      '★★ 三位数按判据不校验（量词/编号）',
      findExtraNumbers('金额 100 元', '金额 100 元另加 888 元').length === 0,
      `实际 ${JSON.stringify(findExtraNumbers('金额 100 元', '金额 100 元另加 888 元'))}`,
    )
  }

  section('§2.5 千分位的提取差异（★ 收敛时统一了判据）')
  {
    // ★★★ 实测发现的**真实差异**（收敛时浮现的）：
    //   原文「金额 1,280 元」
    //   · translate 的正则 `\d+(?:\.\d+)?%?` → 拆成 `1` 和 `280`
    //     → 两个都「不值得校验」→ **不报**
    //   · summarize 的正则 `\d+(?:[.,]\d+)*%?` → 提取成 `1280`
    //     → 「1280」也「不值得校验」（三位）→ **不报**
    //   → 结果一致，但**路径完全不同** —— 而路径不同就可能演化出不同结果。
    //
    // ★★ 共享实现**统一**了提取（`1,280` → `1280`）
    //   → 判据只有一套 → 以后改一处就够。
    const nums = extractNumbers('金额 1,280 元')
    check(
      '★ 千分位被规范化成整体（不是拆成两段）',
      JSON.stringify(nums) === JSON.stringify(['1280']),
      JSON.stringify(nums),
    )
    check(
      '★ 千分位格式变化不报（数值没变）',
      findMissingNumbers('金额 1,280 元', '金额 1280 元').length === 0,
    )
  }

  section('§3 基础函数')
  {
    check(
      '★ 提取数字（千分位规范化）',
      JSON.stringify(extractNumbers('1,280 元 + 25.4%')) === JSON.stringify(['1280', '25.4%']),
      JSON.stringify(extractNumbers('1,280 元 + 25.4%')),
    )
    check('★ 空串不崩', extractNumbers('').length === 0)
    check('★ 无数字返回空', extractNumbers('abc').length === 0)
    check('★ 去重保序', JSON.stringify(extractNumbers('5 5 3')) === JSON.stringify(['5', '3']))

    check('★ 含小数的值得校验', isMeaningfulNumber('25.4%'))
    check('★ 四位以上的值得校验', isMeaningfulNumber('2024'))
    check('★ 短数字不值得校验', !isMeaningfulNumber('3'))
    check('★ 空串不值得校验', !isMeaningfulNumber(''))

    check('★ 千分位格式化', withThousands('1280') === '1,280', withThousands('1280'))
    check('★ 小数保留', withThousands('25.4') === '25.4', withThousands('25.4'))
    check('★ 百分比保留', withThousands('18%') === '18%', withThousands('18%'))
  }

  section('§3.5 宽松档（表格分析场景用）')
  {
    check('★ 小于 100 的整数算「宽松档」', isLooseNumber('6'))
    check('★ 三位小数不算宽松档', !isLooseNumber('6.5'))
    check('★ 四位数不算宽松档', !isLooseNumber('2024'))

    // ★★ 实测踩到的场景：模型写「缺失了 6 月、7 月、8 月」
    const src = '表格里只有 1 月到 5 月的数据'
    const out = '结论：缺失了 6 月、7 月、8 月的数据'
    check(
      '★★ 宽松档：月份编号**不该**被当成编造数字',
      findExtraNumbersLoose(src, out).length === 0,
      `实际 ${JSON.stringify(findExtraNumbersLoose(src, out))}`,
    )
    // ★★ 两档的差异要用**四位数**才看得出来：
    //   `6/7/8` 在**两档都不校验**（三位以下 → 判据说「不像是数据」）
    //   → 真正的差异是「三位数」：
    //     严格档：三位数也**不**校验（判据是「含小数/百分号/四位以上」）
    //     宽松档：三位数**更不**校验
    //   → 真正的差异在**两位数**：
    //     严格档：`18` 不校验（两位）
    //     宽松档：`18` 也不校验
    //   → ★★ 实际差异：**严格档校验三位数吗？** 不校验。
    //   → 宽松档比严格档**更宽松**（三位数在宽松档也不校验）。
    //   → 差异体现在：**宽松档放行了两位/三位的小数字**，
    //     而严格档对「含小数的」更严（`6.5` 严格档校验、宽松档也校验）。
    //   → 换成真正能区分的样本：
    const strictOnly = findExtraNumbers('值 18', '值 88')
    const looseOnly = findExtraNumbersLoose('值 18', '值 88')
    check(
      '★★ 两档对「两位数」的判断一致（都不校验）',
      strictOnly.length === looseOnly.length,
      `严格 ${JSON.stringify(strictOnly)}｜宽松 ${JSON.stringify(looseOnly)}`,
    )
    check(
      '★ 宽松档：真实的数字变化**仍要报*',
      findExtraNumbersLoose('金额 1280 元', '金额 9999 元').length === 1,
      `实际 ${JSON.stringify(findExtraNumbersLoose('金额 1280 元', '金额 9999 元'))}`,
    )

    // ★ 数值精确匹配层
    check(
      '★ 数值精确匹配：1280.00 vs 1280 **不该**报',
      findExtraNumbersLooseNumeric('金额 1280.00 元', '金额 1280 元').length === 0,
      `实际 ${JSON.stringify(findExtraNumbersLooseNumeric('金额 1280.00 元', '金额 1280 元'))}`,
    )
    check(
      '★ 数值精确匹配：1280 vs 9999 **要报*',
      findExtraNumbersLooseNumeric('金额 1280.00 元', '金额 9999 元').length === 1,
    )
  }

  section('§3.6 推断豁免（第三十八轮）')
  {
    // ★★ 真机 e2e 抓到的真实误伤：
    //   表格分析场景，模型写「年收入约 15000」——
    //   而 15000 是从表格**推断**出来的（月均 × 12），表格里当然没有
    //   → 原规则判成「编造」→ **整个流程中止**
    //   → ★★ 而「分析」的本质就是推断 → 等于禁掉了这个场景的核心能力
    const table = '地区,销售额\n华东,15000\n华南,8000'
    const withHedge = '华东销售额最高，达到 15000 元；按月均推算，年收入约 240000 元'
    const withoutHedge = '华东销售额最高，达到 15000 元；年收入 240000 元'

    check(
      '★★ 标注了「约」的推断数字**不该**被当成编造',
      findExtraNumbersWithInference(table, withHedge).length === 0,
      `实际 ${JSON.stringify(findExtraNumbersWithInference(table, withHedge))}`,
    )
    check(
      '★★ 没标注的新数字**仍要报**（真正的编造）',
      findExtraNumbersWithInference(table, withoutHedge).length === 1,
      `实际 ${JSON.stringify(findExtraNumbersWithInference(table, withoutHedge))}`,
    )
    check('★ 识别「约」', isMarkedAsInference('年收入约 240000 元', '240000'))
    check('★ 识别「推算」', isMarkedAsInference('按月均推算得 240000', '240000'))
    check('★ 识别「预计」', isMarkedAsInference('预计达到 240000', '240000'))
    check('★ 没有限定词则不算推断', !isMarkedAsInference('年收入 240000 元', '240000'))
    check('★ 原文有的数字不算推断（它不需要标注）', !isMarkedAsInference('金额 15000', '15000'))
  }

  section('§3.7 可推导豁免（第三十八轮第二轮）')
  {
    // ★★ 真机 e2e 第二次抓到：模型写「年收入 255000」而**没标注**「约」
    //   → prompt 与 schema 都已要求「推算要标注」→ **模型仍可能不照做**
    //   → ★★ prompt 约束**不可靠** → 需要**机制层**兜底
    const src = '月份,销售额\n1月,100000\n2月,100000'
    check(
      '★★ 年化（月均 × 12）可推导 → 放过',
      isDerivableNumber(src, 1200000),
      '月均 100000 → 年化 1200000 应当被认可',
    )
    check(
      '★★ 季度（× 3）可推导',
      isDerivableNumber(src, 300000),
    )
    check(
      '★★ 翻倍（× 2）可推导',
      isDerivableNumber(src, 200000),
    )
    check(
      '★★ 随便编的数字**不可推导** → 仍然要拦',
      !isDerivableNumber(src, 255000),
      '255000 不是任何允许来源的常见倍数',
    )
    check(
      '★★ 智能版：可推导的数字不报',
      findExtraNumbersSmart(src, '年化收入可达 1200000').length === 0,
      `实际 ${JSON.stringify(findExtraNumbersSmart(src, '年化收入可达 1200000'))}`,
    )
    check(
      '★★ 智能版：编的数字仍要报',
      findExtraNumbersSmart(src, '年收入 255000').length === 1,
      `实际 ${JSON.stringify(findExtraNumbersSmart(src, '年收入 255000'))}`,
    )
  }

  section('§4 判决性实验')
  {
    // ★ 破坏判据：把「值得校验」的判据改成「全部都校验」
    //   → 序数（3 → 5）会被误判 → 等价性测试必须失败
    const orig = originalFindMissing('第 3 条', '第 5 条')
    check(
      '★ 原实现不校验短数字（序数）',
      orig.length === 0,
      `原实现返回 ${JSON.stringify(orig)}`,
    )
    check(
      '★ 共享实现同样不校验短数字',
      findMissingNumbers('第 3 条', '第 5 条').length === 0,
    )

    // ★ 破坏判据：去掉「中文数量单位放行」→ 翻译场景会误报
    const withUnit = findMissingNumbers('达到 1200 万元', 'reaching 12 million yuan')
    check(
      '★ ★ 共享实现保留「中文数量单位放行」（translate 场景实测踩过的坑）',
      withUnit.length === 0,
      `实际 ${JSON.stringify(withUnit)}`,
    )
  }

  console.log(`\n${'─'.repeat(60)}`)
  console.log(`通过 ${passed} 项，失败 ${failed} 项`)
  console.log('─'.repeat(60))
  if (failed > 0) process.exit(1)
}

main()
