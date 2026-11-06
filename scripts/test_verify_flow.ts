/**
 * 运行时流程验证的测试
 *
 * ★★★ 用「假客户端」模拟三种探针结果，验证判定逻辑：
 *   - passed（探针正常）
 *   - collapsed（塌陷）
 *   - inconclusive（探针没跑通）
 *
 * ★★★ 关键断言（按第八轮铁律「保护机制必须反向测试」）：
 *   **「探针没跑通」绝不能被判定成「模型不可用」** ——
 *   那会把好模型误杀，用户永远启动不了。
 *
 * 用法：node --experimental-strip-types scripts/test_verify_flow.ts
 */
import { verifyModelFlow, verifyCandidates } from '../app/src/orchestrator/verify-flow.ts'
import { LLMClient } from '../app/src/orchestrator/llm.ts'

// ── 测试脚手架 ─────────────────────────────────────────────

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
  console.log(`\n── ${title} ──`)
}

/**
 * 造一个假客户端 —— 不发真实请求，直接返回预设内容
 *
 * ★ 用 `as unknown as LLMClient` 是刻意的：
 *   这里要测的是「verify-flow 的判定逻辑」，
 *   而 LLMClient 的网络行为已经被 test_model_compat_probe.ts 覆盖了。
 */
function fakeClient(responder: (prompt: string) => string): LLMClient {
  return {
    chat: async (opts: { user: string }) => ({
      ok: true,
      content: responder(opts.user),
      reasoningLength: 0,
      latencyMs: 1,
    }),
  } as unknown as LLMClient
}

/** 完整的探测输出（6/6 全填对） */
const GOOD_OUTPUT = JSON.stringify({
  姓名: '林小芸',
  所在城市: '成都市',
  学校: '四川大学',
  专业: '护理学',
  学历: '本科',
  毕业时间: '2017',
  公司: [],
  项目名称: [],
})

/** 塌陷输出（实测 MiniCPM5-2B 的形态：四个字段同时变空） */
const COLLAPSED_OUTPUT = JSON.stringify({
  姓名: '林小芸',
  所在城市: '成都市',
  学校: '',
  专业: '',
  学历: '',
  毕业时间: '',
  公司: [],
  项目名称: [],
})

// ── 1. 判定逻辑 ────────────────────────────────────────────

section('1. 单模型验证的判定')

{
  const r = await verifyModelFlow(fakeClient(() => GOOD_OUTPUT), { modelName: 'good' })
  check('正常输出 → passed', r.status === 'passed', `实际 ${r.status}：${r.diagnosis}`)
  check('得分是满分的', r.score === r.expectedFields, `${r.score}/${r.expectedFields}`)
  check('没有塌陷字段', r.collapsedFields.length === 0)
  check('消息面向小白（不含技术术语）', !/schema|GBNF|token/i.test(r.message), r.message)
}

{
  const r = await verifyModelFlow(fakeClient(() => COLLAPSED_OUTPUT), { modelName: 'bad' })
  check('塌陷输出 → collapsed', r.status === 'collapsed', `实际 ${r.status}：${r.diagnosis}`)
  check('塌陷字段被正确识别', r.collapsedFields.length === 4, `实际 ${r.collapsedFields.join('、')}`)
  check('得分低于满分', r.score < r.expectedFields)
  check('消息说明了后果（漏内容）', r.message.includes('漏'), r.message)
}

{
  // ★★★ 关键反向测试：探针调用失败（抛异常）
  //   绝不能被判成「模型不可用」
  const boom = {
    chat: async () => {
      throw new Error('连接超时')
    },
  } as unknown as LLMClient
  const r = await verifyModelFlow(boom, { modelName: 'timeout' })
  check(
    '探针抛异常 → inconclusive（不是 collapsed）',
    r.status === 'inconclusive',
    `实际 ${r.status}：${r.diagnosis}`,
  )
  check('不能把好模型误杀', r.status !== 'collapsed')
}

{
  // ★★★ 输出无法解析成 JSON → 也是 inconclusive
  const r = await verifyModelFlow(fakeClient(() => '这不是 JSON，是一段解释文字'), {
    modelName: 'garbage',
  })
  check(
    '输出无法解析 → inconclusive',
    r.status === 'inconclusive',
    `实际 ${r.status}：${r.diagnosis}`,
  )
}

// ── 2. 候选验证 ────────────────────────────────────────────

section('2. 候选验证：自动换模型')

