/**
 * 本地 AI 助手 —— 前端入口
 *
 * ★★★ 设计原则（面向电脑小白）★★★
 *
 * 1. **首屏只有一件事要做**：选模型 → 点「开始」
 * 2. **不做多级导航**：所有功能在一屏内，不藏菜单
 * 3. **每一步都有明确的下一步提示**：不出现「你还可以...」这种开放式引导
 * 4. **错误必须可操作**：直接把 Rust 侧返回的中文提示显示出来
 * 5. **不用「模型」「后端」「档位」这类术语**：
 *    说「快 / 更好」，说「电脑配置」，说「引擎」
 *
 * ★ 与后端的契约：
 *   所有能力都走 Tauri invoke（见 app/src-tauri/src/commands.rs），
 *   前端**没有**任何绕过 Rust 的路径访问能力。
 */
import { invoke } from '@tauri-apps/api/core'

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
}

interface ModelFile {
  name: string
  path: string
  sizeBytes: number
  sha256: string | null
  verified: boolean | null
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

// ── 状态 ──────────────────────────────────────────────────

const state = {
  hardware: null as HardwareProfile | null,
  models: [] as ModelFile[],
  selectedModel: '' as string,
  engineRunning: false,
}

// ── 渲染 ──────────────────────────────────────────────────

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
    const recommendedName = hw?.recommendedModelName ?? ''
    list.innerHTML = state.models
      .map((m) => {
        const isRecommended = m.name === recommendedName
        const checked = m.path === state.selectedModel ? ' checked' : ''
        return `
          <label class="model-item">
            <input type="radio" name="model" value="${m.path}"${checked} />
            <span class="model-name">${m.name}</span>
            <span class="model-size">${fmtSize(m.sizeBytes)}</span>
            ${isRecommended ? '<span class="badge">推荐</span>' : ''}
          </label>
        `
      })
      .join('')

    list.querySelectorAll<HTMLInputElement>('input[name=model]').forEach((radio) => {
      radio.addEventListener('change', () => {
        state.selectedModel = radio.value
        updateStartButton()
      })
    })
  }

  updateStartButton()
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

async function scanModels(): Promise<void> {
  const dir = await invoke<string | null>('pick_directory')
  if (!dir) return
  try {
    state.models = await invoke<ModelFile[]>('list_models', { dir })
    // ★ 优先按文件名匹配「主推模型」—— 体积只是兜底
    //   （同一体积可能有多个模型，按体积选会选错）
    const hw = state.hardware
    const recommendedName = hw?.recommendedModelName ?? ''
    const pick =
      state.models.find((m) => m.name === recommendedName) ??
      state.models.find((m) => m.sizeBytes <= (hw?.recommendedModelBytes ?? 0)) ??
      state.models[0]
    state.selectedModel = pick?.path ?? ''
  } catch (e) {
    showMessage(`扫描模型失败：${String(e)}`, 'error')
  }
}

async function startEngine(): Promise<void> {
  if (!state.selectedModel) return
  showMessage('正在启动引擎，第一次启动需要十几秒…', 'info')
  try {
    const st = await invoke<SidecarStatus>('start_sidecar', {
      modelPath: state.selectedModel,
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
  await detectHardware()
  render()

  $('#btn-scan').addEventListener('click', () => void scanModels())
  $('#btn-start').addEventListener('click', () => void startEngine())

  // 定期刷新引擎状态（崩溃时能及时发现）
  setInterval(() => void refreshStatus(), 3000)
}

void main()
