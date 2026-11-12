/**
 * ★★★★ 接线契约测试 —— 第十九轮新增
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【为什么这个文件存在】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★ 第十八轮的核心教训：
 *   「定义了但没接线 = 形同虚设」。
 *   `readAfterWrite` 定义了却从未被调用，测试全绿但保护从未生效。
 *
 * ★★★ 第十九轮要防的是它的**升级版**：
 *   「在前端另写一条平行执行路径」。
 *   那种情况下：
 *     - 测试（测 runner.ts）全绿 ✓
 *     - 产品（跑 main.ts 里那条简化路径）没有那七道关口 ✗
 *     - 没有任何信号提示出了问题
 *
 *   ★ 而这种错误**不会让任何测试失败** ——
 *     除非专门写测试去断言「接线关系」。
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【这个文件断言什么】
 * ═══════════════════════════════════════════════════════════════════
 *
 *   §1 静态契约：前端源码里**必须**出现某些调用
 *      （用源码文本断言 —— 因为「不出现」比「行为对」更重要）
 *
 *   §2 行为契约：注入假的 invoke，验证
 *      - 模型请求**真的**走了 invoke（而不是 WebView 的 fetch）
 *      - 文件读写**真的**走了 invoke（而不是 node:fs）
 *      - 校验事件**真的**能被用户看见
 *
 *   §3 反向契约：构造该失败的输入，确认**真的**失败
 *      （只会放行的自检是假保护 —— 第十八轮的教训）
 */

import { readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'

import {
  base64ToBytes,
  createNodeFileIO,
  createNodeScenarioSource,
  createTauriFileIO,
  createTauriScenarioSource,
  createTauriTransport,
  type BundledScenarioModules,
  type NodeFsLike,
} from '../app/src/orchestrator/host.ts'
import { isAbsolute, isWithin, normalize, resolve as pathResolve } from '../app/src/orchestrator/paths.ts'
import { translateEvent, type ScenarioProgress } from '../app/src/orchestrator/scenario-bridge.ts'
import { nodeFs } from './test_host.ts'

const ROOT = resolve(import.meta.dirname, '..')
const APP_SRC = join(ROOT, 'app/src')
const SCENARIOS_ROOT = join(ROOT, 'app/scenarios')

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

function section(title: string) {
  console.log(`\n=== ${title} ===`)
}

// ─────────────────────────────────────────────────────────────
// §1 静态契约：源码里必须出现的接线
// ─────────────────────────────────────────────────────────────

section('§1 静态契约：前端源码里的接线')

const mainSrc = readFileSync(join(APP_SRC, 'main.ts'), 'utf8')
const bridgeSrc = readFileSync(join(APP_SRC, 'orchestrator/scenario-bridge.ts'), 'utf8')
const hostSrc = readFileSync(join(APP_SRC, 'orchestrator/host.ts'), 'utf8')
const runnerSrc = readFileSync(join(APP_SRC, 'orchestrator/runner.ts'), 'utf8')
const toolsSrc = readFileSync(join(APP_SRC, 'orchestrator/tools.ts'), 'utf8')
// ★★★ 第三十二轮新增：界面 HTML 也要纳入契约检查 ★★★
//   → 「场景在引擎里能跑」不等于「用户能用到它」。
//   合同审查场景包、引擎、护栏、e2e 全部就绪，
//   却因为前端没接线而等于不存在 —— 所以界面接线必须被测试守住。
const htmlSrc = readFileSync(join(APP_SRC, 'index.html'), 'utf8')

check(
  '★ main.ts 引用了场景执行桥接层',
  mainSrc.includes('from \'./orchestrator/scenario-bridge.ts\''),
  'main.ts 没引用 scenario-bridge',
)
check(
  '★ main.ts 调用了 runScenario（不是自己 new Runner）',
  mainSrc.includes('runScenario(') && !mainSrc.includes('new Runner('),
  'main.ts 不该自己 new Runner',
)
check(
  '★ main.ts 用了 import.meta.glob 收集场景包',
  mainSrc.includes('import.meta.glob'),
  '场景包没被打进 bundle',
)
check(
  '★ main.ts 用了 Tauri 版场景源',
  mainSrc.includes('createTauriScenarioSource'),
)
check(
  '★ 桥接层调用了 Runner.run（校验关口的入口）',
  bridgeSrc.includes('runner.run('),
  '桥接层没调 run',
)
check(
  '★★ 桥接层没有自己实现校验逻辑',
  !bridgeSrc.includes('validateSchema') &&
    !bridgeSrc.includes('guardStructured') &&
    !bridgeSrc.includes('checkSanity') &&
    !bridgeSrc.includes('preflightInput'),
  '桥接层重复实现了校验 —— 那就是第二条执行路径',
)
check(
  '★ 桥接层把 RunnerEvent 翻译成用户能懂的事件',
  bridgeSrc.includes('translateEvent'),
)
check(
  '★ main.ts 展示了进度事件（校验提醒对用户可见）',
  mainSrc.includes('renderScenarioProgress') &&
    mainSrc.includes('scenario-progress'),
  '校验事件没有暴露给用户',
)
check(
  '★ main.ts 从 Rust 拿已授权目录（不由前端指定）',
  mainSrc.includes('granted_directories'),
  'grantedPaths 必须来自 Rust 侧的授权状态',
)

// ══════════════════════════════════════════════════════════════
// §1a 第二十八轮新增：多场景接线契约
// ══════════════════════════════════════════════════════════════
//
// ★★★ 为什么这一节必须存在：
//   前端此前只有「简历改写」一个场景，
//   它的输入项、按钮文案、输出文件名**全部写死在代码里**。
//   → 加第二个场景时，最省事的做法是照抄一遍。
//   → 而「照抄一遍」的必然后果是：两份代码里只改了一处，
//     用户在某个场景下会得到**另一个场景的行为** ——
//     而界面看起来完全正常（这正是本项目最讨厌的失败形态）。
//
// ★★ 所以这里把「多场景接线的正确形态」写成契约：
//   ① 场景清单集中在一张表里
//   ② 执行器是**通用**的（按 scenarioId 分发，不是写死一个）
//   ③ 每个场景有独立的输入面板与必填项判断
//   ④ 切换场景时清掉上一次的结果（否则会以为新场景也跑过了）

section('§1a 多场景接线契约（第二十八轮新增）')

{
  const htmlSrc = readFileSync(join(APP_SRC, 'index.html'), 'utf8')

  check(
    '★★ 场景清单集中在一张表里（不是散落在 if/else）',
    mainSrc.includes('const SCENARIOS: ScenarioUiConfig[]'),
    'main.ts 里找不到场景清单表',
  )
  check(
    '★★ 场景表里登记了 paper-polish',
    mainSrc.includes("id: 'paper-polish'"),
    '场景表里没有论文润色',
  )
  check(
    '★★ 执行器按场景 id 分发（不是写死 resume-rewrite）',
    mainSrc.includes('scenarioId: cfg.id'),
    '执行器里写死了场景 id',
  )
  check(
    '★★ 前端不再有「只服务简历」的执行函数',
    !mainSrc.includes('async function runResumeRewrite'),
    'runResumeRewrite 还在 —— 说明两个场景各跑各的',
  )
  // ★★★ 第三十二轮修正：断言「意图」而不是「实现细节」★★★
  //
  // ★ 原来断言的是源码里**必须出现**这一行：
  //     mainSrc.includes("currentScenarioId() === 'paper-polish'")
  //   → 这把测试焊死在了一种具体写法上。
  //   → 加第三个场景时，只要把 `currentScenarioId()` 换成局部变量 `id`，
  //     功能完全正确，测试却红了 —— 「测试测错了东西」。
  //
  // ★ 真正要保证的是**行为**：
  //   ① 必填项判断按场景走（不是写死某一个场景）
  //   ② 每个已接入界面的场景，在它的面板里都有对应的输入框
  //
  // → 改成断言「函数存在 + 按 id 分发」+「每个场景的输入控件都在 HTML 里」。
  check(
    '★★ 必填项判断按场景走',
    mainSrc.includes('function scenarioReady()') &&
      // ★ 按场景 id 分发的证据：多个场景 id 出现在判断里
      /currentScenarioId\(\)|id === 'paper-polish'|id === 'contract-review'/.test(mainSrc),
    '按钮可用性没有按场景区分',
  )
  // ★ 每个接入界面的场景，HTML 里都要有它的面板与输入控件
  for (const [scenarioId, controlId] of [
    ['resume-rewrite', 'in-resume-path'],
    ['paper-polish', 'in-paper-path'],
    ['contract-review', 'in-contract-path'],
  ] as const) {
    check(
      `★★ 场景「${scenarioId}」在界面里有输入控件`,
      htmlSrc.includes(`id="panel-${scenarioId}"`) && htmlSrc.includes(`id="${controlId}"`),
      `HTML 里找不到 panel-${scenarioId} 或 ${controlId}`,
    )
  }
  check(
    '★★ 切换场景时清掉上一次的结果与进度',
    mainSrc.includes('function switchScenario') &&
      mainSrc.includes('state.scenario.progress = []'),
    '切换场景后还留着上一次的进度 —— 用户会以为新场景也跑过了',
  )
  check(
    '★★ 界面上有场景切换器',
    htmlSrc.includes('scenario-tabs') && htmlSrc.includes('data-scenario="paper-polish"'),
    'index.html 里没有场景切换按钮',
  )
  check(
    '★★ 论文润色有独立的输入面板',
    htmlSrc.includes('id="panel-paper-polish"') &&
      htmlSrc.includes('id="in-paper-path"'),
    '论文润色没有自己的文件选择',
  )
  check(
    '★★★ 论文润色面板说清了「不会改什么」（护栏对用户可见）',
    htmlSrc.includes('不会做什么') && htmlSrc.includes('不改你的论点'),
    '界面没告诉用户哪些内容不会被改 —— 用户不敢用',
  )
  check(
    '★★ 论文场景的步骤有中文名（不是英文 step id）',
    bridgeSrc.includes("polish_paragraphs: '逐段润色'") &&
      bridgeSrc.includes("split_paper: '拆分论文段落'"),
    '论文场景的步骤没登记中文名 —— 用户会看到英文 id',
  )
}

// ★★★ 关键的反向断言：orchestrator 里不能有顶层 node: import
section('§1b 反向契约：orchestrator 不能依赖 node 内置模块')

{
  const files = readdirSync(join(APP_SRC, 'orchestrator')).filter((f) => f.endsWith('.ts'))
  const offenders: string[] = []
  for (const f of files) {
    const src = readFileSync(join(APP_SRC, 'orchestrator', f), 'utf8')
    // ★ 只查**顶层** import（行首的 import ... from 'node:...'）
    //   注释里的示例不算。
    if (/^import\s+[^;]*from\s+'node:/m.test(src)) {
      offenders.push(f)
    }
  }
  check(
    '★★★ orchestrator 目录无顶层 node: import（否则浏览器打包必炸）',
    offenders.length === 0,
    offenders.join(', '),
  )
}

// ─────────────────────────────────────────────────────────────
// §2 行为契约：注入假的 invoke，验证真的走 invoke
// ─────────────────────────────────────────────────────────────

section('§2 行为契约：Tauri 宿主实现走 invoke（不碰 node:fs）')

{
  const calls: { cmd: string; args?: Record<string, unknown> }[] = []
  const fakeInvoke = async <T,>(cmd: string, args?: Record<string, unknown>): Promise<T> => {
    calls.push({ cmd, args })
    if (cmd === 'read_authorized_file') {
      return { content: '简历正文内容', truncated: false } as T
    }
    if (cmd === 'write_authorized_file') return 12 as T
    if (cmd === 'file_size') return 100 as T
    return {} as T
  }

  const io = createTauriFileIO(fakeInvoke)

  const content = await io.read('/tmp/a.txt')
  check('★ 读文件走 invoke', content === '简历正文内容', content)
  check('★ 读文件调用的是 read_authorized_file', calls[0]?.cmd === 'read_authorized_file', calls[0]?.cmd)

  await io.write('/tmp/b.txt', '内容')
  check('★ 写文件走 invoke', calls[1]?.cmd === 'write_authorized_file', calls[1]?.cmd)

  const size = await io.size('/tmp/c.txt')
  check('★ 取大小走 invoke', calls[2]?.cmd === 'file_size', calls[2]?.cmd)
  check('★ 取大小返回值正确', size === 100, String(size))
}

section('§2b 行为契约：模型请求走 invoke（绕开系统代理）')

{
  const calls: string[] = []
  const fakeInvoke = async <T,>(cmd: string): Promise<T> => {
    calls.push(cmd)
    return {
      choices: [{ message: { content: '{"姓名":"张三"}' }, finish_reason: 'stop' }],
    } as T
  }

  const transport = createTauriTransport(fakeInvoke)
  const body = { model: 'local', messages: [{ role: 'user', content: 'hi' }] }
  const res = await transport.post(body)

  check('★ 模型请求走 invoke 的 llm_chat', calls[0] === 'llm_chat', calls[0])
  check('★ 响应原样返回', (res as never as { choices: unknown[] }).choices.length === 1)
  check('★ 传输层声明了超时', transport.timeoutMs === 120_000, String(transport.timeoutMs))
}

section('§2c 行为契约：Tauri 场景源按 scenarios/<id>/<路径> 定位')

{
  // ★★★ 形态①：**Vite 真实形态** —— 带 `import: 'default'` 时，
  //   `import.meta.glob` 返回的模块**本身就是字符串**，没有 `.default`。
  //   第三十三轮实机踩的就是这个：代码按 `{default: string}` 取，
  //   真实环境拿到 undefined，YAML 解析报
  //   `Cannot read properties of undefined (reading 'length')`。
  //
  //   ★★★ 之前这里写的假 glob 返回 `{ default: '...' }` ——
  //   **测试自己造了一个与 Vite 真实行为不符的形态**，
  //   于是永远测不到「产品跑的是 B、测试跑的是 A」。
  //   → 现在两种形态都必须测。
  const bundledReal: BundledScenarioModules = {
    '../scenarios/resume-rewrite/manifest.yaml': async () => 'id: resume-rewrite',
    '../scenarios/resume-rewrite/schemas/profile.json': async () => '{}',
    '../scenarios/contract-review/manifest.yaml': async () => 'id: contract-review',
  }
  const sourceReal = createTauriScenarioSource(bundledReal)
  const manifestReal = await sourceReal.readText('resume-rewrite', 'manifest.yaml')
  check('★★★ Vite 真实形态（模块即字符串）能读到场景清单',
    manifestReal.includes('resume-rewrite'), manifestReal)

  // 形态②：模块命名空间（不写 `import` 选项时 Vite 的形态）
  const bundled: BundledScenarioModules = {
    '../../scenarios/resume-rewrite/manifest.yaml': async () => ({ default: 'id: resume-rewrite' }),
    '../../scenarios/resume-rewrite/schemas/profile.json': async () => ({ default: '{}' }),
    '../../scenarios/contract-review/manifest.yaml': async () => ({ default: 'id: contract-review' }),
  }
  const source = createTauriScenarioSource(bundled)

  const manifest = await source.readText('resume-rewrite', 'manifest.yaml')
  check('★ 能读到场景清单', manifest.includes('resume-rewrite'), manifest)

  const ids = await source.listScenarioIds()
  check('★ 能列出场景 id', ids.join(',') === 'contract-review,resume-rewrite', ids.join(','))

  // ★ 反向：不存在 的文件必须报错，而不是返回空串
  let threw = false
  try {
    await source.readText('resume-rewrite', 'schemas/nope.json')
  } catch {
    threw = true
  }
  check('★★ 读不存在的场景文件会报错（不静默返回空）', threw)

  // ★★★ 反向：形态不对必须**报错**，不能返回 undefined。
  //   若这里返回 undefined，下游 YAML 解析会报出与真实原因无关的错误
  //   （实测：`Cannot read properties of undefined (reading 'length')`）。
  const badSource = createTauriScenarioSource({
    '../scenarios/resume-rewrite/manifest.yaml': async () => ({ nope: 'x' }),
  })
  let threwBad = false
  let badMsg = ''
  try {
    await badSource.readText('resume-rewrite', 'manifest.yaml')
  } catch (e) {
    threwBad = true
    badMsg = (e as Error).message
  }
  check('★★★ 模块形态不对时必须报错（而不是返回 undefined）', threwBad, badMsg)
  check('★★ 形态错误的提示要指向 import.meta.glob 的 import 选项',
    badMsg.includes('import'), badMsg)
}

// ─────────────────────────────────────────────────────────────
// §3 进度事件翻译 —— 校验必须对用户可见
// ─────────────────────────────────────────────────────────────

section('§3 校验事件必须对用户可见')

{
  const retry = translateEvent({
    type: 'step_retry',
    stepId: 'extract_profile',
    message: '步骤 extract_profile 第 1 次重试',
    detail: '输出内容只有原文的 2%',
  })
  check('★ 重试被翻译成小白能懂的话', retry.message.includes('重新生成'), retry.message)
  check('★ 重试有 warn 级别（醒目）', retry.level === 'warn', retry.level)
  check('★ 重试的细节被保留', (retry.detail ?? '').includes('2%'), retry.detail)

  const warn = translateEvent({
    type: 'check_warn',
    stepId: 'rewrite',
    message: '输入检查有提醒',
    detail: '输出内容只有原文的 20%，信息量偏少',
  })
  check('★ 校验提醒可见', warn.level === 'warn', warn.level)
  check('★ 校验提醒带细节', (warn.detail ?? '').includes('20%'), warn.detail)

  const fail = translateEvent({
    type: 'check_fail',
    message: '结果一致性检查未通过',
    detail: '工作经历条数不一致',
  })
  check('★ 校验拦截可见', fail.level === 'error', fail.level)
  check('★ 拦截文案说清「不会给你不合格结果」',
    fail.message.includes('拦下') || fail.message.includes('不会'), fail.message)

  const ok = translateEvent({ type: 'scenario_end', message: '场景执行完成' })
  check('★ 完成事件是 ok 级别', ok.level === 'ok', ok.level)

  // ★★ 步骤 id 必须翻译成中文 —— 小白看不懂 extract_profile
  const start = translateEvent({ type: 'step_start', stepId: 'read_resume' })
  check('★ 步骤 id 翻译成中文', start.message.includes('读取文件'), start.message)

  const start2 = translateEvent({ type: 'step_start', stepId: 'rewrite' })
  check('★ 改写步骤翻译成中文', start2.message.includes('改写'), start2.message)
}

// ─────────────────────────────────────────────────────────────
// §4 跨平台路径（浏览器端不能依赖 node:path）
// ─────────────────────────────────────────────────────────────

section('§4 跨平台路径工具')

{
  check('★ POSIX 绝对路径', isAbsolute('/Users/foo/a.txt'))
  check('★ Windows 绝对路径（反斜杠）', isAbsolute('C:\\Users\\foo\\a.txt'))
  check('★ Windows 绝对路径（正斜杠）', isAbsolute('C:/Users/foo/a.txt'))
  check('★ 相对路径被拒', !isAbsolute('a.txt'))
  check('★ 驱动器相对路径被拒', !isAbsolute('C:a.txt'))

  check('★ 归一化消解 ..', normalize('/a/b/../c') === '/a/c', normalize('/a/b/../c'))
  check('★ 归一化消解 .', normalize('/a/./b') === '/a/b', normalize('/a/./b'))
  check('★ 归一化消解多余斜杠', normalize('/a//b') === '/a/b', normalize('/a//b'))
  check('★ Windows 盘符归一化', normalize('C:\\a\\b') === 'C:/a/b', normalize('C:\\a\\b'))

  check('★ 同目录内', isWithin('/a/b/c.txt', '/a/b'))
  check('★ 目录本身', isWithin('/a/b', '/a/b'))
  check('★★ 相似前缀不算在内', !isWithin('/a/b2/c.txt', '/a/b'))
  check('★★ 父目录不算在内', !isWithin('/a/c.txt', '/a/b'))
  check('★★ 归一化后仍在内', isWithin('/a/b/../b/c.txt', '/a/b'))
}

// ─────────────────────────────────────────────────────────────
// §5 Node 宿主实现与 Tauri 宿主实现的接口一致性
// ─────────────────────────────────────────────────────────────

section('§5 两个宿主实现遵守同一套接口')

{
  const nodeIo = createNodeFileIO(nodeFs, { dirname: (p) => p.replace(/[\\/][^\\/]*$/, '') })
  const tauriIo = createTauriFileIO(async () => ({}) as never)

  check('★ 两个 FileIO 都有 read/write/size',
    ['read', 'write', 'size'].every((m) =>
      typeof (nodeIo as never as Record<string, unknown>)[m] === 'function' &&
      typeof (tauriIo as never as Record<string, unknown>)[m] === 'function'))

  // ★★ 第二十九轮：二进制读取（.docx 支持）
  //
  // ★ 两个宿主都必须实现 readBinary ——
  //   只实现一个 = 另一个宿主上 .docx 功能**静默不可用**，
  //   而用户看到的错误信息会让人以为是文件的问题。
  check('★★ 两个 FileIO 都实现了 readBinary（.docx 支持）',
    typeof (nodeIo as never as Record<string, unknown>)['readBinary'] === 'function' &&
      typeof (tauriIo as never as Record<string, unknown>)['readBinary'] === 'function')

  // ★★ base64 解码必须跨宿主行为一致（纯函数，不依赖 Buffer/atob）
  {
    // ★ 12 个 base64 字符 → 9 字节（4 字符 → 3 字节，最后一组补齐）
    //   'UEsDBAD//3CA' 解出来是 50 4B 03 04 ... 即 ZIP 文件头
    const b64 = 'UEsDBAD//3CA'
    const decoded = base64ToBytes(b64)
    check('★★★ base64 解码不依赖 Buffer / atob（两个宿主行为一致）',
      decoded.length === 9 && decoded[0] === 0x50 && decoded[1] === 0x4b && decoded[2] === 0x03,
      `解出 ${decoded.length} 字节: ${Array.from(decoded.slice(0, 4))}`)
    check('★★ base64 解码对非字母表字符是宽容的（换行/空格）',
      base64ToBytes('UEsD\nBAD//3CA').length === 9,
      `实际 ${base64ToBytes('UEsD\nBAD//3CA').length}`)
  }

  // ★★ Tauri 宿主的 readBinary 必须走 invoke（不能绕过 Rust 的授权检查）
  {
    const calls: string[] = []
    const io2 = createTauriFileIO(async <T,>(cmd: string): Promise<T> => {
      calls.push(cmd)
      return { data: 'UEsDBA==', size: 6 } as T
    })
    const bin = await io2.readBinary!('/tmp/a.docx')
    check('★★★ Tauri 的二进制读取走 invoke（落在 Rust 授权检查内）',
      calls.includes('read_authorized_binary'), calls.join(','))
    check('★★ Tauri 的二进制读取能拿到字节', bin.length === 6, `实际 ${bin.length}`)
  }

  const nodeSource = createNodeScenarioSource(nodeFs, { resolve: pathResolve }, SCENARIOS_ROOT)
  const tauriSource = createTauriScenarioSource({})
  check('★ 两个 ScenarioSource 都有 readText/listScenarioIds',
    typeof nodeSource.readText === 'function' &&
      typeof nodeSource.listScenarioIds === 'function' &&
      typeof tauriSource.readText === 'function' &&
      typeof tauriSource.listScenarioIds === 'function')

  // ★ Node 场景源必须能真的列出场景
  const ids = await nodeSource.listScenarioIds()
  check('★ Node 场景源能列出 resume-rewrite', ids.includes('resume-rewrite'), ids.join(','))
}

// ─────────────────────────────────────────────────────────────
// §6 反向契约：构造该失败的输入，确认真的失败
// ─────────────────────────────────────────────────────────────

section('§6 反向契约：该拒的必须拒（只会放行的自检是假保护）')

{
  // ① 未授权目录 → 必须拒
  let denied = false
  try {
    const io = createTauriFileIO(async <T,>(cmd: string, args?: Record<string, unknown>): Promise<T> => {
      if (cmd === 'file_size') return -1 as T
      return {} as T
    })
    const size = await io.size('/etc/passwd')
    denied = size === -1
  } catch {
    denied = true
  }
  check('★ 未授权路径拿不到大小', denied)

  // ② 相似前缀目录 → 必须判为「不在内」
  check('★★ /tmp/x2 不在 /tmp/x 内', !isWithin('/tmp/x2/a.txt', '/tmp/x'))

  // ③ 穿越写法 → 归一化后必须落到目录外
  check('★★ 穿越到目录外被识别', !isWithin('/a/b/../../etc/passwd', '/a/b'))

  // ④ 空字符串路径
  check('★★ 空路径不是绝对路径', !isAbsolute(''))

  // ⑤ Node 场景源读不存在的文件 → 必须抛错
  const src = createNodeScenarioSource(nodeFs, { resolve: pathResolve }, SCENARIOS_ROOT)
  let threw = false
  try {
    await src.readText('resume-rewrite', 'prompts/nope.tmpl')
  } catch {
    threw = true
  }
  check('★ Node 场景源读不存在的文件会抛错', threw)
}

// ─────────────────────────────────────────────────────────────
// §7 宿主抽象没有把「安全边界」留在 TS 侧
// ─────────────────────────────────────────────────────────────

section('§7 产品运行时的文件访问必须经 Rust 授权检查')

{
  const tauriSrc = readFileSync(join(APP_SRC, 'orchestrator/host.ts'), 'utf8')
  check('★ Tauri 版 IO 全部走 invoke',
    tauriSrc.includes("'read_authorized_file'") &&
      tauriSrc.includes("'write_authorized_file'") &&
      tauriSrc.includes("'file_size'"),
  )

  // ★ Rust 侧必须真的做授权检查
  const permSrc = readFileSync(join(ROOT, 'app/src-tauri/src/permission.rs'), 'utf8')
  check('★★ Rust 侧有授权检查（is_granted / check）',
    permSrc.includes('fn is_granted') && permSrc.includes('fn check'))

  const cmdSrc = readFileSync(join(ROOT, 'app/src-tauri/src/commands.rs'), 'utf8')
  check('★★ Rust 侧 llm_chat 用 .no_proxy()（绕过系统代理）',
    cmdSrc.includes('.no_proxy()'),
    'llm_chat 没走 no_proxy —— 简历原文可能被转发给代理服务器',
  )
  check('★★ Rust 侧 llm_chat 有回环地址不变量',
    cmdSrc.includes('is_loopback_url'),
  )
  check('★★ Rust 侧有 file_size 命令',
    cmdSrc.includes('pub fn file_size'),
  )
  check('★★ Rust 侧有 pick_file 命令',
    cmdSrc.includes('pub fn pick_file'),
  )

  const mainRs = readFileSync(join(ROOT, 'app/src-tauri/src/main.rs'), 'utf8')
  check('★★ 命令已注册到 invoke_handler',
    mainRs.includes('commands::llm_chat') &&
      mainRs.includes('commands::file_size') &&
      mainRs.includes('commands::pick_file'),
  )
}

// ─────────────────────────────────────────────────────────────

console.log('\n' + '='.repeat(52))
console.log(`通过 ${pass} / 失败 ${fail}`)
console.log('='.repeat(52))
if (fail > 0) process.exit(1)
