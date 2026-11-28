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
import { mergeTools } from './tool-registry.ts'
import {
  createTauriFileIO,
  createTauriScenarioSource,
  createTauriTransport,
  createDefaultChannelFactory,
  type FileIO,
  type ScenarioSource,
} from './host.ts'
import type { RunResult, BackendKind } from './types'
import { reportUsage, buildUsageReport } from './usage-reporter.ts'
import { describeFailureAction } from './diagnostic-view.ts'
import { TraceCollector, type RunTrace } from './trace.ts'
import type { LoadedScenario, LoadedStep } from './manifest-loader.ts'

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
  phase: 'loading' | 'running' | 'checking' | 'streaming' | 'done' | 'failed'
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
  /**
   * ★★★★★ 只处理**第 N 个单元**（第五十轮新增）★★★★★
   *
   * ★★★ 这是让「再改一下第二段」**真的能执行**的关键：
   *   会话层已经能定位到「第 2 段」，但**定位 ≠ 执行**。
   *   → 引擎只重跑那一项，其余沿用上次结果 → 省 token、省时间。
   */
  onlyUnit?: {
    ordinal: number
    stepId: string
    previous?: unknown
  }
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
  /**
   * ★★★★ 设备**物理内存总量**（GB）（第四十轮新增）
   *
   * 用于场景 manifest 的 `minRamGB` 门槛检查 ——
   * ★ 之前 `minRamGB` 在三个场景的 manifest 里都写了却零消费，
   *   4GB 机器不会被拦，一路跑到引擎被系统杀掉。
   */
  totalMemoryGB?: number
  /**
   * ★★★★★ 设备**实际使用的计算后端**（第五十轮新增）
   *
   * ★ 用途：与场景 manifest 的 `backends:` 声明比对 ——
   *   场景可以声明「这个场景至少要显卡」，不匹配时给出明确提醒。
   *
   * ★ 缺省 = 不知道 → 不做这项检查。
   */
  currentBackend?: BackendKind
  /** 进度回调 */
  onProgress?: (p: ScenarioProgress) => void
  /**
   * ★★ 运行轨迹回调（trace 接线，第三十四轮）
   *
   * ★ 为什么由桥接层产出、交给调用方持有：
   *   - 桥接层是**唯一**知道「一次运行完整发生了什么」的地方（与用量上报同理）
   *   - 轨迹只含指标、不含用户内容（见 trace.ts 隐私纪律）
   *   - 是否展示 / 是否落盘由调用方决定 —— 这里只负责产出，不碰 DOM 与磁盘
   */
  onTrace?: (trace: RunTrace) => void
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

  // ── contract-review（第三十五轮补齐）──
  // ★ 此前合同场景的步骤名是英文 id —— 审合同时满屏 read_contract / judge_risk，
  //   与「界面上每个词都应该是用户能懂的」原则冲突。
  read_contract: '读取合同',
  scan_rules: '按规则逐条扫描',
  collect_flagged: '汇总可疑条款',
  judge_risk: '判断风险等级',
  // ★ 合同有两条分支：规则命中少 → 轻量审查；命中多 → 深度逐条分析。
  //   文案要说清差异，用户才知道为什么这次跑得慢/快。
  light_review: '快速审查',
  deep_review: '逐条深度审查',
  analyze_clauses: '逐条分析条款',
  export_light: '保存审查结果',
  export_deep: '保存深度审查结果',
}

/**
 * ★★★★★ 步骤中文名的查找（第四十七轮：场景包优先）★★★★★
 *
 * ★★★ 查找顺序（**三级兜底**）：
 *   ① 场景包声明的 `label` —— 场景作者自己写的，**最准确**
 *   ② 引擎的 `STEP_LABELS` —— 老场景的兜底（保持零行为变化）
 *   ③ 步骤 id 本身 —— 最后兜底（界面显示英文 id，但至少不是空）
 *
 * ★★★ 为什么要做 ①：
 *   「加场景不用改引擎源码」这个承诺**只兑现了一半** ——
 *   translate 场景已经把**工具**下沉到场景包了，
 *   但**文案**还在引擎的 `STEP_LABELS` 里 →
 *   而那张表**漏了 12 个步骤** → 界面上直接显示英文 id
 *   （`read_doc` / `split_chunks` / `translate_segments`…）。
 *
 * @param stepId      步骤 id
 * @param declaredMap 场景包声明的「步骤 id → 中文名」映射
 */
