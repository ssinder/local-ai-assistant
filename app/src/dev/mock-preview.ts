/**
 * ★★★★★ 浏览器里的「Tauri 模拟器」—— 用假后端复现真实界面流程 ★★★★★
 *
 * 【它解决什么】
 *
 *   ★★★ Tauri 应用只能在桌面窗口里测，
 *   但桌面窗口在自动化环境里**截不到图、点不了按钮**。
 *   → 界面逻辑（渲染、状态流转、错误提示）就没法验证。
 *
 *   ★ 解决办法：注入 `window.__TAURI_INTERNALS__`，
 *   让 `@tauri-apps/api` 的 `invoke` 转到**我们的假实现**。
 *   → 同一份前端代码、同一套渲染逻辑，只是后端换成假的。
 *
 * 【★★★ 这不是「给产品加测试后门」】
 *
 *   ★ mock 只在**这个预览页**里存在（`/preview.html`），
 *   产品的 `index.html` **一行都不改**，
 *   生产构建也不会包含它（见 `vite.config.ts` 的排除规则）。
 *
 * 【★ mock 的响应要「像真的」】
 *
 *   ★★★ 假数据如果明显不真实，界面就会暴露问题（这正是价值）。
 *   例如：真实设备报告里有「可用内存」「后端类型」「速度预期」，
 *   少一个字段界面就会显示 undefined —— 那正是要抓的 bug。
 *
 *   ★★ 这条纪律已经付出过代价：
 *   第一版 mock 少写了 `speed` 的结构、`fitLevel` 的取值、
 *   `renderPrivacyBoundary` 的来源 —— 界面直接白屏。
 *   → 假数据必须照抄真实类型，不能凭印象写。
 */

import {
  buildOfflineBoundary,
  buildPrivacyPromise,
} from '../orchestrator/offline.ts'
import {
  buildFitBadge,
  buildMemoryHint,
  buildModelCardSubtitle,
  buildSpeedHint,
  buildUnmeasuredNote,
} from '../orchestrator/auto-setup.ts'

// ── 假后端 ────────────────────────────────────────────────

/** ★★★ mock 的设备画像 —— 模拟一台 16GB 的 M 系列 Mac */
const FAKE_DEVICE = {
  totalMemoryGb: 16,
  availableMemoryGb: 9.2,
  cpuCores: 10,
  freeDiskGb: 186,
  backend: 'metal',
  backendUsable: true,
  tier: 'performance',
  tierName: '增强档',
  tierDesc: '可以跑 4B 模型，速度与质量都比较好',
  measuredAccuracyPercent: 92,
  speed: {
    label: '大约 30-50 词每秒',
    detail: '日常改写简历、润色论文不会觉得慢',
  },
}

const FAKE_MODELS = [
  {
    name: 'qwen3.5-4b-q4km.gguf',
    path: '/models/qwen3.5-4b-q4km.gguf',
    sizeBytes: 2740937888,
    sha256: null,
    verified: null,
    requiredMemoryGb: 4.5,
    fitLevel: 'comfortable',
  },
  {
    name: 'qwen3.5-2b-q4km.gguf',
    path: '/models/qwen3.5-2b-q4km.gguf',
    sizeBytes: 1280835840,
    sha256: null,
    verified: null,
    requiredMemoryGb: 2.0,
    fitLevel: 'comfortable',
  },
  {
    name: 'qwen3.5-0.8b-q4km.gguf',
    path: '/models/qwen3.5-0.8b-q4km.gguf',
    sizeBytes: 532517120,
    sha256: null,
    verified: null,
    requiredMemoryGb: 1.5,
    fitLevel: 'comfortable',
  },
]

const FAKE_AUTOCONF = {
  device: FAKE_DEVICE,
  knownModel: true,
  modelPath: '/models/qwen3.5-4b-q4km.gguf',
  modelFileName: 'qwen3.5-4b-q4km.gguf',
  reason: '这台电脑有 16GB 内存，4B 模型跑得动，而且实测准确率最高（92%）。',
  degradedNote: '',
  blockedReason: '',
  rejected: [
    {
      fileName: 'qwen3.5-9b-q4km.gguf',
      reason: '需要 12GB 内存，当前只剩 9.2GB 可用，装不下。',
    },
  ],
  limitingFactor: null,
  tier: 'performance',
  tierCeiling: 'performance',
}

