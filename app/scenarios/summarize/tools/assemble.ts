/**
 * ★ 摘要场景的「分组」工具 —— 把 N 个块摘要分成 M 组
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【★★★ 这是本场景撞出的**新框架边界**】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★★ 现有 6 个场景**都没做过「多块产出的综合」**：
 *   code-explain → 逐块解释后**拼接**（不需要综合）
 *   contract     → 一次处理全文
 *   paper        → 逐段润色后**拼接**
 *   translate    → 逐段翻译后**拼接**
 *   resume       → 一次处理
 *   table-analyze→ 一次处理
 *
 * ★★★ 而摘要**必须综合**：
 *   50 页的 PDF → 切成 20 块 → 20 个块摘要 →
 *   → **怎么把 20 个块摘要合成一份连贯的总纲？**
 *
 * ★★★★ 我第一版的设计**错了**（真机 e2e 抓到）：
 *   「中间层的合并由程序拼接」→ 那不是综合，只是拼字符串 →
 *   → 中间层**根本没变短**（还因为加了「【第 N 部分】」前缀而变长）
 *   → 且最终总纲拿到的还是**几十块碎片**，模型无法综合。
 *
 * ★★★ 正确设计（现在的版本）：
 *   第 1 层：逐块摘要（foreach，模型）→ N 个短摘要
 *   第 2 层：**每 5 个块摘要合并成 1 个组概要**（foreach，模型）→ M 个中段概要
 *   第 3 层：M 个组概要 → 1 份总纲（一次 LLM）
 *   → 每层输入长度都受控 → 2B 处理得了。
 *   → ★★ 而且**每一层都是真的综合**，不是拼接。
 *
 * ★★ 为什么「分组」这个纯数据操作要单独一个工具：
 *   它是摘要特有的（每组几个 = 场景决定的）→ 不进平台工具表。
 */

/** 一块的摘要 */
export interface ChunkSummary {
  index: number
  /** 摘要正文 */
  summary: string
  /** 原文位置（0~1） */
  position?: number
}

/** 一组块摘要 */
export interface SummaryGroup {
  /** 组序号（从 1 开始） */
  index: number
  /** 这一组包含的块摘要 */
  members: ChunkSummary[]
}

// ─────────────────────────────────────────────────────────────
// 核心：分组
// ─────────────────────────────────────────────────────────────

/**
 * ★ 把 N 个块摘要分成 M 组
 *
 * @param summaries 块摘要
 * @param maxGroup  每组最多几个
 */
export function groupSummaries(
  summaries: ChunkSummary[],
  maxGroup = 5,
): SummaryGroup[] {
  const parts = (summaries ?? []).filter(
    (s) => s && typeof s.summary === 'string' && s.summary.trim().length > 0,
  )
  if (parts.length === 0) return []

  const size = Math.max(1, maxGroup)
  const groups: SummaryGroup[] = []
  for (let i = 0; i < parts.length; i += size) {
    groups.push({
      index: groups.length + 1,
      members: parts.slice(i, i + size),
    })
  }
  return groups
}

/**
 * ★ 把一组块摘要拼成「喂给合并模型」的输入
 *
 * ★★ 关键：**这一层是模型调用**（场景 manifest 里的 foreach），
 *   所以这里只是把输入准备好 —— 拼字符串是程序的事，
 *   **综合**是模型的事。
 */
export function renderGroupInput(group: SummaryGroup): string {
  return group.members
    .map((m) => `【第 ${m.index} 部分】${m.summary.trim()}`)
    .join('\n')
}

/**
 * ★ 把「各组概要」拼成「喂给总纲模型」的输入
 */
export function renderFinalInput(groupSummariesList: ChunkSummary[]): string {
  return (groupSummariesList ?? [])
    .filter((g) => g && String(g.summary ?? '').trim().length > 0)
    .map((g, i) => `【第 ${i + 1} 大部分】${g.summary.trim()}`)
    .join('\n')
}

// ─────────────────────────────────────────────────────────────
// 渲染成 Markdown
// ─────────────────────────────────────────────────────────────

/**
 * ★ 把「总纲 + 要点 + 事实」渲染成一份 Markdown 摘要
 *
 * ★★ 为什么**由程序渲染**，而不是用模板语法（`{{#each}}`）：
 *   ① 引擎的模板只支持 `{{路径}}` → **不支持循环/条件**
 *     → 列表要么写死，要么由程序拼。
 *   ② 列表是**结构**（哪几条、在第几位）→ 属于程序的活。
 *   ③ 与「程序保证结构、模型负责表达」的分工一致。
 *
 * ★★ 为什么不用「一个字符串字段」让模型自己拼 Markdown：
 *   模型会漏条目、会多加编号、会写出格式不一致的列表。
 *   → 结构由程序定，内容由模型填。
 */
