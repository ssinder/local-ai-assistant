/**
 * ★★★ 第十八轮：额外检查与校验层的单元测试 ★★★
 *
 * 覆盖三个新模块：
 *   ① guard.ts 的 schema 校验层补强（pattern / minItems / minimum / 组合关键字…）
 *   ② sanity.ts 的结果整体合理性校验
 *   ③ preflight.ts 的输入预检 / 全局一致性审计 / 产出物验收
 *
 * 用法：node --experimental-strip-types scripts/test_validation_layers.ts
 */

import { validateSchema, guardStructured } from '../app/src/orchestrator/guard.ts'
import {
  checkSanity,
  isPlaceholder,
  checkNotHollow,
  checkNoPlaceholders,
  checkNoDuplicateFlood,
  checkNoUniformFiller,
  checkOutputScale,
  checkNoFabricatedAssertions,
  SANITY_CHECKS,
} from '../app/src/orchestrator/sanity.ts'
import {
  preflightInput,
  preflightParams,
  auditConsistency,
  acceptArtifact,
  detectTruncation,
  garbageRatio,
} from '../app/src/orchestrator/preflight.ts'
import { isPlaceholderValue } from '../app/src/orchestrator/sanity-internal.ts'

let pass = 0
let fail = 0

function check(name: string, cond: boolean, detail = '') {
  if (cond) {
    pass++
    console.log(`  ✓ ${name}`)
  } else {
    fail++
    console.log(`  ✗ ${name}${detail ? ' — ' + detail : ''}`)
  }
}

function section(title: string) {
  console.log(`\n=== ${title} ===`)
}

// ─────────────────────────────────────────────────────────────
// ① schema 校验层补强
// ─────────────────────────────────────────────────────────────

section('① schema 校验层补强：pattern / minItems / 数值区间')

{
  // pattern —— 之前完全没实现
  const schema = {
    type: 'object' as const,
    properties: {
      毕业时间: { type: 'string' as const, pattern: '^\\d{4}$' },
    },
    required: ['毕业时间'],
    additionalProperties: false as const,
  }
  check('★ pattern 匹配时通过', validateSchema({ 毕业时间: '2018' }, schema).ok)
  check('★ pattern 不匹配时被拦', !validateSchema({ 毕业时间: '2018-2022' }, schema).ok)
  check('★ pattern 不匹配时报错信息含正则', validateSchema({ 毕业时间: 'x' }, schema).issues.some((i) => i.message.includes('\\d{4}')))
  check('★ pattern 无效时**报错**而不是静默跳过', !validateSchema({ 毕业时间: 'x' }, { ...schema, properties: { 毕业时间: { type: 'string', pattern: '[' } } }).ok)
}

{
  // minItems —— 之前没实现
  const schema = {
    type: 'object' as const,
    properties: {
      工作经历: { type: 'array' as const, items: { type: 'string' as const }, minItems: 2 },
    },
    required: ['工作经历'],
    additionalProperties: false as const,
  }
  check('★ minItems 足够时通过', validateSchema({ 工作经历: ['a', 'b'] }, schema).ok)
  check('★ minItems 不足时被拦', !validateSchema({ 工作经历: ['a'] }, schema).ok)
  check('★ minItems 不足时报错信息含下限', validateSchema({ 工作经历: ['a'] }, schema).issues.some((i) => i.message.includes('下限')))
}

{
  // 数值区间
  const schema = {
    type: 'object' as const,
    properties: {
      评分: { type: 'number' as const, minimum: 0, maximum: 100 },
      严格: { type: 'number' as const, exclusiveMinimum: 0, exclusiveMaximum: 10 },
      整数: { type: 'integer' as const, multipleOf: 5 },
    },
    required: [],
    additionalProperties: false as const,
  }
  check('★ minimum 之下被拦', !validateSchema({ 评分: -1 }, schema).ok)
  check('★ maximum 之上被拦', !validateSchema({ 评分: 101 }, schema).ok)
  check('★ 区间内通过', validateSchema({ 评分: 50 }, schema).ok)
  check('★ exclusiveMinimum 边界被拦', !validateSchema({ 严格: 0 }, schema).ok)
  check('★ exclusiveMaximum 边界被拦', !validateSchema({ 严格: 10 }, schema).ok)
  check('★ exclusive 区间内通过', validateSchema({ 严格: 5 }, schema).ok)
  check('★ multipleOf 不满足被拦', !validateSchema({ 整数: 7 }, schema).ok)
  check('★ multipleOf 满足通过', validateSchema({ 整数: 10 }, schema).ok)
  // 浮点容差：0.3 应该是 0.1 的整数倍
  check('★ multipleOf 有浮点容差', validateSchema({ 整数: 3 }, { type: 'object', properties: { 整数: { type: 'number', multipleOf: 0.1 } } }).ok)
}