const FAKE_SIDECAR = {
  running: true,
  port: 8310,
  modelPath: '/models/qwen3.5-4b-q4km.gguf',
  tier: 'performance',
  backend: 'metal',
  ready: true,
  error: null,
}

const FAKE_USAGE = {
  totalRuns: 38,
  successfulRuns: 34,
  budgetHits: 2,
  degradedRuns: 1,
  avgTokensPerSuccess: 8734,
  p50Tokens: 2100,
  p95Tokens: 24000,
  p50Retries: 0,
  p95Retries: 1,
  avgSteps: 12,
  avgLatencyMs: 9400,
  byScenario: [
    {
      scenarioId: 'paper-polish',
      runs: 10,
      successfulRuns: 9,
      budgetHits: 2,
      degradedRuns: 0,
      avgTokensPerSuccess: 25000,
      avgLatencyMs: 9000,
      avgSteps: 42,
    },
    {
      scenarioId: 'resume-rewrite',
      runs: 25,
      successfulRuns: 24,
      budgetHits: 0,
      degradedRuns: 1,
      avgTokensPerSuccess: 1000,
      avgLatencyMs: 3400,
      avgSteps: 6,
    },
    {
      scenarioId: 'contract-review',
      runs: 3,
      successfulRuns: 1,
      budgetHits: 0,
      degradedRuns: 0,
      avgTokensPerSuccess: 5000,
      avgLatencyMs: 125000,
      avgSteps: 12,
    },
  ],
}

const RESPONSES: Record<string, unknown> = {
  detect_hardware: FAKE_DEVICE,
  autoconfigure: FAKE_AUTOCONF,
  list_models: FAKE_MODELS,
  start_sidecar: FAKE_SIDECAR,
  sidecar_status: FAKE_SIDECAR,
  usage_summary: FAKE_USAGE,
  granted_directories: ['/Users/test/Documents'],
  pick_directory: '/models',
  pick_file: '/Users/test/简历.txt',
  record_usage: true,
}

// ★ 在浏览器里 `window` 是只读的 —— 不能赋值，只能往它身上挂东西
;(globalThis as Record<string, unknown>)['__TAURI_INTERNALS__'] = {
  transformCallback: (cb: unknown) => cb,
  unregisterCallback: () => {},
  convertFileSrc: (p: string) => p,
  invoke: async (cmd: string, args?: Record<string, unknown>): Promise<unknown> => {
    console.log(`[mock] invoke ${cmd}`, args ?? '')
    return RESPONSES[cmd] ?? null
  },
}

// ── 复用产品的真实渲染逻辑 ────────────────────────────────

const $ = <T extends HTMLElement = HTMLElement>(sel: string): T =>
  document.querySelector(sel) as T

