/**
 * ★★★★★ 意图路由 —— 把「用户的一句话」变成「选哪个场景」 ★★★★★
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【这个模块解决什么问题】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★★ 第五十轮审计发现：
 *   每个场景包都声明了 15 个触发词（`triggers`），
 *   `manifest-loader.ts` 里也写好了 `routeScenario()`，
 *   但**产品路径里消费点数 = 0** ——
 *   → 触发词是一份**从未被兑现的承诺**。
 *   → 用户必须先看 tab 列表才知道这个软件能干什么。
 *
 * ★★★ 这与「顶级 agent 产品的入口是意图」直接冲突：
 *   主流 agent 产品（LobeChat / Open WebUI / Cursor）的入口都是
 *   「说出你要什么」，而不是「从一张固定菜单里挑」。
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【为什么路由必须「确定性优先」】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★ 本产品的模型是 2B 小模型 —— 让它做意图识别，
 *   准确率远达不到「用户一句话就能找到场景」的水平。
 *   而路由**选错场景**的后果比「没路由」严重得多：
 *     用户说「帮我把这份简历改一下」→ 路由到「合同审查」
 *     → 用户看到完全不相干的界面 → 直接放弃。
 *
 * ★★★ 所以三层设计（从可靠到不可靠）：
 *
 *   第 1 层：**确定性关键词打分** —— 基于场景自己声明的 triggers
 *            → 命中就是命中，零误判、零延迟、可解释。
 *   第 2 层：**模型识别** —— 只在关键词层**明确说不准**时才用，
 *            且必须给出**置信度**；不确定 → 回落。
 *   第 3 层：**回落** —— 展示 tab 列表（并预填能预填的东西）。
 *
 * ★★ 关键纪律：**永远不要「猜一个最像的」** ——
 *   路由失败比路由错**好得多**（用户可以自己选）。
 *   → 这与本项目一路在消灭的「看起来对但其实错了」是同一条纪律。
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【零依赖】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★ 本模块**不含任何 node: import** —— 它会被前端直接 import，
 *   而 WebView 里没有 node 内置模块（见 host.ts 的同类约束）。
 *   → 纯函数，可在 Node 测试与浏览器里跑同一份。
 */

import type { ScenarioManifest } from './types.ts'

// ─────────────────────────────────────────────────────────────
// 结果形态
// ─────────────────────────────────────────────────────────────

/**
 * ★ 路由方法 —— 「这个结果是靠什么得到的」
 *
 * ★★ 为什么要记方法：
 *   用户看到「我选了合同审查」时，
 *   应该知道这是**系统明确匹配**还是**系统猜的**。
 *   → 诊断面板要能区分这两种情况。
 */
export type RouteMethod =
  /** 关键词明确命中（最可靠） */
  | 'keyword'
  /** 模型识别（有置信度） */
  | 'model'
  /** 没能确定 → 应回落到 tab 列表 */
  | 'none'

export interface RouteCandidate {
  scenarioId: string
  /** 归一化分数（0~1） */
  score: number
  /** 命中的词（给人看：为什么选了它） */
  matched: string[]
}

export interface RouteResult {
  /** 选中的场景 id；null = 没选出来，应回落 */
  scenarioId: string | null
  /** 置信度（0~1） */
  confidence: number
  method: RouteMethod
  /** 面向开发者/诊断的理由 */
  reason: string
  /** ★ 是否存在「两个场景分数接近」的歧义 */
  ambiguous: boolean
  /** 候选列表（按分数降序） */
  candidates: RouteCandidate[]
}

// ─────────────────────────────────────────────────────────────
// 阈值（唯一真相源）
// ─────────────────────────────────────────────────────────────

/**
 * ★★★ 阈值集中在这里 —— 因为它们是**策略**，散落在各处会漂移。
 *
 * ★★ `MIN_CONFIDENCE` 的依据：
 *   关键词命中一个**具体**的触发词（如「审合同」「润色」）→ 置信度必然高；
 *   只命中一个**泛词**（如「文件」「看看」）→ 置信度必然低。
 *   → 0.55 是「明确命中」与「勉强沾边」的分界。
 */
export const ROUTE_MIN_CONFIDENCE = 0.55

/**
 * ★ 歧义判定：次高分达到最高分的这个比例 → 视为「两个都像」
 *
 * ★★ 依据：
 *   用户一句话里同时提到两个场景（如「审一下合同，顺便改下简历」）
 *   → 两边分数接近 → **必须让用户选**，不能替用户决定。
 */
export const ROUTE_AMBIGUITY_RATIO = 0.6

// ─────────────────────────────────────────────────────────────
// 关键词打分
// ─────────────────────────────────────────────────────────────

