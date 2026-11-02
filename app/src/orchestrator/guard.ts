/**
 * 输出守卫 —— 四层防线
 *
 * 核心认知（来自本机实测 docs/benchmarks.md）：
 *   约束解码只保证「语法合法」，不保证「语义正确」。
 *   把「低风险」写成「高风险」在 JSON 语法上完全合法，必须靠业务校验层拦。
 *
 *   ① 约束解码    json_schema(strict)  → 语法层面不可能违反
 *   ② schema 校验 类型/枚举/必填/额外字段 → 拦掉 schema 本身不严谨
 *   ③ 业务校验    语义规则            → 拦幻觉
 *   ④ read-after-write 写入后回读校验  → 拦执行失败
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

/** 业务规则：针对特定场景的语义约束 */
export interface BusinessRule {
  name: string
  /** 返回 null 表示通过，返回字符串表示违规原因 */
  check: (value: unknown) => string | null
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
      if (sch.items) {
        val.forEach((item, i) => check(item, sch.items!, `${p}[${i}]`))
      }
    } else if (sch.type === 'string') {
      if (typeof val !== 'string') {
        issues.push({ path: p, message: `期望 string，实际 ${typeof val}`, level: 'error' })
        return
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

/** 第 ③ 层：业务规则校验 */
export function validateBusiness(value: unknown, rules: BusinessRule[]): ValidationResult {
  const issues: ValidationIssue[] = []
  for (const rule of rules) {
    try {
      const msg = rule.check(value)
      if (msg) issues.push({ path: '$', message: `[${rule.name}] ${msg}`, level: 'error' })
    } catch (e) {
      issues.push({ path: '$', message: `[${rule.name}] 校验器异常: ${(e as Error).message}`, level: 'warning' })
    }
  }
  return { ok: issues.every((i) => i.level !== 'error'), issues }
}

/**
 * 第 ① + ② 层合并入口：模型输出 → 已校验的值
 * 返回 null 表示校验不通过，调用方应触发重试
 */
export function guardStructured(
  rawContent: string,
  schema: JSONSchema,
  rules: BusinessRule[] = [],
): { value: unknown; issues: ValidationIssue[] } | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawContent)
  } catch (e) {
    return {
      value: null,
      issues: [{ path: '$', message: `JSON 语法错误: ${(e as Error).message}`, level: 'error' }],
    }
  }

  const s = validateSchema(parsed, schema)
  const b = validateBusiness(parsed, rules)
  const issues = [...s.issues, ...b.issues]

  if (!s.ok || !b.ok) return { value: null, issues }
  return { value: parsed, issues }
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
