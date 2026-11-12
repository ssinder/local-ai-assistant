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
  toModelTier,
  toTierCeiling,
} from './orchestrator/auto-setup.ts'
import {
  buildOfflineBoundary,
  buildPrivacyPromise,
} from './orchestrator/offline.ts'
// ★★★ 场景执行（第十九轮新增）—— 前端与编排层之间的唯一接缝
//
// ★★ 为什么由这个模块承担，而不是在 main.ts 里直接 new Runner：
//   1) main.ts 已 676 行，再塞执行逻辑会失控
//   2) ★★★ 更重要：**可测** —— main.ts 依赖 DOM，测不了；
//      桥接层不依赖 DOM，可以被测试脚本直接调用
//   3) ★★★ 防止「另写一条平行执行路径」——
//      那是第十八轮「定义了但没接线」的变种：
//      测试测的是 runner.ts，产品跑的是另一条代码。
//      → 桥接层只做接线，不重复实现任何校验逻辑。
import {
  runScenario,
  type ScenarioProgress,
} from './orchestrator/scenario-bridge.ts'
import {
  createTauriScenarioSource,
  type BundledScenarioModules,
} from './orchestrator/host.ts'
// ★★★ 产出物预览渲染（第三十轮新增）—— 纯函数，可独立测试
import { renderOutputPreview as renderOutputPreviewHtml } from './orchestrator/output-preview.ts'
// ★★★ 使用统计（第二十七轮新增）—— 只读指标，不含任何用户内容
import {
  fetchUsageSummary,
  type UsageSummary,
} from './orchestrator/usage-reporter.ts'
// ★★★ 按场景分组的用量展示（第三十一轮新增）—— 纯计算，可独立测试
import { renderScenarioBreakdown } from './orchestrator/usage-scenarios.ts'

/**
 * ★★★ 内置场景包表 —— 由 Vite 在**构建时**静态展开
 *
 * ★★★ 为什么用 `import.meta.glob` 而不是运行时读磁盘：
 *   Tauri 打包后场景包躺在 app 资源目录里，
 *   路径在不同平台（macOS .app / Windows NSIS）完全不同 ——
 *   运行时去猜路径是典型的「在开发机跑得好好的，装的版本就白屏」。
 *   → 构建时收进 bundle，路径问题从根上消失。
 *
 * ★ 为什么用 `query: '?raw'`：
 *   manifest.yaml / schema.json / prompt.tmpl 都必须**原样**读入 ——
 *   YAML 要交给 yaml 解析器，JSON 要 JSON.parse，
 *   而 `?raw` 保证拿到的是文件内容本身，不做任何转义处理。
 *
 * ★ 为什么 eager: false（惰性）：
 *   场景包可能以后有几十个，全部预加载会拖慢启动。
 *
 * ⚠️ `import.meta.glob` 是 **Vite 编译期宏** ——
 *   它必须出现在**被 Vite 处理的源文件**里（本文件正是）。
 *   写在通用模块（如 host.ts）里反而拿不到。
 */
const bundledScenarios = import.meta.glob('../scenarios/**/*.{yaml,yml,json,tmpl}', {
  eager: false,
  query: '?raw',
  // ★★★ `import: 'default'` 会让 Vite **直接返回字符串**（不是 `{default}` 对象）。
  //   之前这里断言成 `Promise<{default: string}>`，于是 host.ts 取 `mod.default`
  //   拿到 undefined —— 类型断言把编译期能发现的错推给了运行时。
  //   → 断言成 `Promise<unknown>`，由 host.ts 的 extractText 做归一化。
  import: 'default',
}) as unknown as BundledScenarioModules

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

/**
 * ★★★ 场景定义表（第二十八轮新增）
 *
 * ★★★ 为什么要有这张表（而不是在代码里到处 if/else）：
 *   前端此前只有「简历改写」一个场景，
 *   它的输入项、按钮文案、输出文件名全都**写死在代码里**。
 *   → 加第二个场景时，如果照抄一遍，就是两份几乎一样的代码，
 *     而「两份里只有一处改了」正是本项目反复消灭的形态。
 *   → 正确做法：**一张表描述所有场景**，UI 按表渲染、运行按表分发。
 *
 * ★★ 这也是「基础 agent 模块要可复用」这个架构主张的**前端兑现**：
 *   引擎的 foreach / 分支 / 护栏是通用的，
 *   前端也不该为每个场景重写一遍。
 */
