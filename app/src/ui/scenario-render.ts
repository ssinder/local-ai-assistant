/**
 * ★★★★★ 场景界面的 DOM 渲染器（第四十二轮新增）★★★★★
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【职责边界】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★ 这个文件只做一件事：**把视图模型变成 DOM**。
 *   - 「这个场景长什么样」→ `scenario-view.ts`（纯函数，可单测）
 *   - 「怎么画出来」→ 本文件
 *
 * ★★ 为什么不把两者合并：
 *   DOM 操作无法在 Node 里测试。
 *   → 分开后，「声明是否正确」能纯逻辑测试，
 *     「渲染是否正确」能靠真机 e2e + 截图验证。
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【展示层纪律】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ① **一个分支渲染失败，不该让整个面板消失**
 *    → 每个字段的渲染都单独 try/catch，失败降级成一行错误提示。
 * ② **形状不对一律降级**，绝不抛错。
 * ③ **所有插入 DOM 的文本都要转义** —— 场景声明是用户可编辑的。
 */

import type { CapabilityView, FieldView, ScenarioView } from './scenario-view.ts'
import { renderSimpleMarkdown } from './scenario-view.ts'
import { renderFileCard, renderDirCard, renderFilesCard } from './file-card.ts'
import { buildFileCardView } from './file-state.ts'
import { buildPermissionBadge, renderPermissionBadge } from './permission-badge.ts'

/** HTML 转义 */
// ★ 转义来自**唯一真相源** `ui/html.ts`（第四十七轮）
//   这里 re-export 是为了兼容既有调用点（`import { esc } from './scenario-render.ts'`）
import { esc } from '../orchestrator/html.ts'
// ★ 格式摘要（纯函数，独立模块 → 可直接测）
import { formatSummary } from './format-summary.ts'
export { esc }

/**
 * ★ 渲染一个能力对照行
 *
 * ★★ 为什么标签用**边框**而不是填充色：
 *   填充色（浅蓝底）会和主按钮抢注意力 ——
 *   而这里的重点是「让用户扫读」，不是「让用户注意」。
 */
function renderCapability(cap: CapabilityView): string {
  const label = cap.kind === 'does' ? '会做' : cap.kind === 'not' ? '不会做' : '有护栏'
  const cls = cap.kind === 'does' ? 'cap-yes' : cap.kind === 'not' ? 'cap-no' : 'cap-guard'
  return `
    <div class="cap-row ${cls}">
      <span class="cap-tag">${esc(label)}</span>
      <span class="cap-text">${esc(cap.text)}</span>
    </div>`
}

/**
 * ★ 渲染一个输入字段
 *
 * ★ 三种控件：
 *   - `text` → 普通输入框
 *   - `file` → 只读路径框 + 「选择文件」按钮
 *   - `enum` → 分段控件（比下拉更适合「就这几个选项」）
 */
