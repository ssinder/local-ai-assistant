/**
 * ★★★ 「丢文件进来」→ 分配到场景字段（2026-12-09）★★★
 *
 * ## 为什么需要
 *
 * 改造前用户要：先看 tab 列表 → 找到对的场景 → 点「选择文件」→ 在系统对话框里找文件。
 * 对「我就是想处理这份合同」的人，这三步全是摩擦。
 *
 * → 现在：把文件拖进来（或点一下选文件），系统按**当前场景声明的 accept**
 *   把文件分到对应字段，然后告诉用户「已经可以开始了」或「还差什么」。
 *
 * ## 纪律
 *
 * ★ **只做分配，不做判断**：「这个文件能不能用」由 `file-state.ts` 与控制器说了算；
 *   这里只回答「哪个文件该去哪个字段」。
 * ★ **不确定就不猜**：类型不匹配的文件**不硬塞**，而是明确告诉用户「这个功能不处理它」。
 * ★ 纯函数、不碰 DOM、不碰 node: —— 前端与测试跑同一份。
 */
import { extname } from '../orchestrator/paths.ts'
import { t } from './i18n.ts'
import type { FieldView, ScenarioView } from './scenario-view.ts'

export interface DropPlanInput {
  /** 拖进来 / 选进来的文件绝对路径 */
  files: string[]
  /** 当前（或路由到的）场景；null = 还没有场景 */
  view: ScenarioView | null
  /** 当前已填的值（用来判断「还差什么」） */
  values: Record<string, string>
}

export interface DropAssignment {
  /** 字段名 */
  field: string
  kind: 'file' | 'files'
  paths: string[]
}

export interface DropRejection {
  path: string
  /** unsupported = 这个功能不处理这种格式；no-field = 这个功能不需要文件；no-scenario = 还没选功能 */
  reason: 'unsupported' | 'no-field' | 'no-scenario'
}

export interface DropPlan {
  assignments: DropAssignment[]
  rejected: DropRejection[]
  /** 分配之后**仍然缺的必填字段**（标签） */
  stillMissing: string[]
  /** 是否已经可以运行（缺必填 = 不行） */
  canRun: boolean
  /** 一句话给用户（不甩术语，说清下一步） */
  message: string
}

/**
 * ★ 场景的显示名 —— **必须永不返回空/undefined**（2026-12-11）
 *
 * ★★★ 真机实测：拖放提示里场景名显示成 `undefined` ★★★
 *   根因是模板插值把 `undefined` 直接 `String()` 成了字面量。
 *   → 统一从这里取名：tab → title → id → 兜底文案（i18n），
 *     **任何一条路径都不会把 undefined 漏给用户**。
 */
export function scenarioLabel(view: { tab?: string; title?: string; id?: string } | null): string {
  const pick = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')
  return pick(view?.tab) || pick(view?.title) || pick(view?.id) || t('drop.thisFeature')
}

/** 扩展名归一化：统一小写 + 带点 */
function normExt(e: string): string {
  const s = (e ?? '').trim().toLowerCase()
  if (!s) return ''
  return s.startsWith('.') ? s : `.${s}`
}

/** 字段是否接受这个扩展名（accept 缺省 = 什么都收） */
function acceptsExt(f: FieldView, ext: string): boolean {
  if (!f.accept || f.accept.length === 0) return true
  return f.accept.map(normExt).includes(ext)
}

/** 分配结果对应的「合并后的值」（用于算还缺什么） */
function mergedValues(
  input: DropPlanInput,
  assignments: DropAssignment[],
): Record<string, string> {
  const out: Record<string, string> = { ...(input.values ?? {}) }
  for (const a of assignments) {
    const joined = a.paths.join('\n')
    out[a.field] = a.kind === 'files'
      ? [...new Set([...(out[a.field] ?? '').split('\n').map((s) => s.trim()).filter(Boolean), ...a.paths])].join('\n')
      : joined
  }
  return out
}

/**
 * ★ 把一批文件分配到当前场景的字段。
 *
 * 规则（按优先级）：
 *   1. 必填字段优先于选填字段
 *   2. `files` 字段收走**全部**匹配的文件；`file` 字段只收一个
 *   3. 匹配不上的文件**不硬塞** —— 明确告诉用户「这个功能不处理它」
 */
export function planDrop(input: DropPlanInput): DropPlan {
  const files = [...new Set((input.files ?? []).map((p) => (p ?? '').trim()).filter(Boolean))]
  const view = input.view

  if (!view) {
    return {
      assignments: [],
      rejected: files.map((path) => ({ path, reason: 'no-scenario' as const })),
      stillMissing: [],
      canRun: false,
      message: t('drop.noScenario'),
    }
  }

  const fileFields = view.fields.filter((f) => f.kind === 'file' || f.kind === 'files')
  const remaining = [...files]
  const assignments: DropAssignment[] = []

  // ★ 必填优先：先满足 required，再满足选填
  const ordered = [
    ...fileFields.filter((f) => f.required),
    ...fileFields.filter((f) => !f.required),
  ]

  for (const f of ordered) {
    const matched = remaining.filter((p) => acceptsExt(f, normExt(extname(p))))
    if (matched.length === 0) continue
    const take = f.kind === 'files' ? matched : matched.slice(0, 1)
    assignments.push({ field: f.name, kind: f.kind as 'file' | 'files', paths: take })
    for (const p of take) remaining.splice(remaining.indexOf(p), 1)
  }

  const rejected: DropRejection[] = remaining.map((path) => ({
    path,
    reason: fileFields.length === 0 ? ('no-field' as const) : ('unsupported' as const),
  }))

  const after = mergedValues(input, assignments)
  const stillMissing = view.fields
    .filter((f) => f.required && !(after[f.name] ?? '').trim())
    .map((f) => f.label)

  const canRun = stillMissing.length === 0

  // ── 一句话：说清「发生了什么」+「下一步做什么」──
  const accepted = assignments.reduce((n, a) => n + a.paths.length, 0)
  const parts: string[] = []
  const label = scenarioLabel(view)
  if (accepted > 0) {
    parts.push(t('drop.assigned', { n: accepted, tab: label }))
  }
  if (rejected.length > 0) {
    const exts = [...new Set(rejected.map((r) => normExt(extname(r.path)) || '无扩展名'))].join('、')
    if (fileFields.length === 0) {
      parts.push(t('drop.noField', { tab: label }))
    } else {
      const supported = [...new Set(fileFields.flatMap((f) => f.accept ?? []).map(normExt))]
      parts.push(
        supported.length > 0
          ? t('drop.unsupportedWith', { exts, supported: supported.join('、') })
          : t('drop.unsupported', { exts }),
      )
    }
  }
  if (stillMissing.length > 0) {
    parts.push(t('drop.missing', { fields: stillMissing.join('、') }))
  } else if (accepted > 0) {
    parts.push(t('drop.ready'))
  }

  return {
    assignments,
    rejected,
    stillMissing,
    canRun,
    message: parts.join('，'),
  }
}