interface ScenarioUiConfig {
  /** 场景 id（对应场景包目录名） */
  id: string
  /** 按钮上的名字（面向小白） */
  name: string
  /** 卡片标题 */
  title: string
  /** 运行按钮文案 */
  runLabel: string
  /** 产出文件名（放在源文件同目录的「输出」子目录里） */
  outputFile: string
  /** 结果区里显示的文件名标签 */
  outputLabel: string
  /**
   * ★★★ 附加产出文件名（第二十九轮新增）★★★
   *
   * ★ 用在哪：论文润色会额外产出一份「改动报告」——
   *   学术场景里「每一处改动都要能解释」是硬要求，
   *   用户需要能逐段核对「哪一段改了什么」。
   *
   * ★★ 为什么要**独立文件**而不是塞进主产物：
   *   报告不是论文的一部分，混进去会破坏论文格式；
   *   而且用户要能把它单独打开、单独转给导师。
   *
   * ★ 不需要这个文件的场景 → 留空。
   */
  extraOutputFile?: string
  /**
   * ★★★ 界面预览的产出（第三十轮新增）★★★
   *
   * ★ 用在哪：论文润色的「改动报告」。
   *   第二十九轮把报告写成了独立文件，但**界面只给路径**——
   *   → 用户要「核对改动」必须先打开文件、翻到对应段落。
   *   → 而「改动报告」存在的全部意义就是**方便核对**。
   *
   * ★★★ 为什么用**输出名**（契约）而不是步骤 id：
   *   输出名是场景包对外声明的契约，步骤 id 是内部实现细节。
   *   → 前端按契约名取，场景内部怎么改都不影响界面。
   *
   * ★★ 为什么只预览、不预览全文：
   *   论文可能有几十段，全文塞进界面会淹没重点。
   *   → 预览只给**前若干段**，并明确说「完整报告在文件里」。
   *
   * ★ 不需要预览的场景 → 留空。
   */
  previewOutput?: {
    /** 场景里的输出名 */
    output: string
    /** 面板标题（面向小白） */
    title: string
  }
}

const SCENARIOS: ScenarioUiConfig[] = [
  {
    id: 'resume-rewrite',
    name: '改简历',
    title: '开始改写',
    runLabel: '开始改写',
    outputFile: '简历改写结果.json',
    outputLabel: '改写完成，结果已保存到：',
  },
  {
    id: 'paper-polish',
    name: '润色论文',
    title: '开始润色',
    runLabel: '开始润色',
    outputFile: '论文润色结果.txt',
    outputLabel: '润色完成，结果已保存到：',
    // ★★★ 改动报告 —— 让用户能逐段核对「改了什么」
    extraOutputFile: '论文改动报告.txt',
    // ★★★ 第三十轮：改动报告直接在界面里预览
    //   → 用户不必打开文件就能核对改动。
    previewOutput: { output: 'change_report', title: '逐段改动对照' },
  },
  {
    // ★★★ 第三十二轮：合同审查接入界面 ★★★
    //
    // ★★★ 为什么这个场景值得单独说明：
    //   它是**唯一一个「已经全部做好却没接到界面上」**的场景 ——
    //   场景包（app/scenarios/contract-review/）、引擎支持、护栏、
    //   真机 e2e 全部就绪且通过，
    //   但前端 `SCENARIOS` 列表里没有它。
    //   → 后果：使用统计里明明显示「合同审查 3 次」，
    //     用户却找不到入口 —— 功能存在，但等于不存在。
    //
    // ★ 输出是 JSON（报告本身是结构化的：风险点 / 建议 / 总体评价）
    id: 'contract-review',
    name: '审合同',
    title: '开始审查',
    runLabel: '开始审查',
    outputFile: '合同审查报告.json',
    outputLabel: '审查完成，结果已保存到：',
  },
]

/** ★ 当前选中的场景 id */
function currentScenarioId(): string {
  return state.scenario.activeId
}

