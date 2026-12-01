#!/usr/bin/env node
/**
 * ★ 多步交互截图 —— 通过 CDP 依次注入点击/执行脚本，再截图（第三十八轮新增）
 *
 * ★★ 为什么需要它：
 *   ① 界面是**分阶段**的（首屏 → 点「检测我的电脑并自动配置」→ 才看得到场景区）
 *   ② 多文件卡片的验证需要**两个动作**：切到票据录入场景 + 模拟选文件
 *   → 现有 `shot.mjs`（只能截首屏）与 `shot-click.mjs`（只能点一次）都不够用
 *
 * ★★ 而且它能验证**功能**，不只是布局：
 *   「选了文件后卡片是否真的显示出来」→ 这是**逻辑**，截图能看出来
 *
 * 用法：
 *   node scripts/shot-multi.mjs <url> <输出名> <动作1> [动作2 ...]
 *   动作语法：
 *     click:<选择器>     点一下
 *     eval:<JS 表达式>   执行任意 JS（返回 true/false）
 */
import { spawn } from 'node:child_process'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const ROOT = resolve(import.meta.dirname, '..')
const OUT_DIR = join(ROOT, 'screenshots')

const args = process.argv.slice(2)
const url = args[0] ?? 'http://127.0.0.1:5199/preview.html'
const name = args[1] ?? 'multi'
const actions = args.slice(2)
const CDP_PORT = 9700 + Math.floor(Math.random() * 200)

async function main() {
  mkdirSync(OUT_DIR, { recursive: true })
  const out = join(OUT_DIR, `${name}.png`)
  const profile = join('/tmp', `chrome-multi-${name}`)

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

    const list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json`)).json()
    const page = list.find((t) => t.type === 'page')
    if (!page) throw new Error('找不到 CDP 页面')

    const ws = new WebSocket(page.webSocketDebuggerUrl)
    let id = 0
    const pending = new Map()
    const consoleErrors = []

    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data)
      if (msg.id && pending.has(msg.id)) {
        pending.get(msg.id)(msg)
        pending.delete(msg.id)
      }
      if (msg.method === 'Runtime.exceptionThrown') {
        const d = msg.params?.exceptionDetails
        consoleErrors.push(d?.exception?.description ?? d?.text ?? 'unknown')
      }
      if (msg.method === 'Log.entryAdded' && msg.params?.entry?.level === 'error') {
        consoleErrors.push(msg.params.entry.text)
      }
    })

    await new Promise((r) => ws.addEventListener('open', r))
    const send = (method, params = {}) =>
      new Promise((resolveP) => {
        const mid = ++id
        pending.set(mid, resolveP)
        ws.send(JSON.stringify({ id: mid, method, params }))
      })

    await send('Runtime.enable')
    await send('Log.enable')

    // ── 依次执行动作 ──
    for (const action of actions) {
      const [kind, ...rest] = action.split(':')
      const payload = rest.join(':')
      let expr
      if (kind === 'click') {
        expr = `(() => {
          const el = document.querySelector(${JSON.stringify(payload)});
          if (!el) return 'NOT_FOUND';
          el.click();
          return 'CLICKED';
        })()`
      } else if (kind === 'eval') {
        expr = payload
      } else {
        console.log(`⚠ 未知动作：${action}`)
        continue
      }
      const res = await send('Runtime.evaluate', { expression: expr, returnByValue: true })
      const val = res.result?.result?.value
      console.log(`  ${kind}: ${String(val).slice(0, 160)}`)
      await sleep(1200)
    }

    // ── 截图 ──
    const shot = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true })
    const data = shot.result?.data
    if (!data) throw new Error('截图失败')
    writeFileSync(out, Buffer.from(data, 'base64'))
    console.log(`✓ ${out}`)
    if (consoleErrors.length) {
      console.log(`⚠ 控制台错误 ${consoleErrors.length} 条：`)
      for (const e of consoleErrors.slice(0, 6)) console.log('  - ' + e.split('\n')[0])
    } else {
      console.log('✓ 控制台无错误')
    }
    ws.close()
  } finally {
    chrome.kill()
    // ★ 清理失败**不能中断流程**（截图已经拿到了）
    //   Chrome 退出时可能还在写 Cache → ENOTEMPTY
    try {
      rmSync(profile, { recursive: true, force: true, maxRetries: 3 })
    } catch {
      /* 临时目录残留不影响结果 */
    }
  }
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
