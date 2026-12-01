/**
 * ★★★★★ 会话与上下文层 —— 让「再改一下第二段」这类指令能被表达 ★★★★★
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【这个模块解决什么问题】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★★ 第五十轮审计发现：全项目 `session` / `conversation` / `history`
 *   **零命中** —— 一次运行结束后上下文归零。
 *   → 用户只能说「帮我改简历」，跑完再说「再改一下第二段」时，
 *     系统**不知道「第二段」指什么**。
 *
 * ★★★ 这与「顶级 agent 产品的入口是意图」是配套的：
 *   意图入口解决「第一次怎么说」，
 *   会话层解决「**说完之后怎么继续**」。
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【★★★ 隐私红线：上下文只在内存】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★ 绝对不做的事：
 *   ❌ 上下文**不落盘**（不进 usage 统计、不进诊断轨迹）
 *   ❌ 上下文**不上报**
 *   ❌ 上下文**不跨会话**（关掉应用就没了）
 *
 * ★★ 为什么这么严：
 *   本产品唯一不可退让的承诺是「数据不出本机」。
 *   而「会话历史」恰恰是**最私密的东西** ——
 *   用户说过「帮我审这份合同」意味着他在处理一份合同，
 *   而「合同」这个事实本身就可能泄露身份。
 *   → 落盘 = 违反承诺。
 *
 * ★★ 与「用量统计」的边界（第三十一轮已确立）：
 *   用量统计存 `scenarioId` / `tokens` / `latencyMs` —— **不含路径**。
 *   → 会话上下文与它是**两个东西**，绝不混在一起。
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【★ 为什么是「显式的引用」而不是「隐式的记忆」】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★ 隐式记忆（把历史对话喂给模型）的三个问题：
 *   ① 隐私：历史内容进 prompt = 内容扩散面变大
 *   ② 可靠性：2B 模型对长上下文的注意力弱（第四十七轮实测）
 *   ③ 不可解释：模型为什么这么答，用户看不懂
 *
 * ★★★ 本模块采用「**结构化的引用**」：
 *   上一次运行的产出被**结构化地**记住（哪些段落、哪些产出物），
 *   而**不是**把原文塞进对话历史。
 *   → 用户说「第二段」，系统用**确定性的索引**定位，
 *     不需要模型去「回忆」。
 *   → 零模型参与 = 零不可靠 = 零隐私扩散。
 *
 * ★★★ 这与本产品的一贯立场一致：
 *   「代码自己制造的状态，不要交给启发式去猜 —— **知道事实就直接用事实**」
 *   （第三轮引擎纪律第 3 条）。
 *   段落索引是**代码制造的事实**（split 工具产出的 index），
 *   让模型去数第几段是**把确定的事变不确定**。
 */

import type { RunResult } from './types.ts'

// ─────────────────────────────────────────────────────────────
// 会话状态
// ─────────────────────────────────────────────────────────────

/**
 * ★ 一次运行的「可寻址单元」—— 用户之后能指代的东西
 *
 * ★★ 为什么要有这个抽象：
 *   不同场景的产出结构完全不同
 *   （翻译是「逐段」，论文是「逐段改动」，简历是「一份结构化结果」），
 *   但用户的指代方式**统一**是「第 N 个」。
 *   → 场景包把产出**投影**成统一的「可寻址单元」，
 *     会话层只认这个统一形态。
 */
export interface AddressableUnit {
  /** 稳定标识（场景包决定怎么生成） */
  id: string
  /** 从 1 开始的序号 —— 用户说的「第 N 个」 */
  ordinal: number
  /** 一句话摘要（界面上给用户看的） */
  summary: string
  /** ★ 产出物的引用（用于重新处理） */
  ref?: unknown
}

/**
 * ★★ 场景包声明「怎么把自己的产出投影成可寻址单元」
 *
 * ★ 为什么这是**场景声明**而不是引擎硬编码：
 *   引擎不可能知道「翻译的段落」在哪个字段、
 *   「论文的段落」又在哪个字段。
 *   → 场景自己说，引擎只执行。
 *   → 与「界面由场景声明」是同一条纪律。
 */
