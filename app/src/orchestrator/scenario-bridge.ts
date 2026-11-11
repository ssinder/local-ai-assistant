/**
 * 场景执行桥接层 —— 前端与编排层之间的唯一接缝
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【第十九轮新增 · 为什么需要这个文件】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★★ 第十八轮留下的最关键待办：
 *   「场景执行链路尚未接线到前端 —— 这是让七道校验关口真正对用户生效的前提。」
 *
 *   第十八轮落地了七道关口，但 `runner.ts` / `llm.ts` / `manifest-loader.ts`
 *   都**未被 `main.ts` 引用** ——
 *   前端只做了：检测硬件 → 自动配置 → 启动引擎。
 *   后果：用户点「开始使用」只会启动引擎，**永远不会触发任何一步校验**。
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【★★★ 接线时的最大陷阱：另写一条平行执行路径】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★ 最省事的做法是：在 main.ts 里直接写一个「简化版执行流程」，
 *   只调 LLM、只做 schema 校验、然后显示结果。
 *
 *   ★★★ 那就**重犯第十八轮的错** ——
 *     而且错得更隐蔽：
 *       - 简化版能跑，测试也全绿（测试测的是 runner.ts）
 *       - 但简化版**没有那七道关口**
 *       - 用户看到的是「格式对但内容空洞」的结果
 *       - 而 CI 全绿，没有任何信号提示出了问题
 *
 *   → 所以本文件**只做接线，不做执行**：
 *     它负责把「宿主能力」注入编排层，然后调 `Runner.run()`。
 *     校验逻辑一行都不在这里重复实现。
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【本文件负责的四件事】
 * ═══════════════════════════════════════════════════════════════════
 *
 *   ① 组装宿主能力（IO / 场景源 / 传输层）
 *   ② 加载场景包
 *   ③ 构造 Runner 并调用 run()
 *   ④ 把 RunnerEvent 翻译成**小白看得懂**的进度事件
 *
 *   ★ 第 ④ 点是本文件最有价值的部分：
 *     用户必须看见「这个结果被判为不合理并重试了」，
 *     而不是静默重试 —— 静默重试会让用户觉得「软件卡住了」。
 */

import { Runner, type RunnerEvent } from './runner.ts'
import { loadScenario } from './manifest-loader.ts'
import { LLMClient } from './llm.ts'
import { BUILTIN_TOOLS } from './tools.ts'
import {
  createTauriFileIO,
  createTauriScenarioSource,
  createTauriTransport,
  type FileIO,
  type ScenarioSource,
} from './host.ts'
import type { RunResult } from './types'
import { reportUsage, buildUsageReport } from './usage-reporter.ts'

// ─────────────────────────────────────────────────────────────
// 类型
// ─────────────────────────────────────────────────────────────

/**
 * ★★ Tauri invoke 的契约 —— 只依赖这一个函数
 *
 * ★★ 为什么做成「由调用方传入」而不是自己 import：
 *   - 本模块**零** `@tauri-apps` 依赖 → Node 测试可直接 import
 *   - 契约测试可以注入假的 invoke，验证「前端确实走 invoke」
 *   - ★ 避免同一个模块既被静态又被动态 import（Vite 会警告）
 */
export type TauriInvoke = <T = unknown>(
  cmd: string,
  args?: Record<string, unknown>,
) => Promise<T>

/**
 * ★★ 面向用户的进度事件
 *
 * ★★ 为什么要单独定一套，而不是直接把 RunnerEvent 丢给 UI：
 *   RunnerEvent 是**给开发者**看的（stepId、attempts、detail 里的路径），
 *   小白看到「步骤 extract_profile 重试」只会困惑。
 *
 *   → 这一层负责翻译成「正在读取文件」「结果不够充实，重新生成了一次」。
 */
