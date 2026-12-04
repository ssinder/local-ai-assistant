/**
 * ★★★★★ PDF 在**浏览器/WebView 环境**的验证（第五十轮新增）★★★★★
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【为什么需要这个】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★★ Node 里跑通**不等于** Tauri WebView 里跑通 ——
 *   Tauri 的前端跑在 **WKWebView / WebView2** 里，
 *   而 pdfjs 默认要起一个 **Web Worker**。
 *   → 打包后 worker 的路径可能不对 → PDF 解析直接失败。
 *   → 而这在 Node 的 e2e 里**看不到**（Node 没有 Worker 概念）。
 *
 * ★★ 所以必须在**真实浏览器**里验一次。
 *   （Chrome headless 与 WebView 是同类的浏览器环境）
 *
 * ★★ 验三件事：
 *   ① PDF 能在浏览器环境里解析（worker 或回退都算）
 *   ② **没有控制台错误**（worker 路径错了通常报 console error）
 *   ③ 康熙部首归一化在浏览器里也生效
 *
 * ★★★ 实测踩到的坑（第一版）：
 *   用 `file://` 打开页面 → 动态 import 被 Chrome 的 CORS 规则拒绝
 *   （"Failed to fetch dynamically imported module: file://..."）
 *   → ★★ 那是**测试方法**的问题，不是 pdfjs 的问题
 *   → 改用 `http://` 服务页面（也更接近 Tauri 的 `tauri://`）
 */

import { spawn, execSync } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

const ROOT = process.cwd()
// ★★★ Chrome 路径必须**自动探测**，不能硬编码 ★★★
//
// ★ 实测踩到：原来硬编码 '/Applications/Google Chrome.app/...'
//   → ★ CI 的 macOS runner 上 Chrome 装在别处
//     （GitHub runner 用的是 /Applications/Google Chrome.app，
//      但路径可能随 runner 镜像变化）
//   → 找不到就抛「ENOENT」→ flaky 或直接失败
//
// ★ 同时支持环境变量覆盖（CI 或本地可用 CHROME_PATH 指定）
const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
].filter(Boolean)

function findChrome() {
  for (const p of CHROME_CANDIDATES) {
    if (existsSync(p)) return p
  }
  return null
}
// ★★★ 端口必须动态分配 ★★★
//
// ★ 实测踩到（CI 上 macOS 偶发失败，exit 1）：
//   失败信息是 `TypeError: fetch failed`（连 CDP 的 /json 都取不到）
//   → ★ 根因是**固定端口**（9401/9402）：
//     · 端口被占用 → 浏览器起不来 → fetch 连不上
//     · 上一次运行的浏览器还没退干净 → 端口还在 TIME_WAIT
//   → 固定端口在 CI 上必然是 flaky 源
//   → 修法：让 OS 分配空闲端口（listen(0)），把实际端口读回来
//
// ★ 对 CDP 端口：Chrome 用 --remote-debugging-port=0 时会自己选端口，
//   实际端口写在 DevToolsActivePort 文件里 → 从那里读
let CDP_PORT = 0
let HTTP_PORT = 0

let passed = 0
let failed = 0

function check(name, cond, detail = '') {
  if (cond) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.log(`  ✗ ${name}${detail ? `\n      ${detail}` : ''}`)
  }
}

/**
 * ★ 生成一份有文本层的中文 PDF（用 macOS 自带的 cupsfilter）
 */
function makePdf() {
  const dir = mkdtempSync(join(tmpdir(), 'pdf-verify-'))
  const src = join(dir, 'src.txt')
  const out = join(dir, 'out.pdf')
  writeFileSync(
    src,
    '合同编号：HT-2026-001\n\n第一条 本协议自双方签字之日起生效。\n第二条 甲方应在收到发票后 30 日内支付。\n',
    'utf8',
  )
  try {
    execSync(`cupsfilter "${src}" > "${out}"`, { stdio: 'ignore' })
    return existsSync(out) ? out : null
  } catch {
    return null
  }
}

/**
 * ★ 造一个最小页面：加载 pdfjs + 我们的纯函数，跑一次真实解析
 */
