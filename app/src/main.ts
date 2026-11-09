/**
 * 本地 AI 助手 —— 前端入口
 *
 * ★★★ 设计原则（面向电脑小白）★★★
 *
 * 1. **首屏只有一个大按钮**：「检测我的电脑并自动配置」
 * 2. **不做多级导航**：所有功能在一屏内，不藏菜单
 * 3. **每一步都有明确的下一步提示**：不出现「你还可以...」这种开放式引导
 * 4. **错误必须可操作**：直接把 Rust 侧返回的中文提示显示出来
 * 5. **不用「模型」「后端」「档位」这类术语**：
 *    说「快 / 更好」，说「电脑配置」，说「引擎」
 *
 * ★★★ 与后端的契约：
 *   所有能力都走 Tauri invoke（见 app/src-tauri/src/commands.rs），
 *   前端**没有**任何绕过 Rust 的路径访问能力。
 *
 * ★★★ 选型逻辑**不在前端**（第十轮改动）：
 *   原来前端有三段式选型（按文件名 → 按体积 → 兜底随便挑），
 *   有三个真实缺陷（会挑到会塌陷的模型 / 装不下的模型 / 跑不动的模型）。
 *   现在统一由 Rust 侧的 `autoconfigure` 完成 ——
 *   **界面层不该有业务规则**，前端只负责展示决策报告。
 */
import { invoke } from '@tauri-apps/api/core'
// ★★ 用户提示文案来自可测试的模块 —— 界面层不写业务规则
import {
  buildAlternativeHint,
  buildFitBadge,
  buildFitHint,
  buildLimitingHint,
  buildMemoryHint,
  buildModelCardSubtitle,
  buildSpeedHint,
  buildUnmeasuredNote,
} from './orchestrator/auto-setup.ts'
import {
  buildOfflineBoundary,
  buildPrivacyPromise,
} from './orchestrator/offline.ts'

// ── 类型（与 Rust 侧 serde 输出对应）─────────────────────────

interface HardwareProfile {
  totalMemoryGb: number
  tier: 'minimal' | 'standard' | 'performance'
  tierName: string
  recommendedModelBytes: number
  recommendedCtx: number
  recommendedParallel: number
  backend: 'cuda' | 'vulkan' | 'metal' | 'cpu'
  freeDiskGb: number
  recommendedModelName: string
  measuredAccuracyPercent: number
  /** ★ 当前可用内存 —— 第十一轮新增，与自动配置报告口径一致 */
  availableMemoryGb: number
}

interface ModelFile {
  name: string
  path: string
  /** ★ 下载体积（磁盘占用）—— 与运行内存**不是一回事** */
  sizeBytes: number
  sha256: string | null
  verified: boolean | null
  /** ★★★ 运行时需要多少内存（GB）—— 第十四轮新增 */
  requiredMemoryGb?: number
  /** ★★★ 三档适配状态 —— 第十四轮新增 */
  fitLevel?: FitLevel
}

interface SidecarStatus {
  running: boolean
  pid: number | null
  port: number
  model: string | null
  tier: 'minimal' | 'standard' | 'performance'
  backend: 'cuda' | 'vulkan' | 'metal' | 'cpu'
  lastError: string | null
  lastErrorCode: string | null
}

// ── 自动配置（第十轮新增）──────────────────────────────────

interface DeviceReport {
  totalMemoryGb: number
  availableMemoryGb: number
  cpuCores: number
  freeDiskGb: number
  backend: 'cuda' | 'vulkan' | 'metal' | 'cpu'
  tier: 'minimal' | 'standard' | 'performance'
  tierName: string
  tierDesc: string
  measuredAccuracyPercent: number
  /** ★★★ 速度预期 —— 面向小白的「大概会有多快」 */
  speed?: SpeedExpectation
}

interface RejectedModel {
  fileName: string
  reason: string
}

/** ★★ 阻塞类型 —— 内存与磁盘的解法完全不同，必须分开渲染 */
type BlockedKind = 'memory' | 'disk' | 'memoryAndDisk' | 'noModel' | 'backendUnavailable'