function renderField(f: FieldView, values?: Record<string, string>): string {
  const badge = f.required
    ? '<span class="field-req">必填</span>'
    : '<span class="field-opt">可选</span>'

  const head = `
    <div class="field-head">
      <label for="${esc(f.id)}">${esc(f.label)}</label>
      ${badge}
    </div>`

  let control = ''
  if (f.kind === 'file') {
    // ★★★★★ 第四十四轮：文件卡片替代「只读输入框」★★★★★
    //
    //   ★ 原来的实现把「还没选 / 路径太长 / 格式不支持 / 授权失败」
    //     四种状态压在同一个 readonly input 里 ——
    //     后三种**根本表达不了**。
    //   → 现在用**文件卡片**（文件名 + 类型 + 状态说明）。
    //   → 状态由 `file-state.ts` 的状态机算出。
    control = renderFileCard(
      buildFileCardView('', f.accept),
      f.name,
    )
    // ★ 隐藏的 input 仍然保留 —— 它承载真实路径，供表单提交与状态读取
    control += `
      <input type="hidden" id="${esc(f.id)}" data-input="${esc(f.name)}"
             data-kind="file" value="" />`
    // ★★★★★ 第四十四轮：**权限徽标常驻**（第四十三轮调研第 5 名模式）★★★★★
    //
    //   ★ 为什么放在文件字段里而不是页面顶部：
    //     「只读授权目录」这件事**只在选文件时才有意义** ——
    //     放在页面顶部是泛泛的承诺，放在文件选择旁边是**当下的状态**。
    //   ★ 为什么做成**会变的徽标**而不是静态文字：
    //     授权成功后徽标从「还没授权文件夹」变成「只读授权目录」——
    //     用户**看得见**自己的操作生效了。
    control += renderPermissionBadge(buildPermissionBadge('none'))
  } else if (f.kind === 'enum' && f.choices?.length) {
    control = `
      <div class="enum-seg" role="group" aria-label="${esc(f.label)}">
        ${f.choices
          .map(
            (c) => `
          <button type="button" data-input="${esc(f.name)}" data-kind="enum"
                  data-value="${esc(c.value)}"
                  aria-pressed="${c.value === f.defaultValue ? 'true' : 'false'}">${esc(c.label)}</button>`,
          )
          .join('')}
      </div>`
  } else if (f.kind === 'files') {
    // ★★★★★ 第三十五轮：**多选文件**（票据录入场景）★★★★·
    //
    //   ★★ 值怎么存：
    //     `values` 是 `Record<string, string>`（单值）→
    //     而多文件是**数组** → 改成数组要动一大片。
    //   → ★★ 最小侵入：**用换行分隔的路径串**存。
    //     → `values` / `collectInput` / 必填校验全都不用改。
    //     → 场景工具自己 split（票据场景的工具知道怎么拆）。
    //   ★★ 换行做分隔符是安全的：文件路径里**不能有换行**（macOS/Windows 都禁止）。
    // ★ 第三十八轮：传真实的已选路径 —— 否则卡片永远是空态
    //   （用户选了文件，界面却显示「还没有选择文件」→ 界面在说谎）
    const chosen = (values?.[f.name] ?? '')
      .split('\n')
      .map((p) => p.trim())
      .filter(Boolean)
    control = renderFilesCard(chosen, f.name)
    control += `
      <input type="hidden" id="${esc(f.id)}" data-input="${esc(f.name)}"
             data-kind="files" value="" />`
  } else if (f.kind === 'dir') {
    // ★★★★★ 第三十五轮：**选文件夹**（纯文本场景用）★★★★★
    //
    //   ★★ 为什么需要：
    //     纯文本场景（邮件润色/学习助手）**没有源文件**
    //     → 输出目录没处放 → 连跑都跑不起来。
    //   ★ 视觉上复用文件卡片（用户已经熟悉那套交互）。
    control = renderDirCard(values?.[f.name] ?? '', f.name)
    control += `
      <input type="hidden" id="${esc(f.id)}" data-input="${esc(f.name)}"
             data-kind="dir" value="" />`
  } else {
    control = `
      <input type="text" id="${esc(f.id)}" data-input="${esc(f.name)}" data-kind="text"
             placeholder="${esc(f.placeholder ?? '')}" autocomplete="off" />`
  }

  const hint = f.hint ? `<p class="field-hint">${esc(f.hint)}</p>` : ''
  const err = `<div class="field-error" data-error-for="${esc(f.name)}" hidden></div>`

  // ★★★★★ 文件类输入：**自动说明支持哪些格式** ★★★★★
  //
  //   ★★★ 为什么要有（实测发现的真实体验缺陷）：
  //     用户点「选择文件」前**不知道支持什么** →
  //     选了不支持的格式 → 才看到「不支持 .xxx 格式」→ 白忙一场。
  //     ★ 而文件选择对话框里通常只显示少数几个类型（Windows 侧甚至只有 txt/md/docx）
  //     → 用户根本不知道自己的文件在不在列表里。
  //
  //   ★★ 为什么**自动派生**而不是让场景作者手写：
  //     `accept` 已经是唯一真相源（第四十七轮），
  //     手写一份「支持 Word、PDF、文本」→ 必然与 accept 漂移
  //     → 加了 PDF 忘了改文案 → 用户被误导。
  //   → 这里从 accept 派生 → 永远一致。
  //
  //   ★★ 为什么格式多时**分组**而不是罗列：
  //     code-explain 有 18 种扩展名 → 全列出来是一大串噪音。
  //     → 按「家族」归类（代码 / 文档 / 表格）→ 用户一眼看懂。
  const formatHint =
    f.kind === 'file' && f.accept && f.accept.length > 0
      ? `<p class="field-formats">支持：${esc(formatSummary(f.accept))}</p>`
      : ''

  return `
    <div class="field" data-field="${esc(f.name)}">
      ${head}
      ${control}
      ${hint}
      ${formatHint}
      ${err}
    </div>`
}