function makeHtml(pdfB64) {
  return `<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>pdf verify</title></head>
<body><pre id="out">pending</pre>
<script type="module">
window.__errors = []
window.addEventListener('error', (e) => window.__errors.push('ERROR: ' + String(e.message)))
window.addEventListener('unhandledrejection', (e) => window.__errors.push('REJECT: ' + String(e.reason)))
const diag = (m) => window.__errors.push('DIAG: ' + m)

async function run() {
  const out = document.getElementById('out')
  try {
    diag('script start')
    const pdfjsMod = await import('./assets/pdf.min.js')
    const pdfjs = pdfjsMod.default ?? pdfjsMod
    diag('pdfjs imported, getDocument=' + typeof pdfjs.getDocument)
    const toolsMod = await import('./assets/pdf-tools-verify.js')
    const normalizeKangxi = toolsMod.normalizeKangxi
    diag('tools imported')

    // ★★ 设置 worker（★ 我们的代码里也这么做）★★
    //   浏览器里 pdfjs 必须知道 worker 的 URL，否则直接抛
    //   "No GlobalWorkerOptions.workerSrc specified"
    if (pdfjs.GlobalWorkerOptions) {
      pdfjs.GlobalWorkerOptions.workerSrc = new URL('./assets/pdf.worker.min.mjs', location.href).href
      diag('workerSrc set')
    }

    const bin = Uint8Array.from(atob('${pdfB64}'), (c) => c.charCodeAt(0))
    const doc = await pdfjs.getDocument({
      data: bin,
      disableFontFace: true,
      useSystemFonts: false,
      isEvalSupported: false,
      verbosity: 0,
    }).promise
    diag('document loaded, pages=' + doc.numPages)

    const page = await doc.getPage(1)
    const tc = await page.getTextContent()
    const parts = []
    for (const it of tc.items) {
      if (typeof it.str === 'string' && it.str.length) parts.push(it.str)
      if (it.hasEOL) parts.push('\\n')
    }
    const raw = parts.join('')
    const text = normalizeKangxi(raw).trim()
    out.textContent = JSON.stringify({
      ok: true,
      pages: doc.numPages,
      rawLen: raw.length,
      textLen: text.length,
      hasFirst: text.includes('第一条'),
      hasPartyA: text.includes('甲方'),
      hasKangxi: [...text].some((c) => {
        const cp = c.codePointAt(0)
        return cp >= 0x2f00 && cp <= 0x2fd5
      }),
      sample: text.slice(0, 120),
      errors: window.__errors,
    })
  } catch (e) {
    out.textContent = JSON.stringify({
      ok: false,
      error: String((e && e.message) || e),
      stack: String((e && e.stack) || '').slice(0, 500),
      errors: window.__errors,
    })
  }
}
run()
</script>
</body></html>`
}

