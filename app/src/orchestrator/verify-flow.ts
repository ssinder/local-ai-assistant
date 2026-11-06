/**
 * ★★★ 运行时流程验证 —— 「保证能够流程运行」的核心 ★★★
 *
 * ## 为什么需要这个模块
 *
 * `autopilot.rs` 的选型基于**实测知识库**（六模型横评的静态结论）。
 * 那能挡住「已知会塌陷」的模型，但挡不住：
 *   - 用户自己下载的、我们没测过的模型
 *   - 同一模型在不同量化格式下的行为差异
 *   - 模型文件损坏 / 与当前推理引擎版本不兼容
 *
 * ★★★ 所以必须有一层**运行时真实探测**：
 *   知识库负责「快筛」，运行时探针负责「终判」。
 *
 * ## 探测样本必须是「反类型」的
 *
 * ★★★ 这是第五轮实测踩出来的坑，也是本模块最重要的设计约束：
 *
 *   第一版探测样本用的是「典型后端工程师」内容，结果
 *   **MiniCPM5-2B 在上面不塌陷**（预检得分 6/6，放行）——
 *   而它在一份极简简历上明明会塌陷。
 *
 *   原因：**塌陷只在「内容与模型预训练分布差异大」时出现**。
 *   模型对熟悉的领域有很强的先验，即使触发空值也能靠先验补回来；
 *   面对陌生领域则直接塌陷。
 *
 *   → 探测样本必须是「反类型」的：用模型不熟悉的职业/领域，
 *     才能真正测出它在 schema 化输出下的稳定性。
 *
 * ## 三条铁律
 *
 *   1. **探针失败 ≠ 模型不可用** —— 网络/超时/解析失败要区分开，
 *      不能因为一次探针失败就否掉一个好模型。
 *   2. **探针通过 ≠ 场景必然成功** —— 探针只是「最低门槛」，
 *      不是「充分保证」。所以通过的模型仍然要跑业务规则校验。
 *   3. **不通过就换下一个候选** —— 而不是让用户拿到空字段。
 */

import {
  DEFAULT_PROBE_EMPTY,
  DEFAULT_PROBE_EXPECTED,
  DEFAULT_PROBE_TEXT,
  probeModelCompatibility,
  type CompatProbeResult,
} from './model-compat.ts'
import { LLMClient } from './llm.ts'
import type { JSONSchema } from './types'

// ─────────────────────────────────────────────────────────────
// 探测用的 schema
// ─────────────────────────────────────────────────────────────

/**
 * ★ 探测 schema —— 刻意模仿真实场景的结构
 *
 * ★★ 为什么用**中文字段名**而不是英文：
 *   真实场景（简历抽取）用的是中文字段名。
 *   用英文 schema 测出来的「通过」，到了中文 schema 上未必成立 ——
 *   而塌陷恰恰与「模型对内容分布不熟悉」有关，
 *   所以 schema 的语言也必须与真实场景一致。
 */
export const PROBE_SCHEMA: JSONSchema = {
  type: 'object',
  properties: {
    姓名: { type: 'string', description: '候选人的姓名' },
    所在城市: { type: 'string', description: '现居城市' },
    学校: { type: 'string', description: '毕业院校' },
    专业: { type: 'string', description: '所学专业' },
    学历: { type: 'string', description: '最高学历' },
    毕业时间: { type: 'string', description: '毕业年份' },
    // ★★ 这两个字段在探测文本里**不存在** ——
    //   它们的空值正是触发「空值传播塌陷」的诱因
    公司: { type: 'array', items: { type: 'string' }, description: '任职过的公司' },
    项目名称: { type: 'array', items: { type: 'string' }, description: '参与过的项目' },
  },
  required: [
    '姓名',
    '所在城市',
    '学校',
    '专业',
    '学历',
    '毕业时间',
    '公司',
    '项目名称',
  ],
  additionalProperties: false,
} as unknown as JSONSchema

// ─────────────────────────────────────────────────────────────
// 验证结果
// ─────────────────────────────────────────────────────────────

/** ★★ 验证结论 —— 三种状态，不是「过/不过」两种 */
export type VerifyStatus =
  /** ★ 探针跑通了，且模型在探测场景里表现正常 */
  | 'passed'
  /** ★ 探针跑通了，但模型塌陷了 —— 不可用于结构化抽取 */
  | 'collapsed'
  /** ★ 探针本身没跑通（超时/网络/解析）—— 不能据此判定模型好坏 */
  | 'inconclusive'

export interface FlowVerifyResult {
  status: VerifyStatus
  /** ★ 人类可读的结论（面向小白） */
  message: string
  /** 详细诊断（面向开发者） */
  diagnosis: string
  /** 探针得分 */
  score: number
  expectedFields: number
  /** 塌陷的字段 */
  collapsedFields: string[]
  /** 探针耗时 */
  latencyMs: number
}

/**
 * ★★ 对一个模型做一次运行时流程验证
 *
 * @param client 已连上的 LLM 客户端
 * @param opts.modelName 模型标识（用于日志与展示）
 */
