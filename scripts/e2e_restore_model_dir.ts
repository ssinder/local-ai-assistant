/**
 * ★★★★★ 真机验证：启动时恢复「上次选的模型目录」（第三十九轮）★★★★★
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【为什么需要这个脚本】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★★ 真机实测（桌面 App）发现： ★★★★
 *   `state.modelDir` 之前只在内存 → **每次启动 App 都要重选一遍**
 *   → 用户体验：装好模型后，每次打开都要再点一次「选择模型文件夹」
 *
 * ★★ 为什么不能靠「单测」验证 ★★
 *   → 单测里 `state.modelDir` 一直在内存 → **「重启后」根本不会发生**
 *   → 判据：**「重启后」的行为，单进程测试永远验不到**
 *   → ★ 必须有**真浏览器 + 加载前注入 mock**的验证
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【怎么验】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★ 用 CDP 的 `Page.addScriptToEvaluateOnNewDocument` ——
 *   在**页面脚本执行前**注入 Tauri IPC 的 mock
 *   → 模拟「App 已经记住了 /tmp/wb-models」
 *   → 页面启动时就应该自动恢复 → 界面出现「已选模型」卡片
 *   → ★ 而不需要用户再点一次「选择模型文件夹」
 */

import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { createAsserter } from './test_assert.ts'

const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const BASE_URL = process.env['E2E_UI_URL'] ?? 'http://127.0.0.1:5173/index.html'
const MOCK_DIR = '/tmp/wb-models'

const asserter = createAsserter()
const check = asserter.check

function section(title: string): void {
  console.log(`\n\x1b[1m${title}\x1b[0m`)
}

/** ★ 加载前注入的 mock：模拟「已记住模型目录」 */
const PRELOAD_MOCK = `
(() => {
  const calls = [];
  window.__WB_CALLS__ = calls;
  const mkModel = (name, bytes, gb) => ({
    name, path: '${MOCK_DIR}/' + name, sizeBytes: bytes,
    sha256: null, verified: null, requiredMemoryGb: gb, fitLevel: 'comfortable',
  });
  const speed = { label: '大约 30-50 词每秒', detail: '日常够用', slowTps: 30, fastTps: 50 };
  const internals = {
    invoke: (cmd, args) => {
      calls.push(cmd);
      if (cmd === 'recall_model_dir') return Promise.resolve('${MOCK_DIR}');
      if (cmd === 'list_models') return Promise.resolve([
        mkModel('qwen3.5-2b-q4km.gguf', 1280835840, 2),
      ]);
      if (cmd === 'autoconfigure') return Promise.resolve({
        device: {
          totalMemoryGb: 24, availableMemoryGb: 9, cpuCores: 10, freeDiskGb: 100,
          backend: 'metal', backendUsable: true, tier: 'performance',
          tierName: '增强档', tierDesc: '可以跑 4B 模型',
          measuredAccuracyPercent: 92, speed,
        },
        selection: { tier: 'performance', modelName: 'qwen3.5-2b-q4km.gguf', reason: '已记住的目录' },
        modelPath: '${MOCK_DIR}/qwen3.5-2b-q4km.gguf', knownModel: true,
      });
      if (cmd === 'detect_hardware') return Promise.resolve({
        totalMemoryGb: 24, availableMemoryGb: 9, tier: 'performance', tierName: '增强档',
        backend: 'metal', freeDiskGb: 100, recommendedModelName: 'qwen3.5-2b-q4km.gguf',
        recommendedModelBytes: 1280835840, recommendedCtx: 4096, recommendedParallel: 1,
        measuredAccuracyPercent: 92, speed,
      });
      if (cmd === 'remember_model_dir') return Promise.resolve(null);
      if (cmd === 'usage_summary') return Promise.resolve({ totalRuns: 0, completed: 0, failed: 0, avgLatencyMs: 0, byScenario: [] });
      return Promise.resolve(null);
    },
  };
  Object.defineProperty(window, '__TAURI_INTERNALS__', { value: internals, writable: true, configurable: true });
})();
`