{
  // 组合关键字
  const anyOfSchema = {
    type: 'object' as const,
    properties: {
      年份: { anyOf: [{ type: 'string' as const, pattern: '^\\d{4}$' }, { type: 'number' as const }] },
    },
    required: ['年份'],
    additionalProperties: false as const,
  }
  check('★ anyOf 第一个候选满足则通过', validateSchema({ 年份: '2018' }, anyOfSchema).ok)
  check('★ anyOf 第二个候选满足也通过', validateSchema({ 年份: 2018 }, anyOfSchema).ok)
  check('★ anyOf 全不满足被拦', !validateSchema({ 年份: 'abcd' }, anyOfSchema).ok)

  const oneOfSchema = {
    type: 'object' as const,
    properties: {
      v: {
        oneOf: [
          { type: 'string' as const, pattern: '^\\d+$' },
          { type: 'string' as const, pattern: '^[a-z]+$' },
        ],
      },
    },
    required: ['v'],
    additionalProperties: false as const,
  }
  check('★ oneOf 恰好满足一个通过', validateSchema({ v: '123' }, oneOfSchema).ok)
  check('★ oneOf 满足两个被拦', !validateSchema({ v: '123abc' }, oneOfSchema).ok)

  const notSchema = {
    type: 'object' as const,
    properties: { v: { not: { type: 'string' as const, pattern: '^待补充$' } } },
    required: ['v'],
    additionalProperties: false as const,
  }
  check('★ not 命中被拦', !validateSchema({ v: '待补充' }, notSchema).ok)
  check('★ not 未命中通过', validateSchema({ v: '正常内容' }, notSchema).ok)

  const allOfSchema = {
    type: 'object' as const,
    properties: {
      v: { allOf: [{ type: 'string' as const, minLength: 3 }, { type: 'string' as const, pattern: '^\\w+$' }] },
    },
    required: ['v'],
    additionalProperties: false as const,
  }
  check('★ allOf 全部满足通过', validateSchema({ v: 'abc' }, allOfSchema).ok)
  check('★ allOf 任一不满足被拦', !validateSchema({ v: 'ab' }, allOfSchema).ok)
}

{
  // type 为数组（联合类型）—— 「这一项没查到就填 null」的标准写法
  const unionSchema = {
    type: 'object' as const,
    properties: {
      备注: { type: ['string', 'null'] as unknown as 'string' },
    },
    required: ['备注'],
    additionalProperties: false as const,
  }
  check('★ type 为数组时 null 可通过', validateSchema({ 备注: null }, unionSchema).ok)
  check('★ type 为数组时字符串可通过', validateSchema({ 备注: 'x' }, unionSchema).ok)
  check('★ type 为数组时数字被拦', !validateSchema({ 备注: 123 }, unionSchema).ok)
  check('★ type 为数组时报错信息列出全部候选', validateSchema({ 备注: 123 }, unionSchema).issues.some((i) => i.message.includes('string') && i.message.includes('null')))
}

{
  // minProperties / maxProperties
  const schema = {
    type: 'object' as const,
    properties: { a: { type: 'string' as const }, b: { type: 'string' as const } },
    minProperties: 1,
    maxProperties: 2,
    additionalProperties: false as const,
  }
  check('★ minProperties 不足被拦', !validateSchema({}, schema).ok)
  check('★ maxProperties 超出被拦', !validateSchema({ a: 'x', b: 'y', c: 'z' }, schema).ok)
}

