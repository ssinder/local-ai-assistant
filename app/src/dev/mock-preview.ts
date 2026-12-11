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

import { esc } from '../orchestrator/html.ts'
import { buildVerdict } from '../ui/plain-language.ts'
// ★★★ 与产品共用同一套首启向导（2026-12-09）—— 预览页不许骗人
import {
  renderWizardBar,
  isCardVisible,
  WIZARD_CARDS,
  type WizardState,
} from '../ui/wizard.ts'
import {
  buildOfflineBoundary,
  buildPrivacyPromise,
} from '../orchestrator/offline.ts'
import {
  buildAutoModelSubtitle,
  plainModelName,
  buildFitBadge,
  buildModelCardSubtitle,
  buildSpeedHint,
  buildUnmeasuredNote,
} from '../orchestrator/auto-setup.ts'
// ★ 第三十八轮：类型导入（mock 的假数据也要符合产品契约）
import type { FitLevel } from '../orchestrator/types.ts'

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
    // ★ 第三十八轮：补齐 slowTps / fastTps ——
    //   `SpeedExpectation` 有 4 个字段，mock 只给了 2 个
    //   → tsc 报 TS2345（对象缺字段）
    //   → ★ 判据：**mock 的数据形状要与产品一致** ——
    //     否则 mock 与产品的契约会分叉，而预览页正是给人看「产品长什么样」的
    slowTps: 30,
    fastTps: 50,
  },
}

/**
 * ★ 第三十八轮：加显式类型 —— 对象字面量的字符串属性会被**拓宽**成 `string`
 *   → `fitLevel: 'comfortable'` 的类型是 `string` 而不是 `FitLevel`
 *   → 传给 `buildFitBadge(fitLevel)` 时 tsc 报 TS2345
 *   → ★ 判据：**mock 也必须类型正确** ——
 *     它是「预览页看到的产品样子」，类型错了说明它和产品的契约已经分叉
 *
 * ★ 类型形状与 `auto-setup.ts::buildModelCardSubtitle` 的参数一致
 *   （那是产品侧的真相源 → mock 与产品同源）
 */
const FAKE_MODELS: {
  name: string
  path: string
  sizeBytes: number
  sha256: string | null
  verified: boolean | null
  requiredMemoryGb: number
  fitLevel: FitLevel
}[] = [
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
  // ★★★★★ 第四十九轮：mock 与产品**用同一套结论渲染** ★★★★★
  //
  //   ★★★ 为什么：
  //     原来 mock 自己手写了 4 行硬件信息 → 与产品**各写一份** →
  //     产品改了、mock 没改 → **预览页看到的不是产品的样子**
  //     → 而预览页存在的意义**恰恰是**这个。
  //   → 现在两边都调 `buildVerdict` → 不可能分叉。
  const verdict = buildVerdict(
    d.totalMemoryGb,
    d.availableMemoryGb,
    d.backend === 'metal' ? '苹果芯片显卡加速' : d.backend,
  )
  box.innerHTML = `
    <div class="verdict ${verdict.level === 'ok' ? 'verdict-ok' : 'verdict-warn'}">
      <span class="verdict-mark">${verdict.level === 'ok' ? '✓' : '!'}</span>
      <span class="verdict-text">${verdict.text}</span>
    </div>
    <details class="hw-detail">
      <summary>看详细配置</summary>
      <div class="hw-rows">
        <div class="hw-row"><span class="hw-k">内存</span><span class="hw-v">${d.totalMemoryGb} GB（当前可用 ${d.availableMemoryGb} GB）</span></div>
        <div class="hw-row"><span class="hw-k">处理器</span><span class="hw-v">${d.cpuCores} 核</span></div>
        <div class="hw-row"><span class="hw-k">磁盘剩余</span><span class="hw-v">${d.freeDiskGb} GB</span></div>
      </div>
    </details>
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
  // ★ 第四十九轮：自动选中的那个**不显示文件名**（用户不需要知道 .gguf 是什么）
  box.innerHTML = FAKE_MODELS.map(
    (m) => {
      const isAuto = m.path === FAKE_AUTOCONF.modelPath
      return `
      <div class="model-item ${isAuto ? 'sel' : ''}">
        <div class="model-name">${isAuto ? '已为你选好 · 速度与质量均衡' : plainModelName(m.sizeBytes, m.fitLevel)}</div>
        <div class="model-sub">${isAuto ? buildAutoModelSubtitle(m.sizeBytes) : buildModelCardSubtitle(m)}</div>
        ${isAuto ? '' : `<div class="model-badges">${buildFitBadge(m.fitLevel)}${buildUnmeasuredNote(true)}</div>`}
      </div>`
    },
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
      <div class="usage-scn-row"><span class="usage-scn-name">论文润色</span><span class="usage-scn-stat">10 次 · 成功 90%</span><span class="usage-scn-stat">平均 2.5 万字</span><span class="usage-scn-stat">平均 9 秒</span><span class="usage-scn-warn">有 2 次处理量太大，被自动缩短了</span></div>
      <div class="usage-scn-row"><span class="usage-scn-name">合同审查</span><span class="usage-scn-stat">3 次 · 成功 33%</span><span class="usage-scn-stat">平均 5000 字</span><span class="usage-scn-stat">平均 2.1 分</span></div>
      <div class="usage-scn-row"><span class="usage-scn-name">简历改写</span><span class="usage-scn-stat">25 次 · 成功 96%</span><span class="usage-scn-stat">平均 1000 字</span><span class="usage-scn-stat">平均 3.4 秒</span></div>
    </div>`
}

