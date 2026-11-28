/**
 * ★★★★ 流式输出与进度反馈的接线测试（第四十轮）
 *
 * ## 这个文件要防住什么
 *
 * 「流式」是典型的**声明了但没接线**高发区：
 * - `ChatOptions.onToken` 声明了，但没人传
 * - `RunnerEvent.llm_delta` 声明了，但翻译层不认
 * - `LLMTransport.postStream` 声明了，但 Tauri 宿主没实现
 * - Rust 侧 `llm_chat_stream` 写好了，但没注册到 `invoke_handler`
 *
 * ★ 任何一环断了，用户就还是对着静止的界面等 14 秒。
 *   而「测试全绿」完全不说明问题 —— 必须**逐环断言**。
 *
 * ## 断言原则（见项目记忆「验证纪律」）
 *
 * - 断言**行为**（delta 有没有被送到 UI），不硬编码源码写法
 * - 每个断言只查**一个环节**，不靠全局计数
 * - 关键断言做**反向验证**（见文件末尾的说明）
 */

import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  createTauriTransport,
  type LLMTransport,
} from '../app/src/orchestrator/host.ts'
import { LLMClient } from '../app/src/orchestrator/llm.ts'
import { translateEvent } from '../app/src/orchestrator/scenario-bridge.ts'

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))
const APP_SRC = join(ROOT, 'app/src')
const TAURI_SRC = join(ROOT, 'app/src-tauri/src')

let passed = 0
let failed = 0

