/**
 * 运行诊断面板渲染（纯函数，不碰 DOM，可独立测试）。
 *
 * ★ 为什么单独成模块（而不是写进 main.ts）：
 *   1. main.ts 依赖 DOM，渲染逻辑写进去就测不了；
 *   2. 本项目反复踩「诊断信息存在但没送到用户眼前」的坑 —— 渲染逻辑必须可测；
 *   3. 展示层纪律：形状不对一律降级为空串 / 0，绝不让整个面板消失。
 *
 * ★ 隐私：只渲染 RunTrace 里的指标（步骤 id、事件类型、耗时、错误码），
 *   不含任何用户输入 / 产出物 / 文件路径。
 */
import { escapeHtml } from './html.ts'
import type { RunTrace } from './trace.ts'

/** 事件类型 → 小白能懂的中文名（与桥接层的翻译表独立，这里是"回看"视角） */
const EVENT_LABELS: Record<string, string> = {
  step_start: '开始',
  step_ok: '完成',
  step_fail: '失败',
  step_retry: '重试',
  check_pass: '检查通过',
  check_warn: '检查提醒',
  check_fail: '检查拦下',
  scenario_end: '结束',
}

/**
 * ★★ 错误码 → 小白能懂的中文（第三十五轮）
 *
 * ★ 为什么要有这张表：
 *   诊断面板的全部意义就是回答「为什么失败、下一步做什么」。
 *   把 VALIDATION_FAILED 原样甩给电脑小白 = 给了证据但没给解释。
 *   → 显示成「内容没通过检查（VALIDATION_FAILED）」：
 *     既给中文结论，又保留原码供排障/搜索。
 *
 * ★ 映射表与 error-codes.json 的码集合独立维护（那份是隐私白名单，
 *   这份是展示文案）—— 未知码降级为「运行出错」，不抛错、不显示裸英文。
 */
const ERROR_LABELS: Record<string, string> = {
  VALIDATION_FAILED: '结果没通过内容检查',
  BUDGET_TOKEN_EXCEEDED: '内容太长，为避免卡住提前停止了',
  BUDGET_STEPS_EXCEEDED: '步骤太多，为避免卡住提前停止了',
  BUDGET_TOOL_CALLS_EXCEEDED: '工具调用次数超限，提前停止了',
  BUDGET_TOOL_CAP_EXCEEDED: '单个工具调用超限，提前停止了',
  BUDGET_REPEAT_CALL: '检测到重复调用，提前停止了',
  BUDGET_CONFIG_INVALID: '运行预算配置有问题',
  CONFIG_FAILED: '配置出错了',
  PREFLIGHT_FAILED: '输入文件没通过检查',
  CAPABILITY_INSUFFICIENT: '这台电脑的能力暂时不够',
  TIER_CEILING_EXCEEDED: '内存不够，为避免卡死已停止',
  STEP_EXCEPTION: '某一步执行出错',
  SCENARIO_NOT_FOUND: '找不到这个场景',
  TOOL_NOT_FOUND: '找不到需要的工具',
  TOOL_FAILED: '工具执行失败',
  FOREACH_ITEMS_INVALID: '要逐条处理的内容格式不对',
  FOREACH_ITEM_FAILED: '其中一条没处理成功',
  FOREACH_ITEM_GUARD_FAILED: '其中一条没通过检查',
  FOREACH_BODY_INVALID: '循环体的写法有问题',
  RUNNER_LOOP: '流程出现了循环，已停止',
  STEP_FAILED: '某一步没能完成',
  AUDIT_FAILED: '结果没通过一致性检查',
  LLM_ERROR: '模型调用出错',
  CANCELLED: '已取消',
  // ★ 2026-12-10：没有确认通道时明确拒绝（不静默放行写文件）
  PERMISSION_CONFIRM_UNAVAILABLE: '这一步需要你确认，但没有确认通道，已停下',
  TIMEOUT: '等太久，超时了',
  OTHER: '运行出错',
}