interface BlockedInfo {
  kind: BlockedKind
  requiredMemoryGb: number
  availableMemoryGb: number
  requiredDiskGb: number
  freeDiskGb: number
  message: string
}

/** ★★★ 上限受限的原因 —— 即使能跑也要主动告知 */
type LimitingFactor = 'diskSpace' | 'memory' | 'memoryAndDisk'

/** ★★★ 三档适配判定 —— 与 Rust 的 `FitLevel` 对应 */
type FitLevel = 'comfortable' | 'tight' | 'blocked'

/** ★★★ 更流畅的替代品 */
interface ComfortableAlternative {
  fileName: string
  sizeLabel: string
  measuredAccuracy: number
  measured: boolean
  accuracyDelta: number
}

/** ★★★ 速度预期 */
interface SpeedExpectation {
  label: string
  detail: string
  slowTps: number
  fastTps: number
}

interface Selection {
  fileName: string
  sizeBytes: number
  tier: 'minimal' | 'standard' | 'performance'
  /** ★ 为什么选它 —— 展示给用户，不做黑盒 */
  reason: string
  measuredAccuracy: number
  /**
   * ★★ 这个准确率是实测得来的吗？
   * 为 false 时是占位值 —— 前端**不得**说「实测 X%」。
   */
  measured: boolean
  /** ★ 降级说明 */
  degradedNote: string
  /** ★ 被排除的候选 —— 让用户知道「为什么不是别的」 */
  rejected: RejectedModel[]
  /** ★ 能不能真的跑起来 */
  canRun: boolean
  /** ★★★ 三档适配判定 */
  fitLevel?: FitLevel
  /** ★★★ 更流畅的替代品 */
  comfortableAlternative?: ComfortableAlternative
  /** ★ 跑不起来的原因（用户可操作） */
  blockedReason: string
  /** ★ 结构化的阻塞信息 */
  blocked?: BlockedInfo
  /** ★★★ 是什么限制了这台电脑的上限 */
  limitingFactor?: LimitingFactor
}

interface AutoConfigureResult {
  device: DeviceReport
  selection: Selection
  modelPath: string
  knownModel: boolean
}

// ── 工具 ──────────────────────────────────────────────────

const $ = <T extends HTMLElement>(sel: string): T => {
  const el = document.querySelector<T>(sel)
  if (!el) throw new Error(`元素不存在: ${sel}`)
  return el
}

function fmtSize(bytes: number): string {
  if (bytes >= 1_000_000_000) return `${(bytes / 1_000_000_000).toFixed(2)} GB`
  if (bytes >= 1_000_000) return `${(bytes / 1_000_000).toFixed(0)} MB`
  return `${bytes} B`
}

/** ★ 档位名翻译 —— 面向小白，不说「minimal/standard」 */
const TIER_LABEL: Record<string, { name: string; desc: string }> = {
  minimal: { name: '轻量', desc: '适合 4-8GB 内存的老电脑' },
  standard: { name: '标准', desc: '适合 8-16GB 内存的普通电脑' },
  performance: { name: '增强', desc: '适合 16GB 以上内存的电脑' },
}

const BACKEND_LABEL: Record<string, string> = {
  cuda: 'NVIDIA 显卡',
  vulkan: '显卡（Vulkan）',
  metal: '苹果芯片',
  cpu: '纯 CPU（较慢）',
}

