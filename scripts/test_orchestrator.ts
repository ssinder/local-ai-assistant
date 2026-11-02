/**
 * 编排层单元测试 —— 验证本轮改动的关键逻辑
 * 用法: node --experimental-strip-types scripts/test_orchestrator.ts
 */
import { parseToolCall, parseXmlToolCall } from '../app/src/orchestrator/llm.ts'
import { validateSchema, validateBusiness, guardStructured } from '../app/src/orchestrator/guard.ts'
import { renderFieldNotes, buildStructuredPrompt, appendFieldNotes, hasSemanticNotes } from '../app/src/orchestrator/schema-prompt.ts'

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

console.log('\n【B2】XML 式 tool_call 解析（第 4 通道）')
{
  // Qwen3/Qwen3.5 的实际输出格式
  const xml = `<tool_call>
<function=read_file>
<parameter=path>
/tmp/a.txt
</parameter>
</function>
</tool_call>`
  const r = parseXmlToolCall(xml)
  check('解析 function 名', r?.name === 'read_file', JSON.stringify(r))
  check('解析 parameter 值', r?.arguments?.path === '/tmp/a.txt', JSON.stringify(r?.arguments))
}
{
  // 多参数
  const xml = `<tool_call>
<function=write_file>
<parameter=path>
/tmp/out.txt
</parameter>
<parameter=content>
hello
</parameter>
</function>
</tool_call>`
  const r = parseXmlToolCall(xml)
  check('多参数 path', r?.arguments?.path === '/tmp/out.txt')
  check('多参数 content', r?.arguments?.content === 'hello')
}
{
  // JSON 形态的参数值
  const xml = `<tool_call>
<function=run>
<parameter=opts>
{"a":1,"b":[2,3]}
</parameter>
</function>
</tool_call>`
  const r = parseXmlToolCall(xml)
  check('JSON 参数被解析为对象', typeof r?.arguments?.opts === 'object', JSON.stringify(r?.arguments))
}
{
  // parseToolCall 主入口应能命中 XML（此前完全失效）
  const msg = { content: `<tool_call>\n<function=read_file>\n<parameter=path>\n/x\n</parameter>\n</function>\n</tool_call>` }
  const r = parseToolCall(msg)
  check('parseToolCall 走 XML 通道', r?.name === 'read_file', JSON.stringify(r))
}
{
  // 原生 tool_calls 仍优先
  const r = parseToolCall({ tool_calls: [{ function: { name: 'native', arguments: '{"x":1}' } }] })
  check('原生 tool_calls 优先', r?.name === 'native')
}
{
  // 裸 JSON 兜底仍可用
  const r = parseToolCall({ content: '{"name":"legacy","arguments":{"y":2}}' })
  check('裸 JSON 兜底仍可用', r?.name === 'legacy')
}
{
  // 非 tool_call 内容不误判
  const r = parseToolCall({ content: '这是一段普通的说明文字，没有工具调用。' })
  check('普通文本不误判', r === null)
}

console.log('\n【S1/S2】schema 校验与新增约束')
{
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
  check('required 只含核心字段时通过', validateSchema({ 姓名: '张三' }, flat).ok)
  check('缺必填字段被拦', !validateSchema({}, flat).ok)
  check('额外字段被拦', !validateSchema({ 姓名: 'x', 编造: 'y' }, flat).ok)
  check('maxItems 超限被拦', !validateSchema({ 姓名: 'x', 公司: new Array(11).fill('c') }, flat).ok)
  check('minLength 不足被拦', !validateSchema({ 姓名: 'x', 原因: '短' }, flat).ok)
  check('minLength 足够通过', validateSchema({ 姓名: 'x', 原因: '这是一个足够长的原因描述' }, flat).ok)
}

console.log('\n【B4】业务校验（含跨步骤一致性）')
{
  const rules = [
    {
      id: 'experience_count_consistent',
      description: '条数一致',
      check: (v: unknown, ctx?: { upstream?: Record<string, unknown> }) => {
        const before = ctx?.upstream?.['profile']
        if (!before) return null
        const a = Array.isArray((before as any)['公司']) ? (before as any)['公司'].length : 0
        const b = Array.isArray((v as any)['工作经历']) ? (v as any)['工作经历'].length : 0
        return a === b ? null : `条数不一致：${a} vs ${b}`
      },
    },
  ]
  const upstream = { profile: { 公司: ['A', 'B'] } }
  const good = validateBusiness({ 工作经历: [{ 公司: 'A' }, { 公司: 'B' }] }, rules, { upstream })
  check('条数一致时通过', good.ok, JSON.stringify(good.issues))
  const bad = validateBusiness({ 工作经历: [{ 公司: 'A' }] }, rules, { upstream })
  check('条数不一致被拦', !bad.ok, JSON.stringify(bad.issues))
  check('无上游时不误报', validateBusiness({}, rules, {}).ok)
}

