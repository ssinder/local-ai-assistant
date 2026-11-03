/**
 * 输出守卫 —— 四层防线
 *
 * 核心认知（来自本机实测 docs/benchmarks.md 与
 * research/qwen35-migration-compat.md）：
 *   约束解码只保证「语法合法」，不保证「语义正确」。
 *   把「低风险」写成「高风险」在 JSON 语法上完全合法，必须靠业务校验层拦。
 *
 *   ① 约束解码    json_schema(strict)  → 语法层面不可能违反
 *   ② schema 校验 类型/枚举/必填/额外字段 → 拦掉 schema 本身不严谨
 *   ③ 业务校验    语义规则            → 拦幻觉
 *   ④ read-after-write 写入后回读校验  → 拦执行失败
 *
 * ★ 小模型专项（实测）：
 *   0.8B 模型在「全字段 required」的 schema 下 10/10 凭空造项目；
 *   收敛 required 后 0/10。→ required 不是校验，是强制填满。
 *   语法约束 + 低参数量模型 = 「格式对但语义错」，第 ③ 层不可省。
 */

import type { JSONSchema } from './types'

export interface ValidationIssue {
  path: string
  message: string
  level: 'error' | 'warning'
}

export interface ValidationResult {
  ok: boolean
  issues: ValidationIssue[]
}

/**
 * 业务规则：针对特定场景的语义约束
 *
 * 与 types.ts 的 BusinessRule 同源 —— 此处保留一份是为了让 guard.ts
 * 可以独立使用（测试、脚本场景）。check 的签名保持一致。
 */
export interface BusinessRule {
  /** 规则标识，出错时回灌给模型用 */
  id: string
  /** 人类可读描述 */
  description: string
  /** 返回 null 表示通过，返回字符串表示违规原因 */
  check: (value: unknown, ctx?: { upstream?: Record<string, unknown> }) => string | null
}

/** 兼容旧的 name 字段写法 */
type RuleLike = BusinessRule | { name: string; check: (value: unknown) => string | null }

function ruleId(r: RuleLike): string {
  return 'id' in r ? r.id : r.name
}

/**
 * 第 ② 层：schema 校验
 * 校验类型、必填字段、枚举值、额外字段
 */
export function validateSchema(value: unknown, schema: JSONSchema, path = '$'): ValidationResult {
  const issues: ValidationIssue[] = []

  const check = (val: unknown, sch: JSONSchema, p: string) => {
    if (sch.type === 'object') {
      if (typeof val !== 'object' || val === null || Array.isArray(val)) {
        issues.push({ path: p, message: `期望 object，实际 ${Array.isArray(val) ? 'array' : typeof val}`, level: 'error' })
        return
      }
      const obj = val as Record<string, unknown>

      // 必填字段
      for (const req of sch.required ?? []) {
        if (!(req in obj)) {
          issues.push({ path: `${p}.${req}`, message: `缺少必填字段`, level: 'error' })
        }
      }

      // 字段类型
      for (const [key, sub] of Object.entries(sch.properties ?? {})) {
        if (key in obj) check(obj[key], sub, `${p}.${key}`)
      }

      // 额外字段
      if (sch.additionalProperties === false) {
        const allowed = new Set(Object.keys(sch.properties ?? {}))
        for (const key of Object.keys(obj)) {
          if (!allowed.has(key)) {
            issues.push({
              path: `${p}.${key}`,
              message: `出现 schema 未定义的字段 "${key}"（模型常犯的静默错误）`,
              level: 'error',
            })
          }
        }
      }
    } else if (sch.type === 'array') {
      if (!Array.isArray(val)) {
        issues.push({ path: p, message: `期望 array，实际 ${typeof val}`, level: 'error' })
        return
      }
      // ★ 数组长度上限 —— 小模型常输出 20 条「工作经历」这种明显异常
      if (sch.maxItems !== undefined && val.length > sch.maxItems) {
        issues.push({
          path: p,
          message: `数组有 ${val.length} 项，超过上限 ${sch.maxItems}`,
          level: 'error',
        })
      }
      if (sch.items) {
        val.forEach((item, i) => check(item, sch.items!, `${p}[${i}]`))
      }
    } else if (sch.type === 'string') {
      if (typeof val !== 'string') {
        issues.push({ path: p, message: `期望 string，实际 ${typeof val}`, level: 'error' })
        return
      }
      // ★ 字符串长度约束 —— 「空理由必是编造」这类规则的廉价实现
      if (sch.minLength !== undefined && val.length < sch.minLength) {
        issues.push({
          path: p,
          message: `字符串长度 ${val.length} 小于下限 ${sch.minLength}（空内容通常是模型编造出来的）`,
          level: 'error',
        })
      }
      if (sch.maxLength !== undefined && val.length > sch.maxLength) {
        issues.push({ path: p, message: `字符串长度 ${val.length} 超过上限 ${sch.maxLength}`, level: 'error' })
      }
    } else if (sch.type === 'integer') {
      if (typeof val !== 'number' || !Number.isInteger(val)) {
        issues.push({ path: p, message: `期望 integer，实际 ${typeof val}`, level: 'error' })
        return
      }
    } else if (sch.type === 'number') {
      if (typeof val !== 'number') {
        issues.push({ path: p, message: `期望 number，实际 ${typeof val}`, level: 'error' })
        return
      }
    } else if (sch.type === 'boolean') {
      if (typeof val !== 'boolean') {
        issues.push({ path: p, message: `期望 boolean，实际 ${typeof val}`, level: 'error' })
        return
      }
    }

    // 枚举
    if (sch.enum && sch.enum.length > 0) {
      if (!sch.enum.includes(val as string | number | boolean)) {
        issues.push({
          path: p,
          message: `值 "${String(val)}" 不在允许的枚举 [${sch.enum.join(', ')}] 中`,
          level: 'error',
        })
      }
    }
  }

  check(value, schema, path)
  return { ok: issues.every((i) => i.level !== 'error'), issues }
}