{
  // 回归：原有能力不能被破坏
  const flat = {
    type: 'object' as const,
    properties: {
      姓名: { type: 'string' as const },
      公司: { type: 'array' as const, items: { type: 'string' as const }, maxItems: 10 },
      原因: { type: 'string' as const, minLength: 8 },
    },
    required: ['姓名'],
    additionalProperties: false as const,
  }
  check('回归：required 只含核心字段时通过', validateSchema({ 姓名: '张三' }, flat).ok)
  check('回归：缺必填字段被拦', !validateSchema({}, flat).ok)
  check('回归：额外字段被拦', !validateSchema({ 姓名: 'x', 编造: 'y' }, flat).ok)
  check('回归：maxItems 超限被拦', !validateSchema({ 姓名: 'x', 公司: new Array(11).fill('c') }, flat).ok)
  check('回归：minLength 不足被拦', !validateSchema({ 姓名: 'x', 原因: '短' }, flat).ok)
  check('回归：enum 非法被拦', !validateSchema({ m: '超高' }, { type: 'object', properties: { m: { type: 'string', enum: ['高', '中', '低'] } } }).ok)
  check('回归：guardStructured 语法错误被拦', !guardStructured('not json', flat).ok)
}

// ─────────────────────────────────────────────────────────────
// ② 结果整体合理性校验
// ─────────────────────────────────────────────────────────────

section('② 结果整体合理性校验')

{
  // 整体空洞
  check('★ 全空字符串被判定为空洞', !checkNotHollow({ a: '', b: '' }).length === false)
  check('★ 全空字符串 → 报错', checkNotHollow({ a: '', b: '' }).some((i) => i.level === 'error'))
  check('★ 全空数组 → 报错', checkNotHollow({ a: [], b: [] }).some((i) => i.level === 'error'))
  check('★ 有真实内容 → 不报错', checkNotHollow({ a: '张三', b: [] }).length === 0)
  check('★ 空对象 → 报错', checkNotHollow({}).some((i) => i.level === 'error'))
}

{
  // 占位符
  check('★「待补充」是占位符', isPlaceholder('待补充'))
  check('★「暂无」是占位符', isPlaceholder('暂无'))
  check('★「N/A」是占位符', isPlaceholder('N/A'))
  check('★「未知」是占位符', isPlaceholder('未知'))
  check('★「待补充」也走共享词表', isPlaceholderValue('待补充'))
  check('★ 正常内容不是占位符', !isPlaceholder('四川大学'))
  check('★「无」单独出现算占位符（字段级无信息）', isPlaceholder('无'))
  check('★ 占位符被检出', checkNoPlaceholders({ 姓名: '张三', 学校: '待补充' }).some((i) => i.path.includes('学校')))
  check('★ 占位符是 error 级', checkNoPlaceholders({ 学校: '待补充' }).every((i) => i.level === 'error'))
  check('★ 空字符串不重复报占位符（交给空洞检查）', !checkNoPlaceholders({ a: '' }).length)
}

{
  // 数组重复
  const dup = checkNoDuplicateFlood({ 工作经历: ['A公司', 'A公司', 'A公司'] })
  check('★ 全部重复被拦', dup.some((i) => i.level === 'error'))
  // 6 项里 4 项相同 → 去重后 3 个不同 → 3/6 = 0.5 < 0.6 → 大量重复
  const mostly = checkNoDuplicateFlood({ 技能: ['Python', 'Python', 'Python', 'Python', 'Go', 'Rust'] })
  check('★ 大量重复给 warning', mostly.some((i) => i.level === 'warning'), JSON.stringify(mostly))
  // 6 项里 3 项相同 → 去重后 4 个不同 → 4/6 = 0.67 > 0.6 → 不报警
  check('★ 少量重复不报警', checkNoDuplicateFlood({ 技能: ['Python', 'Python', 'Python', 'Java', 'Go', 'Rust'] }).length === 0)
  check('★ 不重复不报警', checkNoDuplicateFlood({ 技能: ['Python', 'Java', 'Go'] }).length === 0)
  check('★ 少于 3 项不检查（避免误报）', checkNoDuplicateFlood({ 技能: ['A', 'A'] }).length === 0)
}

{
  // 统一填充值
  check('★ 所有字段同一个值被拦', checkNoUniformFiller({ a: '同上', b: '同上', c: '同上' }).some((i) => i.level === 'error'))
  check('★ 不同值不报警', checkNoUniformFiller({ a: 'x', b: 'y', c: 'z' }).length === 0)
  check('★ 少于 3 个文本字段不检查', checkNoUniformFiller({ a: 'x', b: 'x' }).length === 0)
}

