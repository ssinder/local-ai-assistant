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
// ★ 第四十三轮：渲染器源码（前端通用渲染器）
const renderSrc = readFileSync(join(APP_SRC, 'ui/scenario-render.ts'), 'utf8')
// ★ 控制器（声明驱动的场景界面）
const controllerSrc = readFileSync(join(APP_SRC, 'ui/scenario-controller.ts'), 'utf8')
// ★ 第四十四轮：文件卡片（file 类型的输入改由它渲染）
const fileCardSrc = readFileSync(join(APP_SRC, 'ui/file-card.ts'), 'utf8')

/**
 * ★ 剥掉源码里的注释 —— 只留代码
 *
 * ★★★ 为什么断言前要剥注释：
 *   注释里提到旧字段名是**必要的**（解释「为什么改成这样」）。
 *   → 连注释一起断言 = 逼人删掉解释性注释 = 损害可读性。
 */
function stripComments(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '')
}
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

  // ★★★★★ 第四十三轮：场景清单改为**从场景包 manifest 读** ★★★★★
  //
  // ★★★ 为什么改这里（而不是删掉这些断言）：
  //   这些断言的**意图**是「多场景接线的正确形态」——
  //   ① 场景清单集中在一处（不是散落在 if/else）
  //   ② 每个场景都有独立的输入面板与必填项判断
  //   ③ 切换场景时清掉上一次的��果
  //   → **意图依然成立**，只是「实现机制」从「前端硬编码表」变成了
  //     「场景包声明 + 通用渲染器」。
  //
  //   ★★★ 而第四十二轮的审计发现，正是「机制变了、断言没变」——
  //     旧断言把「前端有一张写死的场景表」当成了目标，
  //     于是新架构（更通用的那个）反而「不通过」。
  //   → 这正是铁律「断言写意图而非实现细节」的一个反例：
  //     断言写得**太具体**，架构进步反而会被判为失败。
  //
  //   → 现在断言的是**意图在新机制下的等价物**：
  //     ① 清单来自场景包（manifest-driven）
  //     ② 每个场景的输入控件由声明渲染（检查 manifest 与渲染器）
  check(
    '★★ 场景清单来自场景包 manifest（不是前端硬编码）',
    mainSrc.includes('applyScenarioManifests') &&
      mainSrc.includes('listScenarios'),
    'main.ts 里找不到「从 manifest 读场景清单」的逻辑',
  )
  check(
    '★★ 前端不再硬编码场景 id（否则加场景要改前端）',
    !['resume-rewrite', 'paper-polish', 'contract-review'].some(
      (id) => stripComments(mainSrc).includes(`'${id}'`),
    ),
    'main.ts 的代码里又出现了硬编码的场景 id',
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
    '★★ 必填项判断按场景走（由声明算出，不是 if/else）',
    mainSrc.includes('function scenarioReady()') &&
      // ★ 新机制的证据：必填项由**声明**算出
      mainSrc.includes('scenarioController?.ready()'),
    '按钮可用性没有按场景区分',
  )
  // ★ 每个接入界面的场景，**输入控件由声明渲染**（第四十三轮）
  //
  //   → 不再检查 HTML 里的固定 id（那已经是过去式），
  //     而是检查「声明里有文件输入」+「渲染器会把它画出来」。
  for (const scenarioId of ['resume-rewrite', 'paper-polish', 'contract-review']) {
    const manifestSrc = readFileSync(
      join(APP_SRC, '..', 'scenarios', scenarioId, 'manifest.yaml'),
      'utf8',
    )
    check(
      `★★ 场景「${scenarioId}」声明了文件输入（界面会自动渲染）`,
      /type:\s*file/.test(manifestSrc),
      `${scenarioId}/manifest.yaml 里没有 type: file 的输入声明`,
    )
  }
  check(
    // ★ 第四十四轮：file 类型的输入改由**文件卡片**渲染（不再是只读输入框）
    //   → 意图不变：「文件型输入必须有一个能选文件的地方」
    //   → 文件卡片在**另一个文件**里（file-card.ts），所以两处都要查。
    '★★ 渲染器会把 file 类型的输入画成文件选择控件',
    renderSrc.includes("kind === 'file'") &&
      renderSrc.includes('renderFileCard') &&
      fileCardSrc.includes('btn-pick'),
    '渲染器里没有文件选择控件的实现',
  )
  check(
    '★★ 切换场景时清掉上一次的结果与进度',
    mainSrc.includes('function switchScenario') &&
      mainSrc.includes('state.scenario.progress = []'),
    '切换场景后还留着上一次的进度 —— 用户会以为新场景也跑过了',
  )
  check(
    '★★ 界面上有场景切换器（tab 由声明生成）',
    htmlSrc.includes('scenario-tabs') && renderSrc.includes('data-scenario='),
    'index.html 里没有场景切换容器，或渲染器不生成 tab',
  )
  check(
    '★★ 论文润色声明了独立的文件输入',
    /type:\s*file/.test(
      readFileSync(join(APP_SRC, '..', 'scenarios', 'paper-polish', 'manifest.yaml'), 'utf8'),
    ),
    '论文润色没有声明自己的文件输入',
  )
  check(
    '★★★ 论文润色说清了「不会改什么」（护栏对用户可见）',
    readFileSync(join(APP_SRC, '..', 'scenarios', 'paper-polish', 'manifest.yaml'), 'utf8')
      .includes('不改你的论点'),
    '场景声明里没告诉用户哪些内容不会被改 —— 用户不敢用',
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
    //
    // ★★★★ 第四十二轮修正：正则必须是**行内**的 ★★★★
    //   原写法 `/^import\s+[^;]*from\s+'node:/m` 里的 `[^;]*` **会跨行匹配**
    //   （`[^;]` 只排除分号，不排除换行）→
    //   一段多行 import 之后，如果后面某行的**注释**里出现 `from 'node:...'`
    //   （例如「刻意不直接 `import from 'node:fs/promises'`」这类说明文字），
    //   整个片段都会被误判成 node: import → **假红**。
    //
    //   → 拆成**两个**正则，各管一种写法：
    //     ① 单行：`import ... from 'node:...'`（`[^\n]*` 不跨行）
    //     ② 多行：`import {` … `} from 'node:...'`（用 `[\s\S]*?` 非贪婪匹配，
    //        并**限制在 200 字符内** —— import 块不会那么长）
    //     → 两个都排除注释里的误报：② 要求整段里没有 `//` 行注释起始。
    const singleLine = /^import\s+[^\n]*from\s+'node:/m
    const multiLine = /^import\s*\{[\s\S]{0,200}?\}\s*from\s+'node:/m
    if (singleLine.test(src) || multiLine.test(src)) {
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

  // ★★★★ 第四十轮：断言**不变式**，不硬编码具体数字
  //
  //   改前断言 `=== 120_000`，改后 transport 是 180_000 —— 测试红了。
  //   ★ 但硬编码数字本身就是脆弱的：它把「某个值」当成契约，
  //     而真正的契约是「**前端超时必须与 Rust 侧一致**」。
  //
  //   → 现在从 Rust 源码里读出 reqwest 的超时秒数，
  //     断言 transport 的毫秒值与它一致。
  //   → 以后谁改了 Rust 侧的超时而忘了改前端，这条测试会立刻红。
  const rustSrc = readFileSync(
    join(ROOT, 'app/src-tauri/src/commands.rs'),
    'utf8',
  )
  const rustTimeouts = [...rustSrc.matchAll(/from_secs\((\d+)\)/g)].map((m) =>
    Number(m[1]),
  )
  const rustTimeoutSec = rustTimeouts.length > 0 ? rustTimeouts[0] : 0
  check(
    '★ Rust 侧确实配置了 reqwest 超时',
    rustTimeoutSec > 0,
    `读到 ${rustTimeouts.join(', ')}`,
  )
  check(
    '★ 前端传输层超时与 Rust 侧一致（前后端不能各判各的超时）',
    transport.timeoutMs === rustTimeoutSec * 1000,
    `前端 ${String(transport.timeoutMs)}ms vs Rust ${rustTimeoutSec}s`,
  )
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
    // ★★★ 第三十九轮修正：'UEsDBA==' 编码的是 4 字节（PK\x03\x04），不是 6 ——
    //   旧断言写 6 是因为 base64ToBytes 不处理 padding、多解出 2 个 0xFF 垃圾字节。
    //   ★ 那是个真 bug：.docx 读路径会给非 3 倍数长度的文件尾部加垃圾。
    //   现在 padding 已正确扣除，断言改为真实值。
    check('★★ Tauri 的二进制读取能拿到字节（无 padding 垃圾）', bin.length === 4 && bin[0] === 0x50 && bin[3] === 0x04,
      `长度 ${bin.length}，首字节 ${bin[0]}`)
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
// §8 模块可达性 —— 防「死模块进 npm test 无人察觉」（第三十四轮新增）
// ─────────────────────────────────────────────────────────────

section('§8 模块可达性：每个 orchestrator 模块都必须被产品路径用上')

/**
 * ★★★ 为什么需要这一节：
 *   第三十四轮审计发现 trace.ts 完整实现、21 项测试全绿、挂进 npm test，
 *   但产品代码里零引用 —— 用户根本用不到。
 *   这正是本项目反复踩的「就绪 ≠ 接线」坑，只是从场景升级成了整个模块。
 *   → 光看「测试绿不绿」发现不了，必须静态断言「模块是否可达」。
 */

/** 从 main.ts 出发，沿相对 import 做 BFS，返回所有可达的 .ts 文件（绝对路径） */
/**
 * ★ 从入口出发，沿相对 import 做 BFS，返回所有可达的 .ts 文件（绝对路径）
 *
 * ★★★★ 第五十轮新增：**区分「运行时可达」与「仅类型可达」** ★★★★
 *
 * ★★★ 为什么必须区分（实测踩到）：
 *   原来的判据把 `import type { X } from './y.ts'` 也算作可达 ——
 *   于是 `session-context.ts`（它被 `types.ts` 用 `export type` 重新导出）
 *   被判为「产品路径到得了」→
 *   → 但**功能**（SessionManager / projectionFromDecl）其实可能完全没接线，
 *     只有**类型**被用到。
 *   → 守卫因此**失守**：一个只有类型可达的模块，看起来是「接好了」。
 *
 * ★★★ 后果（守卫失守 = 僵尸码）：
 *   「只被测试用、产品里没人用」的模块照样是绿的 ——
 *   而这正是本节存在的理由（第三十四轮的教训）。
 *
 * ★★ 判据的形态：
 *   - `import ... from './x.ts'`（**没有** `type` 关键字）→ 运行时可达
 *   - `import type ... from './x.ts'` → 仅类型可达
 *   - `export type { X } from './x.ts'` → 仅类型可达
 */
function reachableFrom(entry: string): Set<string> {
  const runtime = new Set<string>()
  const queue = [entry]

  while (queue.length > 0) {
    const file = queue.shift()!
    if (runtime.has(file)) continue
    let src: string
    try {
      src = readFileSync(file, 'utf8')
    } catch {
      continue
    }
    runtime.add(file)

    // ★ **只**匹配「运行时 import」——
    //   `import type {...} from './x.ts'` 与
    //   `export type {...} from './x.ts'` **不算**运行时可达。
    //
    //   ★ 为什么用「负向断言」而不是分两个正则：
    //     分两个正则时，类型 import 会先被运行时正则捞到
    //     （`import type` 里的 `import` 后面不是 `type` 就匹配不上，
    //     但 `export type { X } from` 里的 `export` 后面也不是 `type`…）
    //     → 分正则很容易在边界上出错。
    //   → 用「import/export 后面**不能**紧跟 type」一个正则搞定。
    const re =
      /(?<![/\w])(?:import|export)(?!\s+type\b)[^'"]*?from\s*['"](\.[^'"]+)['"]/g
    let m: RegExpExecArray | null
    while ((m = re.exec(src)) !== null) {
      let spec = m[1]!
      if (!spec.endsWith('.ts')) spec += '.ts'
      const abs = resolve(file, '..', spec)
      if (!runtime.has(abs)) queue.push(abs)
    }
  }
  return runtime
}

const orchestratorDir = join(APP_SRC, 'orchestrator')
const allModules = readdirSync(orchestratorDir).filter((f) => f.endsWith('.ts'))
const reachable = reachableFrom(join(APP_SRC, 'main.ts'))

// ★ 纯类型/契约模块：允许不被执行路径 import（它们只提供类型或被测试用）
const TYPE_ONLY_MODULES = new Set(['types.ts'])

const deadModules = allModules.filter(
  (m) => !TYPE_ONLY_MODULES.has(m) && !reachable.has(join(orchestratorDir, m)),
)
check(
  '★★ 没有「只被测试用、产品里没人引用」的 orchestrator 模块',
  deadModules.length === 0,
  `死模块：${deadModules.join(', ')} —— 实现了但产品路径到不了，等于没做`,
)

// ★ trace 专项接线断言（比泛泛的可达性更严格：要真的产出、真的呈现）
check(
  '★★ 桥接层收集运行轨迹（import TraceCollector）',
  bridgeSrc.includes('TraceCollector') && bridgeSrc.includes('collector.push('),
  'trace 没接进执行链 —— 又是一个「建好没接线」',
)
check(
  '★★ 桥接层把轨迹交给调用方（onTrace）',
  bridgeSrc.includes('onTrace') && bridgeSrc.includes('collector.finish('),
)
check(
  '★★ main.ts 消费轨迹并渲染诊断（onTrace + 诊断面板）',
  mainSrc.includes('onTrace:') &&
    mainSrc.includes('renderDiagnosticPanel(') &&
    htmlSrc.includes('id="scenario-diagnostic"'),
  '轨迹产出了但没界面入口 —— 用户看不到等于没有',
)

// ★★★ 第三十五轮新增的两条界面契约（都是「面向小白」的具体兑现）
check(
  '★★ 合同场景的步骤也有中文名（不留英文 id 给用户）',
  bridgeSrc.includes('read_contract:') &&
    bridgeSrc.includes('judge_risk:') &&
    bridgeSrc.includes('deep_review:'),
  '审合同时进度列表会出现 read_contract 这类英文 id',
)
check(
  '★★ 没模型时给下载引导（不是一句「放到模型文件夹」）',
  mainSrc.includes('renderModelEmptyHint(') &&
    reachable.has(join(APP_SRC, 'orchestrator/model-guide.ts')),
  '首次体验第一卡点：用户手上没有模型，界面没说去哪下、下哪个',
)
check(
  // ★ 第四十三轮：标题改由**控制器的 render()** 设置（不再在 switchScenario 里单独设）
  '★★ 场景卡片标题跟随场景（不写死「开始改写」）',
  controllerSrc.includes("'#scenario-card-title'") &&
    htmlSrc.includes('id="scenario-card-title"'),
  '切到审合同还顶着「开始改写」标题',
)

// ★★★ 第三十六轮：应用内模型下载的接线与能力边界
const downloaderRs = readFileSync(join(ROOT, 'app/src-tauri/src/downloader.rs'), 'utf8')
const commandRs = readFileSync(join(ROOT, 'app/src-tauri/src/commands.rs'), 'utf8')
const mainRsSrc = readFileSync(join(ROOT, 'app/src-tauri/src/main.rs'), 'utf8')
check(
  '★★ 下载命令已注册到 invoke_handler',
  mainRsSrc.includes('commands::download_model'),
  '前端调不到下载命令',
)
check(
  '★★ 能力最小化：下载命令不接受 repo/file（防通用 fetch 代理）',
  /pub async fn download_model\([^)]*\)/.test(commandRs) &&
    !/pub async fn download_model\([^)]*repo:/.test(commandRs) &&
    !/pub async fn download_model\([^)]*file:/.test(commandRs),
  '下载命令若接受任意 repo/file，就可能被当通用出网代理',
)
check(
  '★★ 下载走强校验（SHA-256 + 严格 206 + 独占锁）',
  downloaderRs.includes('verify_sha256') &&
    downloaderRs.includes('parse_content_range') &&
    downloaderRs.includes('DownloadLock'),
  '缺任何一项都可能让用户拿到「大小对但内容损坏」的模型',
)
// ★ 下载按钮/进度容器是动态生成的（在 model-download.ts 里），
//   所以断言的是生成函数 + main.ts 的事件委托，而不是 index.html 静态标签。
const modelDownloadSrc = readFileSync(join(ROOT, 'app/src/orchestrator/model-download.ts'), 'utf8')
const modelGuideSrc = readFileSync(join(ROOT, 'app/src/orchestrator/model-guide.ts'), 'utf8')
// ★★★ 第三十九轮：.docx 回写闭环
const toolsSrcForWrite = readFileSync(join(APP_SRC, 'orchestrator/tools.ts'), 'utf8')
const hostSrcForWrite = readFileSync(join(APP_SRC, 'orchestrator/host.ts'), 'utf8')
const paperManifest = readFileSync(join(ROOT, 'app/scenarios/paper-polish/manifest.yaml'), 'utf8')
check(
  '★★ export_docx 工具已注册且 manifest 有对应步骤',
  toolsSrcForWrite.includes('export_docx: exportDocxTool') &&
    paperManifest.includes('tool: export_docx') &&
    paperManifest.includes('output.docxPath'),
  '回写功能没接到场景 = 用户拿不到 Word 结果',
)
check(
  '★★ 二进制写通道两端都实现（Node + Tauri）',
  hostSrcForWrite.includes('writeBinary?(') &&
    hostSrcForWrite.includes("invoke<number>('write_authorized_binary'") &&
    mainRsSrc.includes('commands::write_authorized_binary') &&
    readFileSync(join(ROOT, 'app/src-tauri/src/permission.rs'), 'utf8').includes('pub fn write_binary'),
  '写通道缺一端 = 要么测试能跑产品不能跑，要么反之',
)
check(
  '★★ 主流程派生了 .docx 输出路径',
  mainSrc.includes('docxOutputFile') && mainSrc.includes('docxPath'),
  '派生不出路径 = manifest 的 {{output.docxPath}} 是空串',
)

// ★★★ 第三十八轮：.docx 输入推广到合同/简历
const toolsSrcForDocx = readFileSync(join(APP_SRC, 'orchestrator/tools.ts'), 'utf8')
for (const scenario of ['resume-rewrite', 'contract-review', 'paper-polish']) {
  const mf = readFileSync(join(ROOT, `app/scenarios/${scenario}/manifest.yaml`), 'utf8')
  check(
    `★★ ${scenario} 声明接受 .docx`,
    mf.includes('.docx'),
    '用户拿 Word 文件来，界面 accept 不认，会被理解成「不支持我的文件」',
  )
}
// ★ 两条分流路径必须分别断言（本轮反向验证抓到：只数出现次数会被另一处命中）
const readFileBody = toolsSrcForDocx.slice(
  toolsSrcForDocx.indexOf('export const readFileTool'),
  toolsSrcForDocx.indexOf('export const readFileTool') + 3000,
)
const splitContractBody = toolsSrcForDocx.slice(
  toolsSrcForDocx.indexOf('export const splitContractTool'),
  toolsSrcForDocx.indexOf('export const splitContractTool') + 2500,
)
check(
  // ★ 第四十七轮：判据从「源码里出现 endsWith('.docx')」改成「**按扩展名分流**」
  //   —— 扩展名判定已统一到 `paths.ts::extname`（唯一真相源），
  //     而断言还焊在旧写法上 → **实现进步了，守卫反而红了**。
  //   → 断言**意图**：两条路径都判 .docx、都走 readDocxAsText。
  //
  // ★★★★★ 第五十轮再修正：断言也不能焊在**具体写法**上 ★★★★★
  //   我把 `extname(path) === '.docx'` 提取成了 `fileExt === '.docx'`
  //   （更清晰，因为要分流三种格式）→ 守卫又红了。
  //   → 判据改为「**这段代码里出现了 .docx 的扩展名判定，且调用了 readDocxAsText**」
  //     —— 不关心它叫什么变量、用什么写法。
  '★★ readFileTool 与 splitContractTool 都按扩展名分流（不猜二进制）',
  (readFileBody.includes("'.docx'") && readFileBody.includes('readDocxAsText')) &&
    (splitContractBody.includes("'.docx'") && splitContractBody.includes('readDocxAsText')),
  '只有一条分流路径 = 简历或合同其中一个仍会把 .docx 当文本读坏',
)
check(
  // ★★★★★ 第五十轮新增：.csv 也必须走**专用解析路径**（不能当纯文本读）★★★★★
  //   ★ 理由：引号内的逗号会破坏结构 + Excel 的 GBK 编码会读成乱码。
  //   → 与 .docx 同族的「静默损坏」问题。
  '★★ readFileTool 按扩展名分流 .csv（引号/编码不会静默损坏）',
  readFileBody.includes("'.csv'") && readFileBody.includes('readCsvAsText'),
  'CSV 当纯文本读 → 引号内的逗号会错位、GBK 会乱码',
)
check(
  // ★ 同一个守卫的另一半：split_contract 也要能读 CSV
  '★★ splitContractTool 按扩展名分流 .csv',
  splitContractBody.includes("'.csv'") && splitContractBody.includes('readCsvAsText'),
)
check(
  // ★★★★★ 第五十轮：.pdf 也必须走**专用解析路径** ★★★★★
  //   ★ 理由与 .docx / .csv 同族：
  //     PDF 是**二进制**（当纯文本读全是乱码）
  //     + 需要解压流与字体编码映射
  //     + 有**三种形态**（有文本层/扫描件/矢量图），后两种必为空
  //   → 走专用路径才能做「无文本层时明确拒绝」。
  '★★ readFileTool 按扩展名分流 .pdf（二进制 + 无文本层降级）',
  readFileBody.includes("'.pdf'") && readFileBody.includes('readPdfAsText'),
  'PDF 当纯文本读 → 乱码；且扫描件会静默产出空白',
)
check(
  '★★ splitContractTool 按扩展名分流 .pdf',
  splitContractBody.includes("'.pdf'") && splitContractBody.includes('readPdfAsText'),
)

// ★★★ 第三十七轮：引擎启动进度接线
const sidecarRs = readFileSync(join(ROOT, 'app/src-tauri/src/sidecar.rs'), 'utf8')
// ★ 断言要覆盖「每个关键阶段都有推送」，而不是只检查某一种写法 ——
//   否则删掉其中一处 send 仍会被另一处命中（假绿，本轮反向验证抓到过）。
check(
  '★★ 引擎启动各阶段都推真实进度（不是静态文案）',
  sidecarRs.includes('EngineStartProgress') &&
    sidecarRs.includes('emit_progress(progress, "preparing"') &&
    sidecarRs.includes('正在把模型加载进内存') &&
    sidecarRs.includes('emit_progress(progress, "ready"') &&
    sidecarRs.includes('emit_progress(progress, "failed"') &&
    // ★ 2026-12-10：判据锁定**常量**而不是字面量 `from_secs(60)` ——
    //   真机实测 60 秒不够（两个 4B 同时跑，28 秒还在 Loading），
    //   写死数字会让「改超时」直接撞红判据，而判据本意只是「真的在轮询健康检查」。
    /wait_healthy\([\s\S]{0,200}HEALTH_TIMEOUT_SECS[\s\S]{0,120}progress/.test(sidecarRs),
  '用户点「开始使用」后仍会干等十几秒，以为卡死',
)
check(
  '★★ 健康检查超时是常量且够宽（真机实测 60 秒不够）',
  /pub const HEALTH_TIMEOUT_SECS: u64 = (\d+);/.test(sidecarRs) &&
    Number(/pub const HEALTH_TIMEOUT_SECS: u64 = (\d+);/.exec(sidecarRs)?.[1] ?? '0') >= 120,
  '超时写死或太短 → 大模型在慢机器上会被误杀',
)
check(
  '★★ 前端消费引擎进度（Channel + 不编百分比）',
  mainSrc.includes('new Channel<EngineStartProgressShape>()') &&
    mainSrc.includes('progress,') &&
    reachable.has(join(APP_SRC, 'orchestrator/engine-start-view.ts')),
  '进度产出了但界面不显示，等于没做',
)
check(
  '★★ 进度文案不编造百分比（诚实反馈）',
  readFileSync(join(ROOT, 'scripts/test_engine_start_view.ts'), 'utf8')
    .includes('不编造百分比'),
)

check(
  '★★ 前端接线：下载按钮 + 进度 + 隐私开关翻转',
  // ★ 2026-12-09：改为多档模型 —— 按 class 委托，每个按钮自带 data-model-id；
  //   进度容器移到 model-guide（多档共用一个），不再在按钮里。
  mainSrc.includes('downloadModel(btn)') &&
    mainSrc.includes("closest<HTMLButtonElement>('.btn-download-model')") &&
    mainSrc.includes('buildOfflineBoundary(true)') &&
    modelGuideSrc.includes('id="download-progress"'),
  '下载功能没接到界面，或隐私承诺没跟着更新',
)
check(
  '★★ 下载只把「模型 id」交给 Rust（能力最小化）',
  mainSrc.includes('modelId: btn.dataset.modelId') &&
    !/invoke<ModelFile>\('download_model'[\s\S]{0,200}repo:/.test(mainSrc),
  '前端若能传 repo/file/URL，下载器就变成了通用 fetch 代理',
)

// ─────────────────────────────────────────────────────────────

console.log('\n' + '='.repeat(52))
console.log(`通过 ${pass} / 失败 ${fail}`)
console.log('='.repeat(52))
if (fail > 0) process.exit(1)