function stepLabel(stepId: string | undefined, declaredMap?: Map<string, string>): string {
  if (!stepId) return '处理'
  // ① 场景包声明
  const declared = declaredMap?.get(stepId)
  if (declared) return declared
  // ② 引擎兜底表（老场景）
  return STEP_LABELS[stepId] ?? stepId
}

/**
 * ★ 从场景包收集「步骤 id → 中文名」
 *
 * ★ 递归进 `foreach.body` —— 循环体里的步骤也要有中文名
 * （`polish_one` / `translate_one` 就是这种）。
 */
function collectStepLabels(scenario: LoadedScenario): Map<string, string> {
  const map = new Map<string, string>()
  const visit = (steps: LoadedStep[] | undefined): void => {
    for (const st of steps ?? []) {
      const label = (st as { label?: string }).label
      if (typeof label === 'string' && label.trim()) map.set(st.id, label.trim())
      // 递归进 foreach 的 body
      const body = (st as { body?: LoadedStep[] }).body
      if (Array.isArray(body)) visit(body)
    }
  }
  visit(scenario.steps as LoadedStep[])
  return map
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
export function translateEvent(
  e: RunnerEvent,
  /** ★ 场景包声明的步骤中文名（第四十七轮）—— 缺省则只用引擎兜底表 */
  stepLabels?: Map<string, string>,
): ScenarioProgress {
  switch (e.type) {
    case 'step_start':
      return {
        phase: 'running',
        message: `正在${stepLabel(e.stepId, stepLabels)}…`,
        detail: e.detail,
        stepId: e.stepId,
        level: 'info',
      }

    case 'step_ok':
      return {
        phase: 'running',
        message: `${stepLabel(e.stepId, stepLabels)}完成`,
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
        message: `${stepLabel(e.stepId, stepLabels)}的结果没通过检查，正在重新生成`,
        detail: e.detail,
        stepId: e.stepId,
        level: 'warn',
      }

    case 'step_fail':
      return {
        phase: 'failed',
        message: `${stepLabel(e.stepId, stepLabels)}没能完成`,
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
      // ★★★★★ 第四十一轮：按**错误码**翻译，不再一句文案打天下 ★★★★★
      //
      //   ★★★ 原先只有一句「结果没通过检查，已拦下（不会给你一份不合格的结果）」，
      //   而 `check_fail` 下有**六种完全不同的失败语义**
      //   （预算超了 / 天花板破了 / 输入没过 / 内容不合格 / 一致性没过 / 预算配置无效）。
      //
      //   ★★ 实测后果：4GB 机器跑合同审查 → 用户看到
      //     「不会给你一份不合格的结果」→ 去检查**内容质量**，
      //     而真正该做的是**关掉占内存的程序**。**建议完全指错方向。**
      //
      //   → 改为按 `e.code` 查表（`describeFailureAction`）。
      //     错误码是封闭集合 → 不会随文案改动而失效；
      //     而靠匹配文案失效时**不会让任何测试变红**。
      const failAction = describeFailureAction(e.code, '这次检查没通过，已拦下')
      return {
        phase: 'checking',
        message: failAction.title,
        detail: `${failAction.action}${e.detail ? `\n${e.detail}` : ''}`,
        stepId: e.stepId,
        level: 'error',
      }

    case 'scenario_end':
      // ★★★★★ 第四十一轮：区分**成功 / 失败 / 降级**三种终态 ★★★★★
      //
      //   ★★★ 原先一律翻译成绿色「全部完成」——
      //   而 runner 的 `scenario_end` 有三种截然不同的来源：
      //     成功（'OK'）      → 绿色「全部完成」   ✔
      //     失败（错误码）    → 红色「没能完成」   ✘  ← 原先也是绿色！
      //     降级（'DEGRADED'）→ 黄色「部分完成」   ⚠  ← 原先也是绿色！
      //
      //   ★★ 实测后果：撞预算降级交付后，进度列表最后一条是**绿色**的「全部完成」，
      //     紧跟着上面一条红色的「结果没通过检查，已拦下」——
      //     用户看到「红色失败 + 绿色完成」**自相矛盾**。
      //   ★ 用 `outcome` 判终态（而不是 `code`）——
      //     「成功 / 降级」不是错误码，不该混进错误码白名单。
      if (e.outcome === 'degraded') {
        return {
          phase: 'failed',
          message: '部分完成：前面的结果已经可以用',
          detail: e.detail,
          level: 'warn',
        }
      }
      if (e.outcome === 'failed' || (e.code && !e.outcome)) {
        const endAction = describeFailureAction(e.code, '没能完成')
        return {
          phase: 'failed',
          message: endAction.title,
          detail: `${endAction.action}${e.detail ? `\n${e.detail}` : ''}`,
          level: 'error',
        }
      }
      return {
        phase: 'done',
        message: '全部完成',
        detail: e.detail,
        level: 'ok',
      }

    // ★★★★ 第四十轮新增：流式增量
    //
    // ★ 这个事件**不进进度列表** —— 进度列表是「做到哪一步了」，
    //   而 delta 是「正在写字」，两者语义不同。
    //   → 用独立的 `phase: 'streaming'` 让 UI 把它渲染到
    //     「实时预览区」而不是进度列表。
    case 'llm_delta':
      return {
        phase: 'streaming',
        message: '正在生成…',
        detail: e.detail,
        stepId: e.stepId,
        level: 'info',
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

  // ★★★★ 第四十轮：场景加载失败也要走**统一的结果通路** ★★★★
  //
  // ★★★ 为什么这是个真实缺陷（不只是「顺手补一下」）：
  //   原来加载失败直接 `throw`，后果有两处：
  //     ① **用量统计丢失** —— `reportUsage` 在函数末尾，
  //        throw 之后永远走不到 → 这次失败的运行不进统计。
  //        而「场景加载失败」恰恰是最需要统计的失败之一
  //        （它通常意味着应用安装不完整，是**产品侧**的问题）。
  //     ② **错误码丢失** —— `main.ts` 的 catch 拿到的只是异常文本，
  //        `SCENARIO_NOT_FOUND` 这个码根本没进过系统。
  //
  // ★★ 修法：把加载失败转成**标准 RunResult**（ok=false + 错误码），
  //   让它与「跑起来了但失败」走完全相同的后半段流程。
  //   → 一处修好两处（统计与错误码）。
  let scenario: LoadedScenario
  try {
    scenario = await loadScenario(req.scenarioId, {
      source: req.source,
      scenariosRoot: '',
    })
  } catch (e) {
    const err = e as Error & { errorCode?: string }
    const code = err.errorCode ?? 'SCENARIO_NOT_FOUND'
    const message = err.message ?? '场景加载失败'
    report({
      phase: 'failed',
      message: '没能准备这个场景',
      detail: message,
      level: 'error',
    })
    const failed: RunResult = {
      scenarioId: req.scenarioId,
      ok: false,
      steps: [],
      error: { code, message },
      totalLatencyMs: 0,
      usage: undefined,
    }
    // ★ 加载失败也要上报用量 ——
    //   否则「应用安装不完整」这类问题在统计里完全看不见。
    await reportUsage(req.invoke, buildUsageReport(failed, req.modelTier ?? 'medium'))
    return failed
  }

  report({
    phase: 'loading',
    message: `已载入「${scenario.manifest.name}」`,
    level: 'ok',
  })

  // ★ 宿主能力 —— 全部指向 Rust（安全边界与代理绕过都在那一侧）
  const io: FileIO = createTauriFileIO(req.invoke)
  // ★★★★ 第四十轮：注入 Channel 工厂 → 才有流式能力
  //   拿不到工厂（非 Tauri 环境）→ transport 不实现 postStream
  //   → 上层自动走非流式，功能不受影响。
  const channelFactory = await createDefaultChannelFactory()
  const transport = createTauriTransport(req.invoke, channelFactory ?? undefined)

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
    // ★★★★★ 第四十二轮：平台工具 + 场景自带工具（两级合并）★★★★★
    //
    //   ★★★ 为什么场景工具要在这里合并（而不是在 loader 里）：
    //     场景工具是**按场景**的，而平台工具是**全局**的 →
    //     最自然的形态是「全局一张平台表，每次跑场景叠加该场景的工具」。
    //
    //   ★★ 合并规则（由 tool-registry 强制）：
    //     ① 场景工具**不能**覆盖平台工具
    //        → 否则场景可以起名叫 `read_file` 的工具，
    //          而离线校验按**名字**判定网络能力 → 冒充安全工具。
    //     ② 场景工具的网络能力用它**自己声明**的
    //        → 未声明 = network = 最危险 = 被离线校验拦住。
    tools: mergeTools(BUILTIN_TOOLS, scenario.tools ?? {}, (name) =>
      scenario.toolScopes?.[name] ?? 'network',
    ),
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
    // ★★★★ 第四十轮：透传物理内存总量（供 minRamGB 门槛检查）
    totalMemoryGB: req.totalMemoryGB,
    // ★★★★★ 第五十轮：透传设备实际使用的计算后端（供 backends 约束检查）
    //   缺省不传 = 不知道 = 不做这项检查（与 totalMemoryGB 同一套语义）。
    currentBackend: req.currentBackend,
    // ★★★ 产出物回传（第三十轮新增）★★★
    //   ★ 桥接层只做**透传**，不做判断 ——
    //     「要哪些产出」是调用方（前端）的决定，
    //     桥接层若自己猜，就会变成「引擎替界面做决定」。
    //   ★★ 但**会话投影需要的产出**必须一并回传（第五十轮新增）：
    //     投影声明里的 `from` 可能指向**中间产出**
    //     （如代码解释的 `chunk_explanations` —— 每一块的解释），
    //     而中间产出默认不在 `exposeOutputs` 里。
    //   → 不回传的话，投影拿到空数组 →
    //     用户说「第三块解释得不对」时系统**定位不到**。
    //   ★ 为什么由桥接层加而不是由前端加：
    //     前端不知道「哪些产出是可指代的」—— 那是**场景声明**的事。
    //     → 桥接层读 manifest 的 session.from，加进回传名单。
    // ★★★★★ 只处理第 N 个单元（会话层的「再改一下第二段」）★★★★★
    onlyUnit: req.onlyUnit,
    exposeOutputs: (() => {
      const names = new Set(req.exposeOutputs ?? [])
      const sessionFrom = scenario.manifest.session?.from
      if (sessionFrom) names.add(sessionFrom)
      return [...names]
    })(),
  })

  // ★★ 轨迹收集器（第三十四轮接线）—— 与翻译层并行，互不干扰
  //   ★ 收集的是**原始 RunnerEvent**（含 stepId / 校验类型），
  //     不是翻译后的 ScenarioProgress —— 后者是给小白看的，会丢结构化信息。
  const collector = new TraceCollector(req.scenarioId)

  // ★ 把 RunnerEvent 翻译成用户能懂的事件
  //
  // ★★★★★ 第四十一轮：桥接层也兜一层异常 ★★★★★
  //
  //   ★★★ 为什么 Runner 已经有兜底，这里还要再兜一层：
  //     `Runner.run()` 现在自己会兜住内部异常（第四十一轮新增），
  //     但桥接层**不能只依赖**下游的自我保护 ——
  //     万一 `runner.run()` 之外还有别的抛错点（比如 collectOutputs、
  //     translateEvent 里的未知分支），
  //     那些错误一旦逃出去，**usage 上报 / trace / 终止事件就又全丢了**。
  //
  //   ★★★ 这正是铁律「异常路径也会丢数据」：
  //     凡是「函数末尾统一上报/落盘」的设计，
  //     前面的每条路径都要检查 —— 绕过它 = 静默丢数据。
  //
  //   → 这里把异常转成标准 RunResult，让它**继续走下半段流程**
  //     （onTrace → reportUsage）—— 与「跑起来了但失败」完全相同的路径。
  // ★ 场景包声明的步骤中文名（第四十七轮）——
  //   场景作者自己写的名字最准确；没有声明的仍走引擎兜底表。
  const stepLabels = collectStepLabels(scenario)

  let res: RunResult
  try {
    res = await runner.run(scenario, (e) => {
      collector.push(e)
      report(translateEvent(e, stepLabels))
    })
  } catch (e) {
    // ★ 这一层理论上不该被触发（Runner 内部已兜底）——
    //   但「理论上不该」正是最需要设防的地方。
    const err = e as Error & { errorCode?: string }
    const code = err.errorCode ?? 'STEP_EXCEPTION'
    const message = err.message ?? String(e)
    report({
      phase: 'failed',
      message: '没能完成',
      detail: `[${code}] ${message}`,
      level: 'error',
    })
    res = {
      scenarioId: req.scenarioId,
      ok: false,
      steps: [],
      error: { code, message },
      totalLatencyMs: 0,
      usage: undefined,
    }
  }

  // ★★ 产出轨迹并交给调用方（第三十四轮）
  //   ★ 与用量上报同一纪律：成功与失败都要给 —— 失败的轨迹往往更有诊断价值。
  //   ★ 回调异常吞掉，绝不因为「诊断展示失败」而让一次成功运行变红。
  if (req.onTrace) {
    try {
      req.onTrace(collector.finish(res))
    } catch {
      /* 轨迹消费失败不能影响主流程 */
    }
  }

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
