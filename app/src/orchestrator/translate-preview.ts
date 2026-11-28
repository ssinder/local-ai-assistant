/**
 * ★★★★★ 翻译对照表的预览渲染器（第四十五轮新增）★★★★★
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【为什么需要它】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★★ 审计发现：翻译场景声明了 `preview: translate`，
 *   但渲染器**没有这个分支** →
 *   → 落进通用的 `changes` 渲染器 → 它按「【第 N 段】」标记拆块
 *   → 而对照表是 **JSON**（`segments` 数组）→ 拆不出块 → **返回空串**
 *   → 翻译完成后界面**没有任何预览**。
 *
 * ★ 而对照表是翻译场景「用户要核对」的**核心交付物** ——
 *   界面不显示 = 场景的核心价值没交付。
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【为什么单独一个文件】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★ 与 `output-preview.ts` 里的两个渲染器同构，但**数据形状完全不同**：
 *   - `changes`：纯文本，按「【第 N 段】」标记拆
 *   - `contract-report`：对象，风险点数组
 *   - `translate`：对象，`segments` 数组（原文/译文对照）
 *
 * ★ 放同一个文件会让那个文件从「预览渲染器」退化成
 *   「预览渲染器 + 三个场景的形状知识」——
 *   而每个场景的**数据形状知识**应该跟着场景走。
 */

/** 一段对照 */
interface TranslateSegment {
  序号?: number
  原文?: string
  译文?: string
  字符数?: number
}

/** 最多预览多少段（其余提示用户看完整文件） */
const MAX_SEGMENTS = 20

/** 取文本字段 */
function asText(v: unknown): string {
  return typeof v === 'string' ? v : v === undefined || v === null ? '' : String(v)
}

/**
 * ★★★★★ 渲染翻译对照表预览 ★★★★★
 *
 * @param raw 对照表数据（`{ segments: [...], 总段数: N }`）
 */
import { escapeHtml } from './html.ts'

export function renderTranslatePreview(raw: unknown): string {
  // ── 形状不对 → 空串（不渲染）──
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return ''
  const obj = raw as Record<string, unknown>
  const segments = Array.isArray(obj['segments']) ? (obj['segments'] as TranslateSegment[]) : []

  // ★ 对照表**存在但为空** ≠ 形状不对 ——
  //   给一句说明，否则用户看到空面板会以为没跑成功。
  if (segments.length === 0) {
    return (
      `<details class="preview" open>` +
      `<summary>逐段对照（没有可对照的内容）</summary>` +
      `<div class="preview-body">` +
      `这份文档没有分出任何段落，所以没有可对照的内容。` +
      `可能是原文太短，或段落之间没有空行。` +
      `</div></details>`
    )
  }

  const shown = segments.slice(0, MAX_SEGMENTS)
  const rows = shown
    .map((s, i) => {
      if (!s || typeof s !== 'object') return ''
      const src = asText(s['原文'])
      const dst = asText(s['译文'])
      const idx = s['序号'] ?? i + 1
      // ★ 某段没译出来 → 明确标出来，不能让它看起来像「原文被删了」
      const missing = !dst.trim()
      return (
        `<div class="seg-row${missing ? ' missing' : ''}">` +
        `<div class="seg-no">第 ${escapeHtml(idx)} 段</div>` +
        `<div class="seg-pair">` +
        `<div class="seg-cell seg-src"><span class="seg-tag">原文</span>${escapeHtml(src)}</div>` +
        `<div class="seg-cell seg-dst"><span class="seg-tag">译文</span>` +
        (missing ? `<em class="seg-missing">这一段没有译出来</em>` : escapeHtml(dst)) +
        `</div>` +
        `</div></div>`
      )
    })
    .join('')

  const moreNote =
    segments.length > shown.length
      ? `<div class="preview-more">还有 ${segments.length - shown.length} 段，完整内容见对照表文件。</div>`
      : ''

  const total = obj['总段数'] ?? segments.length

  return (
    `<details class="preview" open>` +
    `<summary>逐段对照（共 ${escapeHtml(total)} 段，点击可收起）</summary>` +
    `<div class="preview-body">` +
    rows +
    moreNote +
    `</div></details>`
  )
}
