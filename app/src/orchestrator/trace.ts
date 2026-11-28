/**
 * 运行轨迹（trace）—— 事件溯源的轻量实现，供断点诊断与回放对比。
 *
 * ★ 为什么要它：
 *   项目已有的 `usage_log.rs` 只记聚合指标（一次运行一行），
 *   它能回答「这次花了多少 token」，但回答不了「第几步失败了、重试了几次、
 *   哪道校验拦了」。而本地小模型比大模型更容易崩 —— 恰恰更需要逐步轨迹。
 *
 * ★ 隐私纪律（与用量上报、产出物同一条红线）：
 *   这里只记录**事件类型 + 步骤 id + 耗时 + 错误码**这类指标。
 *   ★ 绝不记录 finalValue / step.value / 产出物内容 / 用户输入 / 文件路径。
 *   步骤 id 来自场景 manifest（产品常量，无用户信息），可用于分组。
 *
 * ★ 零侵入：本模块不 import Runner、不碰宿主、不写磁盘。
 *   它只消费已经发出的 RunnerEvent；由调用方决定 trace 存哪里。
 *   这样对现有执行链路零风险 —— 29 组测试一行都不用改。
 */
import type { RunnerEvent } from './runner.ts'
import type { RunResult } from './types.ts'

/** 单个轨迹事件（只含指标，不含任何用户数据） */
export interface TraceEvent {
  /** 相对运行起点的毫秒数 */
  t: number
  type: RunnerEvent['type']
  stepId?: string
  /** 错误码（如 VALIDATION_FAILED），不是错误文案 —— 文案可能含用户数据 */
  code?: string
}

/** 一次运行的完整轨迹（可按 JSONL 逐行落盘） */
export interface RunTrace {
  v: 1
  runId: string
  scenarioId: string
  startedAt: number
  /** 只看事件序列，用于回放对比 */
  events: TraceEvent[]
  /** 聚合指标（不含量值内容） */
  summary: {
    ok: boolean
    steps: number
    failedSteps: number
    retries: number
    checksPassed: number
    checksWarned: number
    checksFailed: number
    totalLatencyMs: number
    errorCode?: string
  }
}

/**
 * 从错误文案里提取错误码白名单内的码。
 * ★ 只接受形如 [A-Z][A-Z0-9_]+ 的码 —— 绝不允许把自由文本写进 trace。
 */
function safeCode(raw: string | undefined): string | undefined {
  if (!raw) return undefined
  const m = raw.match(/\b([A-Z][A-Z0-9_]{2,})\b/)
  return m ? m[1] : undefined
}

/** 生成 run-id：时间戳 + 随机后缀，不含任何用户信息 */
export function newRunId(now = Date.now(), rand = Math.random): string {
  return `run-${now.toString(36)}-${Math.floor(rand() * 1e6).toString(36)}`
}

/**
 * 收集一次运行的轨迹。用法：
 *
 *   const collector = new TraceCollector(scenarioId)
 *   const result = await runner.run(ctx, scenario, inputs, (e) => {
 *     collector.push(e)          // 先收集
 *     renderProgress(e)          // 再渲染（原有逻辑不变）
 *   })
 *   const trace = collector.finish(result)
 *   // 由调用方决定：存内存 / 写调试文件（用户显式开启时）
 */
export class TraceCollector {
  private readonly runId: string
  private readonly startedAt: number
  private readonly scenarioId: string
  private readonly events: TraceEvent[] = []
  private retries = 0
  private checksPassed = 0
  private checksWarned = 0
  private checksFailed = 0

  // ★ 不用 TS 参数属性（constructor(private x: ...)）——
  //   本项目的 --experimental-strip-types 不支持，会 ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX。
  constructor(
    scenarioId: string,
    opts: { runId?: string; now?: number } = {},
  ) {
    this.scenarioId = scenarioId
    this.startedAt = opts.now ?? Date.now()
    this.runId = opts.runId ?? newRunId(this.startedAt)
  }

  push(e: RunnerEvent): void {
    const t = Date.now() - this.startedAt
    switch (e.type) {
      case 'step_retry': this.retries++; break
      case 'check_pass': this.checksPassed++; break
      case 'check_warn': this.checksWarned++; break
      case 'check_fail': this.checksFailed++; break
      default: break
    }
    this.events.push({
      t,
      type: e.type,
      stepId: e.stepId,
      code: safeCode(e.detail ?? e.message),
    })
  }

  /** 用 RunResult 补全聚合指标。绝不读取 result.finalValue / step.value。 */
  finish(result: RunResult): RunTrace {
    return {
      v: 1,
      runId: this.runId,
      scenarioId: this.scenarioId,
      startedAt: this.startedAt,
      events: this.events,
      summary: {
        ok: result.ok,
        steps: result.steps.length,
        failedSteps: result.steps.filter((s) => !s.ok).length,
        retries: this.retries,
        checksPassed: this.checksPassed,
        checksWarned: this.checksWarned,
        checksFailed: this.checksFailed,
        totalLatencyMs: result.totalLatencyMs,
        errorCode: safeCode(result.error?.code),
      },
    }
  }
}

/** 序列化成一行 JSONL */
export function traceToJSONL(trace: RunTrace): string {
  return JSON.stringify(trace)
}

/** 从一行 JSONL 还原（形状不对返回 null，不让展示层抛错） */
export function traceFromJSONL(line: string): RunTrace | null {
  try {
    const o = JSON.parse(line) as RunTrace
    if (o?.v !== 1 || !Array.isArray(o.events) || !o.summary) return null
    return o
  } catch {
    return null
  }
}

export interface TraceDiff {
  /** 事件类型序列是否一致（回放一致性的核心判据） */
  sameEventSequence: boolean
  /** 步骤成功/失败模式是否一致 */
  sameOutcome: boolean
  retriesDelta: number
  checksFailedDelta: number
  latencyDeltaMs: number
}

/**
 * 对比两次运行的轨迹 —— 回答「换了模型 / 改了 prompt 后，行为还一样吗」。
 * ★ 只比事件类型与聚合指标，不比耗时（机器负载会漂移）与内容。
 */
export function compareTraces(a: RunTrace, b: RunTrace): TraceDiff {
  const seqA = a.events.map((e) => `${e.type}:${e.stepId ?? ''}`).join('|')
  const seqB = b.events.map((e) => `${e.type}:${e.stepId ?? ''}`).join('|')
  const outcomeA = a.events
    .filter((e) => e.type === 'step_ok' || e.type === 'step_fail')
    .map((e) => `${e.type}:${e.stepId ?? ''}`).join('|')
  const outcomeB = b.events
    .filter((e) => e.type === 'step_ok' || e.type === 'step_fail')
    .map((e) => `${e.type}:${e.stepId ?? ''}`).join('|')
  return {
    sameEventSequence: seqA === seqB,
    sameOutcome: outcomeA === outcomeB,
    retriesDelta: b.summary.retries - a.summary.retries,
    checksFailedDelta: b.summary.checksFailed - a.summary.checksFailed,
    latencyDeltaMs: b.summary.totalLatencyMs - a.summary.totalLatencyMs,
  }
}