/**
 * ★★★★★ 第五十一轮：mock 走**产品的状态机**，不再一次全渲染 ★★★★★
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【这个文件解决什么问题】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★ 原先的 mock 一上来就把 5 张卡片全部 `display: block`：
 *   → 首屏看起来像「所有功能都摆好了」
 *   → 但**产品的真实首屏只有一张「检测我的电脑并自动配置」卡片**
 *   → 预览页与产品**在状态机上不一致** → 预览页失真。
 *
 * ★★★ 为什么这不只是「预览页不够好看」：
 *   预览页是**唯一**能让外部人看到产品的窗口（没有桌面端也能看）。
 *   如果它展示的是一个「所有卡片都在」的版本，
 *   看到的人会以为真实产品也是这样的 → **预览页在骗人**。
 *
 * ★★★ 修法：mock 复用产品 `main.ts` 的**同一套阶段推进语义**：
 *   阶段 0：只有「检测我的电脑并自动配置」
 *   阶段 1：点它 → 硬件卡片 + 模型卡片
 *   阶段 2：点「开始使用」→ 场景区
 *   阶段 3：跑完 → 用量统计
 *   → **每个阶段都有真实的状态过渡** → 录出来的演示才有「软件在推进」的感觉。
 *
 * ★★ 这也让 GIF 录制有意义：原来 mock 一次全渲染 → 首帧就到底 → GIF 没内容。
 */
/**
 * ★★★ mock 与产品共用同一套向导（2026-12-09）★★★
 *
 * 预览页是外部人唯一能看到产品的窗口 —— 它必须走**同一份** `wizard.ts`，
 * 否则「预览页在骗人」的老毛病会立刻回来。
 */
let mockWizard: WizardState = { detected: false, configured: false, engineReady: false }
let mockWizardExpanded = false

function applyMockWizard(): void {
  const bar = document.getElementById('wizard-bar')
  if (bar) bar.innerHTML = renderWizardBar(mockWizard, mockWizardExpanded)
  for (const id of WIZARD_CARDS) {
    const el = document.getElementById(id)
    if (el) el.style.display = isCardVisible(id, mockWizard, mockWizardExpanded) ? 'block' : 'none'
  }
}