function currentScenario(): ScenarioUiConfig {
  return SCENARIOS.find((s) => s.id === currentScenarioId()) ?? SCENARIOS[0]!
}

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
  /** ★★★ 场景执行状态（第十九轮新增） */
  scenario: {
    /** ★ 当前选中的场景 id（第二十八轮新增） */
    activeId: 'resume-rewrite' as string,
    /** 用户选的简历文件绝对路径 */
    resumePath: '' as string,
    /** 该文件所在目录（需要授权） */
    resumeDir: '' as string,
    /** 目标岗位 */
    targetRole: '' as string,
    /** ★★★ 用户选的论文文件绝对路径（第二十八轮新增） */
    paperPath: '' as string,
    /** ★★★ 论文文件所在目录（第二十八轮新增） */
    paperDir: '' as string,
    /** ★★★ 用户选的合同文件绝对路径（第三十二轮新增） */
    contractPath: '' as string,
    /** ★★★ 合同文件所在目录（第三十二轮新增） */
    contractDir: '' as string,
    /** 是否正在执行 */
    running: false,
    /** 已完成的进度项（用于渲染进度列表） */
    progress: [] as ScenarioProgress[],
  },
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

function showMessage(text: string, kind: 'info' | 'error' | 'ok' | 'warn' = 'info'): void {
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
    // ★★★ 引擎起来了才显示场景执行卡片 ——
    //   在引擎没起来之前显示它，用户点了只会得到「引擎未运行」。
    $('#card-scenario').style.display = 'block'
    updateScenarioButton()
    showMessage(`引擎已就绪（端口 ${st.port}），可以开始改写简历了。`, 'ok')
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
  updateScenarioButton()
}

// ─────────────────────────────────────────────────────────────
// 场景执行（第十九轮新增）
// ─────────────────────────────────────────────────────────────

/**
 * ★★★ 场景执行失败 —— 错误必须出现在**用户视线所在处**
 *
 * ★★★ 第三十三轮实机抓到的真问题：
 *
 *   场景面板在页面**下半部分**，而 `#message` 消息框在页面**顶部**。
 *   → 用户点「开始改写」后一直盯着下半部分，
 *     错误却显示在顶部 —— **用户根本看不见**。
 *
 *   实测症状：进度列表停在「正在准备…」，
 *   页面顶部有一条红色错误，但用户以为程序卡死了。
 *
 * ★ 为什么这不只是「不好看」：
 *   用户不知道发生了什么 → 只能干等 / 重启 / 放弃。
 *   「校验必须对用户可见，否则等于没有」这条铁律在这里同样成立：
 *   **错误也必须可见**。
 *
 * ★ 所以失败时做两件事：
 *   ① 在场景面板里也显示一条红色错误（视线所在处）
 *   ② 自动滚动到那里（用户不用自己找）
 */
function showScenarioError(message: string): void {
  const box = $('#scenario-result')
  if (!box) return
  box.innerHTML = `
    <div class="result-box error">
      ${esc(message)}
    </div>`
  // ★ 自动滚动到错误处 —— 用户不用自己往上/往下找
  try {
    box.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
  } catch {
    /* 老 WebView 不支持 scrollIntoView 选项 —— 忽略 */
  }
}

/**
 * ★★★ 渲染进度列表
 *
 * ★★★ 校验提醒与拦截**必须在这里可见** ——
 *   静默的校验 = 用户以为一切正常。
 *   用户有权知道：
 *     - 「AI 的第一版答案没通过检查，重新生成了」
 *     - 「这个文件有问题，被拦下了」
 */
function renderScenarioProgress(): void {
  const list = $('#scenario-progress')
  const items = state.scenario.progress
  if (items.length === 0) {
    list.innerHTML = ''
    return
  }
  list.innerHTML = items
    .map(
      (p) => `
      <li class="progress-item ${esc(p.level ?? 'info')}">
        <span class="progress-dot"></span>
        <span class="progress-text">
          ${esc(p.message)}
          ${p.detail ? `<span class="progress-detail">${esc(p.detail)}</span>` : ''}
        </span>
      </li>`,
    )
    .join('')
}

