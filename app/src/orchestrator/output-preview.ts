/**
 * ★★★ 产出物预览渲染（第三十轮新增）
 *
 * 【这个模块解决什么】
 *
 *   第二十九轮把「逐段改动报告」写成了独立文件，
 *   但界面**只给了路径** ——
 *   → 用户要核对改动，必须先打开文件、翻到对应段落。
 *   → 而「改动报告」存在的全部意义就是**方便核对**。
 *   → 藏起来的报告 = 白做的报告。
 *
 * 【★★★ 为什么单独一个模块，而不是写在 main.ts 里】
 *
 *   ★ main.ts 依赖 DOM，**测不了** ——
 *     而预览渲染恰恰是最容易「静默出错」的地方：
 *     拆块逻辑写错一个字符 → 界面什么都不显示，
 *     而流程「成功」、文件也在、用户却看不到任何改动。
 *   → 抽成纯函数（0 DOM、0 IO）→ 可以直接断言输出的每一行。
 *
 * ★ 与第三十轮其它两个新模块同一原则：
 *   `produced-text.ts`（取文本）、`diff-tools.ts`（算差异）、本模块（渲染预览）
 *   —— **通用能力 → 通用模块**，不混进领域代码或入口代码。
 *
 * 【隐私边界】
 *   预览内容**只渲染在当前界面**，
 *   不上报、不落盘 —— 用量上报的字段白名单里根本没有 outputs。
 */

/** ★ 预览配置 —— 界面声明「我要看哪个产出物」 */
export interface PreviewSpec {
  /** 场景里的输出名（契约名，不是步骤 id） */
  output: string
  /** 面板标题（面向小白） */
  title: string
}

/** ★ HTML 转义 —— 报告内容是**模型生成的**，必须转义后再进 DOM */
export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

/**
 * ★★★ 预览最多显示几个段落块
 *
 * ★ 为什么是 3：
 *   一篇论文可能有几十段，全文塞进界面会淹没重点。
 *   → 预览只给**前几段**，并明确说「完整报告在文件里」。
 *   → 用户要细看自然会去开文件。
 */
const MAX_PREVIEW_BLOCKS = 3

/**
 * ★★★ 每块最多显示几行
 *
 * ★ 为什么是 12：
 *   报告里每块的结构是「标题 / 改动类型 / 字数 / 改了什么（若干行） / 原文 / 改后」。
 *   → 「改了什么」在前，是用户最想看的；
 *   → 「原文 / 改后」是佐证材料，很长，留在文件里。
 */
const MAX_LINES_PER_BLOCK = 12

/**
 * ★★★ 把改动报告拆成「段落块」
 *
 * ★ 报告的格式是：
 *   ```
 *   论文润色改动报告
 *   ========
 *   ...
 *   【第 1 段】正文
 *     改动类型：语言润色
 *     ...
 *   【第 2 段】方法
 *     ...
 *   ```
 *
 * ★ 块的起始标记是「【第 」。
 *   —— 这是一处**格式契约**：报告生成端（paper-tools.ts）写这个标记，
 *   预览端（这里）认这个标记。
 *   ★★★ 两端必须用**同一个**常量 → 见下方 `BLOCK_MARKER`。
 */
const BLOCK_MARKER = '【第 '

/**
 * ★★★ 报告的**结尾标记** —— 段落明细到此为止
 *
 * ★ 为什么需要它：
 *   报告末尾有一段「── 说明 ──」（解释「忽略空格差异」「好不好由校验负责」）。
 *   ★ 那段说明会**跟在最后一个段落块后面**，
 *     拆块时被并进最后一个块 →
 *     预览里就会多出一段「不是改动」的说明文字。
 *   → 在这里截断，段落块才是干净的。
 *
 * ★ 这同样是一处**格式契约**：报告生成端（paper-tools.ts）写这个标记，
 *   预览端（这里）认这个标记。
 */
const BLOCK_END_MARKER = '── 说明 ──'

/**
 * ★★★ 拆分报告 → 段落块数组
 *
 * ★ 第一块是**汇总统计**（在「【第」之前），不是段落块 ——
 *   预览时要用 `startsWith(BLOCK_MARKER)` 过滤掉它。
 *
 * ★ 遇到「── 说明 ──」就**停止** —— 后面的内容不属于任何段落块。
 */
export function splitReportBlocks(report: string): string[][] {
  const blocks: string[][] = []
  let current: string[] = []
  for (const line of report.split('\n')) {
    // ★★★ 到达报告结尾 → 收尾，不再收后面的行
    if (line.startsWith(BLOCK_END_MARKER)) {
      if (current.length > 0) blocks.push(current)
      return blocks
    }
    if (line.startsWith(BLOCK_MARKER) && current.length > 0) {
      blocks.push(current)
      current = [line]
      continue
    }
    current.push(line)
  }
  if (current.length > 0) blocks.push(current)
  return blocks
}

/**
 * ★★★ 取出**有改动的**段落块
 *
 * ★ 为什么按标记过滤而不是「所有块」：
 *   汇总统计块（字数总计、涉及数据段落数…）不是「改动」——
 *   它在文件里已经很清楚了，预览里重复一遍是噪音。
 */
export function pickChangedBlocks(report: string): string[][] {
  return splitReportBlocks(report).filter((b) => b[0]?.startsWith(BLOCK_MARKER) ?? false)
}

/**
 * ★★★ 渲染产出物预览
 *
 * @param spec   预览配置（要展示哪个产出物、面板标题）
 * @param outputs `RunResult.outputs` —— 按输出名索引
 *
 * @returns HTML 片段；**没有可预览的内容时返回空串**（不是 null）
 *
 * ★★★ 为什么返回空串而不是抛错：
 *   「这个场景没有预览」是完全正常的状态（其它场景都没配 previewOutput），
 *   不该让界面报错。
 */
export function renderOutputPreview(
  spec: PreviewSpec | undefined,
  outputs: Record<string, unknown> | undefined,
): string {
  if (!spec) return ''

  const raw = outputs?.[spec.output]
  // ★ 产出物必须是**字符串** —— 结构化产出（如段落数组）不直接渲染
  if (typeof raw !== 'string' || !raw.trim()) return ''

  const changed = pickChangedBlocks(raw)
  if (changed.length === 0) return ''

  const shown = changed.slice(0, MAX_PREVIEW_BLOCKS)

  const body = shown
    .map((b) => {
      const head = b.slice(0, MAX_LINES_PER_BLOCK)
      const truncated = b.length > MAX_LINES_PER_BLOCK
      return (
        `<div class="preview-block">` +
        head.map((l) => `<div class="preview-line">${escapeHtml(l)}</div>`).join('') +
        (truncated
          ? `<div class="preview-line preview-more">…（本段其余内容见文件）</div>`
          : '') +
        `</div>`
      )
    })
    .join('')

  const moreNote =
    changed.length > shown.length
      ? `<div class="preview-more">还有 ${changed.length - shown.length} 段的改动，完整内容见改动报告文件。</div>`
      : ''

  return (
    `<details class="preview" open>` +
    `<summary>${escapeHtml(spec.title)}（${changed.length} 段有改动，点击可收起）</summary>` +
    `<div class="preview-body">${body}${moreNote}</div>` +
    `</details>`
  )
}