/** ★★★ 转义用户可见文本 —— 防止文件名里的尖括号破坏 HTML */
function esc(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

// ── 状态 ──────────────────────────────────────────────────

const state = {
  hardware: null as HardwareProfile | null,
  models: [] as ModelFile[],
  selectedModel: '' as string,
  engineRunning: false,
  /** ★ 自动配置的结果 */
  auto: null as AutoConfigureResult | null,
  /** ★ 模型文件夹路径（自动配置与手动选择共用） */
  modelDir: '' as string,
  /** ★ 用户是否手动改过模型（改过就不再自动覆盖） */
  manualOverride: false,
}

// ── 渲染 ──────────────────────────────────────────────────

/**
 * ★★★ 渲染「隐私能力边界」
 *
 * ★★ 第十四轮的核心 UX 修正：
 *   原来的副标题写的是「完全离线运行，数据不会离开你的电脑」。
 *   这是一句**无法验证的绝对化承诺** ——
 *   而本应用的真实边界是：
 *     - 内容处理与推理：确实完全本地 ✓
 *     - 模型文件：需要用户自己下载（当前版本）
 *
 *   把它换成一句**能兑现**的话，并配一张可展开的边界表。
 *
 * ★ 为什么边界表要默认折叠：
 *   愿意读细节的人可以展开；
 *   不愿意读的人拿到「一句话承诺」已经够用。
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

function render(): void {
  const hw = state.hardware
  const tier = hw ? TIER_LABEL[hw.tier] : null

  // 顶部：电脑配置
  const hwBox = $('#hw-info')
  if (hw) {
    hwBox.innerHTML = `
      <div class="hw-row">
        <span class="hw-label">内存</span>
        <span class="hw-value">${hw.totalMemoryGb} GB</span>
      </div>
      <div class="hw-row">
        <span class="hw-label">当前可用</span>
        <span class="hw-value">${hw.availableMemoryGb} GB</span>
      </div>
      <div class="hw-row">
        <span class="hw-label">推荐档位</span>
        <span class="hw-value">${tier?.name ?? hw.tier} · ${tier?.desc ?? ''}</span>
      </div>
      <div class="hw-row">
        <span class="hw-label">计算方式</span>
        <span class="hw-value">${BACKEND_LABEL[hw.backend] ?? hw.backend}</span>
      </div>
      <div class="hw-row">
        <span class="hw-label">磁盘剩余</span>
        <span class="hw-value">${hw.freeDiskGb} GB</span>
      </div>
      <div class="hw-row">
        <span class="hw-label">这台电脑能达到</span>
        <span class="hw-value">约 ${hw.measuredAccuracyPercent}% 准确率</span>
      </div>
    `
    // ★ 诚实提示：低配机器的准确率天花板是实测出来的，不是随口说的
    const tip = $('#accuracy-tip')
    const better = hw.tier === 'minimal' ? 92 : hw.tier === 'standard' ? 92 : null
    if (better && hw.measuredAccuracyPercent < better) {
      tip.style.display = 'block'
      tip.textContent = `这台电脑的准确率上限约 ${hw.measuredAccuracyPercent}%。如果电脑内存达到 16GB，可提升到约 ${better}%。`
    } else {
      tip.style.display = 'none'
    }
  }

  // 模型列表
  const list = $('#model-list')
  if (state.models.length === 0) {
    list.innerHTML = `
      <div class="empty">
        还没有找到模型文件。<br />
        <span class="empty-sub">请把 .gguf 模型文件放到「模型」文件夹后重新扫描。</span>
      </div>
    `
  } else {
    const autoName = state.auto?.selection.fileName ?? ''
    list.innerHTML = state.models
      .map((m) => {
        const isAuto = m.name === autoName
        const checked = m.path === state.selectedModel ? ' checked' : ''
        // ★★★ 模型卡副标题：**下载体积 · 运行内存 · 适配状态**
        //
        // ★ 为什么必须分开显示（第十四轮竞品调研核心发现）：
        //   用户看到「2.74 GB」会自然推断「跑起来就吃 2.74GB 内存」，
        //   于是下载 8GB 模型到 8GB 电脑上 → 直接卡死。
        //   GPT4All 官方模型表就是两列分列：
        //     `Filesize 4.66 GB` | `RAM Required 8 GB`
        const subtitle = buildModelCardSubtitle(m)
        const fitBadge = buildFitBadge(m.fitLevel)
        const fitClass =
          m.fitLevel === 'blocked'
            ? ' badge danger'
            : m.fitLevel === 'tight'
              ? ' badge warn'
              : ' badge fit-ok'
        return `
          <label class="model-item">
            <input type="radio" name="model" value="${esc(m.path)}"${checked} />
            <span class="model-name">
              ${esc(m.name)}
              <span class="model-sub">${esc(subtitle)}</span>
            </span>
            ${fitBadge ? `<span class="${fitClass.trim()}">${esc(fitBadge)}</span>` : ''}
            ${isAuto ? '<span class="badge">自动选择</span>' : ''}
          </label>
        `
      })
      .join('')

    list.querySelectorAll<HTMLInputElement>('input[name=model]').forEach((radio) => {
      radio.addEventListener('change', () => {
        state.selectedModel = radio.value
        state.manualOverride = true
        updateStartButton()
      })
    })
  }

  updateStartButton()
}

/**
 * ★★★ 渲染「自动配置决策报告」
 *
 * ★★★ 为什么要把这块做出来：
 *   「自动」不等于「黑盒」。如果只告诉用户「我们帮你选好了」，
 *   用户会怀疑是不是被降级了、被坑了。
 *   把「为什么选它」「为什么排除别的」「如果不行该做什么」摊开讲，
 *   自动配置才可信。
 */
function renderAutoReport(): void {
  const box = $('#auto-report')
  const auto = state.auto
  if (!auto) {
    box.innerHTML = ''
    return
  }

  const { device, selection } = auto
  const sel = selection

  // ★ 指标卡：把这台电脑的「能到什么水平」直接量化给用户看
  //
  // ★★ 第十四轮新增「速度」一项：
  //   用户除了关心「准不准」，也关心「**等多久**」。
  //   竞品全都做了（LM Studio 显示 tok/s、Msty 给量化对照）。
  const speedHint = buildSpeedHint(device.speed)
  const metrics = `
    <div class="metrics">
      <div class="metric"><b>${device.availableMemoryGb} GB</b>当前可用内存</div>
      <div class="metric"><b>${device.measuredAccuracyPercent}%</b>实测准确率</div>
      <div class="metric"><b>${BACKEND_LABEL[device.backend] ?? device.backend}</b>计算方式</div>
      ${speedHint ? `<div class="metric"><b>${esc(speedHint)}</b>大致速度</div>` : ''}
    </div>
  `

  // ★★★ 上限受限提示 —— 即使现在能跑，也要主动告诉用户
  //
  //   ★★★ 为什么必须有这个（第十一轮实测抓出来的真缺陷）：
  //     16GB 机器，磁盘只剩 1GB → 选型器挑 0.8B（装得下）→ 能跑。
  //     但磁盘快满这件事如果只藏在「被排除候选」的折叠列表里，
  //     用户根本不会看到 —— 他会以为「我这电脑只能跑小模型」。
  //
  //     实际上清一下磁盘就能用 4B（92% vs 76%）。
  //     **主动告知** 和 **藏在折叠区** 的差别，是用户能不能多拿 16pp 准确率。
  //
  // ★ 文案生成放在 `auto-setup.ts`（可测试），前端只负责渲染。
  const limitingHint = buildLimitingHint(sel.limitingFactor, device)
  const limiting = limitingHint
    ? `<div class="decision-hint">${esc(limitingHint)}</div>`
    : ''

  // ★★ 阻塞信息分块渲染 —— 内存与磁盘的解法完全不同
  const blocked = !sel.canRun
    ? `<div class="decision-blocked">${esc(sel.blockedReason)}</div>`
    : ''

  // ★★★ 准确率展示必须区分「实测」与「未实测」
  //
  //   用户自己下载的模型没测过 —— 说「实测 60%」是编造我们没做过的测量。
  const accuracyNote = buildUnmeasuredNote(sel.measured)
  const accuracyBlock = accuracyNote
    ? `<div class="decision-hint">${esc(accuracyNote)}</div>`
    : ''

  // ★★★ 三档适配提示 —— 「能跑」不等于「跑得流畅」（第十四轮）
  //
  //   ★★ 这是竞品调研发现的核心缺口：
  //     本项目原来只有 canRun 布尔值，
  //     于是「16GB 跑 4B（流畅 50 tok/s）」和
  //     「8GB 跑 4B（勉强 6.7 tok/s）」显示完全一样 —— 体验差 7 倍。
  //
  //   ★ 而「能跑但很慢」是最危险的中间态：
  //     用户以为一切正常，实际每次等 30 秒，然后以为软件卡死了。
  const fitHint = buildFitHint(sel.fitLevel)
  const fitBlock = fitHint
    ? `<div class="decision-warn">${esc(fitHint)}</div>`
    : ''

  // ★★★ 更流畅的替代品 —— 保持准确率优先，但告诉用户还有更快的选择
  //
  //   ★ 不自动改选：准确率差 12pp 是产品决策，不该由技术逻辑替用户做。
  const altHint = buildAlternativeHint(sel.comfortableAlternative)
  const altBlock = altHint
    ? `<div class="decision-hint">${esc(altHint)}</div>`
    : ''

  const decision = `
    <div class="decision">
      <div class="decision-title">
        ${sel.fileName ? `已自动选择：${esc(sel.fileName)}` : '没有找到可用的模型'}
      </div>
      <div class="decision-why">${esc(sel.reason)}</div>
      ${sel.degradedNote ? `<div class="decision-degraded">${esc(sel.degradedNote)}</div>` : ''}
      ${fitBlock}
      ${accuracyBlock}
      ${altBlock}
      ${limiting}
      ${blocked}
    </div>
    ${metrics}
  `

  // ★ 被排除的候选：折叠显示 —— 用户想看就看，不强迫
  const rejected = sel.rejected.length
    ? `
    <details class="why">
      <summary>为什么没选其他模型（${sel.rejected.length} 个）</summary>
      ${sel.rejected
        .map(
          (r) =>
            `<div class="rejected-item"><b>${esc(r.fileName)}</b> — ${esc(r.reason)}</div>`,
        )
        .join('')}
    </details>`
    : ''

  box.innerHTML = decision + rejected
}

function updateStartButton(): void {
  const btn = $<HTMLButtonElement>('#btn-start')
  const ready = state.selectedModel.length > 0 && !state.engineRunning
  btn.disabled = !ready
  btn.textContent = state.engineRunning ? '引擎运行中' : '开始使用'
}

// ── 消息提示 ──────────────────────────────────────────────

function showMessage(text: string, kind: 'info' | 'error' | 'ok' = 'info'): void {
  const box = $('#message')
  box.className = `message ${kind}`
  box.textContent = text
  box.style.display = text ? 'block' : 'none'
}

// ── 与后端交互 ────────────────────────────────────────────

async function detectHardware(): Promise<void> {
  try {
    state.hardware = await invoke<HardwareProfile>('detect_hardware')
  } catch (e) {
    showMessage(`检测电脑配置失败：${String(e)}`, 'error')
  }
}

/**
 * ★★★ 一键自动配置 —— 首屏主操作
 *
 * 流程：选模型文件夹 → 调用 Rust 侧 `autoconfigure` → 展示决策报告
 *
 * ★★★ 为什么「选文件夹」不能省：
 *   模型文件可能有几百 MB 到几 GB，不可能在安装包里塞几个。
 *   而且用户可能自己下过更好的模型 —— 必须允许指向任意目录。
 */
async function runAutoConfigure(): Promise<void> {
  const btn = $<HTMLButtonElement>('#btn-auto')
  btn.disabled = true
  btn.textContent = '正在检测…'
  showMessage('正在检测电脑配置并挑选合适的模型…', 'info')

  try {
    // 1. 让用户选模型文件夹（首次会记住）
    if (!state.modelDir) {
      const dir = await invoke<string | null>('pick_directory')
      if (!dir) {
        btn.disabled = false
        btn.textContent = '检测我的电脑并自动配置'
        showMessage('已取消。想手动选择模型的话，点下面的「选择模型文件夹」。', 'info')
        return
      }
      state.modelDir = dir
    }

    // 2. 交给 Rust 侧做检测与选型
    const result = await invoke<AutoConfigureResult>('autoconfigure', { dir: state.modelDir })
    state.auto = result

    // 3. 同步模型列表（让用户能看见全部候选并手动改）
    state.models = await invoke<ModelFile[]>('list_models', { dir: state.modelDir })

    // 4. 应用选型结果
    if (!state.manualOverride) {
      state.selectedModel = result.modelPath
    } else {
      // 手动改过 → 保留用户的选择，但仍展示报告供参考
      const stillThere = state.models.some((m) => m.path === state.selectedModel)
      if (!stillThere) state.selectedModel = result.modelPath
    }

    // 5. 同步硬件信息（Rust 侧的探测比前端更准）
    state.hardware = await invoke<HardwareProfile>('detect_hardware')

    // 6. 渲染
    renderAutoReport()
    render()
    $('#card-hw').style.display = 'block'
    $('#card-model').style.display = 'block'
    $('#card-start').style.display = 'block'
    $('#step-auto').className = 'step done'

    // 7. 提示
    if (result.selection.canRun) {
      showMessage('配置完成，可以直接点「开始使用」。', 'ok')
    } else {
      showMessage(result.selection.blockedReason, 'error')
    }
  } catch (e) {
    showMessage(`自动配置失败：${String(e)}`, 'error')
  } finally {
    btn.disabled = false
    btn.textContent = '重新检测'
  }
}

/** 手动选择模型文件夹（覆盖自动配置的目录） */
async function scanModels(): Promise<void> {
  const dir = await invoke<string | null>('pick_directory')
  if (!dir) return
  try {
    state.modelDir = dir
    state.models = await invoke<ModelFile[]>('list_models', { dir })
    // ★ 手动选了别的目录 → 重新跑一次自动配置，
    //   让选型结果跟着目录更新（而不是沿用旧目录的结论）
    state.manualOverride = false
    await runAutoConfigureWithDir(dir)
  } catch (e) {
    showMessage(`扫描模型失败：${String(e)}`, 'error')
  }
}

/** 用指定目录跑自动配置（不弹目录选择框） */
async function runAutoConfigureWithDir(dir: string): Promise<void> {
  try {
    const result = await invoke<AutoConfigureResult>('autoconfigure', { dir })
    state.auto = result
    if (!state.manualOverride) {
      state.selectedModel = result.modelPath
    }
    renderAutoReport()
    render()
  } catch (e) {
    showMessage(`自动配置失败：${String(e)}`, 'error')
  }
}

async function startEngine(): Promise<void> {
  if (!state.selectedModel) return
  const btn = $<HTMLButtonElement>('#btn-start')
  btn.disabled = true
  btn.textContent = '正在启动…'
  showMessage('正在启动引擎，第一次启动需要十几秒…', 'info')

  try {
    const st = await invoke<SidecarStatus>('start_sidecar', {
      modelPath: state.selectedModel,
      tier: state.auto?.selection.tier,
    })
    state.engineRunning = st.running
    showMessage(`引擎已就绪（端口 ${st.port}）`, 'ok')
  } catch (e) {
    // ★ Rust 侧返回的 Err 已经是「用户看得懂、知道下一步做什么」的文本
    //   直接显示，不要再包装一层
    state.engineRunning = false
    showMessage(String(e), 'error')
  }
  render()
}

async function refreshStatus(): Promise<void> {
  try {
    const st = await invoke<SidecarStatus>('sidecar_status')
    state.engineRunning = st.running
    if (st.lastError && st.lastErrorCode) {
      showMessage(st.lastError, 'error')
    }
  } catch {
    /* 状态查询失败不打扰用户 */
  }
  updateStartButton()
}

// ── 启动 ──────────────────────────────────────────────────

async function main(): Promise<void> {
  // ★ 隐私边界先渲染 —— 它不依赖任何异步数据，
  //   用户一进来就能看到「数据不会出去」这句话
  renderPrivacyBoundary()

  await detectHardware()
  render()

  $('#btn-auto').addEventListener('click', () => void runAutoConfigure())
  $('#btn-scan').addEventListener('click', () => void scanModels())
  $('#btn-start').addEventListener('click', () => void startEngine())

  // 手动覆盖入口：默认收起
  $('#toggle-manual').addEventListener('click', () => {
    const area = $('#manual-area')
    area.style.display = area.style.display === 'none' ? 'block' : 'none'
  })

  // 定期刷新引擎状态（崩溃时能及时发现）
  setInterval(() => void refreshStatus(), 3000)
}

void main()