{
  // 比例检查
  const longInput = '工作经历：2020-2024 担任后端开发工程师，负责服务端架构设计与性能优化。'.repeat(40)
  check('★ 输出远短于输入被拦', checkOutputScale({ 摘要: '短' }, longInput).some((i) => i.level === 'error'))
  // 输入 1600 字 → 正常输出应在 80 ~ 12800 字之间
  check('★ 输出正常长度不报警', checkOutputScale({ 摘要: 'x'.repeat(800) }, longInput).length === 0, JSON.stringify(checkOutputScale({ 摘要: 'x'.repeat(800) }, longInput)))
  check('★ 输入太短时跳过（无基准）', checkOutputScale({ 摘要: 'x' }, '很短').length === 0)
  check('★ 没有输入时跳过', checkOutputScale({ 摘要: 'x' }, undefined).length === 0)
  const inflated = checkOutputScale({ 摘要: 'x'.repeat(longInput.length * 20) }, longInput)
  check('★ 输出异常膨胀给 warning', inflated.some((i) => i.level === 'warning'), JSON.stringify(inflated))
}

{
  // 凭空断言
  const src = '张三，2018 年毕业于四川大学，担任后端开发工程师。'
  check('★ 原文没有的断言被拦', checkNoFabricatedAssertions({ 评价: '该候选人最适合该岗位' }, src).some((i) => i.message.includes('最适合')))
  check('★ 原文里有的断言不误报', checkNoFabricatedAssertions({ 评价: '我们公司最适合年轻人' }, '我们公司最适合年轻人').length === 0)
  check('★ 没有原文时跳过', checkNoFabricatedAssertions({ 评价: '保证' }, undefined).length === 0)
}

{
  // 汇总入口
  const hollow = checkSanity({ 姓名: '', 学校: [] })
  check('★ checkSanity 汇总能拦下空洞结果', !hollow.ok)

  const good = checkSanity({ 姓名: '张三', 学校: ['四川大学'], 技能: ['Python', 'Go'] })
  check('★ checkSanity 不误报正常结果', good.ok, JSON.stringify(good.issues))

  const skipped = checkSanity({ 姓名: '' }, { skip: [SANITY_CHECKS.hollow] })
  check('★ skip 能关掉指定检查', skipped.issues.length === 0)
}

// ─────────────────────────────────────────────────────────────
// ③ 输入预检
// ─────────────────────────────────────────────────────────────

section('③ 输入预检')

{
  check('★ 空文件被拦', !preflightInput({ text: '' }).ok)
  check('★ 空文件报错信息可操作', preflightInput({ text: '' }).issues[0]?.message.includes('空') ?? false)
  check('★ 内容过少被拦', !preflightInput({ text: '短' }, { minChars: 30 }).ok)
  // 默认 minChars 是 20，样本必须够长
  const normalText = '张三，2018 年毕业于四川大学，担任后端开发工程师，负责服务端架构与性能优化。'
  check('★ 正常内容通过', preflightInput({ text: normalText }, { minChars: 30 }).ok, JSON.stringify(preflightInput({ text: normalText }, { minChars: 30 }).issues))
  check('★ 无内容时不做比例类判断', preflightInput({ text: '' }).issues.length === 1)
}

{
  // 截断
  check('★ 检测到截断标记', detectTruncation('前面的内容……（内容截断') !== null)
  check('★ 未闭合引号被识别', detectTruncation('他说："这个项目做得' + 'x'.repeat(3000)) !== null)
  check('★ 以逗号结尾的长文本被识别', detectTruncation('这是一段很长的内容' + 'y'.repeat(3000) + '，') !== null)
  check('★ 短文本以逗号结尾不误报', detectTruncation('你好，') === null)
  check('★ 正常结尾不误报', detectTruncation('完整的一句话。') === null)
  check('★ 截断会阻断', !preflightInput({ text: '前面的内容……（内容截断' }).ok)
  check('★ allowTruncation 可放宽', preflightInput({ text: '前面的内容……（内容截断' }, { allowTruncation: true }).issues.every((i) => !i.message.includes('截断')))
}

{
  // 乱码
  check('★ 乱码比例检测到控制字符', garbageRatio('正常内容\u0000\u0001\u0002\u0003') > 0.3)
  check('★ 正常中文不算乱码', garbageRatio('张三，2018 年毕业于四川大学，担任后端开发工程师。') === 0)
  check('★ 乱码被拦', !preflightInput({ text: 'abc\u0000\u0001\u0002\u0003\u0005\u0006\u0007\u0008'.repeat(10) }).ok)
}

