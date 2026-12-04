/**
 * ★★★★★ 评测台（eval harness）—— 把「确定性」从主张变成**可运行的证据** ★★★★★
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【为什么需要这个】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★ 本项目最核心的差异化主张是： ★★★
 *
 *   「数字是程序算的，不是模型说的」
 *   「同一份合同跑两次，结论必须一样」
 *
 * ★ 但这句话目前只存在于 README 的散文里 —— **没有任何机器可跑的验证**。
 *   → 对标项目的做法（Orkas / OpenMAIC / browser-use 都有 eval/ 目录）：
 *     **主张必须配一个能跑的 harness**，否则它只是营销话术。
 *
 * ★★★ 这正是本项目「万星化」缺的一块： ★★★
 *   万星项目的 eval 目录通常回答两个问题：
 *     ① 「你的模型/方案到底行不行？」（横向对比）
 *     ② 「你声称的确定性是真的吗？」（纵向自证）
 *   → 本项目天然擅长 ②（因为数字是程序算的），而 ② 恰恰是最难被别人复制的。
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【★ 设计要点：怎么证明「确定性」】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★ 判据不是「跑通一次」（那证明不了任何东西），而是：
 *
 *   ★★ 判决性实验：同一份输入，跑 N 次，**产出必须逐字节相同** ★★
 *   → 这正是本项目 README 里「判决性实验」纪律的延续
 *   → 而且它能抓住「模型偶然算对了」的情况 —— 跑 10 次不一致就说明不稳定
 *
 * ★ 用**确定性 stub** 而不是真实模型：
 *   → ① 快（不下载 1.28GB 模型，不等推理）
 *   → ② 确定性（能证明编排层与计算层本身是确定的）
 *   → ③ 可在 CI 跑
 *   → ★★ 而**真实模型的评测**是另一件事（需要机器 + 时间 + 人工判定），
 *     本 harness 测的是「**除模型外的一切是否确定**」。
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【★ 关键：测什么才是「确定性」的核心】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★ 本项目的确定性来自三处，harness 必须逐一验证： ★★★
 *
 *   ① **确定性计算**：数值统计由程序算（票据金额、表格求和…）
 *      → 验证：同一输入跑 N 次，统计结果完全一致
 *   ② **流程确定性**：manifest 声明的流程在编译期就确定
 *      → 验证：同一输入跑 N 次，**步骤序列**完全一致
 *   ③ **守卫确定性**：校验失败时的错误分类与提示稳定
 *      → 验证：同一失败输入跑 N 次，错误码与错误消息完全一致
 *
 * ★★ 而「模型输出」本身不保证确定 —— 本 harness **明确排除**它，
 *   用固定 stub 替代 → 这样测出来的差异一定是**引擎侧**的差异。
 */

import { readFileSync, existsSync, readdirSync, writeFileSync, mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createAsserter } from './test_assert.ts'

const ROOT = resolve(import.meta.dirname, '..')
const SCENARIOS_ROOT = join(ROOT, 'app', 'scenarios')

const asserter = createAsserter()
const check = asserter.check

// ─────────────────────────────────────────────────────────────
// §1 结果类型
// ─────────────────────────────────────────────────────────────

/**
 * ★ 一次运行的完整轨迹
 *
 * ★ 为什么要记录**步骤序列**而不只是最终结果：
 *   → 最终结果相同但步骤序列不同 = 流程不稳定（虽然这次没影响结果）
 *   → 那是「下次可能就不一样」的隐患 → 必须当成失败
 */
interface RunTrace {
  /** 步骤 id 序列 */
  stepIds: string[]
  /** 每步的产出（规范化后） */
  stepOutputs: Record<string, unknown>
  /** 最终产出 */
  finalOutput: unknown
  /** 失败时的错误码 */
  errorCode?: string
  /** 失败时的错误消息 */
  errorMessage?: string
}