export interface ScenarioProgress {
  /** 阶段标识 —— UI 用来分组 */
  phase: 'loading' | 'running' | 'checking' | 'done' | 'failed'
  /** 一句话状态（面向小白） */
  message: string
  /** 补充说明（可选） */
  detail?: string
  /** 步骤 id —— UI 可用来高亮对应步骤 */
  stepId?: string
  /**
   * ★★★ 严重级别 —— UI 用不同颜色渲染
   *
   * ★ 关键：`check_warn` / `check_fail` 必须**可见**。
   *   静默的校验 = 用户以为一切正常。
   */
  level?: 'info' | 'ok' | 'warn' | 'error'
}

/** 执行场景所需的输入 */
export interface RunScenarioRequest {
  /** 场景 id（如 'resume-rewrite'） */
  scenarioId: string
  /** 场景包来源 */
  source: ScenarioSource
  /**
   * ★★★ Tauri invoke（第十九轮新增）—— 由调用方传入
   *
   * ★ 为什么由调用方传：
   *   桥接层自己 import 会导致「同一个模块既静态又动态导入」的构建警告，
   *   而且桥接层就该保持零平台依赖 —— 它只管接线。
   */
  invoke: TauriInvoke
  /** 运行时输入（对应 {{input.xxx}}） */
  input: Record<string, unknown>
  /** 输出参数（对应 {{output.xxx}}） */
  output?: Record<string, unknown>
  /** 已授权目录 */
  grantedPaths: string[]
  /** ★ 引擎连接信息 */
  endpoint: { baseUrl: string; apiKey: string; port: number }
  /**
   * ★★★ 要回传到 `RunResult.outputs` 的**输出名**（第三十轮新增）
   *
   * ★★★ 为什么由调用方点名，而不是「全部回传」：
   *   场景里声明了 output 的步骤，既有**面向用户的产出物**，
   *   也有**流程内部的中间态**（如 `paper_split` —— 它装着整篇论文）。
   *   → 全部回传会把大量用户没要求的数据带过边界，
   *     还会让预览面板被整篇论文撑爆。
   *
   * ★★ 「哪些要展示」是**展示层**的关切，不是场景包的关切：
   *   场景包负责产出数据，界面负责决定展示什么。
   *   → 显式点名 = 最小化原则。
   *
   * ★ 不传 = 不回传任何产出物（保持旧行为）。
   */
  exposeOutputs?: string[]
  /** ★ 模型档位 —— 决定默认温度与 token 预算 */
  modelTier?: 'tiny' | 'small' | 'medium' | 'large'
  /**
   * ★★★ 设备档位天花板（第二十七轮新增）
   *
   * ★ 语义：设备能承受的**最高**档位。
   *   实际使用的档位高于它 → **阻断**（不是警告）——
   *   因为「档位太高」的后果是**整机卡死**，不是「效果差一点」。
   */
  tierCeiling?: 'tiny' | 'small' | 'medium' | 'large'
  /** 进度回调 */
  onProgress?: (p: ScenarioProgress) => void
  /** 需要用户确认（写文件等） */
  confirm?: (question: string, options: string[]) => Promise<string>
}

/**
 * ★★ 步骤 id → 小白看得懂的中文名
 *
 * ★ 为什么要有这张表：
 *   步骤 id 是英文（extract_profile / rewrite / export），
 *   而这个产品的用户是**电脑小白** ——
 *   第一性原理：界面上的每个词都应该是用户能懂的。
 *
 * ★★★ 而且这张表是**显式的**，不是从 id 猜出来的 ——
 *   猜的话（把下划线换空格）会得到「extract profile」这种半吊子英文。
 *
 * ★★★ 第二十八轮新增：paper-polish 的步骤名。
 *   ★ 为什么 `polish_paragraphs` 要译成「逐段润色」而不是「润色段落」：
 *     前者说清了「**一段一段来**」——
 *     而这正是这个场景的关键特征（也是它和「整篇重写」的区别）。
 *     用户看到「逐段润色」，就知道模型是分段处理的，
 *     而不是把整篇论文丢进去改一遍。
 */
const STEP_LABELS: Record<string, string> = {
  // ── resume-rewrite ──
  read_resume: '读取文件',
  extract_profile: '整理你的经历',
  rewrite: '按目标岗位改写',
  export: '保存结果',

  // ── paper-polish ──
  split_paper: '拆分论文段落',
  polish_paragraphs: '逐段润色',
  polish_one: '润色这一段',
  assemble_paper: '把润色结果拼回全文',
}