/**
 * ★★★ 渲染使用统计（第二十七轮新增）
 *
 * ★★★ 关键设计：**不用术语**。
 *   界面上不能出现「token」「p95」「预算命中率」——
 *   我们的用户是电脑小白，看到 `p95Tokens: 8421` 只会困惑。
 *
 * ★ 换个说法：
 *   token      → 「处理了多少内容」
 *   latency    → 「平均用了多久」
 *   budgetHits → 「有多少次没做完」
 *   degraded   → 「有多少次只完成了一部分」
 *
 * ★★ 为什么要把统计**显示给用户**：
 *   这些数字的唯一用途是「调预算」——
 *   而调预算的人既可能是我们，也可能是用户自己
 *   （「这台电脑一次大概要多久」是用户会想知道的事）。
 */
function renderUsageSummary(s: UsageSummary): void {
  const box = $('#usage-summary')
  const total = s.totalRuns ?? 0

  if (total === 0) {
    box.innerHTML = `
      <p style="margin:0; color:var(--text-2)">
        还没有使用记录。改一次简历后，这里会显示用量统计。
      </p>`
    return
  }

  const mins = Math.round((s.avgLatencyMs ?? 0) / 100) / 10
  const done = s.successfulRuns ?? 0
  const partial = s.degradedRuns ?? 0
  const incomplete = Math.max(0, total - done - partial)

  box.innerHTML = `
    <div class="usage-grid">
      <div class="usage-cell">
        <span class="usage-num">${total}</span>
        <span class="usage-label">总运行次数</span>
      </div>
      <div class="usage-cell">
        <span class="usage-num">${done}</span>
        <span class="usage-label">完整完成</span>
      </div>
      ${
        partial > 0
          ? `<div class="usage-cell">
              <span class="usage-num">${partial}</span>
              <span class="usage-label">完成了一部分</span>
            </div>`
          : ''
      }
      ${
        incomplete > 0
          ? `<div class="usage-cell">
              <span class="usage-num">${incomplete}</span>
              <span class="usage-label">没有完成</span>
            </div>`
          : ''
      }
      <div class="usage-cell">
        <span class="usage-num">${mins}<span class="usage-unit">秒</span></span>
        <span class="usage-label">平均耗时</span>
      </div>
    </div>
    ${
      s.budgetHits > 0
        ? `<p class="usage-note">有 ${s.budgetHits} 次因为内容太长而提前停止 —— 换个短一点的文件通常会更好。</p>`
        : ''
    }
    ${renderScenarioBreakdown(s.byScenario)}`
}

/**
 * ★ 刷新使用统计（读回 Rust 侧的汇总）
 *
 * ★ 读不到就**什么都不显示** ——
 *   统计是辅助信息，不该在界面上制造「出错了」的错觉。
 */
async function refreshUsageSummary(): Promise<void> {
  const s = await fetchUsageSummary(invoke)
  if (!s) return
  $('#card-usage').style.display = 'block'
  renderUsageSummary(s)
}

/**
 * ★ 更新「开始」按钮的可用状态
 *
 * ★ 前置条件：引擎已启动 + 当前场景的必填项都填好了。
 *   缺任何一个都不该让用户点 —— 点了只会得到一个看不懂的报错。
 *
 * ★★★ 第二十八轮修正：这个判断现在是**按场景**的。
 *   原来只有一个场景，所以直接查 `resumePath` 和 `targetRole`。
 *   → 加了第二个场景后，如果还这么写，
 *     用户切到「润色论文」但没选文件时，按钮仍然可点（因为简历那两项还留着）。
 *   → 这是「看起来能用但其实不对」的老问题。
 */
function updateScenarioButton(): void {
  const btn = $<HTMLButtonElement>('#btn-run-scenario')
  const s = state.scenario
  const ready = state.engineRunning && scenarioReady() && !s.running
  btn.disabled = !ready
  btn.textContent = s.running ? '正在处理…' : currentScenario().runLabel
}

/**
 * ★★★ 当前场景的必填项是否齐了
 *
 * ★ 每个场景的必填项不一样：
 *   - 简历改写：要文件 + 目标岗位
 *   - 论文润色：只要文件（论文本身已经说明了要润色成什么样）
 *   - 合同审查：只要文件（合同本身就是待审对象）
 */
