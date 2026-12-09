/**
 * ★★★ 场景包安全闸门：纯声明式校验（2026-12-09）★★★
 *
 * ## 为什么必须是**共用**的一份实现
 *
 * 「只收纯声明式场景包」是这个项目开放生态的**安全基石**：
 * 场景包有两个代码执行入口 ——
 *   ① `businessRules[].check` → 一段 JS 源码 → `new Function` 编译
 *   ② `tools[]` → 场景自带模块 → 动态 `import()`
 * 两者都能拿到宿主全局对象 → 外部场景包等于**任意代码执行**。
 *
 * ★★ 之前这份判据只存在于 `scripts/scenario_tool.ts`（Node 脚本），
 *   而**产品侧运行时安装场景包时必须用同一把尺子** ——
 *   两份实现 = 两个真相源 = 迟早一个绿一个漏（本项目反复踩过的坑）。
 *
 * ## ★★★ 2026-12-09 修掉的真实漏洞 ★★★
 *
 * 原实现只遍历**顶层 `manifest.steps`**，**不递归 `foreach` 的 `body`**。
 * 而 `ForEachStep.body` 里放的是完整的 `Step[]` ——
 * 也就是说：一个外部场景包把 `businessRules[].check` 藏在 foreach body 里，
 * **就能绕过整道闸门**。现在递归遍历，并有一条专门的回归测试守着。
 */
export interface PackageViolation {
  /** 位置（给人看，如「步骤「split」.body[0]」） */
  where: string
  /** 是什么 */
  what: string
  /** 为什么拦 + 给贡献者的出路 */
  why: string
}

const WHY_CHECK =
  '★ 外部场景包暂不接受可执行代码（它能访问宿主全局对象）。\n' +
  '    → 改成声明式规则，或把这个场景作为「内置场景」提 PR（走人工审查）'
const WHY_TOOLS =
  '★ 外部场景包暂不接受自带代码模块。\n' +
  '    → 如果这个能力该被所有场景共用，提 PR 到核心仓（走人工审查）'

/** 递归遍历步骤（含 foreach 的 body），收集所有「能执行代码」的声明 */
function walkSteps(steps: unknown, pathPrefix: string, out: PackageViolation[]): void {
  if (!Array.isArray(steps)) return

  steps.forEach((raw, idx) => {
    if (!raw || typeof raw !== 'object') return
    const step = raw as Record<string, unknown>
    const stepId = String(step.id ?? `#${idx + 1}`)
    const where = pathPrefix ? `${pathPrefix} → 步骤「${stepId}」` : `步骤「${stepId}」`

    // ① businessRules[].check（一段 JS 源码）
    const rules = step.businessRules ?? step.business_rules
    if (Array.isArray(rules)) {
      rules.forEach((rule, ridx) => {
        if (!rule || typeof rule !== 'object') return
        const r = rule as Record<string, unknown>
        if (typeof r.check === 'string' && r.check.trim().length > 0) {
          out.push({
            where,
            what: `businessRules[${ridx}].check 是一段 JS 源码`,
            why: WHY_CHECK,
          })
        }
      })
    }

    // ② 步骤自带的 tools（动态 import 的模块）
    if (step.tools !== undefined) {
      const toolList = Array.isArray(step.tools) ? step.tools : [step.tools]
      for (const t of toolList) {
        if (!t || typeof t !== 'object') continue
        const tl = t as Record<string, unknown>
        if (tl.module) {
          out.push({
            where,
            what: `声明了自带工具「${String(tl.name ?? '?')}」`,
            why: WHY_TOOLS,
          })
        }
      }
    }

    // ★★★ 递归 foreach 的 body —— 这里原来是不查的（真实漏洞）★★★
    if (Array.isArray(step.body)) {
      walkSteps(step.body, where, out)
    }
  })
}

/**
 * ★ 一个场景包是否「纯声明式」。
 *
 * @returns 违规列表；**空数组 = 通过**
 */
export function findExecutableDeclarations(manifest: unknown): PackageViolation[] {
  const out: PackageViolation[] = []
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) return out
  const m = manifest as Record<string, unknown>

  walkSteps(m.steps, '', out)

  // ③ 顶层 tools 段
  if (Array.isArray(m.tools) && m.tools.length > 0) {
    out.push({
      where: 'manifest 顶层',
      what: '声明了场景自带工具（tools 段）',
      why: WHY_TOOLS,
    })
  }

  return out
}

/** 是否通过（便捷封装） */
export function isPureDeclarative(manifest: unknown): boolean {
  return findExecutableDeclarations(manifest).length === 0
}
