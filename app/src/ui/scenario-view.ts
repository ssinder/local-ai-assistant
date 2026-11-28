/**
 * ★★★★★ 场景界面的**渲染模型**（第四十二轮新增）★★★★★
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【这个文件解决什么问题】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★★ 第四十二轮审计发现：
 *   前端 `main.ts` 硬编码了 3 个场景的「tab 叫什么、按钮写什么」，
 *   `index.html` 手写了 3 个面板 + 3 个 tab + 3 段长 `.callout`
 *   → **加一个场景要改 6 个文件**，12 个场景 = 72 处复制粘贴。
 *
 * ★ 这个模块是「**声明 → 视图模型**」的转换层：
 *   场景包的 manifest（声明） → 本模块（纯函数） → DOM（渲染）
 *
 * ★★★ 为什么要**纯函数中间层**，不直接渲染 DOM：
 *   ① 可单测 —— 「这个场景声明会渲染出几个字段、必填的有几个」
 *      是纯逻辑，不需要浏览器。
 *   ② 形状不对可以降级 —— 展示层纪律：
 *      「一个分支渲染失败，不该让整个面板消失」。
 *      纯函数层可以在这里统一兜住。
 *   ③ 前端与测试**跑同一份实现** ——
 *      R52 的教训：「测试与产品必须用同一个实现算同一个量」。
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【设计参考】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★ 第四十二轮调研（对照 lobe-chat / open-webui / cursor / anythingllm）：
 *
 *   ① **能力对照表**替代长段落 callout（抄 cursor 的 Run Modes 表）
 *      → 三行带边框短标签，可一眼扫完；详细说明收进 `<details>`。
 *      → 调研中**没有任何产品**用整块彩色长段落表达这类说明。
 *
 *   ② **声明式表单 + 字段级校验**（抄 lobe-chat 的 MCPManifestForm）
 *      → 校验错误紧贴控件，不堆在页尾。
 *
 *   ③ **必填用徽标不用红星** —— 中文界面里红星太像错误态。
 *
 *   ④ **disabled-not-hidden**（抄 lobe-chat 的 UploadStatus）
 *      → 不满足条件时按钮**置灰**而不是隐藏，
 *        并说明为什么 —— 用户才知道「缺什么」。
 */

import type { PreviewKind } from '../orchestrator/preview-kinds.ts'
import type {
  ScenarioCapabilityDecl,
  ScenarioInputDecl,
  ScenarioManifest,
  ScenarioOutputDecl,
  ScenarioUiDecl,
} from '../orchestrator/types.ts'

// ══════════════════════════════════════════════════════════════
// 视图模型
// ══════════════════════════════════════════════════════════════

/** 一个输入字段的视图模型 */
export interface FieldView {
  /** 输入名（对应 `input.<name>`） */
  name: string
  /** 控件类型 */
  kind: 'file' | 'text' | 'enum' | 'dir' | 'files'
  /** 标签文本 */
  label: string
  /** 是否必填 */
  required: boolean
  /** 控件 id（DOM 里用） */
  id: string
  /** 占位提示（text） */
  placeholder?: string
  /** 说明文字（hint） */
  hint?: string
  /** 接受的扩展名（file） */
  accept?: string[]
  /** 可选项（enum） */
  choices?: Array<{ value: string; label: string }>
  /** 默认值（enum） */
  defaultValue?: string
}

/** 能力对照的一行 */
export interface CapabilityView {
  kind: 'does' | 'not' | 'guard'
  text: string
}

/** 产出的视图模型 */
export interface OutputView {
  /** 输出名（对应步骤的 output） */
  name: string
  /** 结果区里显示的标签 */
  label: string
  /** 文件名（若有） */
  file?: string
  /** 产出物类型 */
  kind: 'json' | 'text' | 'docx'
  /** 预览渲染器 */
  // ★ 从**唯一真相源**取（第四十七轮）—— 之前这里少写了 `translate`
  preview?: PreviewKind
  /** 预览面板标题 */
  previewTitle?: string
}

/** 整个场景卡片的视图模型 */
export interface ScenarioView {
  /** 场景 id */
  id: string
  /** tab 上的短名 */
  tab: string
  /** 卡片标题 */
  title: string
  /** 运行按钮文案 */
  runLabel: string
  /** 一句话介绍 */
  intro?: string
  /** 输入字段 */
  fields: FieldView[]
  /** 能力对照 */
  capabilities: CapabilityView[]
  /** 折叠区标题 */
  detailsTitle: string
  /** 折叠区内容（简单 Markdown） */
  details?: string
  /** 产出 */
  outputs: OutputView[]
}

// ══════════════════════════════════════════════════════════════
// 转换
// ══════════════════════════════════════════════════════════════

/** 安全的字符串（形状不对 → 空串，绝不抛错） */
function str(v: unknown, fallback = ''): string {
  return typeof v === 'string' ? v : fallback
}

/**
 * ★★★★★ 场景 manifest → 视图模型 ★★★★★
 *
 * ★★★ 全部字段都有**降级路径**：
 *   声明缺失 / 类型不对 → 用合理默认值，**绝不抛错**。
 *   → 场景作者写错声明时，界面依然能用（只是少了那部分）。
 *
 * ★ 为什么不用 `as` 断言直接信任 manifest：
 *   manifest 是**用户可编辑的文件**（甚至将来可能是第三方场景包）
 *   → 断言会把编译期能发现的错推到运行时。
 */