/** 错误码 → 展示文案；未知码给通用中文，不暴露裸英文黑话 */
export function describeErrorCode(code: string): string {
  return ERROR_LABELS[code] ?? '运行出错'
}

/**
 * ★★ 首屏失败的中文可操作提示（第三十五轮）
 *
 * ★ 为什么要有它：
 *   `detect_hardware` / `autoconfigure` 的 Err 可能是英文异常文本，
 *   直接 String(e) 甩给电脑小白 = 第一次用就看到黑话，无从下手。
 *   → 主句给「下一步做什么」，原始错误截断后附上供排障（不丢信息）。
 *
 * @param scenario 场景描述，如 '检测电脑配置' / '自动配置'
 * @param nextStep 可操作的下一步，如 '请确认本应用有正常权限后再试一次'
 */
export function friendlyFailureText(scenario: string, nextStep: string, err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err ?? '')
  // 截断过长的英文异常，避免刷屏；保留足够排障的信息
  const short = raw.length > 160 ? `${raw.slice(0, 160)}…` : raw
  const detail = short ? `（技术细节：${short}）` : ''
  return `${scenario}没能完成。${nextStep}${detail}`
}

// ══════════════════════════════════════════════════════════════
// ★★★★★ 第四十一轮：失败处置建议 —— 错误码 → 用户该做什么
// ══════════════════════════════════════════════════════════════

/**
 * ★★★★★ 错误码 → **处置建议**（用户该做什么）★★★★★
 *
 * ## ★★★ 为什么要有这张表
 *
 * 第四十轮把 6 个错误码接到了真实产出路径上，
 * 但第四十一轮实测发现：**接上了 ≠ 用户看懂了**。
 *
 * 翻译层（`scenario-bridge.ts::translateEvent`）此前对 `check_fail`
 * 只有**一句**文案 —— 而 `check_fail` 下有**六种完全不同的失败语义**：
 *
 * | 实际失败 | 用户该做什么 | 翻译层给的（错） |
 * |---|---|---|
 * | 内存不够（4GB 机器跑 6GB 场景） | **关掉占内存的程序** | 「不会给你一份不合格的结果」 |
 * | 预算超了 | **缩短输入** | 同上 |
 * | 输入文件有问题 | **换个文件** | 同上 |
 * | 内容不合格 | **换模型 / 改内容** | 同上（这条碰巧对） |
 * | 一致性检查没过 | **核对内容** | 同上 |
 * | 预算配置无效 | **改场景配置** | 同上 |
 *
 * ★★ 后果：**建议完全指错方向**。
 * 4GB 机器的用户看到「不会给你一份不合格的结果」，
 * 会去检查**内容质量** —— 而真正要做的是**关掉占内存的程序**。
 *
 * ## ★★★ 为什么不能靠「匹配错误文案」
 *
 * 文案会随版本变化而失效，**而且失效不会让任何测试变红** ——
 * 表现只是「建议指错了方向」，没有任何报错。
 * → 必须用**错误码**查表（码是封闭集合，不会漂移）。
 *
 * ## ★★ 为什么建议要按「形态」分组，而不是每个码一条
 *
 * 同一个形态的码，给用户的建议是**同一句话** ——
 * 分开写就会出现「同一个错误两个地方不同文案」的老问题。
 * → 按形态分组，码只是索引。
 */