export interface SessionProjection {
  /**
   * 从运行结果里提取可寻址单元
   *
   * @param outputs 场景的产出物（按输出名索引）
   */
  extract: (outputs: Record<string, unknown>) => AddressableUnit[]
}

/**
 * ★★★★★ 场景包里声明「投影规则」的形态 ★★★★★
 *
 * ★★ 为什么用**声明**而不是让场景包导出函数：
 *   场景包的工具已经能带代码（`tools/*.ts`），
 *   但「投影规则」是**纯数据变换** ——
 *   用声明（哪个产出名、哪个字段路径）表达，
 *   引擎就能用**一个通用实现**处理所有场景，
 *   而不必为每个场景写一段提取代码。
 *   → 这就是「同一份实现要用两次，就该抽出来」。
 */
export interface SessionProjectionDecl {
  /** 从哪个产出物里取（输出名） */
  from: string
  /**
   * 从产出物里取哪个字段（点路径，如 `chunks`）
   *
   * ★ 缺省 = 产出物本身就是数组。
   */
  path?: string
  /**
   * 每个单元的**标题字段**（点路径，相对单个单元）
   *
   * ★ 用于生成 `summary`（界面上给用户看的「第 N 段：xxx」）。
   * ★ 缺省 = 不生成摘要，只显示序号。
   */
  titleField?: string
  /** ★ 序号从几开始（默认 1） */
  ordinalBase?: number
  /**
   * ★ 量词（默认「段」）
   *
   * ★★ 为什么需要它（第五十轮实测踩到）：
   *   不同场景的单元不是同一种东西 ——
   *     翻译的单元是「段」、论文的是「段」、代码的是「块」。
   *   → 用户说「第三块」时，界面回「已定位到第 3 块」
   *     才符合他的心智；回「第 3 段」会让他愣一下。
   *   → 量词由**场景声明**，因为只有场景知道自己的单元叫什么。
   */
  unitNoun?: string
  /**
   * ★★★★★ 「按单元重跑」的入口（第五十轮新增）★★★★★
   *
   * ★★ 这是让「再改一下第二段」**真的能执行**的关键：
   *   场景声明「哪个 foreach 步骤负责处理每个单元」。
   *   → 引擎就能只重跑那一项，而不是重跑整个文件。
   *
   * ★★ 为什么由场景声明：
   *   「每个单元是怎么算出来的」是**场景特有的知识** ——
   *   引擎不可能知道「第二段」对应哪个步骤的第几项。
   *
   * ★ 例：
   *   session:
   *     from: chunk_explanations
   *     replayStep: explain_chunks   ← 这个 foreach 负责处理每个单元
   *
   * ★★★ 第三十八轮：补上这个字段，是因为 `types.ts` 里**曾经**还有一份
   *   内联的 session 声明（带着 replayStep）→ 两份形状不一致
   *   → 删掉内联那份、统一到这里时，若这里缺字段就会**静默丢失**能力。
   *   → ★ 这正是「同一份语义只能有一个真相源」的典型：删重复前先对齐形状。
   */
  replayStep?: string
}

/**
 * ★★★★★ 用**声明**生成投影函数 —— 通用实现 ★★★★★
 *
 * ★★ 为什么这个函数是通用的：
 *   所有场景的投影都是「从一个产出物里取一个数组，
 *   每个元素变成一个可寻址单元」——
 *   只有路径不同，逻辑完全一样。
 *   → 一个实现服务所有场景 = 不会漂移。
 */
export function projectionFromDecl(decl: SessionProjectionDecl): SessionProjection {
  // ★ 量词（缺省「段」）—— 见 SessionProjectionDecl.unitNoun 的注释
  const noun = decl.unitNoun ?? '段'
  return {
    extract(outputs) {
      const raw = outputs[decl.from]
      if (raw === undefined || raw === null) return []
      const arr = decl.path ? getPath(raw, decl.path) : raw
      if (!Array.isArray(arr)) return []

      const base = decl.ordinalBase ?? 1
      const units: AddressableUnit[] = []
      for (let i = 0; i < arr.length; i++) {
        const item = arr[i]
        const ordinal = base + i
        const title = decl.titleField ? getPath(item, decl.titleField) : undefined
        units.push({
          id: `${decl.from}#${ordinal}`,
          ordinal,
          summary:
            typeof title === 'string' && title.trim()
              ? `第 ${ordinal} ${noun}：${title.trim().slice(0, 40)}`
              : `第 ${ordinal} ${noun}`,
          ref: item,
        })
      }
      return units
    },
  }
}