{
  // 第一个塌陷，第二个正常 → 必须换到第二个
  let callIdx = 0
  const results = [COLLAPSED_OUTPUT, GOOD_OUTPUT]
  const started: string[] = []
  const stopped: string[] = []

  const r = await verifyCandidates(
    [
      { name: 'bad-model.gguf', path: '/models/bad-model.gguf' },
      { name: 'good-model.gguf', path: '/models/good-model.gguf' },
    ],
    async (path) => {
      started.push(path)
      const out = results[callIdx] ?? GOOD_OUTPUT
      callIdx++
      return fakeClient(() => out)
    },
    async (path) => {
      stopped.push(path)
    },
  )

  check('选中了第二个模型', r.chosen?.name === 'good-model.gguf', `实际 ${r.chosen?.name}`)
  check('两个候选都试过了', r.attempts.length === 2)
  check('第一个的判定是 collapsed', r.attempts[0].result.status === 'collapsed')
  check('塌陷的模型被停掉了', stopped.includes('/models/bad-model.gguf'))
  check('通过后没有多余的摘要', r.summary === '')
}

{
  // 全部塌陷 → 必须给出可操作的说明，且明确指出是「漏内容」
  let callIdx = 0
  const r = await verifyCandidates(
    [
      { name: 'bad1.gguf', path: '/models/bad1.gguf' },
      { name: 'bad2.gguf', path: '/models/bad2.gguf' },
    ],
    async () => {
      callIdx++
      return fakeClient(() => COLLAPSED_OUTPUT)
    },
  )

  check('全部失败 → chosen 为 null', r.chosen === null)
  check('摘要说明了漏内容', r.summary.includes('漏'), r.summary)
  check('摘要给了下一步动作', r.summary.includes('→'), r.summary)
  check('两个都试过了', r.attempts.length === 2)
}

{
  // ★★★ 关键反向测试：启动失败 ≠ 模型塌陷
  //   第一个模型启动失败（不是塌陷），第二个正常 → 必须换到第二个
  let callIdx = 0
  const r = await verifyCandidates(
    [
      { name: 'broken.gguf', path: '/models/broken.gguf' },
      { name: 'good.gguf', path: '/models/good.gguf' },
    ],
    async (path) => {
      if (path.includes('broken')) throw new Error('模型文件损坏')
      callIdx++
      return fakeClient(() => GOOD_OUTPUT)
    },
  )

  check('启动失败后仍能选到好模型', r.chosen?.name === 'good.gguf', `实际 ${r.chosen?.name}`)
  check(
    '启动失败记为 inconclusive（不是 collapsed）',
    r.attempts[0].result.status === 'inconclusive',
    `实际 ${r.attempts[0].result.status}`,
  )
}

{
  // 全部启动失败 → 摘要必须说「无法完成检测」而不是「模型漏内容」
  const r = await verifyCandidates([{ name: 'broken.gguf', path: '/models/broken.gguf' }], async () => {
    throw new Error('模型文件损坏')
  })
  check('全部启动失败 → chosen 为 null', r.chosen === null)
  check(
    '摘要说的是「无法完成检测」而不是「漏内容」',
    r.summary.includes('无法完成检测') && !r.summary.includes('漏掉内容'),
    r.summary,
  )
}

// ── 3. 探测样本的「反类型」约束 ─────────────────────────────

section('3. 探测样本的约束')

{
  const { DEFAULT_PROBE_TEXT, DEFAULT_PROBE_EXPECTED, DEFAULT_PROBE_EMPTY } = await import(
    '../app/src/orchestrator/model-compat.ts'
  )
  check('探测文本不是常见的「工程师简历」', !/工程师|Java|Python|后端/i.test(DEFAULT_PROBE_TEXT))
  check('探测文本里有陌生的领域', /护理|医院|护士/.test(DEFAULT_PROBE_TEXT))
  check(
    '期望字段与空字段不重叠',
    DEFAULT_PROBE_EXPECTED.every((f: string) => !DEFAULT_PROBE_EMPTY.includes(f)),
  )
  check(
    '空字段在探测文本里确实不存在',
    DEFAULT_PROBE_EMPTY.every(
      (f: string) =>
        !DEFAULT_PROBE_TEXT.includes('公司') && !DEFAULT_PROBE_TEXT.includes('项目'),
    ),
  )
}

// ── 汇总 ──────────────────────────────────────────────────

console.log(`\n${'─'.repeat(50)}`)
console.log(`通过 ${passed} · 失败 ${failed}`)
if (failed > 0) {
  console.log('\n✗ 有测试失败')
  process.exit(1)
}
console.log('✓ 全部通过')
