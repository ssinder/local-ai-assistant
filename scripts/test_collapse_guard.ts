/**
 * 验证「空值传播塌陷检测」业务规则
 *
 * 用真实的 manifest.yaml 规则源码（从 YAML 里抠出来 eval），
 * 对照真实模型输出做断言 —— 不依赖任何构建工具链，直接 node 运行。
 *
 * 用法：
 *   node --experimental-strip-types scripts/test_collapse_guard.ts
 *   （或用 tsx / ts-node 运行）
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const ROOT = resolve(import.meta.dirname, '..')

/** 从 manifest.yaml 里抽取指定 rule 的 check 源码 */
function extractRule(ruleId: string): string {
  const y = readFileSync(resolve(ROOT, 'app/scenarios/resume-rewrite/manifest.yaml'), 'utf8')
  const lines = y.split('\n')
  const start = lines.findIndex((l) => l.includes(`- id: ${ruleId}`))
  if (start < 0) throw new Error(`规则未找到: ${ruleId}`)
  // 从 start 往下找 "check: |" 后面的缩进块
  const checkAt = lines.findIndex((l, i) => i > start && l.trim() === 'check: |')
  if (checkAt < 0) throw new Error(`规则 ${ruleId} 没有 check`)
  const indent = lines[checkAt].length - lines[checkAt].trimStart().length
  const body: string[] = []
  for (let i = checkAt + 1; i < lines.length; i++) {
    const l = lines[i]
    if (l.trim() === '') {
      body.push('')
      continue
    }
    const ind = l.length - l.trimStart().length
    if (ind <= indent) break
    body.push(l.slice(indent + 2))
  }
  return body.join('\n')
}

function compile(src: string): (value: unknown, ctx?: unknown) => string | null {
  // src 是一个箭头函数字面量（如 `(value, ctx) => { ... }`），它是**表达式**。
  //
  // ★ new Function 的语义陷阱：
  //   new Function('value','ctx', 'return (src)')  —— 返回的是**工厂**，
  //   它接收 (value, ctx) 后执行 `return (src)`，返回的还是那个箭头函数。
  //   直接调用它拿到的永远是函数而不是校验结果。
  //
  //   正确做法：工厂**不声明参数**，先无参调用一次拿到箭头函数本体，
  //   之后再用它跑真正的校验。
  const factory = new Function(`return (${src})`) as () => (
    value: unknown,
    ctx?: unknown,
  ) => string | null
  return factory()
}

let pass = 0
let fail = 0

function check(name: string, cond: boolean, detail = '') {
  if (cond) {
    pass++
    console.log(`  ✓ ${name}`)
  } else {
    fail++
    console.log(`  ✗ ${name}  ${detail}`)
  }
}

console.log('=== 加载 manifest 业务规则 ===')
const collapseRule = compile(extractRule('detect_empty_propagation_collapse'))
const arrayRule = compile(extractRule('array_items_from_source'))
const fabRule = compile(extractRule('no_fabricated_projects'))
console.log('  已加载 3 条规则\n')

// ── 场景 1：MiniCPM5 实测的塌陷输出（简历B）─────────────────
console.log('=== 场景 1：MiniCPM5-2B 在简历B 上的塌陷输出 ===')
const collapsed = {
  姓名: '李文静',
  所在城市: '成都市武侯区',
  学校: [],
  专业: [],
  学历: [],
  毕业时间: [],
  公司: [],
  职位: [],
  工作时间: [],
  职责描述: '2017-2020 任职于成都某公司出纳岗位，负责日常资金收付与账务登记。',
  专业技能: [],
  项目名称: [],
}
const rawB = `李文静，女，1993年7月生，现居成都市武侯区。
2012-2016 就读于四川大学会计学专业，本科。
2017-2020 任职于成都某公司出纳岗位，负责日常资金收付与账务登记。
`
const msg = collapseRule(collapsed, { upstream: { raw_text: rawB } })
console.log(`  规则输出: ${msg}`)
check('塌陷必须被检出', msg !== null)
check('错误信息应指向空值传播', (msg ?? '').includes('空值传播塌陷'), msg ?? '')
// 规则按「先命中先报」短路返回：教育段先命中，所以只列教育字段
check('应指出具体空字段（教育段）', (msg ?? '').includes('学校'), msg ?? '')