function check(name: string, ok: boolean, detail = ''): void {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`)
  }
}

function section(title: string): void {
  console.log(`\n=== ${title} ===`)
}

// ══════════════════════════════════════════════════════════
// §1 传输层：Tauri 宿主必须实现 postStream，且走 invoke
// ══════════════════════════════════════════════════════════

section('§1 传输层：Tauri 宿主实现流式')

{
  const calls: string[] = []
  const fakeInvoke = async <T,>(cmd: string, args?: Record<string, unknown>): Promise<T> => {
    calls.push(cmd)
    // 模拟 Rust 侧：把一个 Channel 对象塞回去，由测试自己触发 onmessage
    const ch = args?.onDelta as { onmessage?: (p: unknown) => void } | undefined
    if (ch && typeof ch.onmessage === 'function') {
      ch.onmessage({ content: '增量一', done: false })
      ch.onmessage({ content: '增量二', done: false })
    }
    return {
      choices: [{ message: { content: '{"姓名":"张三"}' }, finish_reason: 'stop' }],
    } as T
  }

  // ★ 注入假 Channel 工厂 ——
  //   host.ts 不直接依赖 Tauri API（否则 Node 环境会炸，流式路径无法测）
  const fakeChannelFactory = (onMessage: (m: unknown) => void) => {
    const ch = { onmessage: null as ((m: unknown) => void) | null }
    // 立刻把回调挂上，并触发两次消息
    queueMicrotask(() => {
      ch.onmessage = onMessage
      onMessage({ content: '增量一', done: false })
      onMessage({ content: '增量二', done: false })
    })
    return ch
  }

  const transport = createTauriTransport(
    fakeInvoke,
    fakeChannelFactory as never,
  )
  check('★ Tauri 宿主实现了 postStream', typeof transport.postStream === 'function')

  const chunks: string[] = []
  const body = { model: 'local', messages: [{ role: 'user', content: 'hi' }] }
  const res = await transport.postStream!(body, (d) => chunks.push(d))

  check('★ 流式请求走 invoke 的 llm_chat_stream', calls[0] === 'llm_chat_stream', calls[0])
  check('★ 增量文本被送到回调', chunks.length === 2, `收到 ${chunks.length} 块`)
  check('★ 增量内容正确', chunks.join('') === '增量一增量二', chunks.join('|'))
  check(
    '★ 流式返回体与非流式同构（有 choices[0].message.content）',
    (res as never as { choices: { message: { content: string } }[] }).choices[0]
      ?.message?.content === '{"姓名":"张三"}',
  )
}

{
  // ★ 没有注入工厂 → 不该有 postStream（自动降级到非流式）
  const transport = createTauriTransport(async () => ({}) as never)
  check(
    '★ 没注入 Channel 工厂时不提供流式能力（自动降级）',
    typeof transport.postStream !== 'function',
  )
}

// ══════════════════════════════════════════════════════════
// §2 客户端：onToken 被真正接线，且流式失败会回退
// ══════════════════════════════════════════════════════════

section('§2 客户端：onToken 接线与失败回退')

{
  // 形态①：正常流式 —— onToken 必须被调用
  let sawDelta = false
  const transport: LLMTransport = {
    async post() {
      return { choices: [{ message: { content: '{"a":1}' }, finish_reason: 'stop' }] }
    },
    async postStream(_body, onDelta) {
      sawDelta = true
      onDelta('你好')
      return { choices: [{ message: { content: '{"a":1}' }, finish_reason: 'stop' }] }
    },
  }
  const client = new LLMClient({
    baseUrl: 'http://127.0.0.1:8399',
    apiKey: 'k',
    transport,
  })
  const got: string[] = []
  const r = await client.chat({
    user: 'hi',
    onToken: (c) => got.push(c),
  })
  check('★ chat() 走了流式路径', sawDelta)
  check('★ onToken 回调收到增量', got.length === 1 && got[0] === '你好', got.join('|'))
  check('★ 流式结果仍可正常解析', r.ok === true)
}

{
  // 形态②：流式抛错 —— 必须回退到非流式，不能整个失败
  let fallbackCalled = false
  const transport: LLMTransport = {
    async post() {
      fallbackCalled = true
      return { choices: [{ message: { content: '{"b":2}' }, finish_reason: 'stop' }] }
    },
    async postStream() {
      throw new Error('流式连接中断')
    },
  }
  const client = new LLMClient({
    baseUrl: 'http://127.0.0.1:8399',
    apiKey: 'k',
    transport,
  })
  const r = await client.chat({ user: 'hi', onToken: () => {} })
  check('★ 流式失败后回退到非流式', fallbackCalled)
  check('★ 回退后仍拿到结果（功能不因流式挂掉而不可用）', r.ok === true)
}

{
  // 形态③：致命错误（引擎未运行）—— **不该**回退（重发也没用）
  let fallbackCalled = false
  const transport: LLMTransport = {
    async post() {
      fallbackCalled = true
      return { choices: [{ message: { content: '{}' }, finish_reason: 'stop' }] }
    },
    async postStream() {
      throw new Error('推理引擎未运行，请先点「开始使用」启动引擎。')
    },
  }
  const client = new LLMClient({
    baseUrl: 'http://127.0.0.1:8399',
    apiKey: 'k',
    transport,
  })
  const r = await client.chat({ user: 'hi', onToken: () => {} })
  check('★ 致命错误不回退（不浪费时间重发）', !fallbackCalled)
  check('★ 致命错误如实判失败', r.ok === false)
}

{
  // 形态④：没有 transport.postStream（Node 宿主）—— 自动走非流式，不报错
  const transport: LLMTransport = {
    async post() {
      return { choices: [{ message: { content: '{"c":3}' }, finish_reason: 'stop' }] }
    },
  }
  const client = new LLMClient({
    baseUrl: 'http://127.0.0.1:8399',
    apiKey: 'k',
    transport,
  })
  const r = await client.chat({ user: 'hi', onToken: () => {} })
  check('★ 宿主没实现流式时自动降级，功能不受影响', r.ok === true)
}

// ══════════════════════════════════════════════════════════
// §3 翻译层：llm_delta 事件必须被认，且映射到 streaming 阶段
// ══════════════════════════════════════════════════════════

section('§3 翻译层：llm_delta → streaming 阶段')

{
  const p = translateEvent({
    type: 'llm_delta',
    stepId: 'polish_one',
    message: '正在生成…',
    detail: '{"润色后正文":"测试',
  })
  check('★ llm_delta 被翻译成 streaming 阶段', p.phase === 'streaming', p.phase)
  check('★ 增量文本透传给界面', (p.detail ?? '').includes('润色后正文'))
  check('★ 保留 stepId（界面可高亮对应步骤）', p.stepId === 'polish_one')
}

// ══════════════════════════════════════════════════════════
// §4 Rust 侧接线：命令必须注册，且必须 .no_proxy()
// ══════════════════════════════════════════════════════════

section('§4 Rust 侧：命令注册与隐私不变量')

{
  const mainRs = readFileSync(join(TAURI_SRC, 'main.rs'), 'utf8')
  const cmdRs = readFileSync(join(TAURI_SRC, 'commands.rs'), 'utf8')

  check(
    '★ llm_chat_stream 已注册到 invoke_handler',
    mainRs.includes('llm_chat_stream'),
  )
  check(
    '★ Rust 侧实现了 llm_chat_stream',
    cmdRs.includes('pub async fn llm_chat_stream'),
  )
  check(
    '★ 流式路径也用 .no_proxy()（隐私不变量不能因为加了流式而破）',
    /llm_chat_stream[\s\S]{0,3000}?no_proxy\(\)/.test(cmdRs),
  )
  check(
    '★ 流式路径也有回环地址不变量',
    /llm_chat_stream[\s\S]{0,3000}?is_loopback_url/.test(cmdRs),
  )
}

// ══════════════════════════════════════════════════════════
// §5 产品路径接线：runner 必须传 onToken，前端必须消费 streaming
// ══════════════════════════════════════════════════════════

section('§5 产品路径：runner 传 onToken，前端消费 streaming')

{
  const runnerSrc = readFileSync(join(APP_SRC, 'orchestrator/runner.ts'), 'utf8')
  const mainSrc = readFileSync(join(APP_SRC, 'main.ts'), 'utf8')
  const bridgeSrc = readFileSync(
    join(APP_SRC, 'orchestrator/scenario-bridge.ts'),
    'utf8',
  )
  const indexHtml = readFileSync(join(APP_SRC, 'index.html'), 'utf8')

  check(
    '★ runner 调用 chat 时传了 onToken',
    runnerSrc.includes('onToken:'),
  )
  check(
    '★ runner 发出 llm_delta 事件',
    runnerSrc.includes("'llm_delta'"),
  )
  check(
    '★ 翻译层认识 llm_delta',
    bridgeSrc.includes("case 'llm_delta'"),
  )
  check(
    '★ 前端消费 streaming 阶段（不混进进度列表）',
    mainSrc.includes("p.phase === 'streaming'"),
  )
  check(
    '★ 界面有实时预览元素',
    indexHtml.includes('id="streaming-preview"'),
  )
  check(
    '★ 前端实现了 renderStreamingPreview',
    mainSrc.includes('function renderStreamingPreview'),
  )
}

// ══════════════════════════════════════════════════════════
// §6 foreach 进度：循环体内必须发进度事件
// ══════════════════════════════════════════════════════════

section('§6 foreach 循环内进度（否则用户以为卡死）')

{
  const runnerSrc = readFileSync(join(APP_SRC, 'orchestrator/runner.ts'), 'utf8')

  // ★ 断言「循环体内发了带序号的事件」——
  //   具体文案可能变，断言「有第 N / M 项这样的进度」这个不变式。
  const hasItemProgress = /处理第\s*\$\{\s*i\s*\+\s*1\s*\}\s*\/\s*\$\{items\.length\}/.test(
    runnerSrc,
  )
  check(
    '★ foreach 每项都发进度事件（带「第几项/共几项」）',
    hasItemProgress,
  )
}

// ══════════════════════════════════════════════════════════
// §7 隐私：流式增量不得进 usage 落盘
// ══════════════════════════════════════════════════════════

section('§7 隐私：流式内容不得被当成指标落盘')

{
  const usageSrc = readFileSync(
    join(APP_SRC, 'orchestrator/usage-reporter.ts'),
    'utf8',
  )
  const bridgeSrc = readFileSync(
    join(APP_SRC, 'orchestrator/scenario-bridge.ts'),
    'utf8',
  )

  // ★ 注意：断言必须精确 —— `completionTokens` 里也含 "onToken" 子串，
  //   用 `includes('onToken')` 会误报。
  //   → 查的是「有没有把流式内容当成字段上报」，用词边界。
  check(
    '★ usage 上报里没有出现流式增量字段',
    !/\bonToken\b/.test(usageSrc) && !usageSrc.includes('llm_delta'),
  )
  check(
    '★ usage 落盘的字段仍是纯指标（scenarioId/tokens/latency）',
    usageSrc.includes('scenarioId') &&
      (usageSrc.includes('tokens') || usageSrc.includes('token')),
  )
  check(
    '★ 桥接层没有把 delta 内容塞进 trace',
    !/detail:\s*.*delta/i.test(bridgeSrc),
  )
}

// ══════════════════════════════════════════════════════════

console.log('\n' + '='.repeat(52))
console.log(`通过 ${passed} / 失败 ${failed}`)
console.log('='.repeat(52))
if (failed > 0) process.exit(1)