async function main(): Promise<void> {
  section('§0 前置：页面可达')
  const health = await fetch(BASE_URL).then((r) => r.ok).catch(() => false)
  if (!health) {
    console.log(`  · [skip] ${BASE_URL} 不可达 → 需要先起 dev server（npx vite --port 5173）`)
    return
  }
  check('★ 页面可访问', health)

  const CDP_PORT = 9900 + Math.floor(Math.random() * 80)
  const profile = mkdtempSync(join(tmpdir(), 'wb-restore-'))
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
      '--window-size=1200,1800',
      '--hide-scrollbars',
      'about:blank',
    ],
    { stdio: 'ignore' },
  )

  try {
    await sleep(2500)
    const list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json`)).json()
    const page = list.find((t: { type: string }) => t.type === 'page')
    if (!page) throw new Error('找不到 CDP 页面')

    const ws = new WebSocket(page.webSocketDebuggerUrl)
    let id = 0
    const pending = new Map<number, (v: unknown) => void>()
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data as string)
      if (msg.id && pending.has(msg.id)) {
        pending.get(msg.id)!(msg)
        pending.delete(msg.id)
      }
    })
    await new Promise((r) => ws.addEventListener('open', r))

    const send = (method: string, params: unknown = {}) =>
      new Promise<never>((resolveP) => {
        const mid = ++id
        pending.set(mid, resolveP as (v: unknown) => void)
        ws.send(JSON.stringify({ id: mid, method, params }))
      })

    const evalJs = async (expr: string): Promise<unknown> => {
      const res = (await send('Runtime.evaluate', {
        expression: expr,
        returnByValue: true,
        awaitPromise: true,
      })) as { result?: { result?: { value?: unknown } } }
      return res.result?.result?.value
    }

    // ★★★ 关键：在页面脚本执行**之前**注入 mock ★★★
    await send('Page.enable')
    await send('Page.addScriptToEvaluateOnNewDocument', { source: PRELOAD_MOCK })
    await send('Page.navigate', { url: BASE_URL })
    await sleep(4500)

    section('§1 启动时调用了 recall_model_dir')
    {
      const calls = (await evalJs(`JSON.stringify(window.__WB_CALLS__ || [])`)) as string
      const list2 = JSON.parse(calls || '[]') as string[]
      check(
        '★ 启动时调用了 recall_model_dir',
        list2.includes('recall_model_dir'),
        `实际调用：${JSON.stringify(list2)}`,
      )
      check(
        '★ 恢复后调用了 list_models（把记住的目录里的模型列出来）',
        list2.includes('list_models'),
        `实际调用：${JSON.stringify(list2)}`,
      )
      check(
        '★ 恢复后跑了 autoconfigure（硬件探测 + 选型）',
        list2.includes('autoconfigure'),
        `实际调用：${JSON.stringify(list2)}`,
      )
    }

    section('§2 界面显示了恢复的模型（用户不用再选一次）')
    {
      const r = (await evalJs(`(() => {
        const card = document.querySelector('#card-model');
        const hw = document.querySelector('#card-hw');
        const list = document.querySelector('#model-list');
        return {
          modelCardShown: card ? getComputedStyle(card).display !== 'none' : false,
          hwCardShown: hw ? getComputedStyle(hw).display !== 'none' : false,
          listText: list ? list.textContent.replace(/\\s+/g, ' ').trim().slice(0, 120) : '',
          autoBtnText: (document.querySelector('#btn-auto')||{}).textContent,
        };
      })()`)) as Record<string, string>

      check(
        '★★ 「已选模型」卡片显示出来了（用户不用再选）',
        r['modelCardShown'] === true,
        JSON.stringify(r),
      )
      check(
        '★★ 「你的电脑」卡片显示出来了',
        r['hwCardShown'] === true,
        JSON.stringify(r),
      )
      // ★★ 断言要写「意图」而不是「某个文件名出现在哪」
      //   → 模型列表在「已自动选中」时显示的是**模型卡片**（大小/内存/速度）
      //   → 而不是文件名列表 → 所以判据是「**显示了模型信息**」
      check(
        '★ 模型列表显示了恢复的模型信息',
        /GB/.test(r['listText'] ?? '') && r['listText'] !== '',
        `实际：${r['listText']}`,
      )
      // ★★★ 诊断：把内部状态也打出来（状态对了但界面没显示 → 看是哪一层的问题）
      const diag = (await evalJs(`(() => {
        const el = document.querySelector('#card-model');
        return JSON.stringify({
          inlineStyle: el ? el.getAttribute('style') : 'NO_EL',
          computed: el ? getComputedStyle(el).display : 'NO_EL',
          hwInline: (document.querySelector('#card-hw')||{}).getAttribute?.('style'),
          calls: window.__WB_CALLS__,
          autoReport: (document.querySelector('#auto-report')||{}).textContent?.replace(/\\s+/g,' ').trim().slice(0,100),
        });
      })()`)) as string
      console.log('  · 诊断：' + diag)
    }

    ws.close()
  } finally {
    chrome.kill()
    try {
      rmSync(profile, { recursive: true, force: true, maxRetries: 3 })
    } catch {
      /* 清理失败不影响结果 */
    }
  }

  console.log(`\n${'─'.repeat(60)}`)
  console.log(asserter.summary())
  console.log('─'.repeat(60))
  if (asserter.counts.failed > 0) process.exit(1)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
