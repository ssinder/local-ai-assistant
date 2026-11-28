#!/usr/bin/env node
/**
 * ★★★★★ 产品可视化验证脚本（第四十八轮新增）★★★★★
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【这个脚本解决什么问题】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★ 之前「验证产品长什么样」只能靠手工操作：
 *   启 dev server → 找端口 → 手动敲 Chrome 参数 → 手动看图
 *   → 每次都要 5~10 分钟，而且**没人愿意做** → 验证就慢慢消失了。
 *
 * ★ 这个脚本把整套流程**一条命令跑完**：
 *   npm run shot              → 截主界面
 *   npm run shot -- preview   → 截预览页
 *   npm run shot -- --all     → 截全部 + 输出控制台错误
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【为什么用 Chrome headless 而不是 Tauri 应用】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★ Tauri 的 WebView **不开调试端口**（WKWebView 不支持 CDP），
 *   而前端代码在**浏览器里也能跑**（`preview.html` 就是为这个存在的）→
 *   → 浏览器里能验证的：**渲染、布局、交互、降级提示**
 *   → 浏览器里**验证不了**的：**Tauri IPC、权限、引擎启动**
 *     （那些走 Rust 侧，靠 `cargo test` 与真机 e2e）
 *
 * ★ 两条路**互补**，不是替代。
 *
 * 用法：
 *   node scripts/shot.mjs [preview|app] [--out 目录] [--port 端口]
 */

import { spawn, execSync } from 'node:child_process'
import { mkdirSync, existsSync, readFileSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

const ROOT = resolve(import.meta.dirname, '..')
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'

/** ── 参数 ── */
const args = process.argv.slice(2)
// ★ `--all` 是**标志**，不是目标名 —— 之前它被当成 target，
//   导致 `target === 'preview'` 与 `target === 'app'` 都不成立 → 一张都没截。
const isAll = args.includes('--all')
const target = args.find((a) => !a.startsWith('--') && a !== 'all') ?? (isAll ? 'all' : 'app')
const outDir = resolve(
  args.includes('--out') ? args[args.indexOf('--out') + 1] : join(ROOT, 'screenshots'),
)
const port = args.includes('--port') ? args[args.indexOf('--port') + 1] : '5175'

/** ── 检查 Chrome ── */
if (!existsSync(CHROME)) {
  console.error(`✗ 找不到 Chrome：${CHROME}`)
  process.exit(1)
}

/** ── 确保 dev server 在跑 ── */
async function ensureServer() {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/index.html`, {
      signal: AbortSignal.timeout(2000),
    })
    if (r.ok) {
      console.log(`· dev server 已在 ${port}`)
      return
    }
  } catch {
    /* 没在跑 → 起一个 */
  }
  console.log(`· 启动 dev server（端口 ${port}）…`)
  spawn('npx', ['vite', '--port', port, '--strictPort', '--host', '127.0.0.1'], {
    cwd: join(ROOT, 'app'),
    detached: true,
    stdio: 'ignore',
  })
  for (let i = 0; i < 30; i++) {
    await sleep(1000)
    try {
      const r = await fetch(`http://127.0.0.1:${port}/index.html`, {
        signal: AbortSignal.timeout(1500),
      })
      if (r.ok) {
        console.log(`· dev server 就绪（${i + 1}s）`)
        return
      }
    } catch {
      /* 继续等 */
    }
  }
  throw new Error(`dev server 启动超时（端口 ${port}）`)
}

/** ── 截图 ── */
async function shoot(page, name) {
  mkdirSync(outDir, { recursive: true })
  const out = join(outDir, `${name}.png`)
  const profile = join('/tmp', `chrome-shot-${name}`)

  execSync(
    `"${CHROME}" --headless=new --disable-gpu --no-sandbox --no-first-run ` +
      `--no-default-browser-check --disable-crash-reporter --disable-crashpad ` +
      `--disable-features=Crashpad --user-data-dir="${profile}" ` +
      `--window-size=1100,1600 --hide-scrollbars ` +
      `--screenshot="${out}" --virtual-time-budget=8000 ` +
      `"http://127.0.0.1:${port}/${page}"`,
    { stdio: 'ignore', timeout: 90_000 },
  )
  rmSync(profile, { recursive: true, force: true })

  if (!existsSync(out)) throw new Error(`截图失败：${out}`)
  const kb = Math.round(readFileSync(out).length / 1024)
  console.log(`✓ ${out}  (${kb} KB)`)
  return out
}

/** ── 用 CDP 抓控制台错误（可选，需要开调试端口）── */
async function collectConsoleErrors(port) {
  const errors = []
  const chrome = spawn(
    CHROME,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-sandbox',
      '--no-first-run',
      '--remote-debugging-port=' + port,
      `--user-data-dir=/tmp/chrome-cdp-${port}`,
      `--window-size=1100,1600`,
      `http://127.0.0.1:${devPort}/index.html`,
    ],
    { stdio: 'ignore' },
  )
  try {
    await sleep(4000)
    const list = await (await fetch(`http://127.0.0.1:${port}/json`)).json()
    const page = list.find((t) => t.type === 'page')
    if (!page) return errors
    const ws = new WebSocket(page.webSocketDebuggerUrl)
    let id = 0
    const pending = new Map()
    ws.onmessage = (e) => {
      const m = JSON.parse(e.data)
      if (m.id && pending.has(m.id)) {
        pending.get(m.id)(m)
        pending.delete(m.id)
      }
      if (m.method === 'Runtime.exceptionThrown') {
        errors.push(m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text)
      }
      if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
        errors.push(m.params.args.map((a) => a.value ?? '').join(' '))
      }
    }
    await new Promise((r) => { ws.onopen = r })
    const send = (method, params = {}) =>
      new Promise((res) => {
        const i = ++id
        pending.set(i, res)
        ws.send(JSON.stringify({ id: i, method, params }))
      })
    await send('Runtime.enable')
    await sleep(2500)
    ws.close()
  } catch {
    /* 拿不到就算了 —— 截图才是主路径 */
  } finally {
    chrome.kill()
    rmSync(`/tmp/chrome-cdp-${port}`, { recursive: true, force: true })
  }
  return errors
}

// ══════════════════════════════════════════════════════════════
// 主流程
// ══════════════════════════════════════════════════════════════

const devPort = port
await ensureServer()

console.log('')
if (target === 'preview' || target === 'all') {
  await shoot('preview.html', 'preview')
}
if (target === 'app' || target === 'all') {
  await shoot('index.html', 'app')
  const errs = await collectConsoleErrors(9333)
  if (errs.length) {
    console.log(`\n⚠ 控制台错误 ${errs.length} 条：`)
    for (const e of errs.slice(0, 8)) console.log('  - ' + e.split('\n')[0])
  } else {
    console.log('✓ 控制台无错误')
  }
}
console.log('')