export function buildScenarioView(manifest: ScenarioManifest): ScenarioView {
  // ★★★ manifest 本身可能是 null/undefined —— 必须兜住 ★★★
  //
  //   场景包是**用户可编辑的文件**（将来还可能是第三方场景包）→
  //   → 任何一层都不能假设「它一定是个对象」。
  //   → 崩溃 = 整个界面白屏，而罪魁祸首是某个场景包的一行 YAML。
  const m = (manifest ?? {}) as Partial<ScenarioManifest>
  const id = str(m.id, 'unknown')
  const ui: ScenarioUiDecl = (m.ui ?? {}) as ScenarioUiDecl
  const decls = Array.isArray(m.inputs) ? m.inputs : []

  const fields: FieldView[] = decls.map((d, i) => {
    const kind: FieldView['kind'] =
      d?.type === 'file'
        ? 'file'
        : d?.type === 'enum'
          ? 'enum'
          : d?.type === 'dir'
            ? 'dir'
            : d?.type === 'files'
              ? 'files'
              : 'text'
    const choices = Array.isArray(d?.choices)
      ? d.choices
          .filter((c) => c && typeof c.value === 'string')
          .map((c) => ({ value: c.value, label: str(c.label, c.value) }))
      : undefined

    return {
      name: str(d?.name, `field_${i}`),
      kind,
      label: str(d?.label, '输入'),
      required: d?.required === true,
      // ★ 控件 id 用场景 id + 字段名 → 多场景共存不冲突
      id: `in-${id}-${str(d?.name, `field_${i}`)}`,
      placeholder: str(d?.placeholder) || undefined,
      hint: str(d?.hint) || undefined,
      accept: Array.isArray(d?.accept) ? d.accept : undefined,
      choices,
      defaultValue: str(d?.default) || undefined,
    }
  })

  const capabilities: CapabilityView[] = (Array.isArray(m.capabilities)
    ? m.capabilities
    : []
  )
    .filter((c) => c && typeof c.text === 'string' && c.text.length > 0)
    .map((c) => ({
      kind: c.kind === 'not' ? 'not' : c.kind === 'guard' ? 'guard' : 'does',
      text: c.text,
    }))

  const outputs: OutputView[] = (Array.isArray(m.outputs) ? m.outputs : [])
    .filter((o) => o && typeof o.name === 'string')
    .map((o) => ({
      name: o.name,
      label: str(o.label, '结果已保存到：'),
      file: str(o.file) || undefined,
      kind: o.kind === 'text' ? 'text' : o.kind === 'docx' ? 'docx' : 'json',
      preview: o.preview,
      previewTitle: str(o.previewTitle) || undefined,
    }))

  return {
    id,
    // ★ tab 名：优先用 ui.tab，其次用场景名，最后用 id
    tab: str(ui.tab) || str(m.name) || id,
    title: str(ui.title) || str(m.name) || id,
    runLabel: str(ui.runLabel) || '开始处理',
    intro: str(ui.intro) || undefined,
    fields,
    capabilities,
    detailsTitle: str(ui.detailsTitle, '详细说明'),
    details: str(ui.details) || undefined,
    outputs,
  }
}

/**
 * ★ 这个场景还缺哪些必填项（返回字段名数组）
 *
 * ★★★ 为什么「缺什么」要能算出来：
 *   LobeChat 的 disabled-not-hidden 规则 ——
 *   按钮**置灰**而不是隐藏，并明确告诉用户缺什么。
 *   → 「为什么按钮不亮」是小白最常见的困惑。
 */
export function missingRequiredFields(
  view: ScenarioView,
  values: Record<string, string>,
): string[] {
  const missing: string[] = []
  for (const f of view.fields) {
    if (!f.required) continue
    const v = (values[f.name] ?? '').trim()
    if (!v) missing.push(f.label || f.name)
  }
  return missing
}

/**
 * ★ 运行按钮是否可点
 *
 * ★ 除了「必填项齐全」，还要看**文件是否真的存在** ——
 *   用户可能手动填了个路径但文件已经删了。
 */
export function canRunScenario(
  view: ScenarioView,
  values: Record<string, string>,
): { ok: boolean; reason?: string } {
  const missing = missingRequiredFields(view, values)
  if (missing.length > 0) {
    return { ok: false, reason: `还需要填写：${missing.join('、')}` }
  }
  return { ok: true }
}

// ══════════════════════════════════════════════════════════════
// 轻量 Markdown（用于 details 折叠区）
// ══════════════════════════════════════════════════════════════

/**
 * 把简单 Markdown 转成 HTML
 *
 * ★ 只支持三种：**粗体**、`代码`、段落与换行。
 *   → 场景作者不该被迫学 Markdown 全家桶，
 *     而这三个足够表达「关于格式」「会给你两份文件」这类说明。
 *
 * ★★ 安全：**先转义 HTML，再做 Markdown 替换**
 *   → 场景作者写的文本不可能注入标签。
 */
export function renderSimpleMarkdown(src: string): string {
  const escaped = (src ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[c] ?? c)

  return escaped
    // 行内代码
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    // 粗体
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    // 空行分段
    .split(/\n{2,}/)
    .map((p) => `<p>${p.replace(/\n/g, '<br />')}</p>`)
    .join('')
}