/**
 * ★★★ 关键词打分 —— **确定性、零延迟、可解释**
 *
 * ## 打分规则
 *
 *   命中一个触发词，权重按**词长**递增：
 *     - 触发词越长 → 越具体 → 权重越高
 *     - 「审合同」（3 字）比「合同」（2 字）更具体
 *
 *   额外加分：
 *     - 命中场景**名字**（如「合同审查」）→ 加权更高
 *     - 命中场景的**能力描述**（capabilities）→ 权重最低
 *       （用户很少用产品的原话描述需求，但偶尔会）
 *
 * ## 为什么按词长加权
 *   短词容易误命中（「合同」出现在「劳动合同」里也是对的，
 *   但「翻」这种单字词几乎必然误命中）。
 *   → 加权让「具体的词」压过「泛词」。
 */
export function scoreScenarios(
  scenarios: { manifest: ScenarioManifest }[],
  input: string,
): RouteCandidate[] {
  const text = normalize(input)
  const candidates: RouteCandidate[] = []

  for (const { manifest } of scenarios) {
    let score = 0
    const matched: string[] = []

    // ── 触发词 ──────────────────────────────────────
    for (const trig of manifest.triggers ?? []) {
      const t = normalize(trig)
      if (!t) continue
      if (!text.includes(t)) continue

      // ★★★★★ 语境约束（第五十轮新增）★★★★★
      //
      //   ★★★ 为什么要它（实测踩到的真实误选）：
      //     「解释一下闭包」被路由到**代码解释**（置信度 1.00 满格）。
      //     → 「解释一下」是高度歧义的句式；
      //     → 命中后独占性 = 1（无竞争场景）→ 置信度直接满格
      //     → **没有任何回落机会** → 用户被送去错场景。
      //
      //   ★★ 语义：
      //     若该触发词在 `triggerContext` 里声明了语境词，
      //     则**必须同时**命中其中**任一个**语境词才算命中。
      //     → 声明了语境词但没命中 = 这个触发词**不算命中**。
      //
      //   ★★ 为什么判定方向是「任一命中即可」：
      //     用户说「解释一下这个函数」→ 语境词「函数」命中 → ✓
      //     用户说「解释一下闭包」  → 语境词都没命中 → ✗ → 回落
      //   → 而「全部命中」会把「解释一下这段代码的逻辑」判死。
      const ctxWords = manifest.triggerContext?.[trig]
      if (ctxWords && ctxWords.length > 0) {
        const ctxHit = ctxWords.some((w) => {
          const nw = normalize(w)
          return nw.length > 0 && text.includes(nw)
        })
        if (!ctxHit) continue
      }

      matched.push(trig)
      // 词长权重：长词更具体
      score += t.length * t.length
    }

    // ── 场景名 ──────────────────────────────────────
    const name = normalize(manifest.name ?? '')
    if (name && text.includes(name)) {
      matched.push(manifest.name ?? '')
      score += name.length * name.length * 2
    }

    // ── 能力描述（权重最低）────────────────────────
    for (const cap of manifest.capabilities ?? []) {
      const c = normalize(cap.text ?? '')
      // 只取较长的能力短语，避免单字误命中
      if (c.length < 4) continue
      if (!text.includes(c)) continue
      matched.push(cap.text ?? '')
      score += c.length
    }

    if (score > 0) {
      candidates.push({ scenarioId: manifest.id, score, matched })
    }
  }

  // 归一化：最高分 = 1.0
  const max = Math.max(...candidates.map((c) => c.score), 0)
  if (max > 0) {
    for (const c of candidates) c.score = c.score / max
  }

  return candidates.sort((a, b) => b.score - a.score)
}

// ─────────────────────────────────────────────────────────────
// 路由主函数
// ─────────────────────────────────────────────────────────────

/**
 * ★★★★★ 路由 —— 关键词优先，**不确定就说不确定** ★★★★★
 *
 * ★★★ 这是整个模块最重要的一条纪律：
 *   **永远不要「猜一个最像的」。**
 *   路由失败（回落）比路由错**好得多** ——
 *     路由错：用户进了不相干的场景 → 放弃
 *     路由失败：用户看到场景列表 → 3 秒自己选对
 *
 * @param scenarios 所有可用场景
 * @param input     用户的一句话
 */