/** ★ 推进到「配置完成」阶段：硬件 + 模型 + 可开始 */
function stageConfigured(): void {
  renderHw()
  renderModelList()
  mockWizard = { detected: true, configured: true, engineReady: false }
  applyMockWizard()
  // ★ 「开始使用」按钮启用 —— 产品里它要等模型选好，
  //   而 mock 到这一步已经渲染了「已选模型」卡片 → 语义上就是「可以开始」。
  const startBtn = document.getElementById('btn-start') as HTMLButtonElement | null
  if (startBtn) startBtn.disabled = false
}

/** ★ 推进到「可用」阶段：场景区出来 */
function stageReady(): void {
  mockWizard = { ...mockWizard, engineReady: true }
  applyMockWizard()
}

/** ★ 推进到「跑完」阶段：用量统计 */
function stageDone(): void {
  renderUsage()
  applyMockWizard()
}

function renderAll(): void {
  // ★ 隐私边界表是**首屏就摊开**的（产品承诺不藏起来）→ 一直显示
  renderPrivacyBoundary()

  // ★★★ 阶段 0：只显示首屏卡片 ★★★
  //   其余卡片按状态机在后续阶段逐个出现（见 stageConfigured / stageReady / stageDone）

  // ★★★ 第四十二轮：mock 也走**声明驱动**的渲染 ★★★
  //
  //   ★★★ 为什么 mock 也要跟着改：
  //     mock 的意义是「不启动桌面端也能看界面长什么样」——
  //     如果 mock 用的是旧的手写面板，而产品用新的声明渲染，
  //     **两者会慢慢分叉** → 预览页看到的就不再是产品的样子。
  //   → mock 与产品共用 `scenario-view.ts` / `scenario-render.ts`。
  void renderMockScenarios()

  // ★ 首屏就按向导摆好卡片 + 绑定「查看上一步的详情」
  applyMockWizard()
  const wizBar = document.getElementById('wizard-bar')
  if (wizBar) {
    wizBar.addEventListener('click', (e) => {
      const target = e.target as HTMLElement
      if (!target.closest('#wiz-toggle')) return
      mockWizardExpanded = !mockWizardExpanded
      applyMockWizard()
    })
  }

  // ★ 丢文件入口：预览页**没有引擎与授权**，只能如实说明（不许假装能用）
  const dropPick = document.getElementById('drop-pick')
  if (dropPick) {
    dropPick.addEventListener('click', () => {
      const msg = document.getElementById('message')
      if (msg) {
        msg.textContent =
          '这是界面预览：真实应用里点这里会弹出系统文件对话框，并把文件自动放进当前功能对应的位置。'
        msg.className = 'message info'
        msg.style.display = ''
      }
    })
  }

  // ★ 场景选择器收纳（与产品一致）：点了 tab 或候选 → 收起
  const pickerBtn = document.getElementById('picker-summary')
  const pickerBody = document.getElementById('picker-body')
  const collapsePicker = (): void => {
    pickerBtn?.setAttribute('aria-expanded', 'false')
    if (pickerBody) pickerBody.hidden = true
  }
  document.getElementById('scenario-tabs')?.addEventListener('click', collapsePicker)
  document.getElementById('intent-candidates')?.addEventListener('click', collapsePicker)

  // ★ 「加一个功能」：预览页没有授权与读盘能力 —— 如实说明，不假装能用
  document.getElementById('btn-install-package')?.addEventListener('click', () => {
    const msg = document.getElementById('message')
    if (msg) {
      msg.textContent =
        '这是界面预览：真实应用里点这里会让你选一个场景包文件夹，' +
        '先过「纯声明式」安全闸门（带代码的包会被拒绝），再装进功能列表。'
      msg.className = 'message info'
      msg.style.display = ''
    }
  })

  // ★ 「看看有什么可装的」：预览页不联网 —— 如实说明
  document.getElementById('btn-browse-registry')?.addEventListener('click', () => {
    const list = document.getElementById('registry-list')
    if (list) {
      list.innerHTML =
        '<div class="registry-empty">这是界面预览：真实应用里点这里会从项目索引获取可安装的功能列表。</div>'
    }
  })

  // ── 绑定「检测我的电脑并自动配置」→ 阶段 1 ──
  const btnAuto = document.getElementById('btn-auto')
  if (btnAuto) {
    btnAuto.addEventListener('click', () => {
      stageConfigured()
    })
  }

  // ── 绑定「开始使用」→ 阶段 2 ──
  const btnStart = document.getElementById('btn-start')
  if (btnStart) {
    btnStart.addEventListener('click', () => {
      stageReady()
    })
  }

  // ── 绑定「开始运行场景」→ 阶段 3（模拟一次完成） ──
  const btnRun = document.getElementById('btn-run-scenario')
  if (btnRun) {
    btnRun.addEventListener('click', () => {
      // ★ mock 不真跑模型（预览页没有引擎），但**状态机要走完** ——
      //   否则用户看到「跑完了但什么都没变」→ 与真实产品的行为不一致。
      const result = document.getElementById('scenario-result')
      if (result) {
        result.innerHTML = `
          <div class="card" style="margin:0">
            <h2>✓ 审查完成，结果已保存到：</h2>
            <p style="color:var(--text-2);font-size:13px;margin:0 0 10px">
              这是<b>界面预览</b>，数据为模拟值。真实运行时这里会显示按条款逐条的风险清单。
            </p>
          </div>`
      }
      stageDone()
    })
  }
}