export function renderSummaryMarkdown(
  summary: {
    总纲?: string
    要点?: string[]
    提到的事实?: string[]
  },
  meta?: { chunkCount?: number; totalChars?: number },
): string {
  const lines: string[] = []
  lines.push('# 摘要')
  lines.push('')

  const brief = String(summary['总纲'] ?? '').trim()
  if (brief) {
    lines.push('**总纲**')
    lines.push('')
    lines.push(brief)
    lines.push('')
  }

  const points = Array.isArray(summary['要点']) ? summary['要点'] : []
  if (points.length > 0) {
    lines.push('## 要点')
    lines.push('')
    for (const p of points) {
      const t = String(p ?? '').trim()
      if (t) lines.push(`- ${t}`)
    }
    lines.push('')
  }

  const facts = Array.isArray(summary['提到的事实']) ? summary['提到的事实'] : []
  if (facts.length > 0) {
    lines.push('## 提到的具体事实')
    lines.push('')
    for (const f of facts) {
      const t = String(f ?? '').trim()
      if (t) lines.push(`- ${t}`)
    }
    lines.push('')
  }

  // ★ 页脚：让用户知道这是**怎么来的**（读了多少部分、多少字原文）
  if (meta && (meta.chunkCount ?? 0) > 0) {
    lines.push('---')
    lines.push('')
    lines.push(
      `*共 ${meta.chunkCount} 个部分` +
        (meta.totalChars ? `，${meta.totalChars} 字原文` : '') +
        '。*',
    )
  }

  return lines.join('\n')
}

/**
 * ★ 把「各部分概要」渲染成可读文本（给界面预览与独立文件）
 */
export function renderPartsText(parts: ChunkSummary[]): string {
  const lines: string[] = []
  for (const p of parts) {
    const t = String(p.summary ?? '').trim()
    if (!t) continue
    lines.push(`【第 ${p.index} 部分】`)
    lines.push(t)
    lines.push('')
  }
  return lines.join('\n')
}

// ─────────────────────────────────────────────────────────────
// 工具形态
// ─────────────────────────────────────────────────────────────

/**
 * ★ 分组工具 —— 把块摘要分成组
 *
 * ★ 输出的是「组的数组」，每组含若干块摘要。
 *   → 引擎的 foreach 可以直接遍历它（items 指向这个数组）。
 */
export const groupSummariesTool = async (
  args: Record<string, unknown>,
): Promise<unknown> => {
  const raw = args['summaries']
  const list = Array.isArray(raw) ? raw : []
  const maxGroup = Number(args['maxGroup'] ?? 5)

  const summaries: ChunkSummary[] = list.map((item, i) => {
    const o = (item ?? {}) as Record<string, unknown>
    return {
      index: Number(o['index'] ?? i + 1),
      summary: String(o['summary'] ?? o['摘要'] ?? ''),
      position: typeof o['position'] === 'number' ? o['position'] : undefined,
    }
  })

  if (summaries.length === 0) {
    throw new Error(
      '没有可合并的摘要 —— 上一步没能产出各部分的摘要。\n' +
        '  → 请检查文档是否为空，或稍后重试。',
    )
  }

  const groups = groupSummaries(summaries, maxGroup)
  // ★ 每组带上「喂给合并模型的输入」→ 引擎的 foreach 里能直接用
  return groups.map((g) => ({
    index: g.index,
    members: g.members,
    input: renderGroupInput(g),
    memberCount: g.members.length,
  }))
}

/**
 * ★ 渲染成 Markdown 的工具
 *
 * ★ 入参是「模型写好的结构化摘要」+「元信息」。
 *   → 程序负责排版，模型只负责内容。
 */
export const renderSummaryTool = async (
  args: Record<string, unknown>,
): Promise<unknown> => {
  const raw = args['summary']
  const summary = (raw ?? {}) as {
    总纲?: string
    要点?: string[]
    提到的事实?: string[]
  }
  const chunks = Array.isArray(args['chunks']) ? (args['chunks'] as unknown[]) : []

  return renderSummaryMarkdown(summary, {
    chunkCount: chunks.length,
    totalChars: Number(args['totalChars'] ?? 0) || undefined,
  })
}

/**
 * ★ 渲染「各大部分概要」为**可读文本**的工具
 *
 * ★★ 为什么需要它（实测踩到）：
 *   模板里写 `{{steps.merge_groups.value}}` → 那个值是**数组**
 *   → 引擎的 `stringify()` 对对象走 `JSON.stringify` →
 *   → **模型看到的是 JSON 而不是可读文本** → 写出来的摘要像机器输出。
 *   → ★ 修法：让**工具**把数组拼成可读文本，模板只引用那个字符串。
 *
 * ★★ 这也是「程序保证结构」的一部分：
 *   格式（编号、换行）由程序定，模型只看内容。
 */
export const renderGroupsTextTool = async (
  args: Record<string, unknown>,
): Promise<unknown> => {
  const raw = args['groups']
  const list = Array.isArray(raw) ? raw : []
  const items: ChunkSummary[] = list.map((item, i) => {
    const o = (item ?? {}) as Record<string, unknown>
    return {
      index: Number(o['index'] ?? i + 1),
      summary: String(o['摘要'] ?? o['summary'] ?? ''),
    }
  })
  return renderFinalInput(items)
}

/**
 * ★ 渲染「各部分概要」的工具
 */
export const renderPartsTool = async (
  args: Record<string, unknown>,
): Promise<unknown> => {
  const raw = args['parts']
  const list = Array.isArray(raw) ? raw : []
  const parts: ChunkSummary[] = list.map((item, i) => {
    const o = (item ?? {}) as Record<string, unknown>
    return {
      index: Number(o['index'] ?? i + 1),
      summary: String(o['summary'] ?? o['摘要'] ?? o['组概要'] ?? ''),
      position: typeof o['position'] === 'number' ? o['position'] : undefined,
    }
  })
  return renderPartsText(parts)
}