function scenarioReady(): boolean {
  const s = state.scenario
  const id = currentScenarioId()
  if (id === 'paper-polish') {
    return s.paperPath.length > 0
  }
  // ★★★ 第三十二轮：合同审查只要文件 ★★★
  if (id === 'contract-review') {
    return s.contractPath.length > 0
  }
  return s.resumePath.length > 0 && s.targetRole.trim().length > 0
}

/**
 * ★★★ 切换场景（第二十八轮新增）
 *
 * ★★★ 切换时必须做三件事，缺一不可：
 *   ① 显示对应的输入面板、隐藏其它面板
 *   ② **清掉上一次的结果与进度** ——
 *      否则用户切了场景，还看到上一个场景的「已完成」，
 *      会以为新场景也跑过了。★ 这是「看起来对但其实错了」的老问题。
 *   ③ 重新计算按钮状态（必填项不同）
 */
function switchScenario(id: string): void {
  if (state.scenario.activeId === id) return
  state.scenario.activeId = id

  // ① 面板显隐
  for (const cfg of SCENARIOS) {
    const panel = document.querySelector<HTMLElement>(`#panel-${cfg.id}`)
    if (panel) panel.style.display = cfg.id === id ? 'block' : 'none'
  }
  for (const tab of document.querySelectorAll<HTMLElement>('.scenario-tab')) {
    tab.classList.toggle('active', tab.dataset['scenario'] === id)
  }

  // ② 清掉上一次的结果与进度
  state.scenario.progress = []
  renderScenarioProgress()
  const result = document.querySelector<HTMLElement>('#scenario-result')
  if (result) result.innerHTML = ''

  // ③ 刷新按钮
  updateScenarioButton()
}

/**
 * ★★★ 选择文件 + 自动授权所在目录（通用版）
 *
 * ★★★ 关键：**选完文件要自动授权它所在的目录**。
 *   否则用户会看到「路径不在已授权的目录内」这种
 *   他根本不知道怎么处理的话。
 *
 * ★ 为什么授权的是**所在目录**而不是文件本身：
 *   授权模型是「目录树」（Rust 的 Permissions 就是这么设计的），
 *   而产出物也要写到同一个目录（用户想看到结果在哪儿）。
 *   → 授权目录 = 读文件 + 存结果，一步到位。
 *
 * ★★★ 第二十八轮修正：抽成通用函数。
 *   原来这段逻辑只服务「简历改写」，
 *   加「论文润色」时如果照抄一遍，就是两份授权代码 ——
 *   而「授权漏了某一处」的后果是「用户点了没反应」。
 */
async function pickFileAndGrant(
  onPicked: (file: string, dir: string) => void,
  label: string,
): Promise<void> {
  try {
    const file = await invoke<string | null>('pick_file')
    if (!file) return

    // 授权所在目录
    const dir = file.replace(/[\\/][^\\/]*$/, '')
    if (dir && dir !== file) {
      const granted = await invoke<string[]>('grant_directory', { dir })
      showMessage(`已授权文件夹：${dir}`, 'ok')
      void granted
    }

    onPicked(file, dir)
  } catch (e) {
    showMessage(`选择${label}失败：${String(e)}`, 'error')
  }
}

/** ★★★ 选择简历文件 */
async function pickResumeFile(): Promise<void> {
  await pickFileAndGrant((file, dir) => {
    state.scenario.resumePath = file
    state.scenario.resumeDir = dir
    $<HTMLInputElement>('#in-resume-path').value = file
    updateScenarioButton()
  }, '文件')
}

/**
 * ★★★ 选择论文文件（第二十八轮新增）
 *
 * ★ 与选简历的差别：**没有额外输入项** ——
 *   论文润色不需要「目标岗位」这类参数，
 *   论文本身已经说明了要润色成什么样。
 */
async function pickPaperFile(): Promise<void> {
  await pickFileAndGrant((file, dir) => {
    state.scenario.paperPath = file
    state.scenario.paperDir = dir
    $<HTMLInputElement>('#in-paper-path').value = file
    updateScenarioButton()
  }, '论文文件')
}

