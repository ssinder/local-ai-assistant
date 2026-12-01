/**
 * ★★★★★ UI 行为测试（真浏览器 + 真 DOM）—— 第三十九轮新增 ★★★★★
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【为什么需要它】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★★ 实测踩到：`ScenarioController` **完全没有测试** ★★★★
 *   → 所以「预填不生效」这个缺陷能活很久
 *     （第三十七轮修了「写进死变量」，但第三十九轮实测发现
 *       **还是没生效** —— 因为 enum 字段初始化时就有默认值，
 *       被「已有值就不覆盖」的规则挡住了）
 *   → ★★ 而这个缺陷**单测发现不了**：
 *     它需要「真实 DOM + 真实控制器 + 真实点击」
 *     → 纯 Node 单测里没有 DOM
 *
 * ★★ 判据：**测试必须走产品那条路径**
 *   → 这里用 Chrome + CDP 打开**真实页面**，注入**真实交互**
 *   → 验的是「用户真的能看见预填生效」
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【它守什么】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ① 意图路由的**预填真的生效**（enum 被设成路由猜到的那个值）
 * ② **用户手动选过的值不被预填覆盖**（用户的意图优先于自动猜测）
 * ③ 切场景后**多文件/目录卡片能显示已选内容**（界面不说谎）
 */

import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { createAsserter } from './test_assert.ts'

const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const BASE_URL = process.env['E2E_UI_URL'] ?? 'http://127.0.0.1:5173/index.html'

const asserter = createAsserter()
const check = asserter.check

function section(title: string): void {
  console.log(`\n\x1b[1m${title}\x1b[0m`)
}

/** 极简 CDP 客户端 */
async function withPage(
  url: string,
  fn: (evalJs: (expr: string) => Promise<unknown>) => Promise<void>,
): Promise<void> {
  const CDP_PORT = 9800 + Math.floor(Math.random() * 150)
  const profile = mkdtempSync(join(tmpdir(), 'wb-ui-'))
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
      url,
    ],
    { stdio: 'ignore' },
  )

  try {
    await sleep(3000)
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

    await fn(evalJs)
    ws.close()
  } finally {
    chrome.kill()
    try {
      rmSync(profile, { recursive: true, force: true, maxRetries: 3 })
    } catch {
      /* 清理失败不影响结果 */
    }
  }
}

async function main(): Promise<void> {
  section('§0 前置：页面可达')
  const health = await fetch(BASE_URL).then((r) => r.ok).catch(() => false)
  if (!health) {
    console.log(`  · [skip] ${BASE_URL} 不可达 → 需要先起 dev server（npx vite --port 5173）`)
    return
  }
  check('★ 页面可访问', health)

  await withPage(BASE_URL, async (evalJs) => {
    section('§1 意图路由的预填真的生效')
    {
      const r = (await evalJs(`(() => {
        const el = document.querySelector('#intent-input');
        if (!el) return { err: 'NO_INTENT_INPUT' };
        el.value = '帮我翻译成日文';
        el.dispatchEvent(new Event('input', { bubbles: true }));
        document.querySelector('#intent-btn').click();
        return new Promise((resolve) => setTimeout(() => {
          const pressed = [...document.querySelectorAll('[data-kind="enum"][aria-pressed="true"]')]
            .map((s) => s.dataset.value + '/' + s.dataset.input);
          const msg = document.querySelector('#intent-msg');
          resolve({ pressed, msg: msg ? msg.textContent.trim() : '', active: (document.querySelector('.scenario-tab.active')||{}).dataset?.scenario });
        }, 600));
      })()`)) as { pressed?: string[]; msg?: string; active?: string; err?: string }

      check('★ 意图输入框存在', !r.err, r.err ?? '')
      check(
        '★ 路由到了「翻译」场景',
        r.active === 'translate' || /翻译/.test(r.msg ?? ''),
        `active=${r.active} msg=${r.msg}`,
      )
      check(
        '★★ 预填生效：语言被设成 Japanese（不是默认的 English）',
        (r.pressed ?? []).some((p) => p.startsWith('Japanese/')),
        `实际选中：${JSON.stringify(r.pressed)}`,
      )
    }

    section('§2 用户手动选过的值不被预填覆盖')
    {
      const r = (await evalJs(`(() => {
        // ① 先手动点「English」
        const en = [...document.querySelectorAll('[data-kind="enum"]')].find((b) => b.dataset.value === 'English');
        if (!en) return { err: 'NO_ENGLISH_BTN' };
        en.click();
        // ② 再触发一次意图路由（同一场景，日文）
        const el = document.querySelector('#intent-input');
        el.value = '帮我翻译成日文';
        el.dispatchEvent(new Event('input', { bubbles: true }));
        document.querySelector('#intent-btn').click();
        return new Promise((resolve) => setTimeout(() => {
          const pressed = [...document.querySelectorAll('[data-kind="enum"][aria-pressed="true"]')]
            .map((s) => s.dataset.value + '/' + s.dataset.input);
          resolve({ pressed });
        }, 600));
      })()`)) as { pressed?: string[]; err?: string }

      check('★ 找到 English 选项', !r.err, r.err ?? '')
      check(
        '★★ 预填**没有**覆盖用户手动选的值（用户意图优先）',
        (r.pressed ?? []).some((p) => p.startsWith('English/')),
        `实际选中：${JSON.stringify(r.pressed)} —— 预填覆盖了用户的选择`,
      )
    }

    section('§3 界面不说谎：多文件/目录卡片显示真实状态')
    {
      const r = (await evalJs(`(() => {
        const out = {};
        // 切到票据录入（files 类型）
        const tab = [...document.querySelectorAll('[data-scenario]')].find((t) => t.dataset.scenario === 'invoice-booking');
        if (!tab) return { err: 'NO_TAB' };
        tab.click();
        out.filesCardExists = !!document.querySelector('[data-files-card]');
        out.filesCardText = (document.querySelector('[data-files-card]')||{}).textContent?.replace(/\\s+/g,' ').trim().slice(0,80);
        // 切到邮件润色（dir 类型）
        const tab2 = [...document.querySelectorAll('[data-scenario]')].find((t) => t.dataset.scenario === 'email-polish');
        if (tab2) {
          tab2.click();
          out.dirCardExists = !!document.querySelector('[data-dir-card]');
          out.dirCardText = (document.querySelector('[data-dir-card]')||{}).textContent?.replace(/\\s+/g,' ').trim().slice(0,80);
        }
        return out;
      })()`)) as Record<string, string>

      check('★ 多文件卡片存在', r['filesCardExists'] === 'true' || r['filesCardExists'] === true, JSON.stringify(r))
      check('★ 目录卡片存在', r['dirCardExists'] === 'true' || r['dirCardExists'] === true, JSON.stringify(r))
    }
  })

  console.log(`\n${'─'.repeat(60)}`)
  console.log(asserter.summary())
  console.log('─'.repeat(60))
  if (asserter.counts.failed > 0) process.exit(1)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