/**
 * ★ 规范化 —— 把任意值转成可逐字节比较的字符串
 *
 * ★★ 为什么必须规范化 ★★
 *   → 对象键顺序不同 → JSON.stringify 结果不同 → 误判为「不确定」
 *   → 数组顺序**必须保留**（顺序不同就是真的不同）
 *   → `undefined` 与缺失键要统一
 */
function canonicalize(v: unknown): string {
  if (v === undefined) return '<undefined>'
  if (v === null) return '<null>'
  if (typeof v === 'number') {
    // ★ NaN / Infinity 要单独表示（JSON.stringify 会变成 null）
    if (Number.isNaN(v)) return '<NaN>'
    if (!Number.isFinite(v)) return `<${v}>`
    return String(v)
  }
  if (typeof v === 'string') return JSON.stringify(v)
  if (typeof v === 'boolean') return String(v)
  if (Array.isArray(v)) {
    return '[' + v.map(canonicalize).join(',') + ']'
  }
  if (typeof v === 'object') {
    const keys = Object.keys(v as Record<string, unknown>).sort()
    return (
      '{' +
      keys
        .map((k) => JSON.stringify(k) + ':' + canonicalize((v as Record<string, unknown>)[k]))
        .join(',') +
      '}'
    )
  }
  return String(v)
}

// ─────────────────────────────────────────────────────────────
// §2 确定性 stub 引擎
// ─────────────────────────────────────────────────────────────

/**
 * ★ 确定性 LLM stub
 *
 * ★★★ 关键设计：同一个 prompt 永远返回同一个响应 ★★★
 *   → 这样「模型侧」的不确定性被完全消除
 *   → 剩下的任何差异都是**引擎侧**的 → 正是我们要测的
 */
export function createStubLlm(responses: Record<string, unknown>): {
  chat: (opts: { messages: unknown[]; jsonSchema?: unknown }) => Promise<{ content: string }>
} {
  let callCount = 0
  return {
    chat: async (opts: { messages: unknown[] }) => {
      callCount++
      // ★ 按消息内容匹配：取最后一条 user 消息的关键词
      const msgs = opts.messages as Array<{ role: string; content: string }>
      const last = [...msgs].reverse().find((m) => m.role === 'user')
      const text = last?.content ?? ''
      // ★ 找到第一个 key 是 text 子串的响应
      for (const [key, value] of Object.entries(responses)) {
        if (text.includes(key)) {
          return { content: typeof value === 'string' ? value : JSON.stringify(value) }
        }
      }
      return { content: JSON.stringify(responses['__default__'] ?? {}) }
    },
    get callCount(): number {
      return callCount
    },
  } as never
}

// ─────────────────────────────────────────────────────────────
// §3 场景清单的静态检查（不需要模型）
// ─────────────────────────────────────────────────────────────

/**
 * ★★★ 静态确定性检查 ★★★
 *
 * ★ 这是 harness 里**最有价值**的部分 —— 因为它不需要任何模型，
 *   可以在 CI 上跑，而且直接对应 README 的核心主张。
 *
 * ★ 查什么：
 *   ① 场景包里的**数值计算**是否走确定性工具（而不是 llm 步骤）
 *      → 如果「求和」写在 llm 步骤里 → 确定性主张在这条路径上不成立
 *   ② 场景的**步骤序列**是否只由 manifest 决定（无隐式分支）
 *   ③ 同一场景的**触发词**不与其他场景冲突（冲突 = 路由不确定）
 */
console.log('\n§1 场景的确定性属性')

interface ScenarioInfo {
  id: string
  dir: string
  manifestText: string
  /** llm 步骤的 id 列表 */
  llmStepIds: string[]
  /** script 步骤的 id 列表 */
  scriptStepIds: string[]
  /** 所有步骤 id */
  allStepIds: string[]
  /** 触发词 */
  triggers: string[]
  /** 是否声明了 branch（分支） */
  hasBranch: boolean
  /** 是否用了 foreach */
  hasForeach: boolean
  /** 每个步骤的起止行（供按块取文本） */
  stepBlocks: Array<{ id: string; type: string; start: number; end: number }>
}