/** ★ 转义（与 main.ts 同一份逻辑） */
function esc(s: string): string {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

/**
 * ★ 与产品 `main.ts` 的 `renderPrivacyBoundary` **完全一致**的渲染逻辑
 *   —— 照搬真实实现，而不是另写一份。
 */
function renderPrivacyBoundary(): void {
  const promiseEl = $('#privacy-promise')
  if (promiseEl) promiseEl.textContent = buildPrivacyPromise()

  const box = $('#privacy-boundary')
  if (!box) return

  const rows = buildOfflineBoundary(false)
  const NET_LABEL: Record<string, string> = {
    never: '不联网',
    'local-only': '仅本机',
    yes: '需要联网',
  }

  box.innerHTML = rows
    .map(
      (r) => `
      <div class="boundary-row">
        <span class="boundary-item">${esc(r.item)}</span>
        <span class="boundary-net ${r.network}">${esc(NET_LABEL[r.network] ?? r.network)}</span>
        <span class="boundary-detail">${esc(r.detail)}</span>
      </div>
    `,
    )
    .join('')
}

/** ★ 设备卡片 */
function renderHw(): void {
  const d = FAKE_DEVICE
  const box = $('#hw-info')
  if (!box) return
  box.innerHTML = `
    <div class="hw-row"><span class="hw-k">内存</span><span class="hw-v">${d.totalMemoryGb} GB（当前可用 ${d.availableMemoryGb} GB）</span></div>
    <div class="hw-row"><span class="hw-k">处理器</span><span class="hw-v">${d.cpuCores} 核</span></div>
    <div class="hw-row"><span class="hw-k">磁盘剩余</span><span class="hw-v">${d.freeDiskGb} GB</span></div>
    <div class="hw-row"><span class="hw-k">计算方式</span><span class="hw-v">${d.backend === 'metal' ? '显卡加速（Metal）' : d.backend}</span></div>
  `
  const tip = $('#accuracy-tip')
  if (tip) {
    tip.textContent = `${d.tierName} · ${buildSpeedHint(d.speed)} · 预计准确率 ${d.measuredAccuracyPercent}%`
  }
}

/** ★ 模型列表 */
function renderModelList(): void {
  const box = $('#model-list')
  if (!box) return
  box.innerHTML = FAKE_MODELS.map(
    (m) => `
      <div class="model-item ${m.path === FAKE_AUTOCONF.modelPath ? 'sel' : ''}">
        <div class="model-name">${m.name}</div>
        <div class="model-sub">${buildModelCardSubtitle(m)}</div>
        <div class="model-badges">${buildFitBadge(m.fitLevel)}${buildMemoryHint(m.requiredMemoryGb)}${buildUnmeasuredNote(true)}</div>
      </div>`,
  ).join('')
}

/** ★ 用量面板 */
function renderUsage(): void {
  const box = $('#usage-summary')
  if (!box) return
  const s = FAKE_USAGE
  const mins = Math.round((s.avgLatencyMs ?? 0) / 100) / 10
  box.innerHTML = `
    <div class="usage-grid">
      <div class="usage-cell"><span class="usage-num">${s.totalRuns}</span><span class="usage-label">总运行次数</span></div>
      <div class="usage-cell"><span class="usage-num">${s.successfulRuns}</span><span class="usage-label">完整完成</span></div>
      <div class="usage-cell"><span class="usage-num">${s.degradedRuns}</span><span class="usage-label">完成了一部分</span></div>
      <div class="usage-cell"><span class="usage-num">${mins}<span class="usage-unit">秒</span></span><span class="usage-label">平均耗时</span></div>
    </div>
    ${
      s.budgetHits > 0
        ? `<p class="usage-note">有 ${s.budgetHits} 次因为内容太长而提前停止 —— 换个短一点的文件通常会更好。</p>`
        : ''
    }
    <div class="usage-scn">
      <div class="usage-scn-title">各场景分别花了多少</div>
      <div class="usage-scn-row"><span class="usage-scn-name">论文润色</span><span class="usage-scn-stat">10 次 · 成功 90%</span><span class="usage-scn-stat">平均 2.5 万 token</span><span class="usage-scn-stat">平均 9 秒</span><span class="usage-scn-warn">撞预算 2 次</span></div>
      <div class="usage-scn-row"><span class="usage-scn-name">合同审查</span><span class="usage-scn-stat">3 次 · 成功 33%</span><span class="usage-scn-stat">平均 5000 token</span><span class="usage-scn-stat">平均 2.1 分</span></div>
      <div class="usage-scn-row"><span class="usage-scn-name">简历改写</span><span class="usage-scn-stat">25 次 · 成功 96%</span><span class="usage-scn-stat">平均 1000 token</span><span class="usage-scn-stat">平均 3.4 秒</span></div>
    </div>`
}

function renderAll(): void {
  renderPrivacyBoundary()
  renderHw()
  renderModelList()
  renderUsage()

  for (const id of ['card-hw', 'card-model', 'card-start', 'card-scenario', 'card-usage']) {
    const el = document.getElementById(id)
    if (el) el.style.display = 'block'
  }
  // ★ 场景面板也显示出来（默认只显示第一个）
  const paperPanel = document.getElementById('panel-paper-polish')
  if (paperPanel) paperPanel.style.display = 'block'

  // ★★★ 第三十二轮：mock 也支持场景切换 ★★★
  //   否则预览页点了「审合同」没反应 ——
  //   而预览页存在的意义就是「不启动桌面端也能看界面长什么样」。
  const panels = ['resume-rewrite', 'paper-polish', 'contract-review']
  for (const tab of document.querySelectorAll<HTMLElement>('.scenario-tab')) {
    tab.addEventListener('click', () => {
      const id = tab.dataset['scenario']
      if (!id) return
      for (const p of panels) {
        const el = document.getElementById(`panel-${p}`)
        if (el) el.style.display = p === id ? 'block' : 'none'
      }
      for (const t of document.querySelectorAll<HTMLElement>('.scenario-tab')) {
        t.classList.toggle('active', t.dataset['scenario'] === id)
      }
    })
  }
}

console.log('[mock] 渲染完成')
renderAll()

// 供外部检查用
;(globalThis as Record<string, unknown>)['__mockReady'] = true