async function main() {
  console.log('\n\x1b[1m§1 准备真实 PDF 与页面\x1b[0m')
  const pdfPath = makePdf()
  if (!pdfPath) {
    console.log('  · 找不到 cupsfilter → 跳过（不伪造样本）')
    process.exit(0)
  }
  check('生成了有文本层的 PDF', existsSync(pdfPath), pdfPath)

  const pdfB64 = readFileSync(pdfPath).toString('base64')

  const pageDir = mkdtempSync(join(tmpdir(), 'pdf-page-'))
  const assetsDir = join(pageDir, 'assets')
  execSync(`mkdir -p "${assetsDir}"`)

  // ★ pdfjs 的 legacy 构建
  const pdfjsSrc = join(ROOT, 'node_modules/pdfjs-dist/legacy/build/pdf.min.mjs')
  const pdfjsDst = join(assetsDir, 'pdf.min.js')
  writeFileSync(pdfjsDst, readFileSync(pdfjsSrc))
  console.log(`  · 已拷 pdfjs（${(readFileSync(pdfjsDst).length / 1024).toFixed(0)} KB）`)

  // ★ 我们的 pdf-tools —— 用 **Node 的 TS 剥离** 编译成纯 JS
  //
  // ★★★ 为什么不用「从源码里抠函数」：
  //   我第一版直接截取函数文本 → 带着 TS 类型标注（`text: string): string`）
  //   → 浏览器报 "Unexpected token ':'"。
  //   → ★ 教训：**别手工做「TS → JS」的转换**，
  //     用编译器（Node 的 --experimental-strip-types）做。
  const stripDir = mkdtempSync(join(tmpdir(), 'pdf-strip-'))
  execSync(
    `node --experimental-strip-types --input-type=module -e "import * as m from '${join(ROOT, 'src/orchestrator/pdf-tools.ts')}'; import { writeFileSync } from 'node:fs'; writeFileSync('${join(stripDir, 'pdf-tools-verify.mjs')}', 'export const normalizeKangxi = ' + m.normalizeKangxi.toString() + ';')"`,
    { stdio: 'ignore' },
  )
  // ★ 剥离后已是**纯 JS** → 直接写成 .js（MIME 与 import 路径都对）
  const stripped = readFileSync(join(stripDir, 'pdf-tools-verify.mjs'), 'utf8')
  writeFileSync(join(assetsDir, 'pdf-tools-verify.js'), stripped)
  console.log('  · 已用 Node 剥离 TS 并抽出 normalizeKangxi')

  // ★ 也拷 worker 文件（模拟我们的代码设置 workerSrc 的效果）
  const workerSrc = join(ROOT, 'node_modules/pdfjs-dist/legacy/build/pdf.worker.min.mjs')
  writeFileSync(join(assetsDir, 'pdf.worker.min.mjs'), readFileSync(workerSrc))
  console.log(`  · 已拷 worker（${(readFileSync(workerSrc).length / 1024).toFixed(0)} KB）`)
  rmSync(stripDir, { recursive: true, force: true })

  writeFileSync(join(pageDir, 'index.html'), makeHtml(pdfB64))

  // ★★★★★ 必须用 **http://** 而不是 file:// ★★★★★
  //   ES module 的动态 import 在 file:// 下会被 Chrome 的 CORS 规则拒绝
  //   → 那是**测试方法**的问题，不是 pdfjs 的问题。
  const server = createServer((req, res) => {
    const rel = decodeURIComponent((req.url || '/').replace(/^\//, '')) || 'index.html'
    const fp = join(pageDir, rel)
    if (!existsSync(fp)) {
      res.statusCode = 404
      res.end('not found')
      return
    }
    // ★ MIME 必须对：`.js` / `.mjs` 都是 JavaScript 模块
    //   （第一版只认 `.js` → `.mjs` 被当 text/html 返回
    //     → 浏览器拒绝当模块加载 → pdfjs 的 fake worker 失败）
    const mime = /\.(js|mjs)$/.test(rel)
      ? 'text/javascript; charset=utf-8'
      : 'text/html; charset=utf-8'
    res.setHeader('Content-Type', mime)
    res.end(readFileSync(fp))
  })
  // ★ 动态端口：让 OS 选空闲端口，然后把实际端口读回来
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  HTTP_PORT = server.address().port

  console.log('\n\x1b[1m§2 在真实浏览器里解析 PDF\x1b[0m')
  const profile = join(tmpdir(), 'chrome-pdf-verify')
  // ★★★ 先自己占一个空闲端口，再交给 Chrome ★★★
  //   → 为什么不用 --remote-debugging-port=0：
  //     Chrome 会自己选端口，但**不告诉你选了哪个**
  //     → 得从 profile/DevToolsActivePort 文件里读（多一层不确定性）
  //   → 自己选一个空闲端口交给 Chrome → 确定性强
  const probe = createServer()
  await new Promise((r) => probe.listen(0, '127.0.0.1', r))
  CDP_PORT = probe.address().port
  await new Promise((r) => probe.close(r))
  const chromePath = findChrome()
  if (!chromePath) {
    console.log('  ✗ 找不到 Chrome/Chromium')
    console.log(`      试过：${CHROME_CANDIDATES.join('、')}`)
    console.log('      → macOS: brew install --cask google-chrome')
    console.log('      → Linux: sudo apt-get install -y google-chrome-stable')
    console.log('      → 或用环境变量指定：CHROME_PATH=/path/to/chrome')
    failed++
    throw new Error('找不到 Chrome')
  }
  console.log(`  · 用 Chrome：${chromePath}`)
  const chrome = spawn(
    chromePath,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-sandbox',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-crash-reporter',
      '--disable-crashpad',
      `--remote-debugging-port=${CDP_PORT}`,
      `--user-data-dir=${profile}`,
      `http://127.0.0.1:${HTTP_PORT}/index.html`,
    ],
    { stdio: 'ignore' },
  )

  try {
    // ★★★ 不要「睡死 3.5 秒」→ 改成「轮询直到就绪」 ★★★
    //
    //   ★ 原来的做法：await sleep(3500) 然后 fetch 一次
    //   ★ 问题：
    //     · 慢机器上 3.5 秒不够 → fetch failed → flaky
    //     · 快机器上 3.5 秒纯属浪费
    //   ★ 改成轮询：最多等 20 秒，每 250ms 试一次 → 就绪即继续
    //     → 既不 flaky 也不浪费时间
    let list = null
    let lastErr = null
    for (let attempt = 0; attempt < 80; attempt++) {
      try {
        const resp = await fetch(`http://127.0.0.1:${CDP_PORT}/json`)
        if (resp.ok) {
          list = await resp.json()
          if (Array.isArray(list) && list.length > 0) break
        }
      } catch (e) {
        lastErr = e
      }
      await sleep(250)
    }
    check('CDP 就绪（轮询而非死等）', Array.isArray(list) && list.length > 0,
      lastErr ? `最后一次错误：${lastErr.message}` : '超时未就绪')
    const page = (list ?? []).find((t) => t.type === 'page')
    check('找到浏览器页面', !!page)

    const ws = new WebSocket(page.webSocketDebuggerUrl)
    let id = 0
    const pending = new Map()
    ws.addEventListener('message', (ev) => {
      const m = JSON.parse(ev.data)
      if (m.id && pending.has(m.id)) {
        pending.get(m.id)(m)
        pending.delete(m.id)
      }
    })
    await new Promise((r) => ws.addEventListener('open', r))
    const send = (method, params = {}) =>
      new Promise((resolve) => {
        const mid = ++id
        pending.set(mid, resolve)
        ws.send(JSON.stringify({ id: mid, method, params }))
      })

    let payload = null
    for (let i = 0; i < 24; i++) {
      const r = await send('Runtime.evaluate', {
        expression: 'document.getElementById("out")?.textContent || ""',
        returnByValue: true,
      })
      const t = (r.result && r.result.result && r.result.result.value) || ''
      if (t && t !== 'pending') {
        try {
          payload = JSON.parse(t)
        } catch {
          payload = { ok: false, error: '输出不是 JSON', raw: t }
        }
        break
      }
      await sleep(500)
    }

    check(
      '★ 浏览器里解析成功',
      payload && payload.ok === true,
      `实际：${JSON.stringify(payload).slice(0, 400)}`,
    )
    if (payload && payload.ok) {
      check('★ 提取出内容', payload.textLen > 20, `长度 ${payload.textLen}`)
      check(
        '★ 「第一条」能识别（康熙部首归一化在浏览器里也生效）',
        payload.hasFirst === true,
        `样例：${payload.sample}`,
      )
      check('★ 「甲方」能识别', payload.hasPartyA === true, `样例：${payload.sample}`)
      check('★ 没有康熙部首残留', payload.hasKangxi === false)
      const errs = (payload.errors || []).filter((e) => !String(e).startsWith('DIAG:'))
      check(
        '★★ 没有控制台错误（worker 路径没坏）',
        errs.length === 0,
        `错误：${errs.join(' | ')}`,
      )
    }
    ws.close()
  } finally {
    chrome.kill('SIGTERM')
    server.close()
    await sleep(800)
    rmSync(pageDir, { recursive: true, force: true })
    rmSync(profile, { recursive: true, force: true })
  }

  console.log(`\n${'─'.repeat(60)}`)
  console.log(`通过 ${passed} 项，失败 ${failed} 项`)
  console.log('─'.repeat(60))
  if (failed > 0) process.exit(1)
}

main().catch((e) => {
  console.error('验证崩溃：', e)
  process.exit(1)
})