/**
 * ★★★ 选择合同文件（第三十二轮新增）
 *
 * ★ 与选简历/论文一样：选完自动授权所在目录。
 */
async function pickContractFile(): Promise<void> {
  await pickFileAndGrant((file, dir) => {
    state.scenario.contractPath = file
    state.scenario.contractDir = dir
    $<HTMLInputElement>('#in-contract-path').value = file
    updateScenarioButton()
  }, '合同文件')
}

/**
 * ★★★ 渲染产出物预览（第三十轮新增）
 *
 * ★★★ 实现放在 `orchestrator/output-preview.ts` —— 不在这里：
 *   ① main.ts 依赖 DOM，**测不了**；
 *      而预览渲染恰恰是最容易「静默出错」的地方
 *      （拆块逻辑错一个字符 → 界面什么都不显示，
 *        而流程「成功」、文件也在、用户却看不到任何改动）。
 *   ② 纯函数模块可以**直接断言输出的每一行**。
 */
function renderOutputPreview(
  cfg: ScenarioUiConfig,
  outputs: Record<string, unknown> | undefined,
): string {
  return renderOutputPreviewHtml(cfg.previewOutput, outputs)
}

/**
 * ★★★ 执行场景（通用版）
 *
 * ★ 流程：
 *   1. 确认引擎已启动（拿 sidecar_endpoint）
 *   2. 组装输出路径（写进源文件同目录的「输出」子目录）
 *   3. 调 runScenario() —— ★ 不自己拼 Runner
 *   4. 展示结果
 *
 * ★★★ 第 3 点是本轮的核心约束：
 *   前端**不允许**自己 new Runner 或绕过校验 ——
 *   那样就会重演「测试测 A、产品跑 B」的老问题。
 *
 * ★★★ 第二十八轮修正：拆成「通用执行器 + 每场景的输入组装」。
 *   原来 `runResumeRewrite` 一个函数里塞了「输入组装 + 执行 + 展示」三件事，
 *   加第二个场景时就得整个复制一遍 ——
 *   而复制的部分里最容易出现「改了 A 忘了改 B」。
 *   → 现在执行与展示是**同一份代码**，只有输入组装是每场景不同的。
 */

/** ★ 每个场景要交给引擎的输入 */
interface ScenarioInputs {
  /** {{input.xxx}} 的取值 */
  input: Record<string, unknown>
  /** 源文件所在目录（产出物写在这里的「输出」子目录） */
  sourceDir: string
}

/**
 * ★★★ 各场景的输入组装
 *
 * ★ 为什么单独列一张表（而不是在执行器里 if/else）：
 *   场景会越来越多，而「输入长什么样」是**每个场景特有的**。
 *   → 把「特有」的部分集中在这一处，
 *     执行器保持通用 —— 加新场景时**只改这一个函数**。
 */
function buildScenarioInputs(cfg: ScenarioUiConfig): ScenarioInputs | null {
  const s = state.scenario
  if (cfg.id === 'paper-polish') {
    if (!s.paperPath) return null
    return {
      input: { file: s.paperPath },
      sourceDir: s.paperDir,
    }
  }
  // ★★★ 第三十二轮：合同审查的输入组装 ★★★
  //   contract-review 的 manifest 只用 {{input.file}} —— 不需要额外参数。
  if (cfg.id === 'contract-review') {
    if (!s.contractPath) return null
    return {
      input: { file: s.contractPath },
      sourceDir: s.contractDir,
    }
  }
  // ── 默认：简历改写 ──
  if (!s.resumePath || !s.targetRole.trim()) return null
  return {
    input: {
      file: s.resumePath,
      target_role: s.targetRole.trim(),
    },
    sourceDir: s.resumeDir,
  }
}