/**
 * ★ 取点路径的值（`a.b.c`）
 *
 * ★ 缺省路径 → 返回原值。
 * ★ 路径中任一段不存在 → 返回 undefined（不抛错 —— 展示层不该炸）。
 */
function getPath(value: unknown, path: string): unknown {
  if (!path) return value
  let cur: unknown = value
  for (const seg of path.split('.')) {
    if (cur === null || cur === undefined) return undefined
    if (typeof cur !== 'object') return undefined
    cur = (cur as Record<string, unknown>)[seg]
  }
  return cur
}

/**
 * ★★★ 会话状态 —— **只在内存里**
 */
export interface SessionState {
  /** 当前会话的场景 id（切换场景 = 新会话） */
  scenarioId: string
  /** 上一次运行的产出物（按输出名索引） */
  lastOutputs: Record<string, unknown>
  /** 上一次运行的可寻址单元 */
  units: AddressableUnit[]
  /** 上一次运行的结果摘要 */
  lastSummary?: {
    ok: boolean
    stepCount: number
    totalLatencyMs: number
  }
  /**
   * ★★ 上一次运行的**输入**（用于「用同样的输入再来一次」）
   *
   * ★★ 存的是**输入值**（如「目标岗位 = 后端开发工程师」），
   *   不是输入**内容**（如简历正文）。
   *   → 简历正文在 `lastOutputs` 里（内存），不落盘。
   */
  lastInput?: Record<string, unknown>
}

// ─────────────────────────────────────────────────────────────
// 指令解析
// ─────────────────────────────────────────────────────────────

/**
 * ★★★ 指令解析的产物
 */
export interface FollowUpIntent {
  /** 识别到的意图类型 */
  kind:
    /** 指向某个可寻址单元（「第二段」「第 3 条」） */
    | 'target'
    /** 整体再来一次 */
    | 'rerun'
    /** 没看懂 */
    | 'unknown'
  /** 指向的单元序号（kind = 'target' 时有值） */
  ordinal?: number
  /** 面向用户的说明（为什么这么理解） */
  reason: string
}

/**
 * ★★★★ 解析「再改一下第二段」这类指令 ★★★★
 *
 * ★★ 判据：**确定性解析，不问模型**
 *   「第二段」「第 3 条」「最后一个」「第一个」——
 *   这些指代都是**规则可解**的。
 *   → 让 2B 模型去数第几段是**把确定的事变不确定**
 *     （第四十七轮实测：2B 模型对位置靠后的指令注意力弱）。
 *
 * ★★★ 支持的形态：
 *   - 中文数字：第二段 / 第三个 / 第五个
 *   - 阿拉伯数字：第 3 段 / 第3条 / 3 段
 *   - 序数词：最后一段 / 最后一个 / 第一段
 *
 * ★★ 为什么「数词必须在「段/条/个/项/行」这类量词前后」：
 *   否则「帮我改一下简历里的 3 年经验」会被误判成「第 3 段」。
 *   → 判据：数词**必须紧邻量词**，否则不算指代。
 */
