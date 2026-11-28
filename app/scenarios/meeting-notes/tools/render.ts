/**
 * ★ 会议纪要场景的渲染工具 —— 把结构化纪要排版成 Markdown
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【★ 为什么排版由程序做】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★ 引擎的模板只支持 `{{路径}}` → **不支持循环/条件**
 *   → 议题、行动项都是**数组** → 只能由程序拼。
 *
 * ★★ 与「摘要」场景同一个道理：
 *   模型只负责**内容**（议题讲了什么、谁要做什么），
 *   格式（标题、列表、编号）由程序保证 —— 模型自己拼会漏条目、编号乱。
 */

// ─────────────────────────────────────────────────────────────
// 类型
// ─────────────────────────────────────────────────────────────

/** 一个议题 */
export interface Topic {
  标题?: string
  讨论了什么?: string
  结论?: string
}

/** 一个行动项 */
export interface ActionItem {
  负责人?: string
  要做什么?: string
  什么时候之前?: string
}

/** 结构化纪要 */
export interface MeetingNotes {
  议题?: Topic[]
  行动项?: ActionItem[]
  待确认?: string[]
}

// ─────────────────────────────────────────────────────────────
// 渲染
// ─────────────────────────────────────────────────────────────

/**
 * ★ 把结构化纪要渲染成 Markdown
 */
export function renderNotesMarkdown(
  notes: MeetingNotes,
  meta?: { speakers?: string[]; cleanedChars?: number; originalChars?: number },
): string {
  const lines: string[] = []
  lines.push('# 会议纪要')
  lines.push('')

  // ── 议题 ────────────────────────────────────────
  const topics = Array.isArray(notes['议题']) ? notes['议题'] : []
  if (topics.length > 0) {
    lines.push('## 议题')
    lines.push('')
    topics.forEach((t, i) => {
      const title = String(t?.['标题'] ?? '').trim()
      lines.push(`### ${i + 1}. ${title || '（未命名议题）'}`)
      lines.push('')
      const body = String(t?.['讨论了什么'] ?? '').trim()
      if (body) {
        lines.push(body)
        lines.push('')
      }
      const conclusion = String(t?.['结论'] ?? '').trim()
      if (conclusion) {
        lines.push(`**结论：**${conclusion}`)
        lines.push('')
      }
    })
  }

  // ── 行动项 ──────────────────────────────────────
  const actions = Array.isArray(notes['行动项']) ? notes['行动项'] : []
  lines.push('## 行动项')
  lines.push('')
  if (actions.length === 0) {
    lines.push('（会上没有定下明确的待办）')
    lines.push('')
  } else {
    actions.forEach((a, i) => {
      const who = String(a?.['负责人'] ?? '').trim()
      const what = String(a?.['要做什么'] ?? '').trim()
      const when = String(a?.['什么时候之前'] ?? '').trim()
      // ★★ 结构由程序定：编号 + 谁 + 做什么 + 什么时候
      //   → 模型只填内容，不排版。
      const head = who ? `**${who}**` : '**（负责人未明确）**'
      const tail = when ? `（${when}之前）` : ''
      lines.push(`${i + 1}. ${head} ${what}${tail}`)
    })
    lines.push('')
  }

  // ── 待确认 ──────────────────────────────────────
  const questions = Array.isArray(notes['待确认']) ? notes['待确认'] : []
  if (questions.length > 0) {
    lines.push('## 待确认')
    lines.push('')
    for (const q of questions) {
      const t = String(q ?? '').trim()
      if (t) lines.push(`- ${t}`)
    }
    lines.push('')
  }

  // ── 页脚：说明这份纪要的来源 ────────────────────
  const bits: string[] = []
  const speakers = meta?.speakers ?? []
  if (speakers.length > 0) bits.push(`发言人：${speakers.join('、')}`)
  if (meta?.cleanedChars) {
    bits.push(
      `转写 ${meta.originalChars ?? 0} 字（清洗后 ${meta.cleanedChars} 字）`,
    )
  }
  if (bits.length > 0) {
    lines.push('---')
    lines.push('')
    lines.push(`*${bits.join('；')}。*`)
  }

  return lines.join('\n')
}

/**
 * ★ 生成「说话人提示」（给 prompt 用）
 *
 * ★★ 为什么需要：
 *   纪要里最关键的信息是「**谁**要做什么」→
 *   → 告诉模型有哪些说话人，它才知道该把名字填进「负责人」。
 *   → 而且能**减少编造名字**（模型只知道名单上的人）。
 *
 * ★★ 为什么要**条件性**（没有说话人就不写这一行）：
 *   转写里没有「名字：」的标记时 → 提示「转写里出现的说话人：」是空的 →
 *   → 模型可能以为「那我就自己起个名字」→ **编造**。
 *   → 所以没有就**完全不提**这件事。
 */
export function renderSpeakerHint(speakers: string[]): string {
  const list = (speakers ?? []).map((s) => String(s ?? '').trim()).filter(Boolean)
  if (list.length === 0) {
    return '**注意**：转写里没有标出发言人 —— 「负责人」拿不准就留空，不要猜名字。'
  }
  return (
    `**转写里出现的发言人**：${list.join('、')}\n` +
    `→ 「负责人」只能填上面这些名字。原文没说是谁负责的就留空，不要猜。`
  )
}

// ─────────────────────────────────────────────────────────────
// 工具形态
// ─────────────────────────────────────────────────────────────

/** ★ 渲染纪要 */
export const renderNotesTool = async (
  args: Record<string, unknown>,
): Promise<unknown> => {
  const raw = args['notes']
  const notes = (raw ?? {}) as MeetingNotes
  const cleaned = (args['cleaned'] ?? {}) as {
    speakers?: string[]
    cleanedChars?: number
    originalChars?: number
  }
  return renderNotesMarkdown(notes, {
    speakers: cleaned['speakers'],
    cleanedChars: cleaned['cleanedChars'],
    originalChars: cleaned['originalChars'],
  })
}

/**
 * ★ 抽出「各个议题」（给会话投影用）
 *
 * ★★ 为什么需要单独一步：
 *   会话投影需要一个**数组**（可指代的单元），
 *   而 `write_notes` 的产出是整个纪要对象 → 投影取不到数组。
 *   → 把议题数组单独产出一个 → 投影就能指代「第 2 个议题」。
 *
 * ★★ 判据（哪些列算「描述性」）：
 *   议题的「讨论了什么」是**描述**（每条都不同）→ 不参与判重；
 *   「标题」是**标识** → 参与判重。
 */
export const extractTopicsTool = async (
  args: Record<string, unknown>,
): Promise<unknown> => {
  const raw = args['notes']
  const notes = (raw ?? {}) as MeetingNotes
  const topics = Array.isArray(notes['议题']) ? notes['议题'] : []
  return topics.map((t, i) => ({
    index: i + 1,
    标题: String(t?.['标题'] ?? '').trim(),
    讨论了什么: String(t?.['讨论了什么'] ?? '').trim(),
    结论: String(t?.['结论'] ?? '').trim(),
  }))
}

/** ★ 生成说话人提示（给 prompt 用） */
export const speakerHintTool = async (
  args: Record<string, unknown>,
): Promise<unknown> => {
  const cleaned = (args['cleaned'] ?? {}) as { speakers?: string[] }
  return renderSpeakerHint(cleaned['speakers'] ?? [])
}