/**
 * ★ 用**真实 manifest + 真实渲染器**渲染 mock 的场景界面
 *
 * ★ manifest 从打包产物里取不到（mock 页没有 glob），
 *   所以这里用一份**内联**的声明 —— 但结构与真实 manifest 完全一致。
 *   → 形状漂移会被渲染器的降级逻辑兜住。
 */
async function renderMockScenarios(): Promise<void> {
  const { buildScenarioView } = await import('../ui/scenario-view.ts')
  const { renderScenarioPanel, renderScenarioTab } = await import('../ui/scenario-render.ts')
  const { buildFileCardView } = await import('../ui/file-state.ts')
  const { renderFileCard, renderFilesCard } = await import('../ui/file-card.ts')
  const { buildPermissionBadge, renderPermissionBadge } = await import('../ui/permission-badge.ts')

  // ★★★★★ 第四十五轮：mock 改用**真实的 manifest** ★★★★★
  //
  //   ★★★ 为什么：
  //     原来 mock 里**内联**了 3 个场景的声明副本。
  //     → 每加一个场景都要记得同步 mock —— 而「忘了同步」就是**分叉**：
  //       预览页看到的不是产品的样子，而预览页的意义正是这个。
  //   → 现在 mock 直接**加载场景包目录里的真实 manifest**，
  //     与产品走**同一条路径** → 永远不可能分叉。
  //
  //   ★ 实现：用 Vite 的 `import.meta.glob` 直接读场景包（构建期展开）。
  const rawManifests = import.meta.glob('../../scenarios/*/manifest.yaml', {
    eager: true,
    query: '?raw',
    import: 'default',
  }) as unknown as Record<string, string>

  const { parse: parseYaml } = await import('yaml')

  const manifests = Object.entries(rawManifests).map(([path, raw]) => {
    const id = path.match(/scenarios\/([^/]+)\//)?.[1] ?? 'unknown'
    const doc = parseYaml(raw) as Record<string, unknown>
    // ★ 只留界面需要的字段 —— 引擎字段（steps 等）对 mock 无意义
    // ★ 第三十八轮：显式转 string ——
    //   `doc['id']` 的类型是 `unknown` → `?? id` 的结果也是 `unknown`
    //   → 后面 `m.id.startsWith('_')` 就报 TS2339（unknown 上没有这个方法）
    //   → 而运行时它**确实是字符串**（YAML 里 id 是字符串）
    return {
      id: String(doc['id'] ?? id),
      name: String(doc['name'] ?? id),
      ui: doc['ui'] ?? {},
      inputs: doc['inputs'] ?? [],
      outputs: doc['outputs'] ?? [],
      capabilities: doc['capabilities'] ?? [],
    }
  }).filter((m) => {
    // ★ 与产品**同一个判据**：`ScenarioSource.listScenarioIds` 过滤 `_` 前缀
    //   （`_shared` / `_templates` / `_demo-*` 都是基础设施，不是场景）。
    //   → mock 与产品用同一判据，才不会一个显示一个不显示。
    if (m.id === 'unknown') return false
    return !m.id.startsWith('_')
  })

  const views = manifests.map((m) => buildScenarioView(m as never))
  const tabs = document.getElementById('scenario-tabs')
  const host = document.getElementById('scenario-panel-host')
  const titleEl = document.getElementById('scenario-card-title')
  // ★ 第三十八轮：断言成 `HTMLButtonElement`
  //   `getElementById` 返回 `HTMLElement` → `disabled` 是 `HTMLButtonElement` 专有属性
  //   → tsc 报 TS2339
  //   ★ 注意：`getElementById` **不支持泛型参数**（DOM 标准如此）
  //     → `getElementById<HTMLButtonElement>(...)` 会报 TS2558
  //   → 所以这里用类型断言（运行时它确实是 button）
  const btn = document.getElementById('btn-run-scenario') as HTMLButtonElement | null
  if (!tabs || !host) return

  let active = views[0]?.id ?? ''

  const render = (): void => {
    tabs.innerHTML = views.map((v) => renderScenarioTab(v, v.id === active)).join('')
    const view = views.find((v) => v.id === active)
    host.innerHTML = view ? renderScenarioPanel(view) : ''
    if (titleEl && view) titleEl.textContent = view.title
    if (btn && view) {
      btn.textContent = view.runLabel
      // ★★★★ 第四十八轮：mock 里把按钮**启用** ★★★★
      //
      //   ★★★ 为什么这是必须修的：
      //     预览页的**全部意义**是「让人看到产品长什么样、怎么用」。
      //     而一个**永远灰着**的按钮会让看到的人以为「这个功能没做完」。
      //     → 实际只是 mock 没模拟 `state.selectedModel` / `state.engineRunning`。
      //   → 产品里的判定是 `selectedModel.length > 0 && !engineRunning`，
      //     而 mock 已经渲染出了「已选模型」卡片 → 语义上就是「可运行」。
      btn.disabled = false
    }

    for (const t of tabs.querySelectorAll<HTMLElement>('.scenario-tab')) {
      t.onclick = () => {
        const id = t.dataset['scenario']
        if (id) { active = id; render() }
      }
    }

    // ★ 第四十四轮：mock 里演示「文件已选 + 已授权」的卡片状态
    //   （真实界面由用户点「选择文件」触发）
    const fileCard = host.querySelector('[data-file-card]') as HTMLElement | null
    if (fileCard) {
      const name = fileCard.dataset['fileCard'] ?? ''
      const field = view?.fields.find((f) => f.name === name)
      // ★★★★ 第四十八轮：文件名**按场景给**（原来所有场景都显示「简历.txt」）★★★
      //
      //   ★★★ 为什么这是必须修的：
      //     预览页的场景 tab 有 4 个，但每个场景的文件卡片都写死「简历.txt」
      //     → 切到「审合同」看到的是「简历.txt」→ **与场景不符**，
      //       看的人会以为产品把文件搞混了。
      //     → 而预览页的意义就是「让人看到产品长什么样」，
      //       **看到的东西必须是对的**。
      const SAMPLE_FILE: Record<string, string> = {
        'resume-rewrite': '简历.txt',
        'paper-polish': '论文.txt',
        'contract-review': '合同.txt',
        translate: '待翻译文档.txt',
        // ★★★★★ 第五十轮：新增场景也要有对应文件名 ★★★★★
        //   ★ 为什么必须加：预览页的**全部意义**是「让人看到产品长什么样」，
        //   而缺了它会显示「示例文件.txt」—— 与场景不符，
        //   看的人会以为产品把文件搞混了。
        'code-explain': '示例代码.py',
        // ★ 第五十轮：表格分析场景的示例文件
        'table-analyze': '销售数据.csv',
        // ★ 第五十轮：长文摘要场景的示例文件
        'summarize': '技术方案.md',
        // ★ 第五十轮：会议纪要场景的示例文件
        'meeting-notes': '会议转写.txt',
        // ★ 第三十五轮：邮件润色场景（★ 纯文本场景，没有文件）
        'email-polish': '（直接填在下面的输入框里）',
        // ★ 第三十五轮：票据录入场景（★ 多文件）
        'invoice-booking': '3 张票据',
      }
      const sampleName = SAMPLE_FILE[view?.id ?? ''] ?? '示例文件.txt'
      const card = buildFileCardView(`/Users/test/${sampleName}`, field?.accept, { state: 'ready', sizeBytes: 12_400 })
      const holder = document.createElement('div')
      holder.innerHTML = renderFileCard(card, name)
      const fresh = holder.firstElementChild
      if (fresh) fileCard.replaceWith(fresh)
      // ★ 授权徽标 → 已授权
      const badge = host.querySelector('.scope-badge') as HTMLElement | null
      if (badge) badge.outerHTML = renderPermissionBadge(buildPermissionBadge('granted'))
    }

    // ★★★★ 第三十八轮：mock 也要演示**多文件卡片**已选状态 ★★★★
    //
    // ★★ 为什么必须加：
    //   预览页的价值是「让人看到产品长什么样、怎么用」。
    //   而 `invoice-booking`（票据录入）用的是**多选**文件
    //   → 它的卡片结构与单文件**完全不同**（列表 + 每项一个 ✕）
    //   → mock 不处理它 → 预览页上那个 tab 显示的是**单文件的样式**
    //     → 看的人会以为「票据录入一次只能选一个文件」—— **与产品不符**
    //   → ★ 判据：**mock 展示的必须是产品真实的样子**
    const filesCard = host.querySelector('[data-files-card]') as HTMLElement | null
    if (filesCard) {
      const name = filesCard.dataset['filesCard'] ?? ''
      const demoFiles = [
        '/Users/test/餐饮发票-01.pdf',
        '/Users/test/交通发票-02.jpg',
        '/Users/test/住宿发票-03.pdf',
      ]
      const holder2 = document.createElement('div')
      holder2.innerHTML = renderFilesCard(demoFiles, name)
      const fresh2 = holder2.firstElementChild
      if (fresh2) filesCard.replaceWith(fresh2)
    }
  }
  render()
}

/**
 * ★★★★★ 第五十轮：mock 也要初始化**意图入口** ★★★★★
 *
 * ★★★★ 为什么 mock 必须有它：
 *   预览页的价值是「让人看到产品长什么样、怎么用」。
 *   而意图入口是本轮新增的**主入口**——
 *   → mock 里没有它 = 预览页展示的是一个**已经不存在的界面**。
 *   → 而这正是第四十七轮「mock 必须与产品同源」的延伸：
 *     不只是「读真实 manifest」，还要**用真实交互**。
 *
 * ★★ mock 里用的是**真实路由模块**（`intent-router.ts`）——
 *   → 预览页看到的路由行为就是产品的路由行为。
 */
async function initMockIntentEntry(): Promise<void> {
  const { routeByKeywords } = await import('../orchestrator/intent-router.ts')
  const { buildIntentEntryView } = await import('../ui/intent-entry.ts')

  const input = document.getElementById('intent-input') as HTMLInputElement | null
  const btn = document.getElementById('intent-btn')
  const hint = document.getElementById('intent-hint')
  const msg = document.getElementById('intent-msg')
  const cands = document.getElementById('intent-candidates')
  if (!input || !btn || !hint || !msg || !cands) return

  // ★ mock 的场景清单（用真实的 manifest）
  const rawManifests = import.meta.glob('../../scenarios/*/manifest.yaml', {
    query: '?raw',
    import: 'default',
    eager: true,
  }) as unknown as Record<string, string>
  const { parse: parseYaml } = await import('yaml')
  const manifests = Object.entries(rawManifests)
    .map(([path, raw]) => {
      try {
        return parseYaml(raw) as { id: string; name: string; ui?: { tab?: string; intro?: string } }
      } catch {
        return null
      }
    })
    .filter((m): m is NonNullable<typeof m> => !!m && !m.id.startsWith('_'))

  const scenarioList = manifests.map((m) => ({
    id: m.id,
    label: m.ui?.tab ?? m.name,
    description: m.ui?.intro ?? '',
  }))

  const render = (route: ReturnType<typeof routeByKeywords> | null): void => {
    const view = buildIntentEntryView(route, scenarioList)
    hint.textContent = view.hint
    if (view.message) {
      msg.textContent = view.message
      msg.style.display = ''
    } else {
      msg.style.display = 'none'
    }
    if (view.candidates.length > 0) {
      cands.innerHTML = view.candidates
        .map((c) => {
          const el = document.createElement('button')
          el.className = 'intent-candidate'
          el.type = 'button'
          const l = document.createElement('span')
          l.className = 'intent-candidate-label'
          l.textContent = c.label
          el.appendChild(l)
          const d = document.createElement('span')
          d.className = 'intent-candidate-desc'
          d.textContent = c.description
          el.appendChild(d)
          const w = document.createElement('span')
          w.className = 'intent-candidate-why'
          // ★★ 第五十一轮修正：只在**真命中**时显示「因为你说的是…」
          //
          //   ★★★ 实测踩到的 bug：
          //     「没匹配上」分支列出的候选，其 `matched` 是**空数组**
          //     → 无条件渲染就会得到「因为你说的是「」」
          //     → **空引号比不显示更糟**（它看起来像界面出错了）。
          //   → 产品侧（main.ts）本来就有 `matched.length > 0` 的守卫，
          //     但 **mock 漏了** → 预览页与产品在这一点上**不一致**
          //     → 而预览页存在的意义恰恰是「展示产品长什么样」。
          if (c.matched.length > 0) {
            w.textContent = `因为你说的是「${c.matched.join('、')}」`
            el.appendChild(w)
          }
          el.onclick = () => {
            // ★★ 通用处理**不是场景** → 没有 tab 可切
            //   （产品侧走 runGeneralEntry，mock 侧只做提示）
            if (c.isGeneral) {
              const msg = document.getElementById('intent-msg')
              if (msg) {
                msg.textContent = '通用处理需要在桌面应用里运行（这里只是界面预览）。'
                msg.style.display = ''
              }
              return
            }
            // ★ mock：点候选 = 切到那个 tab（与产品一致）
            const tab = document.querySelector<HTMLElement>(
              `.scenario-tab[data-scenario="${c.scenarioId}"]`,
            )
            tab?.click()
          }
          return el.outerHTML
        })
        .join('')
      cands.style.display = ''
    } else {
      cands.innerHTML = ''
      cands.style.display = 'none'
    }
  }

  const handle = (): void => {
    const text = input.value
    if (!text.trim()) {
      render(null)
      return
    }
    const route = routeByKeywords(
      manifests.map((m) => ({ manifest: m as never })),
      text,
    )
    render(route)
    // ★ 确定 → 直接切到那个场景的 tab（与产品行为一致）
    if (route.scenarioId) {
      const tab = document.querySelector<HTMLElement>(
        `.scenario-tab[data-scenario="${route.scenarioId}"]`,
      )
      tab?.click()
    }
  }

  btn.addEventListener('click', handle)
  input.addEventListener('keydown', (e) => {
    const ev = e as KeyboardEvent
    if (ev.key === 'Enter') {
      ev.preventDefault()
      handle()
    }
  })
  render(null)
}

console.log('[mock] 渲染完成')
renderAll()

// ★★★★★ 第五十轮：初始化意图入口（mock 与产品用同一套路由）★★★★★
void initMockIntentEntry()

// 供外部检查用
;(globalThis as Record<string, unknown>)['__mockReady'] = true