async function runCurrentScenario(): Promise<void> {
  const s = state.scenario
  const cfg = currentScenario()
  const inputs = buildScenarioInputs(cfg)
  if (!inputs) return

  s.running = true
  s.progress = []
  renderScenarioProgress()
  updateScenarioButton()
  $('#scenario-result').innerHTML = ''

  try {
    // ★ 引擎连接信息 —— 拿不到就说明引擎没起来
    const ep = await invoke<{
      baseUrl: string
      apiKey: string
      port: number
    }>('sidecar_endpoint')

    // ★ 已授权目录 —— 来自 Rust 侧，不由前端指定
    const granted = await invoke<string[]>('granted_directories')

    // ★ 输出路径 —— 源文件同目录下的「输出」子目录
    const outDir = `${inputs.sourceDir}/输出`
    const outPath = `${outDir}/${cfg.outputFile}`
    // ★★★ 附加产出（改动报告）—— 第二十九轮新增
    //   只有部分场景需要（如论文润色的逐段改动报告）。
    const extraPath = cfg.extraOutputFile ? `${outDir}/${cfg.extraOutputFile}` : ''

    const res = await runScenario({
      scenarioId: cfg.id,
      // ★ 场景包来源 —— 构建时打进 bundle（不走磁盘，路径跨平台才稳）
      source: createTauriScenarioSource(bundledScenarios),
      // ★ invoke 传入 —— 桥接层保持零平台依赖
      invoke,
      input: inputs.input,
      output: { path: outPath, reportPath: extraPath },
      grantedPaths: granted,
      endpoint: ep,
      // ★ 模型档位跟随自动配置的结论 —— 档位决定默认温度与 token 预算
      modelTier: tierToModelTier(state.auto?.selection.tier),
      // ★★★ 档位天花板（第二十七轮新增）★★★
      //   按**此刻的可用内存**算 —— 一台 16GB 机器若被浏览器占满，
      //   此刻真正能承受的其实是 tiny 档。
      //   → 超出天花板即阻断：宁可不让跑，也不要让整机卡死。
      tierCeiling: toTierCeiling(
        state.hardware?.tier,
        state.hardware?.availableMemoryGb,
      ),
      // ★★★ 产出物回传（第三十轮新增）★★★
      //   ★ 只点名**要预览的那一个** ——
      //     场景里声明了 output 的步骤还有中间态（如 paper_split，装着整篇论文），
      //     全部回传会把预览面板撑爆，也会把用户没要求的数据带过边界。
      //   ★ 按**输出名**（契约）点名，不按步骤 id（实现细节）——
      //     场景内部重构不影响界面。
      exposeOutputs: cfg.previewOutput ? [cfg.previewOutput.output] : [],
      onProgress: (p) => {
        s.progress.push(p)
        renderScenarioProgress()
      },
      confirm: askUserConfirm,
    })

    if (res.ok) {
      // ★★★ 有附加产出时，两个路径都要给用户看 ——
      //   改动报告是「核对」用的，藏起来等于白做。
      const extraLine = extraPath
        ? `<br /><span class="result-extra">改动报告：${esc(extraPath)}</span>`
        : ''
      // ★★★ 第三十轮：改动报告**直接在界面里预览** ★★★
      //   → 用户不必打开文件就能核对改动。
      const previewHtml = renderOutputPreview(cfg, res.outputs)
      $('#scenario-result').innerHTML = `
        <div class="result-box">
          ${esc(cfg.outputLabel)}<br />${esc(outPath)}${extraLine}
        </div>
        ${previewHtml}`
      showMessage(`${cfg.name}完成。`, 'ok')
    } else if (res.degraded?.ok) {
      // ★★★ 降级交付（第二十六轮新增）—— 部分成功必须说清楚 ★★★
      //
      // ★★★ 为什么不能走普通的失败分支：
      //   降级交付时用户手上**已经有可用结果**了，
      //   但如果显示「执行失败」，用户会以为白等了。
      //   → 明确告诉他「前面的结果可以用，缺了什么」。
      $('#scenario-result').innerHTML = `
        <div class="result-box degraded">
          没有完整做完，但前面的结果已经可以使用。<br />
          <div class="result-detail">${esc(res.degraded.message)}</div>
        </div>`
      showMessage('部分完成：前面的结果可用。', 'warn')
    } else {
      // ★ Rust / 编排层返回的错误已经是「用户看得懂」的文本
      const errText = res.error?.message ?? '执行失败'
      showMessage(errText, 'error')
      // ★★★ 错误也要出现在场景面板里（用户视线所在处）★★★
      showScenarioError(errText)
    }
  } catch (e) {
    // ★★★ 异常同样要显示在场景面板里 ——
    //   只写顶部消息框 = 用户看不到 = 以为程序卡死。
    const errText = String(e)
    showMessage(errText, 'error')
    showScenarioError(errText)
  } finally {
    s.running = false
    updateScenarioButton()
    // ★★★ 刷新使用统计（第二十七轮新增）
    //
    // ★ 放在 finally 里 —— 成功、失败、异常都要刷新：
    //   只在成功时刷新的话，用户看到的数字会**偏少**，
    //   而失败的运行恰恰是最耗资源、最需要被统计的。
    //
    // ★ 不 await —— 统计是辅助信息，不该让用户多等。
    void refreshUsageSummary()
  }
}