export function parseFollowUp(
  text: string,
  units: AddressableUnit[],
): FollowUpIntent {
  const t = (text ?? '').trim()
  if (!t) return { kind: 'unknown', reason: '空指令' }

  if (units.length === 0) {
    return { kind: 'unknown', reason: '上一次运行没有可指代的内容' }
  }

  // ── 序数词：最后 / 第一个 ──────────────────────────
  const lastMatch = t.match(/(最后|倒数第\s*([一二三四五六七八九十\d]+))/)
  if (lastMatch) {
    const n = lastMatch[2] ? cnNum(lastMatch[2]) : 1
    if (n === 1) {
      return {
        kind: 'target',
        ordinal: units.length,
        reason: `理解为「最后一段」（共 ${units.length} 段）`,
      }
    }
    const idx = units.length - n + 1
    if (idx >= 1 && idx <= units.length) {
      return {
        kind: 'target',
        ordinal: idx,
        reason: `理解为「倒数第 ${n} 个」（共 ${units.length} 个）`,
      }
    }
    return {
      kind: 'unknown',
      reason: `倒数第 ${n} 个超出范围（共 ${units.length} 个）`,
    }
  }

  // ── 第一 ────────────────────────────────────────────
  if (/第一(段|条|个|项|行)|首个|^1\s*[段条个项行]/.test(t)) {
    return {
      kind: 'target',
      ordinal: 1,
      reason: `理解为「第一个」（共 ${units.length} 个）`,
    }
  }

  // ── 第 N 个（数词必须紧邻量词）──────────────────────
  //
  // ★★★ 判据的形态很关键：
  //   「第 3 段」「第3段」「3段」「第三条」都算；
  //   而「有 3 年经验」不算 —— 数词与量词之间不能有别的字。
  const ordMatch = t.match(
    /第?\s*([一二三四五六七八九十百]+|\d+)\s*[段条个项行篇章节页]/,
  )
  if (ordMatch) {
    const n = cnNum(ordMatch[1]!)
    if (n >= 1 && n <= units.length) {
      return {
        kind: 'target',
        ordinal: n,
        reason: `理解为「第 ${n} 个」（共 ${units.length} 个）`,
      }
    }
    return {
      kind: 'unknown',
      reason: `第 ${n} 个超出范围（共 ${units.length} 个）`,
    }
  }

  // ── 「再来一次 / 重来」──────────────────────────────
  if (/(再来一次|再跑一次|重来|重新开始|重做)/.test(t)) {
    return { kind: 'rerun', reason: '理解为「用上次的输入再来一次」' }
  }

  return { kind: 'unknown', reason: '没识别出要处理哪一段' }
}

/**
 * ★ 中文数字 → 阿拉伯数字
 *
 * ★★ 支持到「百」—— 场景的段落数不会超过几百。
 * ★ 遇到更大的数返回 0（= 不认识 → 走「超出范围」分支）。
 */
export function cnNum(s: string): number {
  const t = (s ?? '').trim()
  if (/^\d+$/.test(t)) return parseInt(t, 10)

  const digits: Record<string, number> = {
    零: 0, 一: 1, 二: 2, 三: 3, 四: 4, 五: 5,
    六: 6, 七: 7, 八: 8, 九: 9,
  }
  const units: Record<string, number> = { 十: 10, 百: 100 }

  let total = 0
  let current = 0
  let hasAny = false

  for (const ch of t) {
    if (ch in digits) {
      current = digits[ch]!
      hasAny = true
    } else if (ch in units) {
      // 「十二」= 10 + 2；「二十」= 2 * 10
      const u = units[ch]!
      total += (current === 0 ? 1 : current) * u
      current = 0
      hasAny = true
    } else {
      return 0
    }
  }
  return hasAny ? total + current : 0
}

// ─────────────────────────────────────────────────────────────
// 会话管理器
// ─────────────────────────────────────────────────────────────

/**
 * ★★★★ 会话管理器 —— **只在内存里，进程结束即消失** ★★★★
 */
export class SessionManager {
  private state: SessionState | null = null

  /**
   * ★ 记录一次运行的完成
   *
   * ★★ 切换场景时**清空**：
   *   「翻译的第 2 段」在「改简历」的场景里**毫无意义** →
   *   → 保留它 = 用户点回翻译场景时看到「上次翻译的第 2 段」，
   *     而那可能已经是几小时前的另一个文件。
   */
  record(
    scenarioId: string,
    result: RunResult,
    projection: SessionProjection,
    input?: Record<string, unknown>,
    /** ★ 投影来源的产出名（用于「沿用旧产出」） */
    sourceName?: string,
  ): void {
    // ★ 场景变了 → 上一轮的一切指代都失效
    if (this.state && this.state.scenarioId !== scenarioId) {
      this.state = null
    }

    const outputs = result.outputs ?? {}
    let units: AddressableUnit[] = []
    try {
      units = projection.extract(outputs)
    } catch {
      // ★ 投影失败**不该**让整次运行失败 ——
      //   会话层是「锦上添花」，不是运行的前提。
      units = []
    }

    this.state = {
      scenarioId,
      lastOutputs: outputs,
      units,
      lastSummary: {
        ok: result.ok,
        stepCount: result.steps?.length ?? 0,
        totalLatencyMs: result.totalLatencyMs,
      },
      lastInput: input,
    }
    // ★ 记下投影来源名 —— 「沿用旧产出」时要用它拿原始数组
    this.sourceName = sourceName ?? ''
  }

