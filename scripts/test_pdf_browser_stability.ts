/**
 * ★★★★★ 守卫：浏览器类测试不许 flaky（第五十五轮新增）★★★★★
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【要守什么】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★ 为什么这条重要（实测踩到）★★★：
 *
 *   CI 的 macOS 前端测试链**偶发**失败，而 ubuntu 每次都过。
 *   → 用「连跑 3 次」的诊断抓到：
 *     `run 1 exit code: 0  run 2 exit code: 1`
 *     最后进入的脚本：test:pdf-browser
 *     错误：`TypeError: fetch failed`
 *
 *   ★ 根因是**三个 flaky 三件套**：
 *     ① 固定端口（9401/9402）→ 端口被占用 / TIME_WAIT → 浏览器起不来
 *     ② `await sleep(3500)` 死等 → 慢机器上不够 → 连不上 CDP
 *     ③ `fetch(...).json()` 无重试 → 一次失败整个测试挂
 *     ④ Chrome 路径硬编码 → runner 镜像路径变了就找不到
 *
 * ★★ 而「偶发失败」是 CI 最毒的东西 ★★
 *   → 开发者会开始「重跑一下就好了」
 *   → 护栏失效而没人知道
 *   → ★ 所以这类「依赖外部资源（浏览器/端口/进程）」的测试必须被守住
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【判据设计】
 * ═══════════════════════════════════════════════════════════════════
 *
 *   ★ 核心原则：**禁止固定端口、禁止死等、必须重试、必须探测可执行文件**。
 *   → 这四条是「浏览器类测试不 flaky」的结构性前提。
 */

import { readFileSync, existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createAsserter, stripComments } from './test_assert.ts'

const ROOT = resolve(import.meta.dirname, '..')
const PDF_SCRIPT = join(ROOT, 'app', 'scripts', 'verify_pdf_worker.mjs')

const asserter = createAsserter()
const check = asserter.check

// ─────────────────────────────────────────────────────────────
// §1 脚本存在
// ─────────────────────────────────────────────────────────────

console.log('\n§1 脚本存在')

check('verify_pdf_worker.mjs 存在', existsSync(PDF_SCRIPT), '★ 浏览器验证脚本不见了')

if (!existsSync(PDF_SCRIPT)) {
  console.log(`\n${asserter.summary()}`)
  if (asserter.counts.failed > 0) process.exit(1)
  process.exit(0)
}

const src = readFileSync(PDF_SCRIPT, 'utf8')

// ★★★ 剥掉注释行 ★★★
//
//   ★ 实测踩到第四次同一个坑：注释里写「原来的做法：await sleep(3500)」
//     → 判据把它当成真实代码 → 守卫误报自己
//   → 而这类误报比漏报更危险：会让人去「修」一个不存在的问题
const code = stripComments(src)

// ─────────────────────────────────────────────────────────────
// §2 端口必须动态分配
// ─────────────────────────────────────────────────────────────

console.log('\n§2 端口必须动态分配')

// ★ 硬编码的固定端口 —— 曾经的 flaky 源头
const fixedPorts = [...code.matchAll(/const\s+(?:CDP|HTTP)_PORT\s*=\s*(\d{4,5})/g)].map((m) => m[1]!)
check(
  '没有硬编码的固定端口',
  fixedPorts.length === 0,
  fixedPorts.length > 0
    ? `★ 固定端口（${fixedPorts.join(', ')}）会被占用 / TIME_WAIT → 浏览器起不来 → flaky`
    : undefined,
)

