/**
 * ★★★★★ CSV 解析器测试（第五十轮新增）★★★★★
 *
 * ★★ 重点验三件事（都是真实世界的坑）：
 *   ① **引号转义** —— `"北京,朝阳"` 是一个字段，不是两个
 *   ② **编码探测** —— Excel 中文 Windows 导出的 GBK 不能读成乱码
 *   ③ **结构不错位** —— 每列的值不能串
 */

import {
  parseCsv,
  detectDelimiter,
  decodeCsvBytes,
  flattenTable,
  toMarkdown,
  numericStats,
} from '../app/src/orchestrator/csv-tools.ts'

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

function main(): void {
  // ══════════════════════════════════════════════════════
  // §1 引号转义（最常见的真实坑）
  // ══════════════════════════════════════════════════════
  section('§1 引号转义')

  {
    const t = parseCsv('姓名,城市,备注\n张三,"北京,朝阳",很好')
    check('列名正确', t.columns.join(',') === '姓名,城市,备注', t.columns.join(','))
    check('行数正确', t.rows.length === 1, `实际 ${t.rows.length}`)
    check(
      '带逗号的字段**没被切开**（关键）',
      t.rows[0]?.cells['城市'] === '北京,朝阳',
      `实际「${t.rows[0]?.cells['城市']}」`,
    )
    check('第三列没串位', t.rows[0]?.cells['备注'] === '很好', `实际「${t.rows[0]?.cells['备注']}」`)
  }

  {
    // ★ 双引号转义："" → 字面的一个双引号
    const t = parseCsv('a\n"他说""你好"""')
    check(
      '双引号转义正确（"" → 一个引号）',
      t.rows[0]?.values[0] === '他说"你好"',
      `实际「${t.rows[0]?.values[0]}」`,
    )
  }

  {
    // ★ 引号内的换行 → 一个字段
    const t = parseCsv('a,b\n"第一行\n第二行",x')
    check('引号内换行仍是一个字段', t.rows.length === 1, `实际 ${t.rows.length} 行`)
    check(
      '字段内容保留换行',
      (t.rows[0]?.values[0] ?? '').includes('第二行'),
      `实际「${t.rows[0]?.values[0]}」`,
    )
  }

  {
    // ★★ 真实 Excel 导出（Windows 换行 + BOM）
    const t = parseCsv('﻿姓名,年龄\r\n张三,30\r\n李四,25')
    check('BOM 被跳过（列名不是「﻿姓名」）', t.columns[0] === '姓名', `实际「${t.columns[0]}」`)
    check('Windows 换行正确切分', t.rows.length === 2, `实际 ${t.rows.length} 行`)
    check('数值字段正确', t.rows[1]?.cells['年龄'] === '25', `实际「${t.rows[1]?.cells['年龄']}」`)
  }

  // ══════════════════════════════════════════════════════
  // §2 分隔符探测
  // ══════════════════════════════════════════════════════
  section('§2 分隔符探测')

  {
    check('逗号', detectDelimiter('a,b,c') === ',')
    check('制表符（Excel 另存的 TSV）', detectDelimiter('a\tb\tc') === '\t')
    check('分号（欧洲 Excel）', detectDelimiter('a;b;c') === ';')
    check(
      '引号内的分隔符不算',
      detectDelimiter('"a,b",c') === ',',
      `实际「${detectDelimiter('"a,b",c')}」`,
    )
  }

  // ══════════════════════════════════════════════════════
  // §3 编码探测（Excel 中文 Windows 的 GBK）
  // ══════════════════════════════════════════════════════
  section('§3 编码探测')

  {
    const utf8 = new TextEncoder().encode('姓名,年龄\n张三,30')
    const r = decodeCsvBytes(utf8)
    check('UTF-8 被正确识别', r.encoding === 'utf-8', `实际 ${r.encoding}`)
    check('UTF-8 内容正确', r.text.includes('张三'))
  }

  {
    // ★ GBK 编码的中文（「姓名」在 GBK 里是 0xD0 0xD5 0xC3 0xFB 0xC8 0xDB）
    const gbk = new Uint8Array([
      0xd0, 0xd5, 0xc3, 0xfb, 0x2c, 0xc4, 0xea, 0xc8, 0xdb, 0x0a, 0xd5, 0xc5, 0xc8, 0xfd, 0x2c, 0x33, 0x30,
    ])
    const r = decodeCsvBytes(gbk)
    check('GBK 被识别', r.encoding === 'gbk', `实际 ${r.encoding}`)
    check(
      'GBK 内容正确（不是乱码）',
      r.text.includes('姓名') && r.text.includes('张三'),
      `实际「${r.text}」`,
    )
    // ★★ 关键：按 UTF-8 读会变成乱码
    const asUtf8 = new TextDecoder('utf-8').decode(gbk)
    check(
      '★ 对照：直接按 UTF-8 读会乱码（证明探测有必要）',
      !asUtf8.includes('姓名'),
      `实际「${asUtf8}」`,
    )
  }

  {
    const bom = new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode('a,b')])
    const r = decodeCsvBytes(bom)
    check('BOM 被识别并跳过', r.encoding === 'utf-8-bom' && r.text === 'a,b', `实际 ${r.encoding}「${r.text}」`)
  }

  // ══════════════════════════════════════════════════════
  // §4 扁平文本与 Markdown
  // ══════════════════════════════════════════════════════
  section('§4 输出形态')

  {
    const t = parseCsv('姓名,城市\n张三,北京')
    check('扁平文本含列名', t.text.includes('姓名：张三'), `实际「${t.text}」`)
    check('扁平文本说明行列数', t.text.includes('1 行') && t.text.includes('2 列'), `实际「${t.text}」`)

    const md = toMarkdown(t)
    check('Markdown 有表头分隔行', md.split('\n')[1]?.includes('---') === true, `实际「${md}」`)
    check('Markdown 含数据行', md.includes('张三'))
  }

  {
    // ★ 字段里的竖线不能破 Markdown 表格
    const t = parseCsv('姓名,备注\n张三,"A|B"')
    const md = toMarkdown(t)
    const dataLine = md.split('\n')[2] ?? ''
    check(
      '字段里的竖线被转义（不破表格）',
      dataLine.includes('A\\|B'),
      `实际「${dataLine}」`,
    )
  }

  // ══════════════════════════════════════════════════════
  // §5 数值统计
  // ══════════════════════════════════════════════════════
  section('§5 数值统计')

  {
    const t = parseCsv('姓名,金额\n张三,100\n李四,250.5\n王五,50')
    const stats = numericStats(t)
    const amt = stats.find((s) => s.column === '金额')
    check('识别出数值列', !!amt, `实际：${stats.map((s) => s.column).join('、')}`)
    check('求和正确', amt?.sum === 400.5, `实际 ${amt?.sum}`)
    check('平均值正确', Math.abs((amt?.avg ?? 0) - 133.5) < 0.01, `实际 ${amt?.avg}`)
    check('最小/最大正确', amt?.min === 50 && amt?.max === 250.5)
    check('文本列不被当成数值列', !stats.some((s) => s.column === '姓名'))
  }

  {
    // ★ Excel 导出带千分位的金额时，值**必须**被引号包住
    //   （否则 CSV 本身就是坏的 —— 那一行会被当成两列）
    const t = parseCsv('金额\n"$1,200"\n"$350"')
    const stats = numericStats(t)
    check(
      '千分位与货币符号能解析（值带引号时）',
      stats[0]?.sum === 1550,
      `实际 ${stats[0]?.sum}`,
    )
    check(
      '★ 对照：值不带引号时会被当成两列（Excel 自己也会加引号）',
      parseCsv('金额\n$1,200').rows[0]?.values.length === 2,
      `实际 ${parseCsv('金额\n$1,200').rows[0]?.values.length} 段`,
    )
  }

  {
    // ★ 70% 阈值：少量非数值不该让整列失去数值属性
    const t = parseCsv('v\n1\n2\nN/A\n3')
    const stats = numericStats(t)
    check('少量非数值仍算数值列（70% 阈值）', stats.length === 1, `实际 ${stats.length} 列`)
  }

  // ══════════════════════════════════════════════════════
  // §6 边界与降级
  // ══════════════════════════════════════════════════════
  section('§6 边界与降级')

  {
    check('空文本 → 空表', parseCsv('').rows.length === 0)
    check('只有空行 → 空表', parseCsv('\n\n\n').rows.length === 0)
    check(
      '列数不一致时如实报告（不静默丢数据）',
      parseCsv('a,b,c\n1,2').warnings.length > 0,
    )
    check(
      '不一致时多出的值仍被保留',
      parseCsv('a,b\n1,2,3').rows[0]?.values.length === 3,
      `实际 ${parseCsv('a,b\n1,2,3').rows[0]?.values.length}`,
    )
    check('未闭合引号不崩', parseCsv('a\n"未闭合').rows.length >= 0)
  }

  {
    // ★ 只有一列时不应该被当成分隔符问题
    const t = parseCsv('说明\n这是一段话')
    check('单列也能解析', t.columns.length === 1 && t.rows.length === 1)
  }

  // ══════════════════════════════════════════════════════
  // §7 判决性实验
  // ══════════════════════════════════════════════════════
  section('§7 判决性实验')

  {
    // ★ 破坏判据：按逗号硬切（不处理引号）→ 带逗号的字段会错位
    const line = '姓名,城市,备注\n张三,"北京,朝阳",很好'
    const naive = line.split('\n')[1]!.split(',')
    const correct = parseCsv(line).rows[0]?.values ?? []
    check(
      '反向验证：硬切会错位，正确解析不会（证明引号处理在起作用）',
      // ★ 硬切：4 段（「北京」与「朝阳」被切开）
      //   正确解析：3 段（表头 3 列 → 数据行 3 个值）
      naive.length === 4 && correct.length === 3 && correct[1] === '北京,朝阳',
      `硬切 ${naive.length} 段｜正确 ${correct.length} 段`,
    )
  }

  {
    // ★ 破坏判据：把编码探测换成「一律 UTF-8」→ GBK 会乱码
    const gbk = new Uint8Array([
      0xd0, 0xd5, 0xc3, 0xfb, 0x2c, 0xc4, 0xea, 0xc8, 0xdb,
    ])
    const alwaysUtf8 = new TextDecoder('utf-8').decode(gbk)
    const probed = decodeCsvBytes(gbk).text
    check(
      '反向验证：一律 UTF-8 会乱码，探测后正确（证明探测在起作用）',
      !alwaysUtf8.includes('姓名') && probed.includes('姓名'),
      `一律UTF8「${alwaysUtf8}」｜探测「${probed}」`,
    )
  }

  {
    // ★ 破坏判据：阈值改成 100% → 含 N/A 的列会失去数值属性
    const t = parseCsv('v\n1\n2\nN/A\n3')
    const strict = t.rows.every((r) => Number.isFinite(Number(r.cells['v'])))
    check(
      '反向验证：严格阈值会误判（含 N/A 的列不该失去数值属性）',
      !strict && numericStats(t).length === 1,
      `严格判定 ${strict}｜实际统计 ${numericStats(t).length} 列`,
    )
  }

  {
    // ★ 破坏判据：列名去重 → 重名列会被覆盖
    const t = parseCsv('a,a\n1,2')
    check(
      '反向验证：重名列会被覆盖（所以列名要能区分）',
      t.cells === undefined && t.rows[0]?.cells['a'] === '2',
      `实际「${t.rows[0]?.cells['a']}」`,
    )
  }

  console.log(`\n${'─'.repeat(60)}`)
  console.log(`通过 ${passed} 项，失败 ${failed} 项`)
  console.log('─'.repeat(60))
  if (failed > 0) process.exit(1)
}

main()