export function routeByKeywords(
  scenarios: { manifest: ScenarioManifest }[],
  input: string,
): RouteResult {
  const candidates = scoreScenarios(scenarios, input)

  if (candidates.length === 0) {
    return {
      scenarioId: null,
      confidence: 0,
      method: 'none',
      reason: '没有任何场景的触发词被命中',
      ambiguous: false,
      candidates: [],
    }
  }

  const top = candidates[0]!
  const second = candidates[1]

  // ── 歧义判定 ────────────────────────────────────
  //   两种歧义信号：
  //   ① **分数接近**：次高分达到最高分的 ROUTE_AMBIGUITY_RATIO
  //   ② **命中了不同场景的具体触发词**
  //
  // ★★★★ ② 为什么必须单独判（实测踩到）：
  //   「帮我审合同然后改简历」的实际分数是
  //     resume-rewrite  1.00（命中「简历」「改简历」）
  //     contract-review 0.31（命中「合同」）
  //   → 按 ① 判，0.31 < 0.6 → **不算歧义** → 会硬选简历。
  //   → 但这句话**明显是两个意图**（「审合同」+「改简历」），
  //     用户想一次做两件事 —— 而产品一次只能做一个场景。
  //   → 替用户选一个 = 丢掉用户一半的需求。
  //
  //   ★★ 判据的形态：**命中了不同场景的触发词**（不是「分数接近」）。
  //     因为「分数接近」是**结果**，「命中不同场景」是**原因** ——
  //     原因比结果稳定（权重调了不影响这个信号）。
  const distinctScenarioHits = new Set(
    candidates.filter((c) => c.matched.length > 0).map((c) => c.scenarioId),
  )
  const multipleScenariosMatched = distinctScenarioHits.size > 1

  const ambiguous =
    multipleScenariosMatched ||
    (second !== undefined && second.score >= top.score * ROUTE_AMBIGUITY_RATIO)

  // ── 置信度：绝对分数 × 独占性 ───────────────────
  //   「命中了什么」决定**可能多确定**（长词更确定）
  //   「有没有竞争者」决定**有多确定**（独占更确定）
  const specificity = top.matched.length > 0 ? Math.min(1, top.matched[0]!.length / 4) : 0
  const exclusivity = second === undefined ? 1 : 1 - second.score / top.score
  const confidence = Math.max(0, Math.min(1, top.score * (0.5 + 0.5 * specificity) * exclusivity))

  // ★★★★ 判定顺序：**先看歧义，再看置信度** ★★★★
  //
  //   ★★★ 为什么这个顺序很重要（实测踩到）：
  //     「帮我审合同然后改简历」两个场景都像时，
  //     置信度算出来是 0.52 —— **低于**阈值 0.55。
  //     → 如果先判置信度，会报「置信度不足」，
  //       而**丢失了「有两个都像」这个更具体的信息**。
  //     → 用户看到「我没听懂」而不是「你说的是 A 还是 B？」——
  //       后者才是用户真正需要的引导。
  //   → 歧义是**更具体**的失败原因，必须优先报出来。
  if (ambiguous) {
    return {
      scenarioId: null,
      confidence,
      method: 'none',
      reason: multipleScenariosMatched
        ? `你提到了多个场景（${[...distinctScenarioHits].join('、')}）—— 请选一个开始`
        : `有多个场景都像：${candidates.slice(0, 2).map((c) => c.scenarioId).join('、')}`,
      ambiguous: true,
      candidates,
    }
  }

  if (confidence < ROUTE_MIN_CONFIDENCE) {
    return {
      scenarioId: null,
      confidence,
      method: 'none',
      reason: `最高分场景「${top.scenarioId}」置信度不足（${confidence.toFixed(2)}）`,
      ambiguous: false,
      candidates,
    }
  }

  return {
    scenarioId: top.scenarioId,
    confidence,
    method: 'keyword',
    reason: `命中：${top.matched.join('、')}`,
    ambiguous: false,
    candidates,
  }
}

// ─────────────────────────────────────────────────────────────
// 回落：预填
// ─────────────────────────────────────────────────────────────

/**
 * ★★ 回落时**能预填什么** —— 从用户那句话里抽取
 *
 * ★★ 为什么要预填：
 *   用户说「帮我把简历改一下，投后端开发工程师」，
 *   路由失败后回落到列表，但「目标岗位」这个输入
 *   **完全可以从那句话里抽出来** → 减少一次输入。
 *
 * ★★★ 判据（保守优先）：
 *   只抽**高置信度**的枚举/文本：
 *     - enum 输入 → 匹配它的 choices.label 或 value
 *     - text 输入 → 只有当输入里有明显的「X：Y」或「投X」结构时才抽
 *   → **宁可少抽，也不要抽错**（抽错了用户还得改，还得检查）。
 */