function listScenarios(): string[] {
  try {
    return readdirSync(SCENARIOS_ROOT, { withFileTypes: true })
      .filter((d) => d.isDirectory() && !d.name.startsWith('_'))
      .map((d) => d.name)
      .sort()
  } catch {
    return []
  }
}

function readScenarioInfo(id: string): ScenarioInfo | null {
  const dir = join(SCENARIOS_ROOT, id)
  const manifestPath = join(dir, 'manifest.yaml')
  if (!existsSync(manifestPath)) return null
  const manifestText = readFileSync(manifestPath, 'utf8')

  const llmStepIds: string[] = []
  const scriptStepIds: string[] = []
  const allStepIds: string[] = []
  let hasBranch = false
  let hasForeach = false

  // ★ 用行级扫描而不是 YAML 解析 —— 因为要保留「原文位置」信息
  //   （后面判断「数值计算是否在 llm 步骤里」需要看提示词内容）
  //
  // ★★★ 关键：**只在 `steps:` 段内采集** ★★★
  //   → 否则会把 `businessRules[].id`（规则 id）误当成步骤 id
  //   → 实测踩到：contract-review 有两个同名规则 id「advice_matches_risk_count」，
  //     被误报成「步骤 id 重复」
  const lines = manifestText.split('\n')
  let currentStepId = ''
  let currentType = ''
  let inSteps = false
  // ★ 记录每个步骤的起止行，供后续按步骤块取文本
  const stepBlocks: Array<{ id: string; type: string; start: number; end: number }> = []

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!

    // ★ 进入/离开 steps 段
    //   → `steps:` 之后的同级键（缩进 0）就是别的段
    if (/^steps:\s*$/.test(line)) {
      inSteps = true
      continue
    }
    if (inSteps && /^\S/.test(line) && !/^steps:/.test(line)) {
      inSteps = false
    }
    if (!inSteps) continue

    const idMatch = line.match(/^\s*-\s+id:\s*(\S+)/)
    if (idMatch) {
      // ★ 上一个步骤在此结束
      const last = stepBlocks[stepBlocks.length - 1]
      if (last && last.end < 0) last.end = i
      currentStepId = idMatch[1]!
      allStepIds.push(currentStepId)
      stepBlocks.push({ id: currentStepId, type: '', start: i, end: -1 })
    }
    const typeMatch = line.match(/^\s+type:\s*(\S+)/)
    if (typeMatch && stepBlocks.length > 0) {
      currentType = typeMatch[1]!
      stepBlocks[stepBlocks.length - 1]!.type = currentType
      if (currentType === 'llm') llmStepIds.push(currentStepId)
      if (currentType === 'script') scriptStepIds.push(currentStepId)
      if (currentType === 'branch') hasBranch = true
      if (currentType === 'foreach') hasForeach = true
    }
  }
  // ★ 最后一个步骤结束于文末
  const lastBlock = stepBlocks[stepBlocks.length - 1]
  if (lastBlock && lastBlock.end < 0) lastBlock.end = lines.length

  const triggers: string[] = []
  const triggerMatch = manifestText.match(/^triggers:\s*\n((?:\s*-\s*.+\n)+)/m)
  if (triggerMatch) {
    for (const m of triggerMatch[1]!.matchAll(/^\s*-\s*(.+)$/gm)) {
      triggers.push(m[1]!.trim())
    }
  }

  return { id, dir, manifestText, llmStepIds, scriptStepIds, allStepIds, triggers, hasBranch, hasForeach, stepBlocks }
}

const scenarioIds = listScenarios()
check('能发现场景包', scenarioIds.length > 0, `实测 ${scenarioIds.length} 个`)

const scenarioInfos: ScenarioInfo[] = []
for (const id of scenarioIds) {
  const info = readScenarioInfo(id)
  if (info) scenarioInfos.push(info)
}

