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
import { esc } from './orchestrator/html.ts'
import { buildVerdict } from './ui/plain-language.ts'
import { invoke as tauriInvoke, Channel } from '@tauri-apps/api/core'
// ★★★ 应用内模型下载（第三十六轮）—— 进度文案与按钮都是可测的纯函数
import {
  renderDownloadProgress,
  downloadProgressText,
  type DownloadProgressShape,
} from './orchestrator/model-download.ts'
// ★★★ 首启三步向导（2026-12-09）—— 「该显示哪几张卡片」是产品判断，放在纯函数里
import {
  renderWizardBar,
  isCardVisible,
  WIZARD_CARDS,
  type WizardState,
} from './ui/wizard.ts'
// ★★★ 丢文件入口（2026-12-09）—— 「哪个文件去哪个字段」是产品判断，纯函数
import { planDrop } from './ui/drop-entry.ts'
// ★★★ 运行时安装场景包（2026-12-09）：先过安全闸门，再用产品加载器加载
import {
  verifyPackage,
  createPackageScenarioSource,
  createCompositeScenarioSource,
  parsePackageManifest,
  packageIdFromManifest,
  type InstalledPackage,
} from './orchestrator/package-source.ts'
import type { ScenarioSource } from './orchestrator/host.ts'
// ★★★ 场景包索引（2026-12-09 第三刀）：浏览 + 一键安装
import {
  parseRegistryIndex,
  REGISTRY_INDEX_URL,
  type RegistryEntry,
} from './orchestrator/registry.ts'
// ★★★ 场景加载失败必须可见（2026-12-10）：真机实测 9/10 个功能静默消失
import {
  buildLoadFailureView,
  buildLoadFailureReport,
  type ScenarioLoadFailure,
} from './ui/scenario-load-view.ts'
// ★★★ 确认弹窗（2026-12-10）：真机实测 window.confirm 在 WKWebView 里永久悬空
import { askInApp } from './ui/confirm-dialog.ts'
// ★★★ i18n（2026-12-09）：文案与代码分离，中英双语
import { t, initLocale, setLocale, getLocale, availableLocales } from './ui/i18n.ts'
// ★★★ 场景选择器收纳（2026-12-09）：「确定了没有」是产品判断，纯函数
import { shouldCollapsePicker, type DecisionState } from './ui/focus.ts'
// ★★★ 引擎启动进度（第三十七轮）—— 纯文案函数，可测
import {
  engineStartText, shouldUpdateMessage,
  type EngineStartProgressShape,
} from './orchestrator/engine-start-view.ts'
// ★★ 用户提示文案来自可测试的模块 —— 界面层不写业务规则
import {
  buildAlternativeHint,
  buildFitBadge,
  buildFitHint,
  buildLimitingHint,
  buildMemoryHint,
  buildAutoModelSubtitle,
  plainModelName,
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
// ★★★ 运行诊断（第三十四轮）—— 把「建好但没接线」的 trace 模块送到用户眼前
import type { RunTrace } from './orchestrator/trace.ts'
import { renderDiagnostic, friendlyFailureText, renderFailureMessage } from './orchestrator/diagnostic-view.ts'
// ★ 第四十二轮：声明驱动的场景界面
import { ScenarioController } from './ui/scenario-controller.ts'
import type { PreviewKind } from './orchestrator/preview-kinds.ts'
import { resolveOutputRoles } from './orchestrator/output-roles.ts'
import { formatBytes } from './orchestrator/format.ts'
import type { ScenarioManifest, RunResult } from './orchestrator/types.ts'
import { loadScenario, listScenarios } from './orchestrator/manifest-loader.ts'
import {
  routeByKeywords,
  extractPrefillHints,
  type RouteResult,
} from './orchestrator/intent-router.ts'
import {
  buildIntentEntryView,
  type IntentCandidateView,
} from './ui/intent-entry.ts'
import { runPlannerEntry } from './orchestrator/planner-bridge.ts'
import {
  SessionManager,
  projectionFromDecl,
} from './orchestrator/session-context.ts'
import { renderRunStatus } from './ui/run-status-render.ts'
// ★★★ 没有模型时的下载引导（第三十五轮）—— 首屏第一卡点
import { renderModelEmptyHint } from './orchestrator/model-guide.ts'
import {
  createTauriScenarioSource,
  type BundledScenarioModules,
} from './orchestrator/host.ts'
// ★★★ 产出物预览渲染（第三十轮新增）—— 纯函数，可独立测试
import {
  renderOutputPreview as renderOutputPreviewHtml,
  renderContractReportPreview,
  // ★★★★★ 第三十八轮：补上漏掉的 import —— 这是**真缺陷**，不是风格问题 ★★★★★
  //   → `renderTextPreview` 在 output-preview.ts 里**有定义**，
  //     但这里**没 import** → 走到「产出是纯文本」的分支时浏览器抛 ReferenceError
  //     → **9 个场景的预览全白屏**（code-explain / summarize / table-analyze /
  //       translate / email-polish / invoice-booking / meeting-notes / paper-polish）
  //   ★★ 为什么一直没被发现：
  //     ① Vite 构建**不报**（它不做作用域检查，未定义标识符要到运行时才炸）
  //     ② e2e 与单测都**直接 import output-preview.ts 调用渲染函数**，
  //        绕过了 main.ts 的**分支选择逻辑** → 从未执行到那个调用点
  //     → ★ 这就是「测试验的是工具能用，产品验的是接线对不对」——
  //        两者可以一个绿一个崩（**测试必须走产品那条路径**）。
  //   → ★★ 现在靠 `tsc --noEmit` 守住（类型检查能发现未定义标识符）。
  renderTextPreview,
} from './orchestrator/output-preview.ts'
// ★ 翻译对照表预览（第四十五轮新增）—— 独立模块（数据形状与前两个不同）
import {
  renderTranslatePreview,
} from './orchestrator/translate-preview.ts'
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
// ★★ 第五十轮修正：**排除 contract.yaml** ——
//   `contract.yaml` 是**测试资产**（场景自己声明「我期望什么」），
//   只有通用契约套件读它，产品运行时**根本用不到**。
//   → 打进 bundle = 白白多几 KB，而且让「产品产物」与「测试产物」混在一起。
//   → 用 negative glob 精确排除，而不是把范围写窄
//     （写窄会漏掉将来新增的子目录）。
const bundledScenarios = import.meta.glob([
  '../scenarios/**/*.{yaml,yml,json,tmpl}',
  '!../scenarios/**/contract.yaml',
], {
  eager: false,
  query: '?raw',
  // ★★★ `import: 'default'` 会让 Vite **直接返回字符串**（不是 `{default}` 对象）。
  //   之前这里断言成 `Promise<{default: string}>`，于是 host.ts 取 `mod.default`
  //   拿到 undefined —— 类型断言把编译期能发现的错推给了运行时。
  //   → 断言成 `Promise<unknown>`，由 host.ts 的 extractText 做归一化。
  import: 'default',
}) as unknown as BundledScenarioModules

/**
 * ★★★★★ 场景包的**代码模块**表（第四十二轮新增）★★★★*
 *
 * ★★★ 为什么必须**另一个 glob**：
 *   上面那个用 `query: '?raw'` —— 拿到的是**文件内容的字符串**；
 *   而场景自带的工具是**可执行的代码**，
 *   必须用**不带 `?raw`** 的 glob 才能被打包成真正的模块。
 *   → 同一个 glob 不可能同时满足两种用途。
 *
 * ★★★ 打包范围为什么只到 `tools/`：
 *   场景包里只有 `tools/` 下的 `.ts` 是代码；
 *   manifest / prompt / schema 是数据（走上面那个 glob）。
 *   → 精确限定范围，避免把无关文件也拉进来。
 *
 * ★ 关于安全性：
 *   场景代码在**构建时**就被打进 bundle ——
 *   用户装到的应用里，场景代码是**编译产物**，不是运行时下载的脚本。
 *   → 这比「运行时加载第三方代码」安全得多：
 *     它无法在用户机器上被替换（除非重新打包应用）。
 */
const bundledScenarioCode = import.meta.glob('../scenarios/*/tools/*.ts', {
  eager: false,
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

// ★ 字节格式化来自**唯一真相源** `orchestrator/format.ts`（第四十七轮）
//   原来这里与 auto-setup.ts 有一份**逐字符复制** → 改一处忘一处就会不一致。
const fmtSize = formatBytes

/** ★ 档位名翻译 —— 面向小白，不说「minimal/standard」 */
const TIER_LABEL: Record<string, { name: string; desc: string }> = {
  minimal: { name: '轻量', desc: '适合 4-8GB 内存的老电脑' },
  standard: { name: '标准', desc: '适合 8-16GB 内存的普通电脑' },
  performance: { name: '增强', desc: '适合 16GB 以上内存的电脑' },
}

// ★★★★★ 后端标签已收敛到唯一真相源（第五十轮）★★★★★
//   原来这份表**只在 main.ts**，
//   而引擎层（preflight.ts）也要用同样的说法 → 抄一份就是新的漂移点。
//   → 现在统一从 orchestrator/backend-label.ts 读。
import { BACKEND_LABEL } from './orchestrator/backend-label.ts'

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
   * ★★★ 附加产出的**显示文案**（第四十五轮新增）★★★
   *
   * ★ 原来硬编码成「改动报告：」——
   *   翻译场景的附加产出是「逐段对照表」→
   *   界面显示成「改动报告：…/翻译对照表.json」→ **文案与内容错配**。
   *
   * ★ 判据：文案是**场景自己的事**（只有场景作者知道这个文件是什么），
   *   不该硬编码在前端 → 与「界面由场景声明」同一纪律。
   */
  extraOutputLabel?: string
  /**
   * ★★★ Word 回写产出（第三十九轮新增）★★★
   *   论文润色的 .docx 输入会额外产出一份保留原格式的 Word ——
   *   用户不用手动把润色稿贴回 Word。.txt 输入时该步骤自动跳过。
   */
  docxOutputFile?: string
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
    /**
     * 渲染器类型（第三十四轮新增）
     * - changes：论文逐段改动报告（按行拆块）
     * - contract-report：结构化 JSON 报告（风险点 + 建议）
     * - translate：翻译对照表（原文/译文并排，第四十五轮新增）
     * 缺省 = changes（保持既有场景行为不变）
     */
    kind?: PreviewKind
  }
}

/**
 * ★★★★★ 场景清单 —— 从**场景包 manifest** 读（第四十二轮新增）★★★★*
 *
 * ★★★ 为什么不再在前端硬编码：
 *   原来这里是 3 个场景的 tab/按钮/产出文件名/预览类型全写死，
 *   加上 `index.html` 的 3 个手写面板 →
 *   **加一个场景要改 6 个文件**，12 个场景 = 72 处复制粘贴。
 *
 *   ★ 这些信息本来就该由**场景作者**决定 ——
 *     按钮写「开始改写」还是「开始审合同」，只有场景作者知道。
 *
 * ★ 现在的来源：`loadScenario` 读出的 manifest（含 ui / inputs / outputs 段）。
 *   → 场景包是**唯一真相源**。
 */
let SCENARIOS: ScenarioUiConfig[] = []

/**
 * ★ 从场景包 manifest 填充场景清单
 *
 * ★★★ 为什么用「填充」而不是「直接返回」：
 *   场景包是**异步**加载的（构建时 bundle / 运行时读盘），
 *   而界面初始化是同步的 →
 *   先渲染骨架，场景包到位后再填充并重渲染。
 *
 * @param manifests 已加载的场景 manifest
 */
function applyScenarioManifests(manifests: ScenarioManifest[]): void {
  SCENARIOS = manifests.map((m) => {
    const ui = m.ui ?? {}
    const outputs = Array.isArray(m.outputs) ? m.outputs : []
    // ★ 预览取**第一个**声明了 preview 的产出
    const preview = outputs.find((o) => o.preview)
    return {
      id: m.id,
      name: ui.tab ?? m.name,
      title: ui.title ?? m.name,
      runLabel: ui.runLabel ?? '开始处理',
      // ★★★★★ 第四十七轮：产出角色由**声明**决定（不再是数组下标）★★★★★
      //
      //   ★★★ 为什么必须改：
      //     原来靠 `outputs[0]` / `outputs[1]` 识别「主产出 / 附加产出」——
      //     场景作者只要调整 outputs 顺序，界面就**静默错位**
      //     （「改动报告：…/翻译对照表.json」这种错配已真实发生过）。
      //   → 现在用 `role: primary|extra` 显式声明，
      //     没声明时按**顺序兜底**（老场景包零改动）。
      //
      //   ★ 唯一真相源在 `orchestrator/output-roles.ts` ——
      //     前端与界面层共用同一套判定，不会各写一份。
      ...(() => {
        const roles = resolveOutputRoles(outputs)
        const primary = roles.primary
        const extra = roles.extras[0]
        return {
          outputFile: primary?.file ?? '',
          outputLabel: primary?.label ?? '完成，结果已保存到：',
          extraOutputFile: extra?.file ?? '',
          extraOutputLabel: extra?.label
            ? extra.label.replace(/[:：]\s*$/, '')
            : undefined,
          docxOutputFile: outputs.find((o) => o.kind === 'docx')?.file ?? '',
        }
      })(),
      previewOutput: preview
        ? {
            output: preview.name,
            title: preview.previewTitle ?? '结果速览',
            // ★★★ 第五十轮：`generic` 与 `text` 都走**纯文本**渲染器 ★★★
            //
            //   ★ 原来 `generic` 被映射成 `changes`（按「【第 N 段】」分块）——
            //     而 `generic` 这个名字承诺的是「通用」，
            //     实际行为却是「只认带标记的分块文本」——
            //     → **名实不符**：作者写 `generic` 以为「随便什么都能渲染」，
            //       实际只有带「【第 N 段】」标记的才行，
            //       否则**预览空白且没有任何报错**。
            //   → 现在 `generic` 与 `text` 语义一致（都渲染纯文本），
            //     名实相符。
            kind:
              preview.preview === 'generic' || preview.preview === 'text'
                ? 'text'
                : preview.preview,
          }
        : undefined,
    }
  })
}

/** ★ 当前选中的场景 id */
function currentScenarioId(): string {
  return state.scenario.activeId
}

function currentScenario(): ScenarioUiConfig {
  return SCENARIOS.find((s) => s.id === currentScenarioId()) ?? SCENARIOS[0]!
}

/** ★★★★★ 场景控制器（第四十二轮新增）—— 声明驱动的场景界面 ★★★★★ */
let scenarioController: ScenarioController | null = null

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
    /**
     * ★ 当前选中的场景 id（第二十八轮新增）
     *
     * ★ 第四十三轮：**不再硬编码默认值** ——
     *   实际值由 `initScenarioController()` 从场景包列表取第一个。
     *   这里只是给「还没加载完」时的占位。
     */
    activeId: '' as string,
    /**
     * ★★★★★ 所有场景的输入值（字段名 → 值）—— **只有一份**（第四十二轮新增）
     *
     * ★★★ 为什么原来是「每个场景一组字段」：
     *   `resumePath` / `paperPath` / `contractPath` / `targetRole` ……
     *   → 加一个场景就要加一组字段 → 12 个场景 = 12 组。
     *
     *   → 现在值统一存在 `values` 里，**字段名来自场景包的声明**。
     *   → 切换场景时各自的值都保留（切回来还在），
     *     这与「每个场景一组字段」的行为一致，但**不需要为每个场景写代码**。
     */
    values: {} as Record<string, string>,
    /**
     * ★ 已授权的目录集合（按场景记录的输入文件所在目录）
     *
     * ★ 为什么要按场景记：
     *   授权的是**目录**，而不同场景的文件在不同目录。
     *   → 跑场景时要把该场景用到的目录都授权了。
     */
    dirs: {} as Record<string, string>,
    /** 是否正在执行 */
    running: false,
    /** 已完成的进度项（用于渲染进度列表） */
    progress: [] as ScenarioProgress[],
    /** ★★★ 最近一次运行的诊断轨迹（第三十四轮）—— 只在内存里，不落盘 */
    lastTrace: null as RunTrace | null,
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
  // ★ 2026-12-11：隐私卡片**全量国际化**（标题 / 折叠按钮 / 承诺 / 边界表每一行）
  const titleEl = $('#privacy-title')
  if (titleEl) titleEl.textContent = t('privacy.title')
  const toggleEl = $('#privacy-toggle')
  if (toggleEl) toggleEl.textContent = t('privacy.details')
  const promiseEl = $('#privacy-promise')
  // ★ 中文必须与 buildPrivacyPromise() 逐字一致（守卫按它断言）
  if (promiseEl) promiseEl.textContent = t('privacy.promise')

  const box = $('#privacy-boundary')
  if (!box) return

  // ★★★ 第三十六轮：翻转下载开关 —— 应用内下载后，如实标注「模型下载这一步需要联网」
  //   （此前是 false，因为只能手动下载；现在产品自己提供下载，承诺必须跟着变）
  const rows = buildOfflineBoundary(true)

  box.innerHTML = rows
    .map(
      (r) => `
      <div class="boundary-row">
        <span class="boundary-item">${esc(t(r.itemKey))}</span>
        <span class="boundary-net ${r.network}">${esc(t(`privacy.net.${r.network}`))}</span>
        <span class="boundary-detail">${esc(t(r.detailKey))}</span>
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
    // ★★★★★ 第四十九轮：6 行硬件参数 → **一句话结论** ★★★★★
    //
    //   ★★★ 为什么这是必须的：
    //     用户只想知道一件事：「我这电脑跑得动吗？」
    //     而原来展示的是：内存 / 当前可用 / **推荐档位** / **计算方式** /
    //     磁盘剩余 / 准确率 —— 6 个**术语** + 6 个**数字**，
    //     而用户**一个都不需要**（自动配置已经替他选好了）。
    //     → 违背了产品自己写的原则「不用『档位』『后端』这类术语」。
    //
    //   ★★ 细节不删，**收进折叠区**（用户想看再看）：
    //     ① 一句话回答「跑得动吗」
    //     ② 细节折叠 —— 用户知道那里有信息，需要时可展开
    const verdict = buildVerdict(
      hw.totalMemoryGb,
      hw.availableMemoryGb,
      BACKEND_LABEL[hw.backend] ?? hw.backend,
    )
    hwBox.innerHTML = `
      <div class="verdict ${verdict.level === 'ok' ? 'verdict-ok' : 'verdict-warn'}">
        <span class="verdict-mark">${verdict.level === 'ok' ? '✓' : '!'}</span>
        <span class="verdict-text">${esc(verdict.text)}</span>
      </div>
      <details class="hw-detail">
        <summary>看详细配置</summary>
        <div class="hw-rows">
          <div class="hw-row">
            <span class="hw-label">内存</span>
            <span class="hw-value">${hw.totalMemoryGb} GB</span>
          </div>
          <div class="hw-row">
            <span class="hw-label">当前可用</span>
            <span class="hw-value">${hw.availableMemoryGb} GB</span>
          </div>
          <div class="hw-row">
            <span class="hw-label">处理能力</span>
            <span class="hw-value">${tier?.name ?? hw.tier}</span>
          </div>
          <div class="hw-row">
            <span class="hw-label">用显卡还是 CPU</span>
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
        </div>
      </details>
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
    // ★★★ 第三十五轮：给出可执行的下载引导（去哪下 / 下哪个 / 放进哪个文件夹）
    list.innerHTML = renderModelEmptyHint(state.modelDir)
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
        // ★★★★★ 第四十九轮：文件名 → 用户能懂的**用途名** ★★★★★
        //
        //   ★★★ 为什么：
        //     `qwen3.5-4b-q4km.gguf` 对普通用户**没有任何意义** ——
        //     他不知道 .gguf 是什么、不知道 4b 是什么、
        //     也不知道 q4km 是哪一位。
        //     → 自动配置**已经替他选好了**，他要做的只是「确认用这个」。
        //     → 所以**自动选中的那个**只显示「已为你选好 · 速度与质量均衡」。
        //     → 其余的（用户自己换）才显示详情 —— 那时他需要判断依据。
        // ★ 第四十九轮：备选模型也用**友好名**（用户不知道 .gguf / 2b / q4km 是什么）
        const displayName = isAuto
          ? '已为你选好 · 速度与质量均衡'
          : plainModelName(m.sizeBytes, m.fitLevel)
        // ★ 自动选中的 → 用**简化**副标题（用户不需要判断能不能跑）
        const displaySub = isAuto
          ? buildAutoModelSubtitle(m.sizeBytes)
          : esc(subtitle)
        return `
          <label class="model-item">
            <input type="radio" name="model" value="${esc(m.path)}"${checked} />
            <span class="model-name">
              ${displayName}
              <span class="model-sub">${displaySub}</span>
            </span>
            ${fitBadge && !isAuto ? `<span class="${fitClass.trim()}">${esc(fitBadge)}</span>` : ''}
            ${isAuto ? '<span class="badge">推荐</span>' : ''}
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
      <div class="metric"><b>${BACKEND_LABEL[device.backend] ?? device.backend}</b>用显卡还是 CPU</div>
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

/**
 * ★★★★ 判断当前是不是**浏览器预览模式**（第四十八轮新增）★★★★
 *
 * ★★★ 为什么需要这个：
 *   浏览器里 `invoke` 是 `undefined` → 报错是
 *   「Cannot read properties of undefined (reading 'invoke')」——
 *   ★ 对小白来说这是**天书**，而真正的事实是：
 *   「你在浏览器里打开了预览页，这里测不了你的电脑」。
 *   → 而**预览页**（`preview.html`）本来就是给人看界面的，
 *     它已经用黄色横幅说明了「这是模拟数据」。
 *   → 但**主界面**（`index.html`）在浏览器里打开时**没有**这个说明，
 *     用户会以为自己装坏了。
 *
 * ★ 判据：Tauri v2 在 window 上注入 `__TAURI_INTERNALS__`。
 *   ★ 用它而不是「try/catch 后判断错误文案」——
 *     那是**间接推断**，会误判（Rust 侧也可能报同样的错）。
 */
function isBrowserPreview(): boolean {
  return typeof (globalThis as Record<string, unknown>)['__TAURI_INTERNALS__'] === 'undefined'
}

/**
 * ★★★★ 所有后端调用的**唯一入口**（第四十八轮新增）★★★★
 *
 * ★★★ 为什么要有这个 choke point：
 *   浏览器里 `invoke` 是 `undefined` → 每个调用点都会抛
 *   「Cannot read properties of undefined (reading 'invoke')」。
 *   → 之前我在 `detectHardware` 里单独判了一次，
 *     但 `runAutoConfigure` 等**别的路径**照样抛天书错误。
 *   → 逐个函数加判断 = 漏一个就漏一个。
 *   → 收口到**一个函数**：所有调用自动获得同样的保护。
 *
 * ★★ 为什么不能只在每个函数里 try/catch：
 *   那样每个错误都要单独写「这是不是浏览器模式」的判断 → 必然遗漏。
 */
async function invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  if (isBrowserPreview()) {
    throw new BrowserPreviewError()
  }
  return tauriInvoke<T>(cmd, args)
}

/**
 * ★ 浏览器预览模式的专用错误
 *
 * ★ 用**专门的错误类型**而不是复用普通 Error ——
 *   → 上层可以按类型判断「这是环境问题，不是功能坏了」，
 *     给出完全不同的提示。
 */
class BrowserPreviewError extends Error {
  constructor() {
    super('当前不在桌面应用里，无法调用本机能力')
    this.name = 'BrowserPreviewError'
  }
}

/** ★ 是不是「浏览器预览模式」导致的失败 */
function isBrowserPreviewError(e: unknown): boolean {
  return e instanceof BrowserPreviewError
}

/**
 * ★★★★ 统一的失败提示（第四十八轮新增）★★★★
 *
 * ★★★ 为什么要有这个：
 *   浏览器模式是一个**环境问题**，不是**功能坏了** ——
 *   而原来的提示（「请确认选中的文件夹里确实有模型文件」）是**针对真实故障**的，
 *   在浏览器模式下**完全误导**。
 *   → 逐个 catch 里改 = 4 处都要改，漏一处就漏一处。
 *   → 收口到一个函数。
 */
function showFailure(
  scenario: string,
  nextStep: string,
  err: unknown,
): void {
  if (isBrowserPreviewError(err)) {
    showMessage(
      `${scenario}需要桌面应用才能完成 —— 当前是在浏览器里打开的预览页。\n` +
        `  → 要看界面长什么样：打开预览页（npm run dev 后访问 /preview.html）\n` +
        `  → 要真正使用：安装并打开桌面版应用。`,
      'warn',
    )
    return
  }
  showMessage(friendlyFailureText(scenario, nextStep, err), 'error')
}

async function detectHardware(): Promise<void> {
  // ★ 浏览器预览模式 → 说清楚事实，而不是抛 JS 错误
  if (isBrowserPreview()) {
    showMessage(
      '当前是在浏览器里打开的预览页，检测不到你的电脑配置。' +
        '要使用完整功能，请安装并打开桌面版应用；' +
        '想看界面长什么样，可以打开预览页。',
      'warn',
    )
    return
  }
  try {
    state.hardware = await invoke<HardwareProfile>('detect_hardware')
  } catch (e) {
    showFailure('检测电脑配置', '请确认本应用有正常权限，然后点一次「检测我的电脑」重试。', e)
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
      // ★ 第三十九轮：记住它（下次启动不用再选）
      try {
        await invoke('remember_model_dir', { dir })
      } catch (e) {
        console.warn('记住模型目录失败：', e)
      }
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
    // ★ 向导决定该显示哪几张卡片（准备 → 启动 → 开工）
    applyWizard()
    $('#step-auto').className = 'step done'

    // 7. 提示
    if (result.selection.canRun) {
      showMessage('配置完成，可以直接点「开始使用」。', 'ok')
    } else {
      showMessage(result.selection.blockedReason, 'error')
    }
  } catch (e) {
    showFailure('自动配置', '请确认选中的文件夹里确实有模型文件（.gguf），然后重试。', e)
  } finally {
    btn.disabled = false
    btn.textContent = '重新检测'
  }
}

/** 手动选择模型文件夹（覆盖自动配置的目录） */
/**
 * ★★★ 应用内下载推荐模型（第三十六轮）
 *
 * ★ 隐私边界：这是全应用唯一联网的操作，只从官方 HF 仓库取模型权重，
 *   不传任何用户文档内容；下载命令在 Rust 侧白名单 + SHA-256 强校验。
 * ★ 进度走 Tauri Channel（不进 WebView 的 connect-src，不改 CSP）。
 */
async function downloadModel(btn: HTMLButtonElement): Promise<void> {
  // ★ 必须先有已授权的目录 —— Rust 命令会再校验一次授权，这里先挡一道给友好提示
  if (!state.modelDir) {
    showMessage('请先点「选择模型文件夹」选一个放模型的位置，再下载。', 'warn')
    return
  }

  const box = document.querySelector<HTMLElement>('#download-progress')
  const label = btn.dataset.label ?? '下载这个模型'
  btn.disabled = true
  btn.textContent = '正在下载…'
  const paint = (p: DownloadProgressShape) => {
    if (box) box.innerHTML = renderDownloadProgress(p.downloaded, p.total, p.phase)
  }

  try {
    const channel = new Channel<DownloadProgressShape>()
    channel.onmessage = (p) => {
      paint(p)
      // ★ 失败原因必须可见（不能静默）—— 与场景执行的校验提醒同一纪律
      if (p.phase === 'failed' || p.phase === 'verifying') {
        showMessage(p.message || downloadProgressText(p.downloaded, p.total, p.phase),
          p.phase === 'failed' ? 'error' : 'info')
      }
    }

    // ★ 前端只传「模型 id」—— repo/file/URL 全部在 Rust 侧从共享表取（能力最小化）
    const downloaded = await invoke<ModelFile>('download_model', {
      dir: state.modelDir,
      modelId: btn.dataset.modelId,
      channel,
    })

    // ★ 下载成功 → 复用现成链路：刷新列表 + 自动配置自动选中（不弹目录框、不自动启动引擎）
    state.models = await invoke<ModelFile[]>('list_models', { dir: state.modelDir })
    state.manualOverride = false
    await runAutoConfigureWithDir(state.modelDir)
    showMessage(`${downloaded.name} 已下载并选中，点「开始使用」即可。`, 'ok')
  } catch (e) {
    showMessage(`模型下载失败：${String(e)}`, 'error')
    if (box) box.innerHTML = renderDownloadProgress(0, 0, 'failed')
  } finally {
    // ★ 按钮可能已被重渲染替换（下载成功会刷新列表）—— 只在仍挂载时恢复
    if (btn.isConnected) {
      btn.disabled = false
      btn.textContent = label
    }
  }
}

/**
 * ★★★★★ 恢复「上次选的模型目录」（第三十九轮新增）★★★★★
 *
 * ★★ 真机实测发现的体验缺陷：
 *   `state.modelDir` 之前**只在内存里** → **每次启动 App 都要重新选一遍**
 *   → 用户体验：装好模型后，每次打开 App 都要再点一次「选择模型文件夹」
 *   → 而「重新检测」还会再跑一遍硬件探测（本地机上要几秒）
 *
 * ★★★ 为什么不违反隐私红线 ★★★
 *   隐私红线针对**用户内容**（文件内容、会话、产出物）
 *   → 而模型目录是**用户主动选择的偏好设置**（像「上次打开的文件夹」）
 *   → ★ 判据：**「用户的选择」≠「用户的内容」**
 *   → 只存一个路径字符串，不存任何文件内容
 *
 * ★★ 为什么失败要静默 ★★
 *   读不到 / 目录已被删掉 → **当作没设置过**（用户会重新选）
 *   → 不弹错误框（那会让正常启动变成「一进来就报错」）
 */
async function restoreModelDir(): Promise<void> {
  try {
    const dir = await invoke<string | null>('recall_model_dir')
    if (!dir) {
      // ★★★ 没记住（或目录已被删掉）→ 这是**正常**情况，不提示 ★★★
      //   → 用户第一次用、或换了文件夹，都会走这里
      console.info('没有记住的模型目录（首次使用或目录已被删除）')
      return
    }
    state.modelDir = dir
    state.models = await invoke<ModelFile[]>('list_models', { dir })
    // ★ 恢复后直接跑自动配置 → 一进来就能看到「已选模型 + 硬件 + 场景」
    await runAutoConfigureWithDir(dir)
  } catch (e) {
    // ★★ 失败要**让用户看见**（不能静默）★★
    //   → 静默 = 用户看到「还没有找到模型文件」，却不知道为什么
    //   → 而 App 内部其实**记得**那个目录 → 界面在撒谎
    //   ★★ 判据：**「恢复失败」也是一种失败形态**，必须有出口
    console.warn('恢复上次选择的模型目录失败：', e)
    showMessage(
      '上次选的模型文件夹没能恢复（可能已被移动或删除）。请点「检测我的电脑并自动配置」重新选择。',
      'warn',
    )
  }
}

async function scanModels(): Promise<void> {
  const dir = await invoke<string | null>('pick_directory')
  if (!dir) return
  try {
    state.modelDir = dir
    // ★ 第三十九轮：记住它（下次启动不用再选）
    try {
      await invoke('remember_model_dir', { dir })
    } catch (e) {
      console.warn('记住模型目录失败：', e)
    }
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
    // ★★★★ 第三十九轮：把「硬件」「已选模型」两张卡片显示出来 ★★★★
    //   ★★ 为什么原来没有（这是「恢复路径」的真实缺陷）：
    //     这两行 `display = 'block'` 只写在 `runAutoConfigure()`（完整流程）里
    //     → 而「恢复上次目录」走的是 `runAutoConfigureWithDir()`
    //     → 卡片永远保持 `display:none`
    //     → ★★ 结果：**命令都调了、状态都对了，但用户什么也看不见**
    //       （界面在「说谎」：内部有模型，界面显示「还没有找到模型文件」）
    //   → ★ 判据：**「状态对了」不等于「用户看得见」**
    //
    // ★★★★ 为什么放在 `renderAutoReport()` **之前** ★★★★
    //   `renderAutoReport()` 会读 `selection` 的很多字段 →
    //   → 数据不完整时它可能抛错
    //   → 而它一抛错，下面的 `render()` 与「显示卡片」**全都不执行**
    //   → ★★ 结果：**一张卡片都看不见**（用户被卡在首屏）
    //   → ★ 判据：**「让用户看见」比「把报告画漂亮」更重要**
    //     → 先把卡片亮出来（用户至少能看到「找到了模型」）
    //     → 再渲染报告（失败也不影响卡片可见）
    applyWizard()
    render()
    // ★★★ 报告渲染**单独兜住** ★★★
    //   → 它读 `selection` 的很多字段；数据不全时可能抛错
    //   → 而它一抛错，整段就进 catch → 用户看到「自动配置失败」
    //     （**但模型其实找到了！** → 界面在撒谎）
    //   → ★ 判据：**部分成功就该展示部分成功**，
    //     而不是因为「一个次要环节失败」把主成果也丢掉
    try {
      renderAutoReport()
    } catch (e) {
      console.warn('自动配置报告渲染失败（不影响已选模型与硬件卡片）：', e)
    }
  } catch (e) {
    showFailure('自动配置', '请确认选中的文件夹里确实有模型文件（.gguf），然后重试。', e)
  }
}

async function startEngine(): Promise<void> {
  if (!state.selectedModel) return
  const btn = $<HTMLButtonElement>('#btn-start')
  btn.disabled = true
  btn.textContent = '正在启动…'
  showMessage('正在启动引擎，第一次启动需要十几秒…', 'info')

  try {
    // ★★★ 引擎启动进度（第三十七轮）—— 复用下载那一套 Channel，
    //   让「加载 1.28GB 模型」的十几秒里有真实反馈，不再是一句静态文案。
    const progress = new Channel<EngineStartProgressShape>()
    let lastPhase = ''
    progress.onmessage = (p) => {
      if (shouldUpdateMessage(p, lastPhase)) {
        lastPhase = p.phase
        showMessage(engineStartText(p), p.phase === 'failed' ? 'error' : 'info')
      }
    }
    const st = await invoke<SidecarStatus>('start_sidecar', {
      modelPath: state.selectedModel,
      tier: state.auto?.selection.tier,
      progress,
    })
    state.engineRunning = st.running
    // ★★★ 引擎起来了才进入「开工」这一步 ——
    //   在引擎没起来之前显示场景卡片，用户点了只会得到「引擎未运行」。
    applyWizard()
    updateScenarioButton()
    // ★ 第三十五轮：不再写死「改写简历」—— 三个场景共用这条提示
    showMessage(`引擎已就绪（端口 ${st.port}），可以开始了。`, 'ok')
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
    // ★ 引擎状态变了 → 向导要跟着走（可能从「启动」进到「开工」）
    applyWizard()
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
/**
 * ★★★★★ 渲染运行状态（第四十四轮改为**两段式 + shimmer**）★★★★*
 *
 * ★★★ 原来这里渲染的是一个平铺的进度列表（每条一个圆点）。
 *   → 用户看不出「现在在做什么」与「已经做完了什么」的区别。
 *
 * ★ 现在的结构（抄 Cursor 的 IN PROGRESS / READY FOR REVIEW）：
 *   ① **状态行**（一行 + 转圈 + shimmer）—— 现在在做什么
 *   ② **进行中**分区
 *   ③ **已完成**分区
 *
 * ★ 渲染逻辑放在 `ui/run-status-render.ts`（纯函数，可独立测试）。
 */
function renderScenarioProgress(): void {
  const list = $('#scenario-progress')
  list.innerHTML = renderRunStatus(state.scenario.progress)
}

/**
 * ★★★★ 渲染「模型正在生成」的实时预览（第四十轮新增）
 *
 * ## 为什么需要这个区域
 *
 * 论文场景逐段处理，30 段 = 30 次模型调用，单段最坏 ~14.5s。
 * ★ 没有实时预览，用户盯着静止的界面 14 秒 → 以为卡死 → 去点关闭。
 *
 * ★ 有了它：首 token 到达（0.3–1.5s）后立刻有字在动，
 *   用户立刻知道「它在工作」。
 *
 * ## 设计要点
 *
 * 1. **不进入进度列表** —— 语义不同（实时字 vs 里程碑）
 * 2. **只显示尾部** —— 模型输出很长，全显示会撑破布局
 * 3. **有上限** —— 防止超长输出把 DOM 撑爆
 * 4. **结束后清空** —— 不给用户留「半句话」的错觉
 */
function renderStreamingPreview(text: string): void {
  const box = document.querySelector<HTMLElement>('#streaming-preview')
  const toggle = document.querySelector<HTMLElement>('#stream-toggle')
  if (!box) return

  if (!text) {
    box.style.display = 'none'
    box.textContent = ''
    if (toggle) toggle.style.display = 'none'
    return
  }

  // ★ 只保留尾部 —— 头部的旧内容用户已经看过了
  const MAX = 400
  const tail = text.length > MAX ? '…' + text.slice(-MAX) : text

  box.style.display = 'block'
  box.textContent = tail
  // ★ 第四十四轮：实时文本**降级为次要** —— 默认折叠
  //   （主信息已经是状态行了，这里只是「动到哪了」的补充）
  if (toggle) {
    toggle.style.display = 'block'
    toggle.textContent = '展开实时输出'
  }
}

/**
 * ★★★ 渲染「本次运行诊断」面板（第三十四轮）
 *
 * ★ 为什么默认收起：目标用户是电脑小白，不能一上来甩一堆步骤和耗时吓人。
 *   愿意看的人点开就能看到「重试了几次、哪道检查拦了」——
 *   这正是本地小模型最容易出问题、用户最需要证据的地方。
 *
 * ★ 数据只来自内存里的 state.scenario.lastTrace，不含任何文档内容。
 */
function renderDiagnosticPanel(): void {
  const box = $('#scenario-diagnostic')
  if (!box) return
  const html = renderDiagnostic(state.scenario.lastTrace)
  if (!html) {
    box.innerHTML = ''
    return
  }
  box.innerHTML = `
    <details class="diag-details">
      <summary>本次运行诊断（重试 / 检查 / 耗时）</summary>
      ${html}
    </details>`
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
  // ★ 使用统计属于「开工」这一步 —— 可见性由向导统一管，避免两处逻辑打架
  applyWizard()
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
 * ★★★ 当前场景的必填项是否齐了（第四十二轮改为**声明驱动**）
 *
 * ★★★ 原来这里是三段 if/else：
 *   ```ts
 *   if (id === 'paper-polish') return s.paperPath.length > 0
 *   if (id === 'contract-review') return s.contractPath.length > 0
 *   return s.resumePath.length > 0 && s.targetRole.trim().length > 0
 *   ```
 *   → 每个场景的必填项硬编码在前端 → 加场景要改这里。
 *
 *   → 现在由**场景包的 `inputs[]` 声明**算出（`missingRequiredFields`）。
 *   → 不再有 if/else。
 */
function scenarioReady(): boolean {
  return scenarioController?.ready().ok ?? false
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

  // ① 面板与 tab 由**控制器**重渲染（第四十二轮）
  //   原来这里是「按 #panel-<id> 显隐手写面板」——
  //   现在面板是声明渲染的，重渲染即可。
  scenarioController?.switchTo(id)

  // ② 清掉上一次的结果与进度
  state.scenario.progress = []
  renderScenarioProgress()
  // ★ 第四十轮：连实时预览一起清 —— 留着上一轮的半句话会误导用户
  renderStreamingPreview('')
  state.scenario.lastTrace = null
  renderDiagnosticPanel()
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
/**
 * ★★★ 选文件（第四十二轮改为**通用**）
 *
 * ★★★ 原来这里是三个几乎一样的函数：
 *   `pickResumeFile` / `pickPaperFile` / `pickContractFile`
 *   —— 差别只有「写进哪个字段」与「文案叫什么」。
 *   → 加一个场景就要复制一个。
 *
 *   → 现在由控制器的 `pickFile` 钩子统一处理，
 *     字段名来自场景包的 `inputs[]` 声明。
 */

/**
 * ★ 控制器用的文件选择钩子
 *
 * ★ 选完自动**授权所在目录** —— 应用只能读用户授权过的位置，
 *   这是产品最重要的安全边界，不能靠场景作者记得调。
 */
async function pickFileForScenario(accept: string[]): Promise<string> {
  try {
    // ★★★★★ 把场景声明的 accept 传过去（第五十轮新增）★★★★★
    //   → Windows 的系统对话框据此过滤（原来硬编码 txt/md/docx，
    //     代码场景下用户根本看不到 .py，PDF/CSV 也看不到）
    //   → macOS 侧目前不过滤（太窄会让用户以为「不支持我的文件」）
    const file = await invoke<string | null>('pick_file', { extensions: accept })
    if (!file) return ''

    // ★ 授权所在目录
    const dir = file.replace(/[\\/][^\\/]*$/, '')
    if (dir && dir !== file) {
      try {
        const granted = await invoke<string[]>('grant_directory', { dir })
        showMessage(`已授权文件夹：${dir}`, 'ok')
        void granted
        // ★ 记住目录 —— 跑场景时要把该场景用到的目录都授权了
        state.scenario.dirs[currentScenarioId()] = dir
        // ★ 授权成功 → 权限徽标变成「只读授权目录」（第四十四轮）
        scenarioController?.setPermission('granted')
      } catch (e) {
        // ★ 授权被拒 —— 这是**需要用户处理**的硬失败
        showMessage(`没有读取权限：${String(e)}`, 'error')
        scenarioController?.setPermission('denied', String(e))
        return ''
      }
    }

    return file
  } catch (e) {
    showMessage(`选择文件失败：${String(e)}`, 'error')
    scenarioController?.setPermission('denied', String(e))
    return ''
  }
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
 * ★★★★★ 各场景的输入组装（第四十二轮改为**声明驱动**）★★★★*
 *
 * ★★★★ 原来这里是三段 if/else（每场景一段）。
 *   → 「输入长什么样」硬编码在前端 → 加场景要改这里。
 *
 *   ★★★ 现在的做法：
 *     输入值由**控制器的通用循环**收集（遍历 `inputs[]` 声明），
 *     而「哪个字段是源文件」由**声明本身**决定 ——
 *     约定：类型为 `file` 的字段就是源文件。
 *
 *   → 不再有 if/else，也不再有「哪个字段是文件」的硬编码知识。
 *
 * ★ 源目录从 `state.scenario.dirs` 取 ——
 *   那是选文件时授权并记下的目录。
 */
function buildScenarioInputs(cfg: ScenarioUiConfig): ScenarioInputs | null {
  const s = state.scenario
  const view = scenarioController?.current()
  if (!view) return null

  // ★ 通用收集：遍历声明的字段
  const collected = scenarioController!.collectInput()
  const input: Record<string, unknown> = {}
  for (const f of view.fields) {
    const v = collected.input[f.name] ?? ''
    if (v) input[f.name] = v
  }

  // ★★★ 第三十五轮：输出目录有两个来源 ★★★
  //
  //   ① **有源文件** → 输出到源文件旁的「输出」子目录（既有行为）
  //   ② **没有源文件**（纯文本场景：邮件润色/学习助手）
  //      → 输出到用户用 `dir` 输入显式选的文件夹
  //
  //   ★★ 为什么原来会「跑不起来」：
  //     原来这里直接 `if (!fileField) return null`
  //     → 纯文本场景**连运行都做不到**（不是报错，是按钮都没用）
  //     → 那类场景此前一个都没做，所以这个限制一直藏着。
  const fileField = view.fields.find((f) => f.kind === 'file')
  const filesField = view.fields.find((f) => f.kind === 'files')
  const dirField = view.fields.find((f) => f.kind === 'dir')

  let sourceDir = s.dirs[cfg.id] ?? ''
  if (filesField) {
    // ★★★★ 第三十五轮：**多文件**场景（票据录入）★★★★
    //   → 输出目录 = **第一个文件**所在的目录
    //   → （所有文件通常在同一个文件夹里；用户也可以混着放）
    const paths = (collected.input[filesField.name] ?? '')
      .split('\n')
      .map((p) => p.trim())
      .filter(Boolean)
    if (paths.length === 0) return null
    sourceDir = paths[0]!.replace(/[\\/][^\\/]*$/, '')
  } else if (!fileField) {
    // ★ 纯文本场景 → 必须有用户选的目录
    if (!dirField) return null
    const chosen = collected.input[dirField.name]
    if (!chosen) return null
    sourceDir = chosen
  } else {
    const sourceFile = collected.input[fileField.name]
    if (!sourceFile) return null
    // ★★★ 2026-12-10 真机实测：单文件分支**从不给 sourceDir 赋值** ★★★
    //   它一直依赖「选文件时顺手记进 `s.dirs[cfg.id]`」这条**侧信道** ——
    //   而拖放 / 恢复上次目录 / 切过场景之后，那条侧信道可能是空的，
    //   输出路径就变成 `/输出/xxx`（前缀丢失）→ 写文件直接失败。
    //   ★ 此前被「弹窗显示未渲染的 {{output.path}}」遮住了，0.3.2 渲染真实路径后才显形。
    //   → 改成从**文件路径本身**推导目录，不再依赖侧信道。
    const derived = sourceFile.replace(/[\\/][^\\/]*$/, '')
    sourceDir = derived || s.dirs[cfg.id] || ''
  }

  // ★ 目录仍然算不出来 → 宁可拒绝运行，也不要往 `/输出` 这种地方写
  if (!sourceDir) return null

  return {
    input,
    sourceDir,
  }
}

/**
 * ★ 选一个文件夹（第三十五轮新增）
 *
 * ★ 用途：纯文本场景（邮件润色/学习助手）没有源文件，
 *   而产品承诺「结果保存到你指定的地方」→ 需要用户明确选一个位置。
 */
async function pickDirForScenario(): Promise<string> {
  try {
    const dir = await invoke<string | null>('pick_directory')
    return dir ?? ''
  } catch (e) {
    showMessage(`选择文件夹失败：${String(e)}`, 'error')
    return ''
  }
}

/**
 * ★ 选多个文件（第三十五轮新增）
 *
 * ★★ 返回**换行分隔**的路径串（与控制器的存储方式一致）。
 * ★ 授权在控制器的回调里逐个目录授权（那里拿得到钩子）。
 */
async function pickFilesForScenario(accept: string[]): Promise<string> {
  try {
    const files = await invoke<string[]>('pick_files', { extensions: accept })
    return (files ?? []).join('\n')
  } catch (e) {
    showMessage(`选择文件失败：${String(e)}`, 'error')
    return ''
  }
}

/**
 * ★ 授权一个文件夹（读写都在那里）
 *
 * ★★ 与选文件后的授权是**同一个机制**（Rust 侧 `grant_directory`）
 *   → 目录的读写同样受授权约束（产品的安全边界不打折）。
 */
async function grantDirForScenario(dir: string): Promise<void> {
  try {
    const granted = await invoke<string[]>('grant_directory', { dir })
    showMessage(`已授权文件夹：${dir}`, 'ok')
    void granted
    // ★ 记住目录 —— 输出路径要用它
    state.scenario.dirs[currentScenarioId()] = dir
  } catch (e) {
    showMessage(`授权文件夹失败：${String(e)}`, 'error')
  }
}

/**
 * ★★★★★ 初始化场景控制器（第四十二轮新增）★★★★*
 *
 * ★★★ 为什么要有这一层：
 *   场景包是**异步**加载的（构建时 bundle / 运行时读盘），
 *   而界面初始化是同步的 ——
 *   → 先渲染骨架，场景包到位后再填充清单、渲染面板。
 *
 * ★★★ 失败要**看得见**：
 *   场景包加载失败 → 用户点「开始」才报错 = 白等一场。
 *   → 这里就显示出来，并让运行按钮保持禁用。
 */
async function initScenarioController(): Promise<void> {
  const host = document.body
  try {
    // ★ 读所有场景包（只读 manifest，不跑流程）
    const source = createTauriScenarioSource(bundledScenarios, bundledScenarioCode)
    const ids = await listScenarios({ source, scenariosRoot: '' })
    const manifests: ScenarioManifest[] = []
    // ★★★ 2026-12-10：失败必须**收集起来给用户看**，不能只 console.warn ★★★
    //   真机实测：9/10 个场景加载失败却只写进控制台 → 用户以为「功能不存在」，
    //   意图路由也连带失效（说「帮我改简历」被判成无匹配）。
    const failures: ScenarioLoadFailure[] = []
    for (const id of ids) {
      try {
        const loaded = await loadScenario(id, { source, scenariosRoot: '' })
        manifests.push(loaded.manifest)
      } catch (e) {
        // ★ 单个场景加载失败**不阻塞其他场景**，但**必须让用户看见**
        const message = (e as Error)?.message ?? String(e)
        console.warn(`场景「${id}」加载失败：`, e)
        failures.push({ id, message })
      }
    }
    renderScenarioLoadFailures(failures)

    if (manifests.length === 0) {
      showMessage('没有找到可用的场景包 —— 请重新安装应用。', 'error')
      return
    }

    // ★ 填充场景清单（供结果区、统计等仍用旧结构的代码使用）
    applyScenarioManifests(manifests)

    // ★★★★★ 第五十轮：保存 manifest 清单供**意图路由**使用 ★★★★★
    //   路由需要场景的 triggers（触发词），而 triggers 只在 manifest 里。
    //   → 唯一一份来源，不另建映射表（避免「两份真相源」）。
    SCENARIO_MANIFESTS = manifests

    // ★ 建控制器
    scenarioController = new ScenarioController(host, manifests, {
      onRun: (scenarioId, input) => {
        state.scenario.activeId = scenarioId
        // ★ 把控制器收集的值同步进 state（供 buildScenarioInputs 用）
        state.scenario.values = { ...state.scenario.values, ...input }
        void runCurrentScenario()
      },
      pickFile: pickFileForScenario,
      // ★★★ 第三十五轮：选文件夹（纯文本场景用它指定输出位置）★★★·
      pickDir: pickDirForScenario,
      pickFiles: pickFilesForScenario,
      grantDir: grantDirForScenario,
      onStateChange: () => updateScenarioButton(),
      // ★ 授权结果（第四十四轮）：徽标跟着变
      onGrant: (granted, message) => {
        scenarioController?.setPermission(granted ? 'granted' : 'denied', message)
      },
    })

    // ★ 默认选中第一个场景
    const first = scenarioController.allViews()[0]
    if (first) state.scenario.activeId = first.id

    scenarioController.render()
    updateScenarioButton()

    // ★ 意图入口（第五十轮）—— 在场景装载**之后**初始化（它依赖 manifest 清单）
    initIntentEntry()
  } catch (e) {
    showMessage(`场景加载失败：${String(e)}`, 'error')
  }
}

// ═════════════════════════════════════════════════════════════
// ★★★★★ 意图入口（第五十轮新增）★★★★★
// ═════════════════════════════════════════════════════════════

/**
 * ★★★★★ 记录一次运行到会话里（第五十轮新增）★★★★★
 *
 * ★★★ 为什么要有它：
 *   用户跑完一次后会说「再改一下第二段」——
 *   而「第二段」指的是**这个场景自己的**产出单元。
 *   → 场景包用 `session:` 声明「哪些产出可以被指代」，
 *     引擎用**一个通用实现**投影成统一形态。
 *
 * ★★ 隐私：全程只在内存（SessionManager 不落盘、不上报）。
 */
function recordSessionRun(
  scenarioId: string,
  result: RunResult,
  input: Record<string, unknown>,
): void {
  const manifest = SCENARIO_MANIFESTS.find((m) => m.id === scenarioId)
  if (!manifest?.session) {
    // ★ 该场景没声明投影 → 没有可指代的单元
    //   → 记一个空会话（切场景时也能正确清空）
    sessionManager.record(scenarioId, result, { extract: () => [] }, input)
    return
  }
  sessionManager.record(
    scenarioId,
    result,
    projectionFromDecl(manifest.session),
    input,
    // ★ 投影来源名 —— 「沿用旧产出」时要用它拿原始数组
    manifest.session.from,
  )
}

// ★★★★★ 意图入口（第五十轮新增）★★★★★
//
// ★★★★★ 为什么要有这一层（第五十轮审计的核心发现）：
//
//   每个场景包都声明了 15 个触发词（`triggers`），
//   引擎里也写好了路由函数 —— 但**产品路径的消费点数是 0**。
//   → 触发词是一份**从未兑现的承诺**。
//   → 用户必须先看 tab 列表才知道这个软件能干什么。
//
// ★★★ 三条纪律：
//   ① **不确定就不猜** —— 路由错（进错场景）比路由失败严重得多
//   ② **tab 永远保留** —— 用户随时可以自己点，不依赖路由准不准
//   ③ **预填只填确定的** —— 宁可少填，不要抽错

/** ★★★ 场景 manifest 清单（路由要用触发词）—— 唯一一份 */
let SCENARIO_MANIFESTS: ScenarioManifest[] = []

/** ★ 已安装场景包的 source（运行时安装，2026-12-09） */
const installedSources: ScenarioSource[] = []

/** ★ 运行场景时用的 source：内置在前（内置优先），已安装的包在后 */
function scenarioSourceForRun(): ScenarioSource {
  const bundled = createTauriScenarioSource(bundledScenarios, bundledScenarioCode)
  return installedSources.length > 0
    ? createCompositeScenarioSource([bundled, ...installedSources])
    : bundled
}

/**
 * ★★★ 安装一个场景包（2026-12-09）★★★
 *
 * 顺序是安全关键：**授权 → 读（Rust 只收声明文件）→ 闸门 → 加载**。
 * ★ 闸门必须在 `loadScenario` 之前 —— 它会 `new Function` 编译业务规则。
 */
async function installScenarioPackage(): Promise<void> {
  try {
    const dir = await invoke<string | null>('pick_directory')
    if (!dir) return
    await invoke('grant_directory', { dir })

    const pkg = await invoke<InstalledPackage>('read_scenario_package', { dir })
    const verdict = verifyPackage(pkg)
    if (!verdict.ok) {
      const detail = verdict.violations
        .map((v) => `· ${v.where}：${v.what}\n  ${v.why}`)
        .join('\n')
      showMessage(`这个场景包不能安装（它带了可执行代码）：\n${detail}`, 'error')
      return
    }

    // ★ id 来自 manifest（目录名是用户随手选的，不是场景身份）
    const id = packageIdFromManifest(parsePackageManifest(pkg))
    if (!id) {
      showMessage('这个场景包的 manifest 里没有合法的 id（只允许小写字母、数字、- 和 _）', 'error')
      return
    }
    // ★ 不允许顶替内置场景
    if (SCENARIO_MANIFESTS.some((m) => m.id === id)) {
      showMessage(`已经有一个叫「${id}」的功能了，不能覆盖。`, 'error')
      return
    }

    // ★★★ 复制进应用数据目录 —— 重启后还在（否则「安装」只是内存里的假象）★★★
    const installed = await invoke<InstalledPackage>('install_scenario_package', { dir, id })
    const source = createPackageScenarioSource(installed)
    const loaded = await loadScenario(id, { source, scenariosRoot: '' })
    const manifest = loaded.manifest

    SCENARIO_MANIFESTS.push(manifest)
    installedSources.push(source)
    installedSourceById.set(id, source)
    installedNames.set(id, manifest.ui?.tab ?? manifest.name)
    scenarioController?.addScenario(manifest)
    renderIntentEntry()
    renderInstalledList()
    syncPickerCollapse()
    showMessage(`已装好「${manifest.ui?.tab ?? manifest.name}」，在「换一个功能」里可以选它。`, 'ok')
  } catch (e) {
    showMessage(`安装失败：${String(e)}`, 'error')
  }
}

/** ★ 索引里当前列出的条目（安装时按 id 取） */
let registryEntries: RegistryEntry[] = []

/** 渲染索引列表（空态要说清「怎么贡献」，而不是一句「没有」） */
function renderRegistryList(entries: RegistryEntry[]): void {
  const box = document.querySelector<HTMLElement>('#registry-list')
  if (!box) return
  if (entries.length === 0) {
    box.innerHTML =
      '<div class="registry-empty">暂时没有可安装的第三方功能。<br>' +
      '想贡献一个？见仓库里的 <code>registry/README.md</code>。</div>'
    return
  }
  box.innerHTML = entries
    .map(
      (e) =>
        `<div class="registry-row">` +
        `<div class="registry-main"><b>${esc(e.name)}</b> <span class="registry-ver">${esc(e.version)}</span>` +
        `<div class="registry-desc">${esc(e.description)}</div></div>` +
        `<button type="button" class="link-btn" data-install-registry="${esc(e.id)}">安装</button></div>`,
    )
    .join('')
}

/** 拉取索引并渲染 */
async function browseRegistry(): Promise<void> {
  const box = document.querySelector<HTMLElement>('#registry-list')
  if (box) box.innerHTML = '<div class="registry-empty">正在获取可安装的功能…</div>'
  try {
    const raw = await invoke<string>('fetch_package_registry', { url: REGISTRY_INDEX_URL })
    const { entries, rejected } = parseRegistryIndex(raw)
    if (rejected.length > 0) console.warn('索引里有条目被拒绝：', rejected)
    registryEntries = entries
    renderRegistryList(entries)
  } catch (e) {
    registryEntries = []
    renderRegistryList([])
    showMessage(`获取功能列表失败：${String(e)}`, 'error')
  }
}

/**
 * ★★★ 从索引安装一个包 ★★★
 *
 * 顺序即安全：下载到**暂存区**（Rust 已验域名 + SHA-256 + 文件规则）
 *   → 纯声明式闸门 → 通过才**提交**，不通过就**丢弃暂存**。
 */
async function installFromRegistry(id: string): Promise<void> {
  const entry = registryEntries.find((e) => e.id === id)
  if (!entry) return
  try {
    const staged = await invoke<InstalledPackage>('download_scenario_package', {
      url: entry.url,
      sha256: entry.sha256,
      id: entry.id,
    })

    const verdict = verifyPackage(staged)
    if (!verdict.ok) {
      await invoke('discard_staged_package', { id: entry.id })
      const detail = verdict.violations.map((v) => `· ${v.where}：${v.what}`).join('\n')
      showMessage(`「${entry.name}」不能安装（它带了可执行代码）：\n${detail}`, 'error')
      return
    }
    if (SCENARIO_MANIFESTS.some((m) => m.id === entry.id)) {
      await invoke('discard_staged_package', { id: entry.id })
      showMessage(`已经装过一个叫「${entry.name}」的功能了。`, 'error')
      return
    }

    // ★ 闸门通过 → 才真正落地
    await invoke('commit_staged_package', { id: entry.id })

    const source = createPackageScenarioSource(staged)
    const loaded = await loadScenario(entry.id, { source, scenariosRoot: '' })
    SCENARIO_MANIFESTS.push(loaded.manifest)
    installedSources.push(source)
    installedSourceById.set(entry.id, source)
    installedNames.set(entry.id, loaded.manifest.ui?.tab ?? loaded.manifest.name)
    scenarioController?.addScenario(loaded.manifest)
    renderIntentEntry()
    renderInstalledList()
    syncPickerCollapse()
    showMessage(`已装好「${entry.name}」，在「换一个功能」里可以选它。`, 'ok')
  } catch (e) {
    showMessage(`安装失败：${String(e)}`, 'error')
  }
}

/** ★ 已安装的包（id → 显示名），供列表渲染与卸载用 */
const installedNames = new Map<string, string>()

/** ★ 已安装的包（id → source），卸载时要按 id 摘掉 */
const installedSourceById = new Map<string, ScenarioSource>()

/** 渲染「已安装」列表（每行一个移除按钮） */
function renderInstalledList(): void {
  const box = document.querySelector<HTMLElement>('#installed-list')
  if (!box) return
  if (installedNames.size === 0) {
    box.innerHTML = ''
    return
  }
  const rows = [...installedNames.entries()]
    .map(
      ([id, name]) =>
        `<div class="installed-row"><span class="installed-name">${esc(name)}</span>` +
        `<button type="button" class="link-btn" data-remove-package="${esc(id)}">移除</button></div>`,
    )
    .join('')
  box.innerHTML = `<div class="installed-title">已安装的功能</div>${rows}`
}

/** ★ 启动时恢复已安装的包（重启后「装过的功能」还在） */
async function restoreInstalledPackages(): Promise<void> {
  try {
    const pkgs = await invoke<InstalledPackage[]>('list_installed_packages')
    for (const pkg of pkgs) {
      try {
        const verdict = verifyPackage(pkg)
        if (!verdict.ok) {
          console.warn(`已安装的包「${pkg.id}」不再通过安全闸门，跳过：`, verdict.violations)
          continue
        }
        const id = packageIdFromManifest(parsePackageManifest(pkg)) ?? pkg.id
        // ★ 不顶替内置场景
        if (SCENARIO_MANIFESTS.some((m) => m.id === id)) continue
        const source = createPackageScenarioSource(pkg)
        const loaded = await loadScenario(id, { source, scenariosRoot: '' })
        SCENARIO_MANIFESTS.push(loaded.manifest)
        installedSources.push(source)
        installedSourceById.set(id, source)
        installedNames.set(id, loaded.manifest.ui?.tab ?? loaded.manifest.name)
        scenarioController?.addScenario(loaded.manifest)
      } catch (e) {
        console.warn(`恢复已安装的包「${pkg.id}」失败：`, e)
      }
    }
    renderIntentEntry()
    renderInstalledList()
    syncPickerCollapse()
  } catch (e) {
    console.warn('读取已安装场景包失败（不影响内置功能）：', e)
  }
}

/** ★ 卸载一个已安装的包 */
async function uninstallPackage(id: string): Promise<void> {
  try {
    await invoke('remove_installed_package', { id })
    const i = SCENARIO_MANIFESTS.findIndex((m) => m.id === id)
    if (i >= 0) SCENARIO_MANIFESTS.splice(i, 1)
    // ★ source 也要摘掉（否则运行时还会读到已删除的包）
    const src = installedSourceById.get(id)
    if (src) {
      const si = installedSources.indexOf(src)
      if (si >= 0) installedSources.splice(si, 1)
      installedSourceById.delete(id)
    }
    installedNames.delete(id)
    scenarioController?.removeScenario(id)
    renderIntentEntry()
    renderInstalledList()
    syncPickerCollapse()
    showMessage(`已移除「${id}」`, 'ok')
  } catch (e) {
    showMessage(`移除失败：${String(e)}`, 'error')
  }
}

/**
 * ★★★★★ 会话管理器（第五十轮新增）—— **只在内存**
 *
 * ★★ 隐私红线：它**不落盘、不上报**。
 *   理由见 `session-context.ts` 的文件头：
 *   「会话历史」是用户最私密的东西（他在处理什么文件本身就是信息）。
 */
const sessionManager = new SessionManager()

/** ★ 当前的路由结果（供界面渲染与诊断） */
let lastRoute: RouteResult | null = null

/**
 * ★ 渲染意图入口的界面
 *
 * ★★★ 分层纪律（第四十三轮）：DOM 渲染这一层不含任何判断逻辑，
 *   判断全在 `buildIntentEntryView`（纯函数，可测）。
 */
function renderIntentEntry(): void {
  const view = buildIntentEntryView(
    lastRoute,
    SCENARIO_MANIFESTS.map((m) => ({
      id: m.id,
      label: m.ui?.tab ?? m.name,
      description: m.ui?.intro ?? m.description ?? '',
    })),
  )

  const hint = document.querySelector<HTMLElement>('#intent-hint')
  if (hint) hint.textContent = view.hint

  const msg = document.querySelector<HTMLElement>('#intent-msg')
  const cands = document.querySelector<HTMLElement>('#intent-candidates')
  if (msg) {
    if (view.message) {
      msg.textContent = view.message
      msg.style.display = ''
    } else {
      msg.style.display = 'none'
    }
  }
  if (cands) {
    if (view.candidates.length > 0) {
      cands.innerHTML = ''
      for (const c of view.candidates) {
        cands.appendChild(buildIntentCandidateEl(c))
      }
      cands.style.display = ''
    } else {
      cands.innerHTML = ''
      cands.style.display = 'none'
    }
  }
}

/** ★ 构建一个候选按钮 */
function buildIntentCandidateEl(c: IntentCandidateView): HTMLElement {
  const btn = document.createElement('button')
  btn.className = 'intent-candidate'
  btn.type = 'button'

  const label = document.createElement('span')
  label.className = 'intent-candidate-label'
  label.textContent = c.label
  btn.appendChild(label)

  if (c.description) {
    const desc = document.createElement('span')
    desc.className = 'intent-candidate-desc'
    desc.textContent = c.description
    btn.appendChild(desc)
  }

  // ★ 「为什么推荐它」—— 让用户能核对，而不是只能接受
  if (c.matched.length > 0) {
    const why = document.createElement('span')
    why.className = 'intent-candidate-why'
    why.textContent = `因为你说的是「${c.matched.join('、')}」`
    btn.appendChild(why)
  }

  btn.addEventListener('click', () => {
    // ★★★★★ 第五十一轮：通用处理走**另一条执行路径** ★★★★★
    //
    //   ★★★ 为什么要分开：
    //     「通用处理」**不是场景** —— 它没有 manifest、没有 tab、没有输入表单。
    //     → 若当成场景切过去，会切到一个不存在的场景 id，
    //       然后用户看到「场景加载失败」—— 极糟。
    //     → 正确做法：走 `runGeneralEntry()`，用**刚才输入的那句话**作为请求。
    if (c.isGeneral) {
      void runGeneralEntry()
      return
    }
    applyRoutedScenario(c.scenarioId)
  })
  return btn
}

/**
 * ★★★★★ 通用入口的执行（第五十一轮新增）★★★★★
 *
 * ★★★ 定位：**「没有场景匹配」时的兜底**，不是「对话优先」的替代。
 *   - 垂直场景永远优先（更可靠、产出更结构化）
 *   - 只有当用户明确点了「通用处理」，才走这条路
 *   → 判据：**路由错比路由失败严重得多**（本项目一贯纪律）
 *
 * ★★★ 关键：这条路径**复用同一个宿主能力**（Rust IO / transport / 权限），
 *   不新增任何绕过授权的通道。
 */
async function runGeneralEntry(): Promise<void> {
  const inputEl = document.querySelector<HTMLInputElement>('#intent-input')
  const text = (inputEl?.value ?? '').trim()
  if (!text) {
    showMessage('先说说想做什么。', 'info')
    return
  }

  const resultBox = document.querySelector<HTMLElement>('#scenario-result')
  if (resultBox) resultBox.innerHTML = ''

  showMessage('正在用通用方式处理…', 'info')

  try {
    const ep = await invoke<{ baseUrl: string; apiKey: string; port: number }>('engine_status')
    // ★ 档位跟随自动配置的结论（与 runScenario 同一来源）
    const tier = tierToModelTier(state.auto?.selection.tier)
    // ★ 已授权目录 —— 与 runScenario 同一来源（Rust 侧返回）
    const granted = await invoke<string[]>('granted_directories')

    const res = await runPlannerEntry({
      userRequest: text,
      invoke,
      endpoint: ep,
      grantedPaths: granted,
      modelTier: tier,
      onProgress: (msg, detail) => {
        showMessage(detail ? `${msg} —— ${detail}` : msg, 'info')
      },
    })

    if (resultBox) {
      resultBox.innerHTML = renderGeneralResult(res)
    }
    if (!res.ok) {
      showMessage(res.error?.message ?? '通用处理没完成', 'error')
    }
  } catch (e) {
    const err = e as Error & { errorCode?: string }
    showMessage(err.message ?? '通用处理失败', 'error')
  }
}

/** ★ 通用入口的结果渲染 */
function renderGeneralResult(res: RunResult): string {
  const esc = (s: string): string =>
    s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

  if (!res.ok) {
    return `<div class="card" style="margin:0">
      <h2>没能完成</h2>
      <p style="color:var(--text-2);font-size:13px">${esc(res.error?.message ?? '未知错误')}</p>
    </div>`
  }

  const answer = String(res.finalValue ?? '')
  const steps = res.steps
    .map(
      (s) => `<li style="margin:4px 0">
        <b>${esc(s.stepId)}</b>
        <span style="color:var(--text-2)">${esc(String(s.value ?? '').slice(0, 300))}</span>
      </li>`,
    )
    .join('')

  return `<div class="card" style="margin:0">
    <h2>✓ 处理完成</h2>
    <div style="white-space:pre-wrap;font-size:14px;line-height:1.7;margin:10px 0">${esc(answer)}</div>
    ${steps ? `<details style="margin-top:10px">
      <summary style="cursor:pointer;font-size:13px;color:var(--text-2)">它做了这些（${res.steps.length} 步）</summary>
      <ul style="font-size:13px">${steps}</ul>
    </details>` : ''}
  </div>`
}

// ── 场景加载失败面板（2026-12-10）──────────────────────────

/** 当前收集到的加载失败（供「复制诊断」用） */
let lastLoadFailures: ScenarioLoadFailure[] = []

/** ★ 把加载失败渲染成用户看得见的面板（不是 console.warn） */
function renderScenarioLoadFailures(failures: ScenarioLoadFailure[]): void {
  lastLoadFailures = failures
  const box = document.querySelector<HTMLElement>('#scenario-load-errors')
  if (!box) return
  const v = buildLoadFailureView(failures)
  if (!v.visible) {
    box.innerHTML = ''
    box.style.display = 'none'
    return
  }
  const rows = v.rows
    .map(
      (r) =>
        `<div class="load-error-row"><b>${esc(r.id)}</b><pre class="load-error-msg">${esc(r.message)}</pre></div>`,
    )
    .join('')
  box.innerHTML =
    `<div class="load-error-title">${esc(v.title)}</div>` +
    `<div class="load-error-hint">${esc(v.hint)}</div>` +
    rows +
    `<button type="button" id="btn-copy-load-errors" class="link-btn">复制诊断信息</button>`
  box.style.display = ''

  box.querySelector<HTMLButtonElement>('#btn-copy-load-errors')?.addEventListener('click', () => {
    const text = buildLoadFailureReport(lastLoadFailures)
    // ★ WKWebView 里 navigator.clipboard 可能不可用 → 用 textarea 兜底
    try {
      const ta = document.createElement('textarea')
      ta.value = text
      ta.style.position = 'fixed'
      ta.style.opacity = '0'
      document.body.appendChild(ta)
      ta.select()
      document.execCommand('copy')
      ta.remove()
      showMessage('诊断信息已复制到剪贴板。', 'ok')
    } catch {
      showMessage('复制失败 —— 请手动选中上面的文字。', 'warn')
    }
  })
}

// ── 丢文件入口（2026-12-09）────────────────────────────────

/**
 * ★★★ 把一批路径交给当前场景（拖放与「选择文件」共用同一条路径）★★★
 *
 * ★ 为什么必须共用：两条路径若各写一份分配逻辑，迟早漂移 ——
 *   「拖进来的文件进了字段、选进来的没进」这种 bug 极难自查。
 */
async function handleIncomingFiles(paths: string[]): Promise<void> {
  if (!scenarioController || !paths || paths.length === 0) return

  // ★ 用户已经说了要做什么、但还没路由 → 先路由（否则文件无处可去）
  const inputEl = document.querySelector<HTMLInputElement>('#intent-input')
  const text = (inputEl?.value ?? '').trim()
  if (text && !lastRoute?.scenarioId) {
    await handleIntentRoute()
  }

  const plan = planDrop({
    files: paths,
    view: scenarioController.currentView(),
    values: scenarioController.currentValues(),
  })

  if (plan.assignments.length > 0) {
    const map: Record<string, string> = {}
    for (const a of plan.assignments) map[a.field] = a.paths.join('\n')
    await scenarioController.assignFiles(map)
    // ★ 文件已经交给场景了 → tab 列表收起
    scenarioDecided.filesAssigned = true
    syncPickerCollapse()
  }

  // ★ 一个文件都没分配出去 → 这是需要用户处理的事，用 warn 而不是 ok
  showMessage(plan.message || t('drop.empty'), plan.assignments.length === 0 ? 'warn' : 'ok')
  updateScenarioButton()
  // ★ 已经可以跑了 → 把焦点交给「开始」按钮（键盘用户直接回车即可）
  if (plan.canRun) {
    const runBtn = document.querySelector<HTMLButtonElement>('#btn-run-scenario')
    if (runBtn && !runBtn.disabled) runBtn.focus()
  }
}

/**
 * ★ 原生拖放（Tauri）：拿不到事件就**静默降级** ——
 *   界面上还有「选择文件」按钮，功能不会因为权限缺失而不可用。
 */
async function bindNativeFileDrop(): Promise<void> {
  try {
    const { getCurrentWebviewWindow } = await import('@tauri-apps/api/webviewWindow')
    await getCurrentWebviewWindow().onDragDropEvent((event) => {
      if (event.payload.type !== 'drop') return
      void handleIncomingFiles(event.payload.paths ?? [])
    })
  } catch (e) {
    console.warn('原生拖放不可用（已降级为「选择文件」按钮）：', e)
  }
}

/**
 * ★★★ 切到路由选中的场景 —— 并预填能确定的输入
 *
 * ★★ 预填的价值：
 *   用户说「帮我翻译成日文」→ 路由到翻译场景 →
 *   「译成什么语言」已经是「日文」了 → 用户少点一次。
 */
function applyRoutedScenario(scenarioId: string): void {
  const manifest = SCENARIO_MANIFESTS.find((m) => m.id === scenarioId)
  if (!manifest) return

  // ★ 场景已确定 → tab 列表收起（仍可展开）
  scenarioDecided.routed = true
  syncPickerCollapse()

  switchScenario(scenarioId)

  // ★ 预填枚举类输入（只填**确定**的）
  const inputEl = document.querySelector<HTMLInputElement>('#intent-input')
  const raw = inputEl?.value ?? ''
  const hints = extractPrefillHints([{ manifest }], raw)
  // ★★★★ 第三十八轮：预填要写进**控制器**的状态，而不是死变量 ★★★★
  //   原来写的是 `state.scenario.values[name] = value`
  //   → 而 `state.scenario.values` 全项目**只被写、从不被读**
  //     （控制器用的是私有的 `this.state.values`）
  //   → ★★ 所以预填**从来没有生效过**：
  //     「帮我翻译成日文」→ 路由到翻译场景 → 语言仍是默认 English
  //   → ★ 判据：**「声明了≠生效了」**
  //     同一个语义有两个容器（main.ts 的 state + 控制器的 state）→ 值必须写进**被消费的那个**
  if (Object.keys(hints).length > 0) {
    scenarioController?.setPrefillValues(hints)
    updateScenarioButton()
  }
}

/**
 * ★★★★★ 执行一次意图路由 ★★★★★
 *
 * ★★★ 「不确定就不猜」在这里落地：
 *   路由不出来 → **不切场景**，只把候选列出来。
 */
async function handleIntentRoute(): Promise<void> {
  const inputEl = document.querySelector<HTMLInputElement>('#intent-input')
  const text = inputEl?.value ?? ''

  if (!text.trim()) {
    lastRoute = null
    renderIntentEntry()
    return
  }

  // ★★★★★ 第五十轮：**先看是不是会话延续指令** ★★★★★
  //
  //   ★★★ 为什么优先级最高：
  //     「再改一下第二段」——这句话里**没有**任何场景触发词，
  //     走场景路由必然落到「回落」分支。
  //     但它的真实意思很明确：**继续处理上一次的结果**。
  //   → 而「继续」与「开始新任务」是**两种不同的意图**，
  //     必须先判「是不是延续」，再判「是新任务」。
  //
  //   ★★ 判据用**确定性的指代解析**（session-context.ts），
  //     不问模型 —— 段落索引是代码制造的事实，
  //     让 2B 模型去数第几段是把确定的事变不确定。
  const sessionIntent = sessionManager.interpret(text)
  if (sessionIntent.kind === 'target') {
    // ★★★★★ 第五十轮：**真的去改**，而不只是「定位到」★★★★★
    //
    //   ★★★ 审计发现的缺陷（第五十轮）：
    //     原来只显示「已定位到第 2 段 —— 理解为第 2 个」→
    //     **然后什么都没做**。
    //     → 用户以为改好了，其实结果一个字没变。
    //     → 文案在**骗用户**（第四十九轮的纪律：界面不能宣称做到了没做到的事）。
    //
    //   ★★★ 修法：调用引擎「只重跑那一项」。
    //   → 30 段的论文重跑第 2 段 = **1 次**模型调用（不是 30 次）
    //   → 其余项沿用上次结果 → 结果一致，只有第 2 段变了
    const scenarioId = sessionManager.current()?.scenarioId ?? currentScenarioId()
    const manifest = SCENARIO_MANIFESTS.find((m) => m.id === scenarioId)
    const replayStep = manifest?.session?.replayStep
    const plan = sessionManager.prepareUnitReplay(sessionIntent.ordinal!, replayStep)

    if (!plan) {
      // ★★ 场景不支持改单项 → **诚实说明**，不做任何假装
      showMessage(
        `${sessionIntent.reason}。不过这个功能不能单独改某一段 —— ` +
          `要改的话请在下面重新运行整个文件。`,
        'warn',
      )
      switchScenario(scenarioId)
      return
    }

    showMessage(
      `正在改${plan.unit.summary} —— ${sessionIntent.reason}。只重跑这一项，其余保持不变。`,
      'info',
    )
    // ★ 切回那个场景（确保界面显示的是它）
    switchScenario(scenarioId)
    // ★★★★★ 执行：只重跑这一项 ★★★★★
    await runCurrentScenario({
      ordinal: plan.ordinal,
      stepId: plan.stepId,
      previous: plan.previous,
    })
    return
  }
  if (sessionIntent.kind === 'rerun') {
    showMessage('要用上次的输入再跑一次 —— 请在下方确认输入后点运行。', 'info')
    return
  }

  const route = routeByKeywords(
    SCENARIO_MANIFESTS.map((m) => ({ manifest: m })),
    text,
  )
  lastRoute = route

  if (route.scenarioId) {
    // ★ 确定 → 直接切
    applyRoutedScenario(route.scenarioId)
  }
  renderIntentEntry()
}

/** ★ 初始化意图入口的交互 */
function initIntentEntry(): void {
  const btn = document.querySelector<HTMLElement>('#intent-btn')
  const input = document.querySelector<HTMLInputElement>('#intent-input')

  btn?.addEventListener('click', () => void handleIntentRoute())

  input?.addEventListener('keydown', (e) => {
    const ev = e as KeyboardEvent
    if (ev.key === 'Enter') {
      ev.preventDefault()
      void handleIntentRoute()
    }
  })

  renderIntentEntry()
}

/**
 * ★ 运行当前场景
 *
 * ★★★★★ `onlyUnit`（第五十轮新增）★★★★★
 *   → 「再改一下第二段」时，**只重跑那一项**，其余沿用上次结果。
 *   → 省 token（30 段只跑 1 段）= 用户体验的根本差别。
 */
async function runCurrentScenario(
  onlyUnit?: { ordinal: number; stepId: string; previous?: unknown },
): Promise<void> {
  const s = state.scenario
  const cfg = currentScenario()
  const inputs = buildScenarioInputs(cfg)
  if (!inputs) return

  s.running = true
  s.progress = []
  renderScenarioProgress()
  // ★ 第四十轮：清掉上一轮的实时预览
  renderStreamingPreview('')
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
    // ★★★ 第三十九轮：Word 回写稿路径（.txt 输入时工具自动跳过，不会创建该文件）
    const docxPath = cfg.docxOutputFile ? `${outDir}/${cfg.docxOutputFile}` : ''

    const res = await runScenario({
      scenarioId: cfg.id,
      // ★ 场景包来源 —— 构建时打进 bundle（不走磁盘，路径跨平台才稳）
      source: scenarioSourceForRun(),
      // ★ invoke 传入 —— 桥接层保持零平台依赖
      invoke,
      input: inputs.input,
      output: { path: outPath, reportPath: extraPath, docxPath },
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
      // ★★★★ 第四十轮：物理内存总量（供场景的 minRamGB 门槛检查）
      //   ★ 用**总量**不用可用内存 ——
      //     门槛若跟着可用内存浮动，同一台机器会时而能跑时而不能跑。
      totalMemoryGB: state.hardware?.totalMemoryGb,
      // ★★★★★ 第五十轮：设备实际使用的计算后端（供场景的 backends 约束检查）
      //   场景可以声明「这个场景至少要显卡」——
      //   不匹配时给用户一句明确提醒（会很慢），而不是默默跑很久。
      currentBackend: state.hardware?.backend,
      // ★★★ 产出物回传（第三十轮新增）★★★
      //   ★ 只点名**要预览的那一个** ——
      //     场景里声明了 output 的步骤还有中间态（如 paper_split，装着整篇论文），
      //     全部回传会把预览面板撑爆，也会把用户没要求的数据带过边界。
      //   ★ 按**输出名**（契约）点名，不按步骤 id（实现细节）——
      //     场景内部重构不影响界面。
      exposeOutputs: cfg.previewOutput ? [cfg.previewOutput.output] : [],
      // ★★★★★ 只重跑指定的那一项（会话层）★★★★★
      onlyUnit,
      onProgress: (p) => {
        // ★★★★ 第四十轮：流式增量**不进进度列表** ——
        //   它是「正在写字」的实时反馈，不是「做到哪一步」的里程碑。
        //   混在一起会让进度列表被每秒 5 条的增量刷爆。
        if (p.phase === 'streaming') {
          renderStreamingPreview(p.detail ?? '')
          return
        }
        s.progress.push(p)
        renderScenarioProgress()
      },
      // ★★★ 收集运行轨迹（第三十四轮）—— 只存内存，供诊断面板回看
      onTrace: (t) => {
        s.lastTrace = t
      },
      confirm: askUserConfirm,
    })

    if (res.ok) {
      // ★★★★★ 第五十轮：会话重跑完成 → 明确告诉用户改了什么 ★★★★★
      //
      //   ★★★ 为什么要有这条（第四十九轮的纪律）：
      //     「界面不能宣称做到了没做到的事」——
      //     反过来也成立：**做到了就要说清楚做到了什么**。
      //   → 用户说「改第二块」→ 看到「已改好第 2 块，其余未变」
      //     → 他知道发生了什么，也知道**只动了一处**。
      if (onlyUnit) {
        showMessage(
          `已改好第 ${onlyUnit.ordinal} 块 —— 其余各块保持原样。`,
          'info',
        )
      }

      // ★★★★★ 第五十轮：记录会话（让「再改一下第二段」能被理解）★★★★★
      //
      //   ★★★ 为什么在这里记录：
      //     运行完成的那一刻，是唯一知道「这次产出了什么」的时刻。
      //   ★★ 隐私：会话状态**只在内存**（SessionManager 不落盘）——
      //     理由见 session-context.ts 的文件头。
      //   ★★ 投影来自**场景声明**（manifest 的 session: 段）——
      //     场景自己说「哪些产出可以被指代」，引擎不猜。
      recordSessionRun(cfg.id, res, inputs.input)

      // ★★★ 有附加产出时，两个路径都要给用户看 ——
      //   改动报告是「核对」用的，藏起来等于白做。
      // ★ 文案来自场景声明（第四十五轮）—— 不再硬编码「改动报告」
      const extraLabel = cfg.extraOutputLabel ?? '改动报告'
      const extraLine = extraPath
        ? `<br /><span class="result-extra">${esc(extraLabel)}：${esc(extraPath)}</span>`
        : ''
      // ★★★ 产出物直接在界面里预览 ★★★
      //   → 用户不必打开文件就能核对改动 / 看审查结论。
      //   按 previewOutput.kind 选渲染器：论文改动报告 vs 合同结构化报告。
      // ★ 按 kind 选渲染器 —— 三个场景三种数据形状
      //   ★ 第四十五轮新增 `translate` 分支：之前 translate 声明了
      //     `preview: translate` 但**渲染器没这个分支** →
      //     落进 `changes`（按「【第 N 段】」拆块的纯文本渲染器）→
      //     对照表是 JSON → 拆不出块 → **返回空串** → 界面没有预览。
      const previewHtml =
        cfg.previewOutput?.kind === 'contract-report'
          ? renderContractReportPreview(res.outputs?.[cfg.previewOutput.output])
          : cfg.previewOutput?.kind === 'translate'
            ? renderTranslatePreview(res.outputs?.[cfg.previewOutput.output])
            : cfg.previewOutput?.kind === 'text'
              // ★★★★★ 第五十轮：纯文本渲染器 ★★★★★
              //   第四十五轮 `translate` 缺陷的同族 ——
              //   「产出是纯文本」的场景复用 `changes` 渲染器时，
              //   它按「【第 N 段】」分块 → 纯文本没这个标记 → **预览空白**。
              ? renderTextPreview(cfg.previewOutput, res.outputs)
              : renderOutputPreview(cfg, res.outputs)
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
      // ★★★★★ 第四十一轮：失败时保留**错误码**，并给出「该做什么」★★★★★
      //
      //   ★★★ 原先只取 `res.error?.message` ——
      //   而 `res.error` 上**同时**有 `code` 和 `message`，
      //   只取 message 就把 code **扔掉了**。
      //   → 前面接得再好的 6 个码，到这里全被丢掉，
      //     等于「错误码全链路接线」只接了最后一米的前半截。
      //
      //   → 现在用 `renderFailureMessage` 统一渲染：
      //     错误码（供排障）+ 发生了什么 + 该做什么。
      const errText = renderFailureMessage(res.error?.code, res.error?.message)
      showMessage(errText, 'error')
      // ★★★ 错误也要出现在场景面板里（用户视线所在处）★★★
      showScenarioError(errText)
    }
  } catch (e) {
    // ★★★ 异常同样要显示在场景面板里 ——
    //   只写顶部消息框 = 用户看不到 = 以为程序卡死。
    //
    // ★★★★★ 第四十一轮：异常也要走**同一条**渲染通路 ★★★★★
    //
    //   ★★★ 原先这里是裸的 `String(e)`，有两个问题：
    //     ① **`errorCode` 被丢掉** —— 它是 Error 的**属性**，
    //        `String(e)` 调用的是 `Error.prototype.toString()`，
    //        输出里**根本不含**自定义属性。
    //        → runner 挂上去的 `CONFIG_FAILED` / `CANCELLED` 等码全部消失。
    //     ② **文案对小白不可执行** ——
    //        「分支指向了不存在的步骤」这种话，
    //        用户既不知道「分支」是什么，也不知道该找谁。
    //        而 `friendlyFailureText` 早就为此写好了（已在另外三处使用）。
    //
    //   → 两条路径现在收敛到 `renderFailureMessage` 这一个出口，
    //     杜绝「同一个错误两个地方不同文案」。
    const err = e as Error & { errorCode?: string }
    const errText = renderFailureMessage(err.errorCode, err.message ?? String(e))
    showMessage(errText, 'error')
    showScenarioError(errText)
  } finally {
    s.running = false
    updateScenarioButton()
    // ★ 第四十轮：运行结束，实时预览收起 ——
    //   留着半句 JSON 会让用户以为那就是最终结果。
    renderStreamingPreview('')
    // ★★★ 诊断面板（第三十四轮）—— 成功、失败、异常都要能回看轨迹
    renderDiagnosticPanel()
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
 * ★★★ 2026-12-10 真机实测推翻了一个从未被测试的假设 ★★★
 *
 *   原实现用 `window.confirm`，注释写着「Tauri WebView 里 window.confirm 是可用的」。
 *   **实测（macOS / WKWebView）：它既不弹框也不返回，Promise 永远悬空** ——
 *   于是所有「最后一步要存文件」的场景**永久转圈**：没超时、没报错、没取消按钮。
 *
 *   ★ 而 CI 全绿：e2e 注入的是**桩**（`confirm: async () => '允许'`），
 *     **产品自己的确认实现一行都没被执行过**。
 *
 *   → 改用自绘弹窗（`ui/confirm-dialog.ts`）：可点、可 Esc 取消、**有超时兜底**，
 *     焦点默认落在「拒绝」（误触回车不会直接放行写文件）。
 */
async function askUserConfirm(question: string, options: string[]): Promise<string> {
  return askInApp(question, options)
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

// ── 首启三步向导（2026-12-09）──────────────────────────────

/** 「查看上一步的详情」是否展开 */
let wizardExpanded = false

/** 从现有状态推导出向导状态 */
function wizardState(): WizardState {
  return {
    // ★ 自动配置跑过才有「你的电脑 / 已选模型」的内容 —— 没跑过就显示空卡片更糟
    detected: Boolean(state.auto),
    // ★ 只有「选出了**能跑**的模型」才算配置完成 ——
    //   跑不动时必须停在第 1 步，让用户看到原因与下一步，而不是把他推去点「启动」
    configured: Boolean(state.auto?.selection?.canRun && state.selectedModel),
    engineReady: Boolean(state.engineRunning),
  }
}

/**
 * ★★★ 把向导的计算结果应用到 DOM —— 卡片可见性**只有这一个地方**能改 ★★★
 *
 * 为什么必须收敛到一处：改造前 `style.display = 'block'` 散落在
 * runAutoConfigure / runAutoConfigureWithDir / startEngine / refreshUsageSummary 四处，
 * 互相覆盖（第三十九轮就踩过「状态对了但用户看不见」的坑）。
 */
function applyWizard(): void {
  const s = wizardState()
  const bar = document.querySelector<HTMLElement>('#wizard-bar')
  if (bar) bar.innerHTML = renderWizardBar(s, wizardExpanded)
  for (const id of WIZARD_CARDS) {
    const el = document.getElementById(id)
    if (!el) continue
    el.style.display = isCardVisible(id, s, wizardExpanded) ? 'block' : 'none'
  }
}

// ── 语言开关（2026-12-09）────────────────────────────────

/** 渲染语言按钮（当前语言高亮） */
function renderLangSwitch(): void {
  const box = document.querySelector<HTMLElement>('#lang-switch')
  if (!box) return
  const cur = getLocale()
  box.innerHTML = availableLocales()
    .map(
      (l) =>
        `<button type="button" class="lang-btn${l === cur ? ' on' : ''}" data-lang="${l}" aria-pressed="${l === cur}">${esc(
          t(`lang.${l}`),
        )}</button>`,
    )
    .join('')
  const note = document.querySelector<HTMLElement>('#lang-note')
  if (note) {
    // ★ 英文界面还没覆盖全部面板 —— 如实告诉用户，而不是让他以为界面坏了
    note.textContent = cur === 'en' ? t('lang.partial') : ''
    note.style.display = cur === 'en' ? '' : 'none'
  }
}

// ── 场景选择器收纳 + 一键开始（2026-12-09）────────────────

/** 用户「已经确定要做什么」了吗 —— 决定 tab 列表收不收起 */
const scenarioDecided: DecisionState = { routed: false, filesAssigned: false, userPicked: false }

/** 折叠区标题：带上当前功能名，用户才知道自己在哪 */
function renderPickerSummary(): void {
  const sum = document.querySelector<HTMLElement>('#picker-summary')
  if (!sum) return
  const tab = scenarioController?.currentView()?.tab
  sum.textContent = tab ? `${t('picker.toggle')}（${tab}）` : t('picker.toggle')
}

/**
 * ★ 同步折叠状态。
 *   ★★ 收起 ≠ 删除：tab 永远留在 DOM 里，用户随时能改主意。
 */
function syncPickerCollapse(): void {
  // ★ 2026-12-11：按钮式披露（<details> 在 WKWebView 里辅助技术展不开）
  const btn = document.querySelector<HTMLButtonElement>('#picker-summary')
  const body = document.querySelector<HTMLElement>('#picker-body')
  const open = !shouldCollapsePicker(scenarioDecided)
  if (btn) btn.setAttribute('aria-expanded', String(open))
  if (body) body.hidden = !open
  renderPickerSummary()
}

// ── 启动 ──────────────────────────────────────────────────

async function main(): Promise<void> {
  // ★ 语言：先用保存过的选择，否则按浏览器语言
  const locale = initLocale()
  document.documentElement.lang = locale === 'en' ? 'en' : 'zh-CN'
  renderLangSwitch()

  // ★ 切换语言只**重绘动态部分**，不 reload ——
  //   reload 会丢掉已启动的引擎、已拖进来的文件、已输入的那句话
  document.querySelector<HTMLElement>('#lang-switch')?.addEventListener('click', (e) => {
    const target = (e.target as HTMLElement).closest<HTMLElement>('[data-lang]')
    if (!target) return
    const next = target.dataset.lang === 'en' ? 'en' : 'zh'
    if (next === getLocale()) return
    setLocale(next)
    document.documentElement.lang = next === 'en' ? 'en' : 'zh-CN'
    renderLangSwitch()
    applyWizard()
    renderIntentEntry()
    renderPickerSummary()
    renderPrivacyBoundary()
    render()
  })

  // ★ 隐私边界先渲染 —— 它不依赖任何异步数据，
  //   用户一进来就能看到「数据不会出去」这句话
  renderPrivacyBoundary()

  await detectHardware()
  render()

  // ★★★★★ 第三十九轮：恢复「上次选的模型目录」★★★★★
  //   ★★ 真机实测发现的体验缺陷：
  //     `state.modelDir` 之前**只在内存** → **每次启动 App 都要重选一遍**
  //     → 用户装好模型后，每次打开都要再点一次「选择模型文件夹」
  //   ★★★ 不违反隐私红线：
  //     存的是**用户的选择**（一个路径字符串），不是用户的内容
  //   ★★ 恢复后**直接跑一次自动配置**（硬件探测 + 选型）
  //     → 用户一进来就看到「已选模型 + 硬件 + 场景」，而不是空壳
  void restoreModelDir()

  // ★ 首屏就按向导摆好卡片（否则用户会先看到一列不该现在看的卡片）
  applyWizard()

  // ★★★ 首次加载就渲染使用统计（第三十四轮）
  //   此前 card-usage 初始 display:none，只有跑完一次场景才"凭空出现"——
  //   用户不知道有这个面板，也无法主动查看。空态「还没有使用记录」已有渲染分支。
  //   ★ 不 await：统计是辅助信息，不该挡住首屏交互。
  void refreshUsageSummary()

  // ★ 向导的「查看上一步的详情」开关
  $('#wizard-bar').addEventListener('click', (e) => {
    const target = e.target as HTMLElement
    if (!target.closest('#wiz-toggle')) return
    wizardExpanded = !wizardExpanded
    applyWizard()
  })

  // ★ 场景选择器：用户自己点 tab 也算「已确定」；回车 = 路由 / 已就绪则直接开始
  document.querySelector<HTMLElement>('#scenario-tabs')?.addEventListener('click', (e) => {
    const target = (e.target as HTMLElement).closest<HTMLElement>('.scenario-tab')
    if (!target) return
    scenarioDecided.userPicked = true
    syncPickerCollapse()
  })
  document.querySelector<HTMLInputElement>('#intent-input')?.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return
    e.preventDefault()
    // ★★ 已经确定场景且可以跑 → 直接开始（这才是「一句话 + 回车」）
    if (
      scenarioDecided.routed &&
      state.engineRunning &&
      !state.scenario.running &&
      scenarioController?.ready().ok
    ) {
      scenarioController.run()
      return
    }
    void handleIntentRoute()
  })
  syncPickerCollapse()

  // ★ 两个披露开关（2026-12-11）：按钮 + aria-expanded + hidden
  document.querySelector<HTMLButtonElement>('#privacy-toggle')?.addEventListener('click', () => {
    const btn = document.querySelector<HTMLButtonElement>('#privacy-toggle')
    const box = document.querySelector<HTMLElement>('#privacy-boundary')
    if (!btn || !box) return
    const open = btn.getAttribute('aria-expanded') === 'true'
    btn.setAttribute('aria-expanded', String(!open))
    box.hidden = open
  })
  document.querySelector<HTMLButtonElement>('#picker-summary')?.addEventListener('click', () => {
    const btn = document.querySelector<HTMLButtonElement>('#picker-summary')
    const body = document.querySelector<HTMLElement>('#picker-body')
    if (!btn || !body) return
    const open = btn.getAttribute('aria-expanded') === 'true'
    btn.setAttribute('aria-expanded', String(!open))
    body.hidden = open
  })

  // ★ 「加一个功能」：运行时安装场景包（先过纯声明式闸门）
  document.querySelector<HTMLButtonElement>('#btn-install-package')?.addEventListener('click', () => {
    void installScenarioPackage()
  })

  // ★ 丢文件入口：原生拖放 + HTML5 拖放 + 「选择文件」按钮（三条路都走同一个分配函数）
  void bindNativeFileDrop()
  const dropZone = document.querySelector<HTMLElement>('#drop-zone')
  if (dropZone) {
    dropZone.addEventListener('dragover', (e) => {
      e.preventDefault()
      dropZone.classList.add('drag-over')
    })
    dropZone.addEventListener('dragleave', () => dropZone.classList.remove('drag-over'))
    dropZone.addEventListener('drop', (e) => {
      e.preventDefault()
      dropZone.classList.remove('drag-over')
      const paths = Array.from(e.dataTransfer?.files ?? [])
        .map((f) => (f as File & { path?: string }).path)
        .filter((p): p is string => Boolean(p))
      if (paths.length > 0) {
        void handleIncomingFiles(paths)
      } else {
        showMessage('拖进来的文件需要先授权 —— 请点「选择文件」，或把文件拖到应用窗口上。', 'info')
      }
    })
  }
  const dropPick = document.querySelector<HTMLButtonElement>('#drop-pick')
  dropPick?.addEventListener('click', () => {
    void (async () => {
      try {
        const files = await invoke<string[]>('pick_files', { extensions: [] })
        await handleIncomingFiles(files ?? [])
      } catch (e) {
        showMessage(`选择文件失败：${String(e)}`, 'error')
      }
    })()
  })

  $('#btn-auto').addEventListener('click', () => void runAutoConfigure())
  $('#btn-scan').addEventListener('click', () => void scanModels())

  // ★ 下载按钮在空态 HTML 里动态生成（innerHTML 重建会丢监听）→ 用事件委托
  $('#model-list').addEventListener('click', (e) => {
    const target = e.target as HTMLElement
    // ★ 多档模型按钮（2026-12-09）：按 class 委托，每个按钮自带 data-model-id
    const btn = target.closest<HTMLButtonElement>('.btn-download-model')
    if (btn) void downloadModel(btn)
  })
  $('#btn-start').addEventListener('click', () => void startEngine())

  // ★★★ 场景执行（第十九轮新增 / 第四十二轮改为**声明驱动**）
  //
  //   ★★★ 原来这里是 4 段硬编码绑定：
  //     三个「选择文件」按钮 + 一个「目标岗位」输入框 + 三个 tab 的切换。
  //     → 加一个场景就要在这里加几行。
  //
  //   → 现在：面板与 tab 由**控制器**渲染并自己绑定事件，
  //     这里只留「运行」按钮这一个全局入口。
  // ★ 实时输出的展开/折叠（第四十四轮）
  $('#stream-toggle').addEventListener('click', () => {
    const box = document.querySelector<HTMLElement>('#streaming-preview')
    const toggle = document.querySelector<HTMLElement>('#stream-toggle')
    if (!box || !toggle) return
    const open = box.style.display !== 'none'
    box.style.display = open ? 'none' : 'block'
    toggle.textContent = open ? '展开实时输出' : '收起实时输出'
  })

  $('#btn-run-scenario').addEventListener('click', () => {
    // ★ 控制器会先做字段级校验，缺什么就把错误标在对应字段上
    scenarioController?.run()
  })

  // ★★★★ 第四十二轮：加载场景包并初始化控制器 ★★★★
  await initScenarioController()

  // ★★★ 恢复已安装的场景包（重启后还在）★★★
  await restoreInstalledPackages()

  // ★ 索引：浏览 + 一键安装（事件委托）
  document.querySelector<HTMLButtonElement>('#btn-browse-registry')?.addEventListener('click', () => {
    void browseRegistry()
  })
  document.querySelector<HTMLElement>('#registry-list')?.addEventListener('click', (e) => {
    const target = (e.target as HTMLElement).closest<HTMLElement>('[data-install-registry]')
    if (!target) return
    const id = target.dataset.installRegistry
    if (id) void installFromRegistry(id)
  })

  // ★ 已安装列表的「移除」按钮（事件委托）
  document.querySelector<HTMLElement>('#installed-list')?.addEventListener('click', (e) => {
    const target = (e.target as HTMLElement).closest<HTMLElement>('[data-remove-package]')
    if (!target) return
    const id = target.dataset.removePackage
    if (id) void uninstallPackage(id)
  })

  // 手动覆盖入口：默认收起
  $('#toggle-manual').addEventListener('click', () => {
    const area = $('#manual-area')
    area.style.display = area.style.display === 'none' ? 'block' : 'none'
  })

  // 定期刷新引擎状态（崩溃时能及时发现）
  setInterval(() => void refreshStatus(), 3000)
}

// ★★★★ 第三十九轮：启动失败要**让用户看见**（而不是静默半死）★★★★
//
// ★★★★ 为什么必须加（这是真机实测暴露的隐蔽故障形态）★★★：
//   `void main()` —— 里面任何一处抛错，Promise 就变成 rejected，
//   而**没人 await 它** → 没有任何 UI 反馈
//   → ★★ 结果：界面停在「渲染了一半」的状态
//     （实测：隐私说明 + 硬件卡片显示了，但「已选模型」是空的，
//       而 App 内部其实有设置文件 → **界面在撒谎**）
//   → 而用户看到的是一个「卡在中间」的界面，
//     **完全不知道出了什么事**
//
// ★★ 判据：**「启动流程失败」也是一种失败形态**，不能没有出口
//   → 失败时要给用户**可操作**的提示（不是「未知错误」）
void main().catch((e: unknown) => {
  console.error('[启动失败]', e)
  try {
    showFailure(
      '启动',
      '界面初始化时出错了。可以关掉应用重开；若反复出现，请把下面的信息反馈给开发者。',
      e,
    )
  } catch {
    // ★ showFailure 自己也可能失败（DOM 还没就绪）→ 至少别让异常逃出去
    console.error('[启动失败] 且无法显示提示', e)
  }
})
