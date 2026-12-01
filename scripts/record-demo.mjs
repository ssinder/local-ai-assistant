#!/usr/bin/env node
/**
 * ★★★★★ 演示 GIF 录制器 —— 把界面真实操作序列录成 GIF ★★★★★
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【这个脚本解决什么问题】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★ Star 转化的第一驱动是「看一眼就懂」——
 *   而「看一眼就懂」靠的是一段 30 秒的动态演示，不是静态截图。
 *
 * ★★★ 但这个项目有一条铁律：**不得用假数据冒充真实产品**。
 *   → 所以录制必须走**产品的真实渲染路径**
 *     （同一套 scenario-view / scenario-render / 真实 manifest），
 *     而不是另画一张图。
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【为什么用 CDP screencast 而不是「截多张图再拼」】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ① screencast 是**浏览器真实产出的帧序列** —— 有 CSS 过渡、有动画节奏，
 *    拼图则是一堆静止切面，拼接后像 PPT 翻页，不像软件在动。
 * ② 一次连接、一次编码 → 不会出现「截图时页面状态和录制时不同」。
 * ③ 帧带真实时间戳 → 可以按真实节奏播放，不会有「某帧卡住」的错觉。
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【诚实性约束】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★ 预览页的数据是 mock 的 —— 页面顶部已如实标注「模拟数据」。
 *   GIF 里**保留那个标注**（不裁掉横幅），
 *   → 不给用户「这是真实模型输出」的错觉。
 * ★ 界面、布局、渲染逻辑、文案 = 真实产品（同一套代码 + 真实 manifest）。
 *
 * 用法：
 *   node scripts/record-demo.mjs [输出名]
 */