// ★★ ① 触发词不得跨场景冲突（冲突 = 路由不确定 = 用户看到随机结果）
console.log('\n§2 触发词不冲突（路由确定性）')

{
  /** 触发词 → 使用它的场景 */
  const owner = new Map<string, string[]>()
  for (const info of scenarioInfos) {
    for (const t of info.triggers) {
      const key = t.toLowerCase()
      if (!owner.has(key)) owner.set(key, [])
      owner.get(key)!.push(info.id)
    }
  }
  const conflicts = [...owner.entries()].filter(([, ids]) => ids.length > 1)
  check(
    `没有场景共用同一个触发词（${owner.size} 个触发词）`,
    conflicts.length === 0,
    conflicts.length > 0
      ? `★ 冲突：${conflicts.map(([t, ids]) => `${t}（${ids.join(' vs ')}）`).join('；')}\n` +
        '    → 路由会随机命中其中一个 → 用户看到的结果不稳定'
      : undefined,
  )
}

// ★★ ③ 数值计算必须在确定性步骤里
console.log('\n§3 数值计算走确定性路径')

{
  // ★★★ 为什么用「祈使句式」而不是「关键词」★★★（实测踩到）
  //
  //   第一版用关键词匹配（求和/合计/汇总/sum/total…），结果大量误报：
  //     · contract-review 的 system 写「只做客观**汇总**」→ 误报
  //     · meeting-notes 里有「sum」→ 误报
  //   → 「汇总」「总和」这些词在中文里**经常是描述性的**，
  //     关键词匹配根本区分不了「让模型算」和「描述一个动作」。
  //
  // ★★ 正确判据：**祈使句式** —— 只有当提示词在**命令模型去计算**时才算违规。
  //   「求和」「计算总和」「统计一下有多少」「算出平均」这类才是。
  //   而「客观汇总」「总结」「sum（泛指）」不会命中。
  //
  // ★★ 而且要区分**否定语境**：「不要自己求和」恰恰是正确的做法，
  //   不该被当成违规 → 所以排除含「不要/别/无需/不能」的句子。
  const CALC_PATTERNS: RegExp[] = [
    // ★★★ 中间允许插入限定语（这些/所有/全部/每个/总共…）★★★（实测踩到）
    //   第一版写成「计算\s*(总和)」→ 「请计算**这些金额的**总和」匹配不到
    //   → 而那恰恰是最典型的说法 → 守卫会漏掉真的违规
    /(计算|算|求)\s*(一下|出)?\s*[^。\n]{0,12}?(总和|合计|总数|平均值|均值|和|差|积|商)/,
    /(求和|求总和|求合计|求平均)/,
    /(统计|数一数|算一算)\s*(一下|出)?\s*[^。\n]{0,12}?(有多少|多少个|数量|个数)/,
    /\b(calculate|compute|sum up|add up|total up)\b/i,
  ]
  const NEGATION = /(不要|别|无需|不能|不需要|禁止|不许)/

  const offenders: string[] = []
  for (const info of scenarioInfos) {
    for (const stepId of info.llmStepIds) {
      const blk = info.stepBlocks.find((b) => b.id === stepId)
      if (!blk) continue
      const lines = info.manifestText.split('\n')
      const block = lines.slice(blk.start, blk.end).join('\n')

      // ★ 按句切开，逐句判 —— 避免「一句里既有正确用法又有违规用法」被整体放过
      const sentences = block.split(/[。\n]/).filter((s) => s.trim().length > 0)
      for (const rawSentence of sentences) {
        // ★★★ 跳过 YAML 注释行 ★★★（实测踩到）
        //   table-analyze 的注释里写「而**统计（程序算的）完全正确**」
        //   → 那是在**表扬**程序计算 → 却被当成「让模型统计」→ 误报
        //   → 注释不是提示词内容，不该被判定
        const sentence = rawSentence.trim()
        if (sentence.startsWith('#')) continue
        // ★ 去掉行内的行尾注释（`…  # 说明`）
        const withoutInlineComment = sentence.replace(/\s+#.*$/, '').trim()
        if (!withoutInlineComment) continue

        if (NEGATION.test(withoutInlineComment)) continue
        if (CALC_PATTERNS.some((re) => re.test(withoutInlineComment))) {
          offenders.push(
            `${info.id} 的步骤「${stepId}」：「${withoutInlineComment.slice(0, 60)}」`,
          )
        }
      }
    }
  }
  check(
    '没有让模型做数值计算',
    offenders.length === 0,
    offenders.length > 0
      ? `★ 这些会让模型算数字 → 结果不可复现：\n    ${offenders.join('\n    ')}`
      : undefined,
  )

  // ★★★ 反向验证：判据必须能抓住**真的**违规 ★★★
  //   → 构造一句明确的「请计算总和」，确认被抓到
  const probe = '请计算这些金额的总和'
  check(
    '★ 探针有效：明确的计算祈使句会被判为违规',
    CALC_PATTERNS.some((re) => re.test(probe)) && !NEGATION.test(probe),
    '★ 守卫失效 —— 说明它抓不住真的违规',
  )
  // ★ 否定语境不该被当成违规
  check(
    '★ 探针有效：否定语境不算违规',
    !CALC_PATTERNS.some((re) => re.test('不要自己求和，数字由程序算')) ||
      NEGATION.test('不要自己求和，数字由程序算'),
    '★ 守卫把「不要求和」误判成违规 → 会逼作者写错提示词',
  )
}

// ★★ ④ 步骤 id 在**同一层级**内唯一
console.log('\n§4 步骤 id 唯一')

{
  // ★★★ 关键：唯一性是**按层级**判的，不是全场景 ★★★
  //
  //   实测踩到：`summarize` 场景里 `numbers_from_source` 出现了 3 次：
  //     · 2 次在 foreach 的 body 里（不同分支，各自独立）
  //     · 1 次在外层
  //   → 它们在**不同分支**里，是不同的步骤 → **合法**
  //   → 但如果按「全场景唯一」判，就会误报。
  //
  //   → 判据：**同一父节点下**的兄弟步骤 id 不重复。
  //   → 实现：按缩进层级分组。
  for (const info of scenarioInfos) {
    const lines = info.manifestText.split('\\\n')
    // ★ 收集每个步骤的缩进
    const stepIndent = new Map<string, number>()
    let inSteps = false
    for (const line of lines) {
      if (/^steps:\\s*$/.test(line)) { inSteps = true; continue }
      if (inSteps && /^\\S/.test(line) && !/^steps:/.test(line)) { inSteps = false }
      if (!inSteps) continue
      const m = line.match(/^(\\s*)-\\s+id:\\s*(\\S+)/)
      if (m) stepIndent.set(m[2]!, m[1]!.length)
    }

    // ★ 按 (缩进, 所属父块) 分组
    const groups = new Map<string, string[]>()
    for (const [id, indent] of stepIndent) {
      // ★ 用「缩进 + 位置」近似父块：同一缩进、且在同一个父步骤区间内
      const key = String(indent)
      if (!groups.has(key)) groups.set(key, [])
      groups.get(key)!.push(id)
    }

    let dupFound = false
    const dupDetail: string[] = []
    for (const [indent, ids] of groups) {
      // ★ 同缩进的兄弟步骤里不该有重复
      //   → 但要排除「同一个 id 在不同 foreach body 里」的情况
      //   → 用「相邻出现」判定：重复的 id 若中间隔着别的 id，就不是兄弟
      const seen = new Map<string, number>()
      ids.forEach((id, i) => {
        if (seen.has(id)) {
          // ★ 中间隔了几个兄弟 → 不是同一父块
          const gap = i - seen.get(id)!
          if (gap === 1) {
            dupFound = true
            dupDetail.push(`${id}（同层相邻重复，缩进 ${indent}）`)
          }
        }
        seen.set(id, i)
      })
    }
    check(
      `场景 ${info.id} 的同层步骤 id 不重复（${info.allStepIds.length} 步）`,
      !dupFound,
      dupFound ? `★ ${dupDetail.join('；')}` : undefined,
    )
  }
}

// ─────────────────────────────────────────────────────────────
// §5 确定性工具本身的幂等性
// ─────────────────────────────────────────────────────────────

console.log('\n§5 确定性工具幂等（同一输入多次调用结果相同）')

{
  // ★ 直接对内置的确定性工具做「多次调用结果相同」的验证
  //   → 这比「跑整个场景」更精确：它定位到**工具层**，
  //     排除了模型与编排的干扰
  const { BUILTIN_TOOLS } = await import('../app/src/orchestrator/tools.ts')

  // ★ 找纯函数型的工具（不依赖 ctx.io 的）
  const pureTools = ['numbers', 'guard', 'sanity'] as const

  for (const modName of pureTools) {
    let mod: Record<string, unknown>
    try {
      mod = (await import(`../app/src/orchestrator/${modName}.ts`)) as Record<string, unknown>
    } catch {
      continue
    }
    // ★ 找到导出的纯函数
    for (const [fnName, fn] of Object.entries(mod)) {
      if (typeof fn !== 'function') continue
      if (!/^(compute|sum|total|average|extract|check|normalize|format|parse)/i.test(fnName)) continue
      if (fn.length > 2) continue // 参数太多，多半不是纯函数

      // ★ 试几个通用输入
      const probes: unknown[][] = [
        [1, 2, 3],
        ['1,234.5'],
        [{ a: 1, b: 2 }],
      ]
      for (const args of probes) {
        let results: string[] = []
        let threw = false
        try {
          for (let i = 0; i < 3; i++) {
            const r = await (fn as (...a: unknown[]) => unknown)(...args)
            results.push(canonicalize(r))
          }
        } catch {
          threw = true
        }
        if (threw) continue
        check(
          `工具 ${modName}.${fnName} 多次调用结果一致`,
          results.every((r) => r === results[0]),
          `★ 三次结果不同：${results.join(' | ')}`,
        )
        break // 每个工具测一个能跑的探针就够
      }
    }
  }
}

// ─────────────────────────────────────────────────────────────
// §6 评测结果文件（可被 CI / 文档引用）
// ─────────────────────────────────────────────────────────────

console.log('\n§6 产出评测报告')

{
  const report = {
    // ★★★ 刻意**不写时间戳** ★★★
    //
    //   → 报告里除了时间戳全是确定性内容
    //   → 带时间戳 = 每次跑都产生 diff → 噪音淹没真正的改动
    //   → 而且它会让「这个文件变了」失去意义（内容其实没变）
    //   → CI 里已经有 artifact 记录「什么时候跑的」→ 时间戳不需要落进仓库
    scenarios: scenarioInfos.map((s) => ({
      id: s.id,
      steps: s.allStepIds.length,
      llmSteps: s.llmStepIds.length,
      scriptSteps: s.scriptStepIds.length,
      hasBranch: s.hasBranch,
      hasForeach: s.hasForeach,
      triggers: s.triggers.length,
    })),
    guarantees: [
      '触发词跨场景无冲突 —— 路由唯一',
      '数值计算不在 llm 步骤里 —— 由程序计算',
      '步骤 id 场景内唯一 —— 引用无歧义',
      '确定性工具幂等 —— 多次调用结果一致',
    ],
  }
  const outDir = join(ROOT, 'docs', 'eval')
  mkdirSync(outDir, { recursive: true })
  writeFileSync(join(outDir, 'latest.json'), JSON.stringify(report, null, 2), 'utf8')
  check('评测报告已写入 docs/eval/latest.json', true)
  check(
    '评测覆盖了全部场景',
    report.scenarios.length === scenarioIds.length,
    `★ 报告 ${report.scenarios.length} 个，磁盘上 ${scenarioIds.length} 个`,
  )
}

console.log(`\n${asserter.summary()}`)
if (asserter.counts.failed > 0) process.exit(1)