const FAILURE_ACTIONS: Record<string, { title: string; action: string }> = {
  // ── 能力类：设备跑不动 ──────────────────────────────
  CAPABILITY_INSUFFICIENT: {
    title: '这台电脑暂时跑不动这个场景',
    action: '请关掉一些占内存的程序再试，或换一个更轻量的场景。',
  },
  TIER_CEILING_EXCEEDED: {
    title: '选的模型超出这台电脑的能力',
    action: '请关掉占内存的程序，或在「换一个模型」里选一个更小的。',
  },

  // ── 预算类：输入太长 / 步骤太多 ────────────────────
  BUDGET_TOKEN_EXCEEDED: {
    title: '内容太长，为避免卡住提前停止了',
    action: '请把输入内容缩短一些，或换一个更轻量的场景。',
  },
  BUDGET_STEPS_EXCEEDED: {
    title: '步骤太多，为避免卡住提前停止了',
    action: '这个场景的流程太长，建议换一个更简单的场景。',
  },
  BUDGET_TOOL_CALLS_EXCEEDED: {
    title: '工具调用次数超限，提前停止了',
    action: '请缩短输入内容，减少需要处理的条数。',
  },
  BUDGET_TOOL_CAP_EXCEEDED: {
    title: '单次处理的内容太多，提前停止了',
    action: '请把文件拆小一点，一次处理一部分。',
  },
  BUDGET_REPEAT_CALL: {
    title: '检测到重复调用，提前停止了',
    action: '这通常是输入内容导致的，请检查文件里是否有大段重复内容。',
  },

  // ── 配置类：场景/引擎配置有问题 ────────────────────
  CONFIG_FAILED: {
    title: '配置出错了',
    action: '请确认本地模型服务已启动、模型档位与场景匹配。',
  },
  BUDGET_CONFIG_INVALID: {
    title: '运行预算配置有问题',
    action: '这是场景配置的问题，请检查场景里的预算设置。',
  },
  FOREACH_BODY_INVALID: {
    title: '场景的循环体写法有问题',
    action: '这是场景配置的问题：循环体里不能放分支或嵌套循环。',
  },

  // ── 输入类：文件本身有问题 ────────────────────────
  PREFLIGHT_FAILED: {
    title: '这个文件没法处理',
    action: '请换一个非空的、内容完整的文件再试。',
  },
  SCENARIO_NOT_FOUND: {
    title: '没找到这个场景',
    action: '如果你是用户，请重新安装应用；如果是开发者，请确认场景包是否完整。',
  },

  // ── 内容类：跑完了但结果不合格 ────────────────────
  VALIDATION_FAILED: {
    title: '结果没通过内容检查',
    action: '可以换一个更大的模型档位再试，或换一份内容更规整的文件。',
  },
  AUDIT_FAILED: {
    title: '结果前后对不上',
    action: '可以换一个更大的模型档位再试。',
  },
  FOREACH_ITEM_GUARD_FAILED: {
    title: '其中一条没通过检查',
    action: '可以换一个更大的模型档位再试。',
  },
  FOREACH_ITEM_FAILED: {
    title: '其中一条没处理成功',
    action: '可以换一个更大的模型档位再试，或把文件拆小一点。',
  },

  // ── 工具类 ────────────────────────────────────────
  TOOL_NOT_FOUND: {
    title: '场景用了一个不存在的工具',
    action: '这是场景配置的问题，请检查场景 manifest 里的 tool 名称。',
  },
  TOOL_FAILED: {
    title: '工具执行失败',
    action: '请检查输入文件是否完整，或换一个文件再试。',
  },

  // ── 服务类：模型服务本身出问题 ────────────────────
  LLM_ERROR: {
    title: '本地模型服务出错了',
    action: '请确认模型服务还在运行（引擎崩溃或被系统杀掉都会这样）。',
  },
  TIMEOUT: {
    title: '等待模型响应超时了',
    action: '这台电脑处理得有点慢。可以试试缩短输入内容、关掉其他占内存的程序，或换一个更小的模型档位。',
  },
  CANCELLED: {
    title: '这次运行被取消了',
    action: '重新点一次开始即可。',
  },
  PERMISSION_CONFIRM_UNAVAILABLE: {
    title: '这一步要写文件，但没有确认通道，所以停下了',
    action: '这是应用的问题（不是你的操作）。请把这条信息发给我们；重新打开应用再试一次通常可以恢复。',
  },
}

/**
 * ★★★ 把错误码翻译成「发生了什么 + 该做什么」（第四十一轮新增）
 *
 * ★ 未知码 → 降级成通用文案（**不抛错、不显示裸英文**）。
 *
 * @param code 错误码（可能为空或未知）
 * @param fallbackTitle 已知文案表里没有时的兜底标题
 */