console.log('\n【B4】guardStructured 合并入口')
{
  const schema = {
    type: 'object' as const,
    properties: { 匹配度: { type: 'string' as const, enum: ['高', '中', '低'] } },
    required: ['匹配度'],
    additionalProperties: false as const,
  }
  const r1 = guardStructured('{"匹配度":"高"}', schema)
  check('合法 JSON 通过', r1?.value !== null && r1?.value !== undefined)
  const r2 = guardStructured('{"匹配度":"超高"}', schema)
  check('枚举非法被拦', r2?.value === null)
  const r3 = guardStructured('not json', schema)
  check('语法错误被拦', r3?.value === null)
  const r4 = guardStructured('{"匹配度":"高"}', schema, [
    { id: 'x', description: 'x', check: () => '业务拒绝' },
  ])
  check('业务规则被拦', r4?.value === null)
}

console.log('\n【B6】schema → prompt 渲染器（description 注入）')
{
  // llama.cpp 不会把 description 传给模型，必须由代码渲染进 prompt
  const schema = {
    type: 'object' as const,
    properties: {
      姓名: { type: 'string' as const },
      学校: {
        type: 'array' as const,
        items: { type: 'string' as const },
        maxItems: 5,
        description: '就读的学校名称数组。不要把专业、学历混进来。',
      },
      学历: {
        type: 'array' as const,
        items: { type: 'string' as const, enum: ['本科', '硕士', '博士'] },
        description: '学历层次数组。',
      },
      备注: { type: 'string' as const, description: '补充说明。' },
    },
    required: ['姓名', '学校', '学历'],
    additionalProperties: false as const,
  }

  const notes = renderFieldNotes(schema)
  check('包含字段名', notes.includes('学校'))
  check('包含 description 原文', notes.includes('不要把专业、学历混进来'))
  check('数组类型标注为数组', notes.includes('字符串数组'))
  check('maxItems 被渲染', notes.includes('最多 5 项'))
  check('enum 被渲染', notes.includes('本科 / 硕士 / 博士'))
  check('非 required 字段标可选', notes.includes('（可选）'))
  check('无 description 的字段仍列出', notes.includes('- 姓名'))

  check('有 description 才注入', hasSemanticNotes(schema) === true)
  check('无 description 不注入', hasSemanticNotes({
    type: 'object', properties: { a: { type: 'string' } }, required: [], additionalProperties: false,
  }) === false)

  const full = buildStructuredPrompt({
    task: '你是抽取器。',
    input: '原始内容',
    schema,
    rules: ['只复制原文。', '数组个数与原文一致。'],
  })
  check('prompt 含任务描述', full.includes('你是抽取器。'))
  check('prompt 含原始内容', full.includes('原始内容'))
  check('prompt 含字段说明', full.includes('字段说明'))
  check('prompt 含规则编号', full.includes('1. 只复制原文。'))
  check('prompt 以 JSON 指令收尾', full.includes('第一个字符是 {'))

  const appended = appendFieldNotes('已有提示词', schema)
  check('appendFieldNotes 保留原内容', appended.startsWith('已有提示词'))
  check('appendFieldNotes 追加说明', appended.includes('字段说明'))
  check('appendFieldNotes 不重复原内容', appended.indexOf('已有提示词') === 0)

  // ★ 幂等：原 prompt 已带 JSON 指令时不再重复追加
  //   实测小模型对重复指令敏感（规则越多越复杂，表现反而越差）
  const withHint = appendFieldNotes('已有提示词\n\n只输出 JSON 对象，第一个字符是 {，最后一个字符是 }。', schema)
  const hintCount = (withHint.match(/第一个字符是/g) || []).length
  check('已有 JSON 指令时不重复追加', hintCount === 1, `出现 ${hintCount} 次`)

  const withoutHint = appendFieldNotes('已有提示词', schema)
  check('无 JSON 指令时补一条', (withoutHint.match(/第一个字符是/g) || []).length === 1)

  // 空 schema 不应崩
  check('空 properties 不崩', renderFieldNotes({
    type: 'object', properties: {}, required: [], additionalProperties: false,
  }) === '')
}

console.log(`\n结果: ${pass} 通过 / ${fail} 失败\n`)
if (fail > 0) process.exit(1)