/** 拿步骤的中文名；没登记的退回 id 本身 */
function stepLabel(stepId: string | undefined): string {
  if (!stepId) return '处理'
  return STEP_LABELS[stepId] ?? stepId
}

/**
 * ★★ 把 RunnerEvent 翻译成面向用户的进度事件
 *
 * ★★★ 这是「校验机制对用户生效」的关键一环 ——
 *   没有这一层，用户永远不知道自己的文件被拦下过、
 *   或者模型生成的东西被判为「太空」然后重写过。
 *
 * ★★ 每一类事件的处理原则：
 *   - step_start  → 「正在……」+ 步骤中文名
 *   - step_ok     → 「……完成」+ 耗时
 *   - step_retry  → **「结果不够好，重新生成」** ← 用户最需要知道的一条
 *   - check_warn  → **「有提醒」** ← 温和但必须显示
 *   - check_fail  → **「被拦下了」** ← 必须显示，且要说清为什么
 */
export function translateEvent(e: RunnerEvent): ScenarioProgress {
  switch (e.type) {
    case 'step_start':
      return {
        phase: 'running',
        message: `正在${stepLabel(e.stepId)}…`,
        detail: e.detail,
        stepId: e.stepId,
        level: 'info',
      }

    case 'step_ok':
      return {
        phase: 'running',
        message: `${stepLabel(e.stepId)}完成`,
        detail: e.detail,
        stepId: e.stepId,
        level: 'ok',
      }

    case 'step_retry':
      // ★★★ 重试必须让用户看见 ——
      //   静默重试 = 用户以为软件卡住了。
      //   而且用户有权知道「AI 的第一版答案不够格」。
      return {
        phase: 'checking',
        message: `${stepLabel(e.stepId)}的结果没通过检查，正在重新生成`,
        detail: e.detail,
        stepId: e.stepId,
        level: 'warn',
      }

    case 'step_fail':
      return {
        phase: 'failed',
        message: `${stepLabel(e.stepId)}没能完成`,
        detail: e.detail,
        stepId: e.stepId,
        level: 'error',
      }

    case 'check_warn':
      return {
        phase: 'checking',
        message: '有一处需要注意',
        detail: e.detail,
        stepId: e.stepId,
        level: 'warn',
      }

    case 'check_fail':
      // ★★★ 校验拦下 —— 这是**保护用户**的时刻，文案要说清楚
      return {
        phase: 'checking',
        message: '结果没通过检查，已拦下（不会给你一份不合格的结果）',
        detail: e.detail,
        stepId: e.stepId,
        level: 'error',
      }

    case 'scenario_end':
      return {
        phase: 'done',
        message: '全部完成',
        detail: e.detail,
        level: 'ok',
      }

    default:
      return {
        phase: 'running',
        message: e.message ?? '处理中…',
        detail: e.detail,
        stepId: e.stepId,
        level: 'info',
      }
  }
}

// ─────────────────────────────────────────────────────────────
// 执行
// ─────────────────────────────────────────────────────────────

/**
 * ★★ 执行一个场景
 *
 * ★★★ 这是**唯一**的场景执行入口。
 *   前端（main.ts）只能调它，不允许自己拼装 Runner 或绕过校验。
 *
 * ★ 为什么把执行逻辑放在这里而不是 main.ts：
 *   - main.ts 已经 676 行，再加执行逻辑会失控
 *   - ★ 更重要的是：**可测**——
 *     这里的行为可以被测试脚本直接调用，
 *     而 main.ts 依赖 DOM，测不了。
 */