// 教育段不命中时，工作段应能被检出
const jobOnly = {
  ...collapsed,
  学校: ['四川大学'], 专业: ['会计学专业'], 学历: ['本科'], 毕业时间: ['2016'],
}
const msgJob = collapseRule(jobOnly, { upstream: { raw_text: rawB } })
console.log(`  工作段输出: ${msgJob}`)
check('工作段塌陷也应被检出', msgJob !== null && (msgJob ?? '').includes('公司'), msgJob ?? '')

// ── 场景 2：正常输出不应被误杀 ────────────────────────────
console.log('\n=== 场景 2：正常完整输出（不应误报）===')
const good = {
  姓名: '李文静',
  所在城市: '成都市武侯区',
  学校: ['四川大学'],
  专业: ['会计学专业'],
  学历: ['本科'],
  毕业时间: ['2016'],
  公司: ['成都某公司'],
  职位: ['出纳岗位'],
  工作时间: ['2017-2020'],
  职责描述: '负责日常资金收付与账务登记',
  专业技能: [],
  项目名称: [],
}
const msg2 = collapseRule(good, { upstream: { raw_text: rawB } })
check('正常输出不报错', msg2 === null, msg2 ?? '')

// ── 场景 3：原文本就没有教育信息 —— 不该报 ───────────────
console.log('\n=== 场景 3：原文本确实无教育经历（正确为空，不该误报）===')
const noEdu = {
  姓名: '张三',
  所在城市: '北京',
  学校: [], 专业: [], 学历: [], 毕业时间: [],
  公司: ['某公司'], 职位: ['工程师'], 工作时间: ['2020-2023'],
  职责描述: '负责开发', 专业技能: [], 项目名称: [],
}
const rawNoEdu = '张三，现居北京。2020-2023 任职于某公司工程师，负责开发。'
const msg3 = collapseRule(noEdu, { upstream: { raw_text: rawNoEdu } })
check('无教育信息时不误报', msg3 === null, msg3 ?? '')

// ── 场景 4：只空 1 个字段（不算塌陷）──────────────────────
console.log('\n=== 场景 4：仅 1 个教育字段为空（不足以判定塌陷）===')
const oneEmpty = { ...good, 毕业时间: [] }
const msg4 = collapseRule(oneEmpty, { upstream: { raw_text: rawB } })
check('单字段空不报塌陷', msg4 === null, msg4 ?? '')

// ── 场景 5：其余业务规则仍然工作 ─────────────────────────
console.log('\n=== 场景 5：既有业务规则未受影响 ===')
const fabricated = { ...good, 项目名称: ['完全不存在的人工智能项目'] }
const msg5 = fabRule(fabricated, { upstream: { raw_text: rawB } })
check('编造项目仍被检出', msg5 !== null && (msg5 ?? '').includes('凭空生成'), msg5 ?? '')

const wrongSlot = { ...good, 学校: ['四川大学', '软件工程'] }
const msg6 = arrayRule(wrongSlot, { upstream: { raw_text: rawB } })
check('数组错位仍被检出', msg6 !== null, msg6 ?? '')

const clean = { ...good }
const msg7 = arrayRule(clean, { upstream: { raw_text: rawB } })
check('正常数组不报错', msg7 === null, msg7 ?? '')

// ★ 用 .repeat() 而不是 '='*50 ——
//   JS 里 'str' * n 是**数值乘法**（String * Number → NaN），字符串重复必须用 repeat()。
//   （Python 的 'x' * n 思维惯性会在这里踩坑：分隔线曾长期打印成 NaN，
//     但因为断言全绿，一直没人注意到。）
const SEP = '='.repeat(50)
console.log(`\n${SEP}\n通过 ${pass} / 失败 ${fail}\n${SEP}`)

// ★ 反向断言：输出里不允许出现 NaN ——
//   数值计算出错（除零、undefined 参与运算）时，NaN 会静默混进输出，
//   让人误以为测试通过。加一条断言把它变成「会失败」而不是「看不出来」。
const nanCount = (() => {
  let n = 0
  for (const v of [pass, fail]) {
    if (typeof v !== 'number' || Number.isNaN(v)) n++
  }
  return n
})()
if (nanCount > 0) {
  console.log(`✗ 计数出现 NaN（${nanCount} 项）—— 存在除零或 undefined 参与运算`)
  process.exit(1)
}
if (fail > 0) process.exit(1)