import { spawn, execSync } from 'node:child_process'
import { mkdirSync, existsSync, writeFileSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

const ROOT = resolve(import.meta.dirname, '..')
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const OUT_DIR = join(ROOT, 'screenshots')
const name = process.argv[2] ?? 'demo'
const PORT = 5197
// ★ CDP 端口随机化 —— 避免与残留的 Chrome 实例冲突
//   （实测：固定端口在上一轮录制残留时会 ECONNREFUSED）
const CDP_PORT = 9800 + Math.floor(Math.random() * 180)

if (!existsSync(CHROME)) {
  console.error(`✗ 找不到 Chrome：${CHROME}`)
  process.exit(1)
}

/** ★ 动作序列 —— 每项 = [类型, 参数, 之后持续抓帧的毫秒数] */
const ACTIONS = [
  // ① 首屏：只有一张「检测我的电脑并自动配置」大按钮 → 停顿让人看清
  ['eval', `document.getElementById('card-auto')?.scrollIntoView({block:'center'})`, 900],

  // ② 点「检测我的电脑并自动配置」→ 硬件卡片 + 模型卡片出现
  ['click', '#btn-auto', 1800],

  // ③ 点「开始使用」→ 场景区出现（意图输入 + 场景 tab）
  ['click', '#btn-start', 1800],

  // ④ 走意图入口：输入「帮我审一下合同」→ 命中路由 → 自动切到合同审查
  ['eval', `(() => {
    const el = document.getElementById('intent-input');
    if (!el) return 'NO_INPUT';
    el.scrollIntoView({block:'center'});
    el.focus();
    el.value = '帮我审一下合同';
    el.dispatchEvent(new Event('input', { bubbles: true }));
    return 'TYPED';
  })()`, 700],
  ['click', '#intent-btn', 1500],

  // ⑤ 点「开始审查」→ 模拟跑完 → 滚到结果区看产出
  ['click', '#btn-run-scenario', 1800],

  // ⑥ 滚到结果区 —— 演示的**落点**必须是「产出」，不是「输入界面」
  //   （★ 人记住的是结果，不是表单）
  ['eval', `(() => {
    const r = document.getElementById('scenario-result');
    if (r) { r.scrollIntoView({ block: 'center' }); return 'SCROLLED'; }
    return 'NO_RESULT';
  })()`, 1200],
]

async function ensureServer() {
  try {
    const r = await fetch(`http://127.0.0.1:${PORT}/preview.html`, {
      signal: AbortSignal.timeout(2000),
    })
    if (r.ok) {
      console.log(`· dev server 已在 ${PORT}`)
      return
    }
  } catch {
    /* 没在跑 */
  }
  console.log(`· 启动 dev server（端口 ${PORT}）…`)
  spawn('npx', ['vite', '--port', String(PORT), '--strictPort', '--host', '127.0.0.1'], {
    cwd: join(ROOT, 'app'),
    detached: true,
    stdio: 'ignore',
  })
  for (let i = 0; i < 40; i++) {
    await sleep(1000)
    try {
      const r = await fetch(`http://127.0.0.1:${PORT}/preview.html`, {
        signal: AbortSignal.timeout(1500),
      })
      if (r.ok) return
    } catch {
      /* 继续等 */
    }
  }
  throw new Error('dev server 起不来')
}

async function main() {
  mkdirSync(OUT_DIR, { recursive: true })
  await ensureServer()

  const profile = join('/tmp', `chrome-demo-${name}`)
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
      '--window-size=900,1400',
      '--hide-scrollbars',
      '--force-device-scale-factor=1',
      `http://127.0.0.1:${PORT}/preview.html`,
    ],
    { stdio: 'ignore' },
  )

  try {
    await sleep(3500)

    const list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json`)).json()
    const page = list.find((t) => t.type === 'page')
    if (!page) throw new Error('找不到 CDP 页面')

    const ws = new WebSocket(page.webSocketDebuggerUrl)
    let id = 0
    const pending = new Map()
    const consoleErrors = []
    /** ★ 帧缓冲区 —— {data: base64, ts: ms} */
    const frames = []

    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data)
      if (msg.id && pending.has(msg.id)) {
        pending.get(msg.id)(msg)
        pending.delete(msg.id)
      }
      if (msg.method === 'Page.screencastFrame') {
        frames.push({ data: msg.params.data, ts: Date.now() })
        // ★ 必须 ack，否则浏览器停止推帧
        ws.send(JSON.stringify({ id: ++id, method: 'Page.screencastFrameAck', params: { sessionId: msg.params.sessionId } }))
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
    await send('Page.enable')

    // ★★★ 录制方式：**定时强制截图**，不用 screencast 推帧 ★★★
    //
    // ★★★ 为什么不用 `Page.startScreencast`：
    //   实测它**只在视觉发生变化时**才推帧（Chrome 的优化）。
    //   → 原版 mock 一次全渲染 → 首帧到底 → 只录到 1~11 帧 → GIF 没内容。
    //   → 改成「每 N 毫秒主动 captureScreenshot」→
    //     **帧数与时长完全可控**，且能精确对上操作节奏。
    //
    // ★ 保留 screencast 作为**补充**（它能捕捉 CSS 过渡的中间态），
    //   但主体靠主动截图 —— 确定性更高。
    await send('Page.startScreencast', {
      format: 'jpeg',
      quality: 70,
      maxWidth: 900,
      maxHeight: 1400,
      everyNthFrame: 1,
    })

    /** ★ 主动截一帧 */
    const grab = async () => {
      const shot = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false })
      const data = shot.result?.data
      if (data) frames.push({ data, ts: Date.now() })
    }

    // ★ 等首屏稳定
    await sleep(1800)
    await grab()

    /** ★ 在一个动作期间持续抓帧（捕捉过渡动画） */
    const grabDuring = async (ms, every = 220) => {
      const end = Date.now() + ms
      while (Date.now() < end) {
        await sleep(every)
        await grab()
      }
    }

    for (const [kind, payload, wait] of ACTIONS) {
      const expr =
        kind === 'click'
          ? `(() => { const el = document.querySelector(${JSON.stringify(payload)}); if (!el) return 'NOT_FOUND'; el.click(); return 'CLICKED'; })()`
          : payload
      const res = await send('Runtime.evaluate', { expression: expr, returnByValue: true })
      const val = res.result?.result?.value
      console.log(`  ${kind} ${payload.slice(0, 60)} → ${String(val).slice(0, 80)}`)
      await grabDuring(wait)
    }

    await sleep(600)
    await grab()
    await send('Page.stopScreencast')

    if (frames.length === 0) throw new Error('一帧都没录到')

    // ★ 落盘原始帧（供 Python 合成 GIF）
    const frameDir = join(OUT_DIR, `_frames_${name}`)
    rmSync(frameDir, { recursive: true, force: true })
    mkdirSync(frameDir, { recursive: true })
    const manifest = frames.map((f, i) => {
      const p = join(frameDir, `f${String(i).padStart(4, '0')}.png`)
      writeFileSync(p, Buffer.from(f.data, 'base64'))
      return { file: p, ts: f.ts }
    })
    writeFileSync(join(frameDir, 'manifest.json'), JSON.stringify(manifest, null, 2))
    console.log(`✓ ${frames.length} 帧 → ${frameDir}`)

    if (consoleErrors.length) {
      console.log(`⚠ 控制台错误 ${consoleErrors.length} 条：`)
      for (const e of consoleErrors.slice(0, 6)) console.log('  - ' + String(e).split('\n')[0])
    } else {
      console.log('✓ 控制台无错误')
    }

    ws.close()
  } finally {
    chrome.kill()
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