{
  // 后缀与关键词
  // ★ 样本必须够长（默认 minChars=20），否则会被「内容过少」抢先报错
  const sample = '张三于 2018 年毕业于四川大学计算机科学与技术专业，现在字节跳动担任后端开发工程师职位。'
  check('★ 后缀不符给 warning', preflightInput({ text: sample, fileName: '/a/x.pdf' }, { expectExtensions: ['.txt'] }).issues.some((i) => i.level === 'warning'))
  check('★ 后缀相符无问题', preflightInput({ text: sample, fileName: '/a/x.txt' }, { expectExtensions: ['.txt'] }).issues.length === 0, JSON.stringify(preflightInput({ text: sample, fileName: '/a/x.txt' }, { expectExtensions: ['.txt'] }).issues))
  check('★ 关键词全缺给 warning', preflightInput({ text: sample }, { expectKeywords: ['驾驶证', '房产证'] }).issues.some((i) => i.level === 'warning'))
  check('★ 关键词命中无问题', preflightInput({ text: sample }, { expectKeywords: ['工作', '教育', '毕业'] }).issues.length === 0, JSON.stringify(preflightInput({ text: sample }, { expectKeywords: ['工作', '教育', '毕业'] }).issues))
}

{
  // 参数预检
  check('★ 未指定文件被拦', !preflightParams({ file: '' }).ok)
  check('★ 相对路径被拦', !preflightParams({ file: 'resume.txt' }).ok)
  check('★ 路径穿越被拦', !preflightParams({ file: '/tmp/../etc/passwd' }).ok)
  check('★ 正常绝对路径通过', preflightParams({ file: '/tmp/x.txt' }).ok)
  check('★ Windows 路径通过', preflightParams({ file: 'C:\\Users\\x\\resume.txt' }).ok)
  check('★ 无 input 时通过', preflightParams(undefined).ok)
  check('★ 没有 file 字段时通过', preflightParams({ target_role: '后端' }).ok)

  // ★★★★ 第三十八轮：路径预检要覆盖**所有路径类型** ★★★★
  //
  // ★★★ 为什么（这是「守卫有盲区」的经典形态）★★★
  //   原来只检查 `input['file']` → 而输入类型有 4 种：
  //     `file`（单文件）/ `files`（多选）/ `text`（文本）/ `dir`（选文件夹）
  //   → `invoice-booking`（files）与 `email-polish`（dir）
  //     的路径**完全不做参数预检**
  //   → 相对路径不报、路径穿越不报
  //
  // ★★ 判据：**守卫要覆盖它声明要守的全部场景**
  //   → 「只查 file」= 声明了「路径预检」却只覆盖 1/4 的路径类型
  //
  // ★★ 这里断言的是**意图**（「路径类输入都要被检查」），
  //   而不是硬编码「检查哪几个字段名」
  //   → 那样新增一种路径类型时，测试不会提醒你补预检
  console.log('\n§ 路径预检覆盖全部路径类型（第三十八轮）')
  {
    // 多选类型（`files`）的值是**换行分隔**的路径串
    check(
      '★ files（多选）里的相对路径被拦',
      !preflightParams({ files: 'a.txt\nb.txt' }).ok,
    )
    check(
      '★ files（多选）里的路径穿越被拦',
      !preflightParams({ files: '/tmp/ok.txt\n/tmp/../etc/passwd' }).ok,
    )
    check(
      '★ files（多选）全是绝对路径时通过',
      preflightParams({ files: '/tmp/a.txt\n/tmp/b.txt' }).ok,
    )
    check(
      '★ dir（选文件夹）的相对路径被拦',
      !preflightParams({ out_dir: 'output' }).ok,
    )
    check(
      '★ dir（选文件夹）的路径穿越被拦',
      !preflightParams({ out_dir: '/tmp/../etc' }).ok,
    )
    check(
      '★ dir（选文件夹）的绝对路径通过',
      preflightParams({ out_dir: '/tmp/out' }).ok,
    )
    check(
      '★ 空的多选被拦（不是「没有路径就算通过」）',
      !preflightParams({ files: '   \n  ' }).ok,
    )
    // ★ 关键：**文本类输入绝不能被当成路径检查**
    //   （`email-polish` 的 body 是长文本；若被当路径检查 → 一律拦死）
    check(
      '★ 文本类输入不被当成路径（body 里没有 / 也不拦）',
      preflightParams({ body: '这是一封普通的邮件正文，没有路径。' }).ok,
    )
    check(
      '★ 文本类输入里的「..」不被误判为路径穿越',
      preflightParams({ body: '等等..这是什么' }).ok,
    )
  }
}