export function describeFailureAction(
  code: string | undefined | null,
  fallbackTitle = '运行出错了',
): { title: string; action: string } {
  const key = (code ?? '').trim()
  const hit = key ? FAILURE_ACTIONS[key] : undefined
  if (hit) return { title: hit.title, action: hit.action }
  return {
    title: fallbackTitle,
    action: '可以重试一次；如果一直失败，请检查本地模型服务是否已启动。',
  }
}

/**
 * ★★★★★ 把一次失败渲染成**用户能据此行动**的文本（第四十一轮新增）★★★★★
 *
 * ## ★★★ 这是「错误码 → 界面」的**唯一出口**
 *
 * 第四十轮接线的 6 个码，到界面这一层曾被**全部丢掉**：
 * - `main.ts` 的 `res.error?.message` —— 只取 message，丢掉同对象的 code
 * - `main.ts` 的 `String(e)` —— `errorCode` 是 Error 的**属性**，`String(e)` 不含它
 *
 * → 前面接得再好，到这里全被扔掉。
 *
 * ★★ 这个函数把三件事收在一起：
 *   ① **错误码**（保留原码供排障）
 *   ② **发生了什么**（中文标题）
 *   ③ **该做什么**（可执行的建议）
 *
 * @param code   错误码
 * @param detail 技术细节（可选，会被截断并标注为「技术细节」）
 */
export function renderFailureMessage(
  code: string | undefined | null,
  detail?: string | undefined,
): string {
  const { title, action } = describeFailureAction(code)
  const raw = (detail ?? '').trim()
  // ★ 技术细节要**短** —— 界面上的错误信息是用来指导行动的，
  //   不是用来读日志的。长的技术细节留在诊断面板里。
  const short = raw.length > 200 ? `${raw.slice(0, 200)}…` : raw
  const codeSuffix = code ? `（${code}）` : ''
  const detailSuffix = short ? `\n技术细节：${short}` : ''
  return `${title}${codeSuffix}\n${action}${detailSuffix}`
}

function safeNum(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0
}

/**
 * 把一次运行的轨迹渲染成诊断摘要。
 * 输入形状不对 → 返回空串（不抛错，不让面板消失）。
 */
export function renderDiagnostic(trace: RunTrace | null | undefined): string {
  if (!trace || trace.v !== 1 || !trace.summary) return ''
  const s = trace.summary
  const rows: [string, number][] = [
    ['执行步骤', safeNum(s.steps)],
    ['失败步骤', safeNum(s.failedSteps)],
    ['重试次数', safeNum(s.retries)],
    ['检查通过', safeNum(s.checksPassed)],
    ['检查提醒', safeNum(s.checksWarned)],
    ['检查拦下', safeNum(s.checksFailed)],
  ]
  const cards = rows
    .map(([label, v]) => `<span class="diag-stat"><b>${v}</b> ${label}</span>`)
    .join('')

  const code = typeof s.errorCode === 'string' && s.errorCode
    ? `<div class="diag-code">${escapeHtml(describeErrorCode(s.errorCode))}<span class="diag-code-raw">（${escapeHtml(s.errorCode)}）</span></div>`
    : ''

  const events = Array.isArray(trace.events)
    ? trace.events.map((e) => {
        const label = EVENT_LABELS[e.type] ?? e.type
        const step = typeof e.stepId === 'string' ? ` · ${escapeHtml(e.stepId)}` : ''
        const ms = safeNum(e.t)
        return `<li><span class="diag-t">+${ms}ms</span> ${escapeHtml(label)}${step}</li>`
      }).join('')
    : ''

  return `
    <div class="diagnostic">
      <div class="diag-cards">${cards}</div>
      ${code}
      <div class="diag-hint">这段记录只有步骤和耗时，<strong>不含你的文档内容</strong>。</div>
      <ol class="diag-timeline">${events}</ol>
    </div>`
}