export async function verifyModelFlow(
  client: LLMClient,
  opts: { modelName: string; timeoutMs?: number },
): Promise<FlowVerifyResult> {
  const t0 = Date.now()

  // ★ 探针用的温度必须**低** —— 高温会让小模型输出不稳定，
  //   那样测出来的是「随机波动」而不是「系统性塌陷」。
  const probe = await probeModelCompatibility(opts.modelName, {
    text: DEFAULT_PROBE_TEXT,
    schema: PROBE_SCHEMA,
    expectedFieldNames: DEFAULT_PROBE_EXPECTED,
    emptyFieldNames: DEFAULT_PROBE_EMPTY,
    call: async (prompt: string) => {
      const r = await client.chat({
        user: prompt,
        schema: PROBE_SCHEMA,
        schemaName: 'probe',
        temperature: 0.1,
        maxTokens: 512,
        injectSchemaNotes: false, // ★ 探针 prompt 自带字段说明，不要重复注入
      })
      if (!r.ok) throw new Error(r.error ?? '调用失败')
      return r.content
    },
  })

  const latencyMs = Date.now() - t0

  // ── 区分「塌陷」与「探针没跑通」 ─────────────────────────
  //
  // ★★★ 这是本模块最关键的一步：
  //   探针调用失败（超时、连接错误、输出无法解析）时，
  //   **不能**判定模型不可用 —— 那会把好模型误杀。
  //   这种情况返回 'inconclusive'，让调用方决定是重试还是放行。
  //
  // ★ 用 `probe.probeSucceeded` 判断，而不是「分数为 0」——
  //   第一版用「score===0 且全部字段塌陷」来间接判断，
  //   而解析失败时 collapsedFields 也被填成了全部字段，两者无法区分。
  //   现在数据结构层面就是可区分的（probeSucceeded 标志）。
  if (!probe.probeSucceeded) {
    return {
      status: 'inconclusive',
      message: '无法完成检测（模型没有正常响应）',
      diagnosis: probe.diagnosis,
      score: probe.score,
      expectedFields: probe.expectedFields,
      collapsedFields: probe.collapsedFields,
      latencyMs,
    }
  }

  if (probe.compatible) {
    return {
      status: 'passed',
      message: '检测通过，这个模型可以正常处理文档',
      diagnosis: probe.diagnosis,
      score: probe.score,
      expectedFields: probe.expectedFields,
      collapsedFields: probe.collapsedFields,
      latencyMs,
    }
  }

  return {
    status: 'collapsed',
    message: '检测未通过：这个模型在处理表格化数据时会漏掉内容',
    diagnosis: probe.diagnosis,
    score: probe.score,
    expectedFields: probe.expectedFields,
    collapsedFields: probe.collapsedFields,
    latencyMs,
  }
}

// ─────────────────────────────────────────────────────────────
// 候选验证：逐个试，直到通过
// ─────────────────────────────────────────────────────────────

export interface CandidateVerifyResult {
  /** ★ 最终采用的模型 */
  chosen: { name: string; path: string } | null
  /** 每个候选的验证结果（按尝试顺序） */
  attempts: Array<{
    name: string
    path: string
    result: FlowVerifyResult
  }>
  /** ★ 全部候选都没通过时的说明 */
  summary: string
}

/**
 * ★★★ 依次验证候选模型，返回第一个可用的
 *
 * ★★ 为什么要有这一层：
 *   静态知识库说「这个模型会塌陷」，但知识库可能过时；
 *   静态知识库说「这个模型没问题」，但也可能在新版本上变了。
 *   → 运行时以真实探测为准。
 *
 * ★★ 为什么不是「全部试完再报」：
 *   用户要的是「能用」，不是「诊断报告」。
 *   第一个通过的立刻返回 —— 快。
 *   全部失败时再给出完整报告 —— 让人知道发生了什么。
 *
 * @param candidates 候选模型（已按优先级排好序）
 * @param startClient 启动某个模型并返回客户端（由调用方实现，
 *                    因为它涉及 sidecar 生命周期管理）
 */
export async function verifyCandidates(
  candidates: Array<{ name: string; path: string }>,
  startClient: (path: string) => Promise<LLMClient>,
  stopClient?: (path: string) => Promise<void>,
): Promise<CandidateVerifyResult> {
  const attempts: CandidateVerifyResult['attempts'] = []

  for (const cand of candidates) {
    let client: LLMClient
    try {
      client = await startClient(cand.path)
    } catch (e) {
      // ★ 启动失败 ≠ 模型塌陷 —— 记为 inconclusive，继续试下一个
      attempts.push({
        name: cand.name,
        path: cand.path,
        result: {
          status: 'inconclusive',
          message: '启动失败',
          diagnosis: String(e),
          score: 0,
          expectedFields: 0,
          collapsedFields: [],
          latencyMs: 0,
        },
      })
      continue
    }

    const result = await verifyModelFlow(client, { modelName: cand.name })
    attempts.push({ name: cand.name, path: cand.path, result })

    if (result.status === 'passed') {
      return { chosen: cand, attempts, summary: '' }
    }

    // ★ 塌陷或不确定 → 停掉这个，换下一个
    if (stopClient) {
      try {
        await stopClient(cand.path)
      } catch {
        /* 停止失败不致命 */
      }
    }
  }

  // ★ 全部都没通过
  const collapsed = attempts.filter((a) => a.result.status === 'collapsed')
  const inconclusive = attempts.filter((a) => a.result.status === 'inconclusive')

  let summary: string
  if (collapsed.length > 0) {
    summary =
      `已尝试 ${attempts.length} 个模型，全部未通过检测。\n` +
      `其中 ${collapsed.length} 个会在处理表格化数据时漏掉内容` +
      (collapsed[0].result.collapsedFields.length > 0
        ? `（例如 ${collapsed[0].name} 漏掉了「${collapsed[0].result.collapsedFields.join('、')}」）`
        : '') +
      '。\n→ 请下载一个 Qwen3.5 系列的模型后再试。'
  } else {
    summary =
      `已尝试 ${attempts.length} 个模型，但都无法完成检测` +
      (inconclusive.length > 0 ? '（可能是模型没有正常响应）' : '') +
      '。\n→ 请检查模型文件是否完整，或换一个模型试试。'
  }

  return { chosen: null, attempts, summary }
}