  /** 当前会话状态（无则 null） */
  current(): SessionState | null {
    return this.state
  }

  /** 当前会话的可寻址单元 */
  units(): AddressableUnit[] {
    return this.state?.units ?? []
  }

  /** 解析一条后续指令 */
  interpret(text: string): FollowUpIntent {
    return parseFollowUp(text, this.units())
  }

  /**
   * ★ 取某个序号的单元
   */
  unitAt(ordinal: number): AddressableUnit | null {
    return this.state?.units.find((u) => u.ordinal === ordinal) ?? null
  }

  /**
   * ★★★★★ 准备「按单元重跑」所需的参数（第五十轮新增）★★★★★
   *
   * ★★★ 为什么是「准备参数」而不是「直接执行」：
   *   执行需要 **Runner + LLM + IO**（引擎侧的东西），
   *   而 `SessionManager` 是**纯状态层**（不依赖引擎）。
   *   → 分层：会话层算出「要重跑哪一项、沿用哪些」，
   *     由调用方（桥接层）拿这些参数去调 Runner。
   *
   * ★★ 判据：场景必须声明 `session.replayStep`
   *   （「哪个 foreach 步骤负责处理每个单元」）。
   *   → 没声明 → 返回 null → 调用方告知用户「这个场景不支持改单项」。
   *
   * @param ordinal  目标序号（从 1 开始）
   * @param replayStep 场景声明的 replayStep
   */
  prepareUnitReplay(
    ordinal: number,
    replayStep: string | undefined,
  ): {
    ordinal: number
    stepId: string
    previous: unknown
    unit: AddressableUnit
  } | null {
    const unit = this.unitAt(ordinal)
    if (!unit) return null
    if (!replayStep) return null

    // ★ 沿用用的「上一轮产出」= 投影来源的那个产出物
    //   （它就是一个数组，索引与 ordinal-1 对应）
    const state = this.state
    if (!state) return null
    const source = state.lastOutputs[this.sourceName]
    const previous = Array.isArray(source) ? source : undefined

    return { ordinal, stepId: replayStep, previous, unit }
  }

  /**
   * ★ 上一次运行的**投影来源**名（产出物里的那个数组）
   *
   * ★ 为什么单独存：
   *   「沿用旧产出」需要拿到**原始数组**（索引对应单元），
   *   而 `units` 是投影后的结构（带 id/ordinal/summary），
   *   `ref` 字段才是原始单元。
   */
  private sourceName = ''

  /**
   * ★ 清空会话（用户切换场景 / 手动重置）
   *
   * ★ 这是**唯一的**清理入口 —— 因为状态只在内存里，
   *   进程结束自然消失，不需要「清理磁盘」这类操作。
   */
  clear(): void {
    this.state = null
  }

  /**
   * ★★ 会话状态的**可展示摘要**（给界面/诊断用）
   *
   * ★★★ 绝不包含用户内容 ——
   *   只有数字与计数。理由见文件头的隐私红线。
   */
  describe(): {
    hasSession: boolean
    scenarioId?: string
    unitCount: number
    lastOk?: boolean
    lastStepCount?: number
  } {
    if (!this.state) return { hasSession: false, unitCount: 0 }
    return {
      hasSession: true,
      scenarioId: this.state.scenarioId,
      unitCount: this.state.units.length,
      lastOk: this.state.lastSummary?.ok,
      lastStepCount: this.state.lastSummary?.stepCount,
    }
  }
}