/**
 * 第 ③ 层：业务规则校验
 *
 * ★ ctx.upstream 传入上游步骤的输出，用于跨步骤一致性校验。
 *   例如「改写后简历的工作经历条数 == 抽取阶段的条数」——
 *   只靠单步值无法判断这类错误（步骤 1 已经编造，步骤 2 忠实复制）。
 */
export function validateBusiness(
  value: unknown,
  rules: RuleLike[],
  ctx?: { upstream?: Record<string, unknown> },
): ValidationResult {
  const issues: ValidationIssue[] = []
  for (const rule of rules) {
    try {
      const msg = rule.check(value, ctx)
      if (msg) issues.push({ path: '$', message: `[${ruleId(rule)}] ${msg}`, level: 'error' })
    } catch (e) {
      issues.push({ path: '$', message: `[${ruleId(rule)}] 校验器异常: ${(e as Error).message}`, level: 'warning' })
    }
  }
  return { ok: issues.every((i) => i.level !== 'error'), issues }
}

/**
 * 第 ① + ② 层合并入口：模型输出 → 已校验的值
 *
 * ★ 语义（第六轮修正）：
 *   本函数**永远返回对象**，不返回 null。
 *   判断成功与否请看 `ok` 字段，不要看 `value` 是否为 null ——
 *   因为「value 为 null」和「校验失败」在类型上是两件事，
 *   靠 value 做判断的调用方会在失败时误以为拿到了合法结果。
 *   （第五轮遗留的 runner 就是这么写的，实测导致塌陷检测完全失效。）
 *
 *   ok=false 时，issues 里有具体原因，可直接回灌给模型重试。
 */
export function guardStructured(
  rawContent: string,
  schema: JSONSchema,
  rules: RuleLike[] = [],
  ctx?: { upstream?: Record<string, unknown> },
): { ok: boolean; value: unknown; issues: ValidationIssue[] } {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawContent)
  } catch (e) {
    return {
      ok: false,
      value: null,
      issues: [{ path: '$', message: `JSON 语法错误: ${(e as Error).message}`, level: 'error' }],
    }
  }

  const s = validateSchema(parsed, schema)
  const b = validateBusiness(parsed, rules, ctx)
  const issues = [...s.issues, ...b.issues]

  if (!s.ok || !b.ok) return { ok: false, value: null, issues }
  return { ok: true, value: parsed, issues }
}

/** 把校验问题转成给模型看的纠正提示（用于重试） */
export function issuesToPrompt(issues: ValidationIssue[]): string {
  if (issues.length === 0) return ''
  const lines = issues.map((i) => `- ${i.path}: ${i.message}`)
  return `【上一次输出未通过校验，请修正以下问题】\n${lines.join('\n')}\n请只输出符合要求的 JSON，不要任何解释文字。`
}

/** 第 ④ 层：read-after-write 校验 */
export async function readAfterWrite(
  write: () => Promise<void>,
  read: () => Promise<{ ok: boolean; matches: boolean; detail?: string }>,
): Promise<{ ok: boolean; error?: string }> {
  try {
    await write()
  } catch (e) {
    return { ok: false, error: `写入失败: ${(e as Error).message}` }
  }
  const r = await read()
  if (!r.ok) return { ok: false, error: `写入后回读失败: ${r.detail ?? '未知原因'}` }
  if (!r.matches) {
    return { ok: false, error: `写入后回读校验不匹配: ${r.detail ?? '内容与预期不符'}` }
  }
  return { ok: true }
}