export async function runScenario(req: RunScenarioRequest): Promise<RunResult> {
  const report = (p: ScenarioProgress) => {
    try {
      req.onProgress?.(p)
    } catch {
      /* UI 回调异常不能影响主流程 */
    }
  }

  report({ phase: 'loading', message: '正在准备…', level: 'info' })

  // ★ 加载场景包 —— 加载失败会在这里抛错（场景包有问题，不该进入流程）
  const scenario = await loadScenario(req.scenarioId, {
    source: req.source,
    scenariosRoot: '',
  })

  report({
    phase: 'loading',
    message: `已载入「${scenario.manifest.name}」`,
    level: 'ok',
  })

  // ★ 宿主能力 —— 全部指向 Rust（安全边界与代理绕过都在那一侧）
  const io: FileIO = createTauriFileIO(req.invoke)
  const transport = createTauriTransport(req.invoke)

  // ★★ LLM 客户端 —— 走 transport，**不用 WebView 的 fetch**
  //   （WebView fetch 会走系统代理 → 简历原文可能被转发给代理服务器）
  const llm = new LLMClient({
    baseUrl: req.endpoint.baseUrl,
    apiKey: req.endpoint.apiKey,
    modelTier: req.modelTier ?? 'medium',
    transport,
  })

  const runner = new Runner({
    llm,
    tools: BUILTIN_TOOLS,
    io,
    input: req.input,
    output: req.output ?? {},
    grantedPaths: req.grantedPaths,
    confirm: req.confirm,
    maxRetries: 2,
    // ★★ 档位必须透传给 Runner（第二十六轮新增）
    //   Runner 要用它做两件事：
    //     ① 选运行预算预设（不同档位的 token 消耗量级差 5 倍）
    //     ② 判断「场景要求的最低档位是否被满足」
    //   → 之前只有 LLMClient 拿到了档位，
    //     于是 Runner 这两项都做不了 —— 预算只能按 2B 标定、
    //     minModelTier 声明了也没人检查。
    modelTier: req.modelTier ?? 'medium',
    // ★★★ 档位天花板透传（第二十七轮新增）
    //   缺省不传 = 不限制（引擎自己不知道设备能承受什么）。
    tierCeiling: req.tierCeiling,
    // ★★★ 产出物回传（第三十轮新增）★★★
    //   ★ 桥接层只做**透传**，不做判断 ——
    //     「要哪些产出」是调用方（前端）的决定，
    //     桥接层若自己猜，就会变成「引擎替界面做决定」。
    exposeOutputs: req.exposeOutputs,
  })

  // ★ 把 RunnerEvent 翻译成用户能懂的事件
  const res = await runner.run(scenario, (e) => {
    report(translateEvent(e))
  })

  // ★★★ 上报用量（第二十七轮新增）
  //
  // ★★★ 为什么在这里上报、而不是让调用方（main.ts）报：
  //   ① 这是**唯一**知道「一次运行完整发生了什么」的地方 ——
  //      调用方可能只调了场景包的一部分；
  //   ② 隐私红线在 `buildUsageReport` 里强制执行，
  //      调用方绕不过；
  //   ③ 上报失败绝不影响主流程（`reportUsage` 吞异常）。
  //
  // ★ 注意：**成功与失败都要报** ——
  //   只报成功会低估消耗，而失败的消耗通常更高。
  await reportUsage(req.invoke, buildUsageReport(res, req.modelTier ?? 'medium'))

  if (!res.ok) {
    // ★★★ 降级交付必须对用户可见（第二十六轮新增）
    //
    // ★★★ 为什么不能只报「没能完成」：
    //   降级交付的场景是「前面的步骤成功了，后面的被预算拦下」。
    //   用户手上其实**有可用的结果** ——
    //   但如果只显示「没能完成」，用户会以为白等了。
    //   → 必须明确告诉用户「拿到了什么、缺了什么」。
    //
    // ★★ 这符合第十九轮「校验必须对用户可见，否则等于没有」：
    //   降级交付是一种「部分成功」，
    //   而部分成功如果不可见，就等于失败。
    if (res.degraded?.ok) {
      report({
        phase: 'failed',
        message: '没有完整做完，但前面的结果已经可以用',
        detail: res.degraded.message,
        level: 'warn',
      })
    } else {
      report({
        phase: 'failed',
        message: '没能完成',
        detail: res.error?.message,
        level: 'error',
      })
    }
  }

  return res
}