// ─────────────────────────────────────────────────────────────
// ④ 全局一致性审计
// ─────────────────────────────────────────────────────────────

section('④ 跨步骤全局一致性审计')

{
  const steps = [
    { stepId: 'extract', value: { 公司: ['A', 'B'], 姓名: '张三' } },
    { stepId: 'rewrite', value: { 公司: ['A', 'B'], 姓名: '张三' } },
  ]
  check('★ 一致时通过', auditConsistency(steps, { scenarioId: 't' }).ok)
}

{
  // 空壳传递
  const steps = [
    { stepId: 'extract', value: { 公司: [] } },
    { stepId: 'rewrite', value: { 公司: ['凭空冒出的公司'], 姓名: '张三' } },
  ]
  const r = auditConsistency(steps, { scenarioId: 't' })
  check('★ 空壳传递被检出', r.issues.some((i) => i.message.includes('无中生有')), JSON.stringify(r.issues))
  check('★ 空壳传递是 warning 不阻断', r.issues.every((i) => i.level !== 'error'))
}

{
  // 最终产出空洞
  const steps = [
    { stepId: 'extract', value: { 公司: ['A'] } },
    { stepId: 'rewrite', value: { 公司: [] } },
  ]
  const r = auditConsistency(steps, { scenarioId: 't' })
  check('★ 最终产出空洞被拦', !r.ok)
  check('★ 空洞报错信息可操作', r.issues.some((i) => i.message.includes('没有任何有效内容')))
}

{
  // 数值矛盾
  const steps = [
    { stepId: 'a', value: { 得分: 80 } },
    { stepId: 'b', value: { 得分: 95 } },
  ]
  const r = auditConsistency(steps, { scenarioId: 't' })
  check('★ 跨步骤数值矛盾被检出', r.issues.some((i) => i.message.includes('不同数值')), JSON.stringify(r.issues))
}

{
  check('★ 没有任何产出被拦', !auditConsistency([], { scenarioId: 't' }).ok)
}

// ─────────────────────────────────────────────────────────────
// ⑤ 产出物验收
// ─────────────────────────────────────────────────────────────

section('⑤ 产出物验收')

{
  check('★ 空产出物被拦', !acceptArtifact({ path: '/a.md', content: '' }).ok)
  check('★ 内容过少被拦', !acceptArtifact({ path: '/a.md', content: '短' }, { minChars: 50 }).ok)
  const goodArtifact = '# 简历\n\n张三，后端开发工程师，2018 年毕业于四川大学计算机科学与技术专业，负责服务端架构设计与性能优化工作。'
  check('★ 正常产出物通过', acceptArtifact({ path: '/a.md', content: goodArtifact }, { minChars: 50 }).ok, JSON.stringify(acceptArtifact({ path: '/a.md', content: goodArtifact }, { minChars: 50 }).issues))
  check('★ 缺少关键词被拦', !acceptArtifact({ path: '/a.md', content: 'x'.repeat(100) }, { mustContain: ['张三'] }).ok)
  check('★ 缺少结构标记被拦', !acceptArtifact({ path: '/a.md', content: 'x'.repeat(100) }, { mustMatch: ['# 简历'] }).ok)
  check('★ 段落数不足被拦', !acceptArtifact({ path: '/a.md', content: 'x'.repeat(100) }, { minSections: 3 }).ok)
  check('★ 段落数足够通过', acceptArtifact({ path: '/a.md', content: 'a\n\nb\n\nc' }, { minSections: 3 }).ok)
}

{
  // ★ 校验提示语泄漏到产出物 —— 真实风险
  const leak = '【上一次输出未通过校验，请修正以下问题】\n- $.姓名: 缺少必填字段\n请只输出符合要求的 JSON，不要任何解释文字。'
  const r = acceptArtifact({ path: '/a.json', content: leak }, { minChars: 10 })
  check('★ 校验提示语泄漏被拦', !r.ok)
  check('★ 泄漏报错信息点明「当成内容」', r.issues.some((i) => i.message.includes('校验提示语')))
}

console.log(`\n${'='.repeat(50)}`)
console.log(`通过 ${pass} / 失败 ${fail}`)
console.log('='.repeat(50))
if (fail > 0) process.exit(1)