// ★ 必须动态取端口
check(
  '端口是动态分配的（listen(0) + 读回实际端口）',
  /listen\(0/.test(code) && /address\(\)\.port/.test(code),
  '★ 动态端口 = 让 OS 选空闲端口 → 不会撞车',
)

// ─────────────────────────────────────────────────────────────
// §3 不得「死等」固定时长
// ─────────────────────────────────────────────────────────────

console.log('\n§3 不得死等固定时长')

// ★ 曾经的写法：await sleep(3500) 然后 fetch 一次
const sleepCalls = [...code.matchAll(/await\s+sleep\((\d{3,6})\)/g)].map((m) => Number(m[1]!))
// ★ 大于 2 秒的「一次性死等」是可疑的（慢机器上不够）
const longSleeps = sleepCalls.filter((ms) => ms >= 2000)
check(
  '没有长时长的「一次性死等」',
  longSleeps.length === 0,
  longSleeps.length > 0
    ? `★ sleep(${longSleeps.join(', ')})ms 是死等 → 慢机器上不够 → flaky`
    : undefined,
)

// ★ 必须有「轮询直到就绪」而不是「睡死再试一次」
check(
  '用轮询等待就绪（而不是睡死一次）',
  /for\s*\(\s*let\s+attempt/.test(code) || /while\s*\(/.test(code),
  '★ 轮询 = 就绪即继续（既不 flaky 也不浪费时间）',
)

// ★ 必须有重试上限
check(
  '轮询有次数上限（不会无限等）',
  /attempt\s*<\s*\d+/.test(code) || /maxRetries|MAX_RETRY/i.test(code),
  '★ 无限轮询 = CI 会卡到超时',
)

// ─────────────────────────────────────────────────────────────
// §4 fetch 必须有失败处理
// ─────────────────────────────────────────────────────────────

console.log('\n§4 网络请求必须有失败处理')

// ★ 裸 fetch（一次失败就整个测试挂）
const bareFetches = [...code.matchAll(/await\s+fetch\(/g)]
check(
  'fetch 调用都有失败处理（try/catch 或响应检查）',
  /try\s*\{[^}]*fetch/.test(code) || /resp\.ok/.test(code),
  `★ 找到 ${bareFetches.length} 处 fetch → 一次网络抖动 = 一个 flaky 失败`,
)

// ─────────────────────────────────────────────────────────────
// §5 Chrome 路径必须自动探测
// ─────────────────────────────────────────────────────────────

console.log('\n§5 Chrome 路径必须自动探测')

check(
  'Chrome 路径是候选列表（不是硬编码单条）',
  /CANDIDATES/.test(code) || /findChrome/.test(code),
  '★ 硬编码路径 → runner 镜像一变就找不到 → flaky 或直接失败',
)
check(
  '支持 CHROME_PATH 环境变量覆盖',
  /CHROME_PATH/.test(code),
  '★ CI / 特殊环境需要能指定路径',
)
check(
  '找不到 Chrome 时给出可操作的提示',
  /brew install|apt-get install/.test(code),
  '★ 只说「找不到」不够 → 要说怎么装',
)

// ─────────────────────────────────────────────────────────────
// §6 反向验证
// ─────────────────────────────────────────────────────────────

console.log('\n§6 反向验证')

{
  // ★ 探针：构造一份「有固定端口」的源码，确认判据能抓到
  const probe = 'const CDP_PORT = 9401\nconst HTTP_PORT = 9402\n'
  const probeFixed = [...probe.matchAll(/const\s+(?:CDP|HTTP)_PORT\s*=\s*(\d{4,5})/g)]
  check(
    '★ 探针有效：固定端口会被判为违规',
    probeFixed.length === 2,
    '★ 守卫失效 —— 它抓不住「固定端口」这个 flaky 源头',
  )

  // ★ 探针：构造一份「死等」的源码
  const probeSleep = 'await sleep(3500)\n'
  const probeLong = [...probeSleep.matchAll(/await\s+sleep\((\d{3,6})\)/g)].filter((m) => Number(m[1]!) >= 2000)
  check(
    '★ 探针有效：长死等会被判为违规',
    probeLong.length === 1,
    '★ 守卫失效 —— 它抓不住「死等固定时长」',
  )
}

console.log(`\n${asserter.summary()}`)
if (asserter.counts.failed > 0) process.exit(1)
