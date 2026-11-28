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
// ★ 转义来自**唯一真相源** `orchestrator/html.ts`（第四十七轮）
//   并 re-export 以兼容既有调用点（测试从这里 import escapeHtml）
import { escapeHtml } from './html.ts'
export { escapeHtml }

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

/**
 * ★★★ 合同审查报告预览（第三十四轮新增）
 *
 * ★ 为什么单独一个函数、而不是扩展 renderOutputPreview：
 *   合同报告是**结构化 JSON**（风险点数组 + 一一对应的建议），
 *   而 renderOutputPreview 只处理「字符串 + 按行拆块的论文改动报告」。
 *   硬塞进同一个函数会让两条路径互相污染 —— 展示层纪律是「形状不对就降级」，
 *   分开两个纯函数各自断言，比一个多分支函数可靠。
 *
 * ★ 隐私 / 安全：报告内容是**模型生成的**，每个字段都 escapeHtml 后再进 DOM。
 * ★ 展示层不抛错：形状不对一律返回空串，绝不让整个结果面板消失。
 */
const MAX_CONTRACT_RISKS = 5

interface ContractRisk {
  规则名称?: unknown
  风险描述?: unknown
  依据原文?: unknown
  严重程度?: unknown
}

function asText(v: unknown): string {
  return typeof v === 'string' ? v.trim() : ''
}

export function renderContractReportPreview(raw: unknown): string {
  if (!raw || typeof raw !== 'object') return ''
  const report = raw as Record<string, unknown>
  const hasRisks = '风险点' in report
  const hasSuggestions = '谈判建议' in report
  const hasOverall = '总体评价' in report
  // ★ 至少要有一个报告字段，才算「一份报告」；否则是形状不对（如 {}）
  const looksLikeReport = hasRisks || hasSuggestions || hasOverall
  const risks = Array.isArray(report['风险点']) ? (report['风险点'] as ContractRisk[]) : []
  const suggestions = Array.isArray(report['谈判建议']) ? report['谈判建议'] : []
  const overall = asText(report['总体评价'])

  // ★ 第三十五轮：报告存在但内容全空 ≠ 形状不对。
  //   形状不对（null / 字符串 / {}）→ 空串，不渲染；
  //   但「报告合法、只是没结论」要给一句说明 ——
  //   否则用户拿到空报告、界面只有一行路径，以为没跑成功。
  if (!looksLikeReport) return ''
  if (risks.length === 0 && !overall) {
    return (
      `<details class="preview" open>` +
      `<summary>审查结果（没有可用结论）</summary>` +
      `<div class="preview-body">` +
      `这份报告里没有可展示的结论。可能是合同太短、或没有识别出条款。` +
      `建议换一份更完整的合同再试 —— <strong>这不代表合同一定没有问题</strong>。` +
      `</div></details>`
    )
  }

  const severityClass = (s: string): string =>
    s === '高' ? 'risk-high' : s === '中' ? 'risk-mid' : 'risk-low'

  const shown = risks.slice(0, MAX_CONTRACT_RISKS)
  const rows = shown.map((r, i) => {
    if (!r || typeof r !== 'object') return ''
    const name = asText(r['规则名称'])
    const desc = asText(r['风险描述'])
    const quote = asText(r['依据原文'])
    const sev = asText(r['严重程度'])
    const advice = asText(suggestions[i])
    return (
      `<div class="risk-row">` +
      `<div class="risk-head"><span class="risk-sev ${severityClass(sev)}">${escapeHtml(sev || '未标')}</span>` +
      `<b>${escapeHtml(name || `第 ${i + 1} 条`)}</b></div>` +
      (desc ? `<div class="risk-desc">${escapeHtml(desc)}</div>` : '') +
      (quote ? `<div class="risk-quote">合同原文：${escapeHtml(quote)}</div>` : '') +
      (advice ? `<div class="risk-advice">建议：${escapeHtml(advice)}</div>` : '') +
      `</div>`
    )
  }).join('')

  const moreNote = risks.length > shown.length
    ? `<div class="preview-more">还有 ${risks.length - shown.length} 条风险，完整内容见报告文件。</div>`
    : ''
  const overallHtml = overall ? `<div class="risk-overall">总体评价：${escapeHtml(overall)}</div>` : ''
  const countText = risks.length > 0 ? `（发现 ${risks.length} 条风险）` : ''

  return (
    `<details class="preview" open>` +
    `<summary>审查结果速览${countText}（点击可收起）</summary>` +
    `<div class="preview-body">${overallHtml}${rows}${moreNote}</div>` +
    `</details>`
  )
}

/**
 * ★★★★★ 纯文本产出预览器（第五十轮新增）★★★★★
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【它解决什么问题】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★★ 第四十五轮 `translate` 缺陷的同族：
 *   「产出是纯文本」的场景（代码解释 / 长文摘要 / 会议纪要…）
 *   复用 `changes` 渲染器时，它按「【第 N 段】」标记分块，
 *   而纯文本**没有这个标记** →
 *   → `pickChangedBlocks` 返回空数组 → **预览空白且没有任何报错**。
 *   → 用户看到「成功」但预览区什么都没有。
 *
 * ★★ 为什么加一个**通用**渲染器而不是给每个场景加一个：
 *   所有纯文本场景的渲染需求完全一样：
 *   「显示前若干行 + 说明完整内容在文件里」。
 *   → 一个实现服务所有场景 = 不会漂移
 *     （这正是第四十七轮审计的结论：同一语义只能有一个真相源）。
 *
 * ★★ 与 `changes` 的区别：
 *   - `changes`：按「【第 N 段】」分块，每块是一个「改动」
 *   - `text`：**不分块**，按行显示（纯文本没有天然的块结构）
 */
export function renderTextPreview(
  spec: PreviewSpec | undefined,
  outputs: Record<string, unknown> | undefined,
): string {
  if (!spec) return ''
  const raw = outputs?.[spec.output]

  // ★ 形状不对 → 空串（不渲染）——
  //   与其它渲染器同一纪律：形状不对一律降级，绝不抛错。
  if (typeof raw !== 'string' || !raw.trim()) return ''

  const lines = raw.split('\n')
  const shown = lines.slice(0, MAX_PREVIEW_LINES)
  const truncated = lines.length > MAX_PREVIEW_LINES

  const body = shown
    .map((l) => `<div class="preview-line">${escapeHtml(l)}</div>`)
    .join('')

  const moreNote = truncated
    ? `<div class="preview-more">还有 ${lines.length - MAX_PREVIEW_LINES} 行，完整内容见文件。</div>`
    : ''

  return (
    `<details class="preview" open>` +
    `<summary>${escapeHtml(spec.title)}（${lines.length} 行，点击可收起）</summary>` +
    `<div class="preview-body">${body}${moreNote}</div>` +
    `</details>`
  )
}

/**
 * ★ 纯文本预览最多显示几行
 *
 * ★ 为什么是 30：
 *   纯文本没有块结构，只能按行截断。
 *   30 行 ≈ 一屏多一点 —— 足够用户判断「解释得对不对」，
 *   又不至于把结果区撑爆。
 */
const MAX_PREVIEW_LINES = 30