/**
 * ★★ 用户确认回调 —— 写文件等需要用户点头的操作
 *
 * ★ 用原生 `confirm` 而不是自绘弹窗：
 *   - Tauri WebView 里 `window.confirm` 是可用的
 *   - 自绘弹窗要多写一套焦点管理、Esc 关闭、层级处理
 *   - ★★★ 而这个确认出现在**流程中间**（写文件那一刻），
 *         用户此刻正在等结果，一个系统级弹窗反而更清楚
 */
async function askUserConfirm(question: string, options: string[]): Promise<string> {
  const allowed = options.length > 0 ? options : ['允许', '拒绝']
  const ans = window.confirm(`${question}\n\n（${allowed.join(' / ')}）`)
  return ans ? (allowed[0] ?? '允许') : (allowed[1] ?? '拒绝')
}

/**
 * ★ 硬件档位 → 模型档位（llm.ts 的 ModelTier）
 *
 * ★★★ 这是**跨语言口径**的第二处转换 ——
 *   Rust 的 HardwareTier（minimal/standard/performance）
 *   → TS 的 ModelTier（tiny/small/medium/large）
 *
 * ★ 为什么要转：llm.ts 用 ModelTier 决定默认温度与 max_tokens，
 *   而这两项对**小模型的表现至关重要**（实测 0.8B 在 temp 0.5 起就幻觉）。
 *   → 档位映射错了，温度就错了，幻觉就回来了。
 *
 * ★★★ 第二十七轮修正：这个函数原本在 main.ts 里**又实现了一遍**，
 *   而 `auto-setup.ts` 早就有 `toModelTier` —— 两份实现的**兜底值还不同**
 *   （main.ts 默认 `small`，auto-setup.ts 默认 `medium`）。
 *   → 这正是「档位单一真相源」要消灭的形态（R19 的变体）：
 *     同一个转换有两处实现，改一处忘一处 → 档位悄悄变了。
 *   → 现在统一用 auto-setup.ts 的版本。
 */
function tierToModelTier(
  tier: 'minimal' | 'standard' | 'performance' | undefined,
): 'tiny' | 'small' | 'medium' | 'large' {
  return toModelTier(tier)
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

  // ★★★ 场景执行（第十九轮新增）
  $('#btn-pick-resume').addEventListener('click', () => void pickResumeFile())
  // ★ 论文润色（第二十八轮新增）
  $('#btn-pick-paper').addEventListener('click', () => void pickPaperFile())
  // ★ 合同审查（第三十二轮新增）
  $('#btn-pick-contract').addEventListener('click', () => void pickContractFile())
  $('#btn-run-scenario').addEventListener('click', () => void runCurrentScenario())
  $<HTMLInputElement>('#in-target-role').addEventListener('input', () => {
    state.scenario.targetRole = $<HTMLInputElement>('#in-target-role').value
    updateScenarioButton()
  })

  // ★★★ 场景切换（第二十八轮新增）
  for (const tab of document.querySelectorAll<HTMLElement>('.scenario-tab')) {
    tab.addEventListener('click', () => {
      const id = tab.dataset['scenario']
      if (id) switchScenario(id)
    })
  }

  // 手动覆盖入口：默认收起
  $('#toggle-manual').addEventListener('click', () => {
    const area = $('#manual-area')
    area.style.display = area.style.display === 'none' ? 'block' : 'none'
  })

  // 定期刷新引擎状态（崩溃时能及时发现）
  setInterval(() => void refreshStatus(), 3000)
}

void main()
