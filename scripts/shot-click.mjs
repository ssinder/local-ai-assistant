/**
 * ★ 带交互的界面截图 —— 通过 CDP 注入点击再截图
 *
 * ★★ 为什么需要它：
 *   本地 AI 助手的界面是**分阶段**的：
 *     首屏（隐私说明 + 自动配置）→ 点「检测我的电脑并自动配置」
 *     → 硬件卡片 + 场景区（意图入口 + tab 列表）→ 才可见
 *   而普通的 headless 截图只能拍到首屏。
 *   → 必须先**模拟点击**，才能验到「用户真正会看到的那一屏」。
 *
 * ★★ 这不是「测试环境特供」——
 *   它验的正是**用户路径**上的那一屏，
 *   第四十三轮确立的「界面要能表达状态」也靠它验。
 *
 * 用法：node scripts/shot-click.mjs <url> <输出名> [点击的元素选择器]
 */

import { spawn, execSync } from 'node:child_process'
import { mkdirSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const ROOT = resolve(import.meta.dirname, '..')
const OUT_DIR = join(ROOT, 'screenshots')

const args = process.argv.slice(2)
const url = args[0] ?? 'http://127.0.0.1:5199/preview.html'
const name = args[1] ?? 'clicked'
const clickSelector = args[2] ?? null
const CDP_PORT = 9333 + Math.floor(Math.random() * 400)

async function main() {
  mkdirSync(OUT_DIR, { recursive: true })
  const out = join(OUT_DIR, `${name}.png`)
  const profile = join('/tmp', `chrome-click-${name}`)

  const chrome = spawn(
    CHROME,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-sandbox',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-crash-reporter',
      '--disable-crashpad',
      '--disable-features=Crashpad',
      `--remote-debugging-port=${CDP_PORT}`,
      `--user-data-dir=${profile}`,
      '--window-size=1100,2000',
      '--hide-scrollbars',
      url,
    ],
    { stdio: 'ignore' },
  )

  try {
    await sleep(3000)

    // ── 找到页面 ──
    const list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json`)).json()
    const page = list.find((t) => t.type === 'page')
    if (!page) throw new Error('找不到 CDP 页面')

    const ws = new WebSocket(page.webSocketDebuggerUrl)
    let id = 0
    const pending = new Map()

    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data)
      if (msg.id && pending.has(msg.id)) {
        pending.get(msg.id)(msg)
        pending.delete(msg.id)
      }
    })

    await new Promise((r) => ws.addEventListener('open', r))

    const send = (method, params = {}) =>
      new Promise((resolve) => {
        const mid = ++id
        pending.set(mid, resolve)
        ws.send(JSON.stringify({ id: mid, method, params }))
      })

    // ── 收集控制台错误 ──
    const consoleErrors = []
    await send('Runtime.enable')
    await send('Log.enable')
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data)
      if (msg.method === 'Runtime.exceptionThrown') {
        const d = msg.params?.exceptionDetails
        consoleErrors.push(d?.exception?.description ?? d?.text ?? 'unknown')
      }
      if (msg.method === 'Log.entryAdded' && msg.params?.entry?.level === 'error') {
        consoleErrors.push(msg.params.entry.text)
      }
    })

    // ── 注入点击 ──
    if (clickSelector) {
      const expr = `(() => {
        const el = document.querySelector(${JSON.stringify(clickSelector)});
        if (!el) return 'NOT_FOUND';
        el.click();
        return 'CLICKED';
      })()`
      const res = await send('Runtime.evaluate', {
        expression: expr,
        returnByValue: true,
      })
      const val = res.result?.result?.value
      if (val !== 'CLICKED') {
        console.log(`⚠ 点击目标没找到：${clickSelector}（${val}）`)
      } else {
        console.log(`✓ 已点击 ${clickSelector}`)
      }
      // ★ 等界面渲染完
      await sleep(2500)
    }

    // ── 截图 ──
    const shot = await send('Page.captureScreenshot', {
      format: 'png',
      captureBeyondViewport: true,
    })
    if (!shot.result?.data) throw new Error('截图失败')
    const buf = Buffer.from(shot.result.data, 'base64')
    execSync(`cat > "${out}"`, { input: buf })
    console.log(`✓ ${out}  (${Math.round(buf.length / 1024)} KB)`)

    if (consoleErrors.length > 0) {
      console.log(`\n⚠ 控制台错误 ${consoleErrors.length} 条：`)
      for (const e of consoleErrors.slice(0, 5)) console.log(`  - ${String(e).slice(0, 200)}`)
    } else {
      console.log('✓ 控制台无错误')
    }

    ws.close()
  } finally {
    // ★ 等 Chrome 真正退出再删 profile ——
    //   立刻删会报 ENOTEMPTY（文件还被占用）
    chrome.kill('SIGTERM')
    await sleep(1200)
    try {
      rmSync(profile, { recursive: true, force: true, maxRetries: 3 })
    } catch {
      /* 删不掉也无所谓（临时目录） */
    }
  }
}

main().catch((e) => {
  console.error('截图失败：', e)
  process.exit(1)
})