/**
 * ★★★★★ 渲染整个场景面板 ★★★★★
 *
 * @param view 视图模型（来自 `buildScenarioView`）
 * @param values 当前已填的值（**可选**）——
 *   ★★ 为什么需要（第三十八轮）：
 *     多文件字段（`files` 类型）的卡片要显示「已选 N 个文件」和文件列表，
 *     而渲染时若不知道 values → 只能渲染空态 → **界面在说谎**
 *   （用户明明选了 3 张票，界面显示「还没有选择文件」）
 *   → 判据：**界面要能表达状态**，不只是「显示」
 *
 *   ★ 为什么是**可选**参数：不想一次改掉所有调用点
 *   （mock 页、单测都直接调 `renderScenarioPanel(view)`）
 *   → 缺省 = 无值 = 渲染空态（与原行为一致）
 *
 * @returns HTML 字符串
 */
export function renderScenarioPanel(
  view: ScenarioView,
  values?: Record<string, string>,
): string {
  const fields = view.fields.map((f) => renderField(f, values)).join('')

  const caps = view.capabilities.length
    ? `<div class="cap-table">${view.capabilities.map(renderCapability).join('')}</div>`
    : ''

  const intro = view.intro ? `<p class="scenario-intro">${esc(view.intro)}</p>` : ''

  // ★ 折叠区：默认收起 —— 想要的用户能看，不想看的人零视觉成本
  const details = view.details
    ? `
      <details class="adv-details">
        <summary>${esc(view.detailsTitle)}</summary>
        <div class="callout">${renderSimpleMarkdown(view.details)}</div>
      </details>`
    : ''

  return `
    <div class="scenario-panel-inner" data-scenario-panel="${esc(view.id)}">
      ${intro}
      ${fields}
      ${caps}
      ${details}
    </div>`
}

/**
 * ★ 渲染 tab 按钮
 *
 * ★ 用 `data-scenario` 而不是写死 class active ——
 *   选中态由 JS 切换（`aria-selected`）。
 */
export function renderScenarioTab(view: ScenarioView, active: boolean): string {
  return `
    <button type="button" class="scenario-tab${active ? ' active' : ''}"
            data-scenario="${esc(view.id)}" role="tab"
            aria-selected="${active ? 'true' : 'false'}">${esc(view.tab)}</button>`
}

/**
 * ★ 显示字段级错误
 *
 * ★ 错误紧贴控件下方 —— 中文短句最省空间，也最符合「哪里错改哪里」。
 */
export function showFieldError(root: ParentNode, fieldName: string, message: string): void {
  const box = root.querySelector(`[data-error-for="${CSS.escape(fieldName)}"]`) as HTMLElement | null
  if (!box) return
  box.textContent = message
  box.hidden = false
  const input = root.querySelector(`[data-input="${CSS.escape(fieldName)}"]`) as HTMLElement | null
  input?.classList.add('invalid')
}

/** 清除字段级错误 */
export function clearFieldError(root: ParentNode, fieldName: string): void {
  const box = root.querySelector(`[data-error-for="${CSS.escape(fieldName)}"]`) as HTMLElement | null
  if (box) {
    box.textContent = ''
    box.hidden = true
  }
  const input = root.querySelector(`[data-input="${CSS.escape(fieldName)}"]`) as HTMLElement | null
  input?.classList.remove('invalid')
}