export function extractPrefillHints(
  scenarios: { manifest: ScenarioManifest }[],
  input: string,
): Record<string, string> {
  const hints: Record<string, string> = {}
  const text = normalize(input)
  if (!text) return hints

  for (const { manifest } of scenarios) {
    for (const decl of manifest.inputs ?? []) {
      if (decl.type === 'enum' && decl.choices) {
        for (const c of decl.choices) {
          const label = normalize(c.label)
          const value = normalize(c.value)
          if ((label && text.includes(label)) || (value && text.includes(value))) {
            hints[decl.name] = c.value
            break
          }
        }
      } else if (decl.type === 'text') {
        // ★★★★ 第三十八轮：补上 text 类型的预填 ★★★★
        //
        // ★★★ 为什么（这是「注释描述了一个不存在的机制」）★★★
        //   上面的注释明确承诺：
        //     「text 输入 → 只有当输入里有明显的『X：Y』或『投X』结构时才抽」
        //   但实现**只处理 enum** → text 从来没被抽过
        //   → `resume-rewrite` 的 `target_role`（text 类型）**永远预填不了**
        //   → 用户说「帮我把简历改一下，投后端开发工程师」
        //     → 「目标岗位」这个输入**完全可以抽出来** → 少点一次
        //   → ★★ 而「注释里写了、代码里没有」= **空承诺**
        //     （比没有这个功能更糟：读者以为有）
        //
        // ★★★ 判据（保守优先，宁可少抽不要抽错）★★★
        //   只在两种**明确结构**下抽：
        //     ① 「目标岗位：后端开发」—— 冒号式（键名匹配字段 label）
        //     ② 「投后端开发工程师」—— 「投X」式（仅当字段名含「岗位」）
        //   → 其他情况**不抽**（宁可用户自己填）
        // ★ 用**原始**输入（`text` 是归一化后的，去掉了标点 → 冒号式匹配会失效）
        const hint = extractTextHint(decl, input)
        if (hint) hints[decl.name] = hint
      }
    }
  }
  return hints
}

/**
 * ★★★★ 从用户原话里抽 text 类型的输入（第三十八轮新增）★★★★
 *
 * ★★★ 判据（保守优先 —— 宁可少抽，也不要抽错）★★★
 *   ① **冒号式**：「目标岗位：后端开发工程师」
 *      → 键名要**匹配字段的 label**（或 label 的核心词）
 *      → 只抽冒号**后面**的部分（且要去掉句尾标点）
 *   ② **「投X」式**：字段名含「岗位」时，「投后端开发工程师」
 *      → 只在字段名含「岗位/职位/角色」时才用（避免误伤别的 text 字段）
 *
 * ★★ 为什么只对「岗位/职位/角色」开放第 ② 条：
 *   「投」这个字对别的场景没有稳定含义
 *   → 泛化到所有 text 字段会抽出乱七八糟的东西
 *   → ★ 而抽错比不抽更糟：用户还得**检查并改回来**
 */
function extractTextHint(
  decl: { name: string; label?: string; placeholder?: string },
  raw: string,
): string | undefined {
  const text = raw.trim()
  if (!text) return undefined

  // 字段名的候选说法（中文标签优先）
  const label = (decl.label ?? '').trim()
  const labelCore = label.replace(/[（(].*$/, '').trim() // 「目标岗位（可选）」→「目标岗位」
  const keys = [labelCore, decl.name].filter((k) => k.length > 0)

  // ── ① 冒号式：「<键>：<值>」──
  for (const key of keys) {
    // 「目标岗位」与「岗位」都要试（用户不一定写全）
    const candidates = [key]
    if (key.length > 2) candidates.push(key.slice(-2))
    for (const k of candidates) {
      const re = new RegExp(
        `${escapeRegExp(k)}\\s*[:：]\\s*([^，。；;\\n]{1,40})`,
      )
      const m = text.match(re)
      if (m) {
        const v = m[1].trim().replace(/[。.!！?？]$/, '')
        if (v.length > 0) return v
      }
    }
  }

  // ── ② 「投X」式：仅对「岗位/职位/角色」类字段 ──
  const isJobField = /岗位|职位|角色|position|role/i.test(
    `${labelCore} ${decl.name}`,
  )
  if (isJobField) {
    const m = text.match(/投\s*([^，。；;\\n]{2,30})/)
    if (m) {
      const v = m[1].trim().replace(/[。.!！?？]$/, '')
      if (v.length > 0) return v
    }
  }

  return undefined
}

/** 转义正则元字符（键名可能含括号等） */
function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

// ─────────────────────────────────────────────────────────────
// 工具
// ─────────────────────────────────────────────────────────────

/**
 * 归一化 —— 让匹配不受大小写/空格/标点影响
 *
 * ★★ 为什么要归一化：
 *   用户打「帮我审合同。」带句号、「审 合同」带空格、
 *   「Audit Contract」带大小写 —— 都是同一个意思。
 */
function normalize(s: string): string {
  return (s ?? '')
    .toLowerCase()
    .replace(/[\s　]+/g, '')
    .replace(/[，。！？、；：""''（）()【】\[\],.!?;:'"]/g, '')
}
