/**
 * ★★★ 第 ③ 层半：结果整体合理性校验（sanity check）★★★
 *
 * 【这一层填的是哪条缝】
 *
 * 现有四层防线：
 *   ① 约束解码    json_schema(strict)  → 语法层面不可能违反
 *   ② schema 校验 类型/枚举/必填/额外字段 → 拦掉 schema 本身不严谨
 *   ③ 业务校验    语义规则            → 拦幻觉
 *   ④ read-after-write 写入后回读校验  → 拦执行失败
 *
 * ★ 真实存在的缝：**「每一项单独看都合法，合起来看是垃圾」**。
 *
 *   具体表现：
 *     - 所有字段都是空字符串 / 空数组 —— schema 全过，业务规则也没覆盖
 *     - 输出长度只有输入的 2%，但内容号称是「完整改写」
 *     - 数组里的元素全是同一个值重复（模型卡住了）
 *     - 必填字段都在，但全是占位符（「待补充」「无」「N/A」「-」）
 *     - 输出里出现了原文完全没有的「结论性断言」（如「该候选人适合该岗位」）
 *
 *   这些错误**不会触发任何现有防线**：
 *     语法合法（① 过）、schema 合规（② 过）、业务规则没写这一条（③ 过）。
 *   → 用户拿到一份「看起来完全正常、实际上什么都没说」的简历。
 *
 * ★★ 为什么这一层对「电脑小白」尤其重要：
 *
 *   小白**没有能力判断 AI 的输出对不对**。
 *   格式错乱他会看出来，但「内容空洞」他看不出来 ——
 *   他只会觉得「这软件没用」，然后放弃。
 *
 *   宁可报错说「这次生成的内容太空，重新生成」，
 *   也不要给一份「全是空字符串但格式完美」的结果。
 *
 * 【设计立场：宁可误报，不可漏报 —— 但要分级】
 *
 *   误报（把好结果判成坏）→ 用户重试一次，结果还是好的，只是慢几秒。
 *   漏报（把坏结果判成好）   → 用户拿到垃圾结果，且**完全不知情**。
 *
 *   → 所以：判定为 error 的条件要**保守且高置信**；
 *     边界情况一律用 warning，交给上层决定要不要拦。
 */

import type { ValidationIssue } from './guard.ts'
import { collectStrings, effectiveLength, isPlaceholderValue } from './sanity-internal.ts'

export interface SanityResult {
  ok: boolean
  issues: ValidationIssue[]
}

// ─────────────────────────────────────────────────────────────
// 常量：占位符词表
// ─────────────────────────────────────────────────────────────

/**
 * ★ 判断一个字符串是否是「填了但等于没填」的占位符
 *
 * 词表定义在 `sanity-internal.ts`（与 preflight.ts 共用），
 * 理由见该文件的注释。
 */
export function isPlaceholder(s: string): boolean {
  return isPlaceholderValue(s)
}

// ─────────────────────────────────────────────────────────────
// 工具函数
// ─────────────────────────────────────────────────────────────

/** 统计值里的叶子节点（标量）总数 */
function countLeaves(v: unknown): number {
  if (v === null || v === undefined) return 0
  if (Array.isArray(v)) return v.reduce<number>((s, x) => s + countLeaves(x), 0)
  if (typeof v === 'object') {
    return Object.values(v as Record<string, unknown>).reduce<number>(
      (s, x) => s + countLeaves(x),
      0,
    )
  }
  return 1
}

/** 把对象拍平成「路径 → 值」的扁平表 */
export function flatten(value: unknown, prefix = '$', out: Record<string, unknown> = {}): Record<string, unknown> {
  if (value === null || typeof value !== 'object') {
    out[prefix] = value
    return out
  }
  if (Array.isArray(value)) {
    value.forEach((item, i) => flatten(item, `${prefix}[${i}]`, out))
    return out
  }
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    flatten(v, `${prefix}.${k}`, out)
  }
  return out
}

// ─────────────────────────────────────────────────────────────
// 各项检查
// ─────────────────────────────────────────────────────────────

/**
 * 检查 ①：整体空洞
 *
 * ★ 判据：**所有叶子节点都没有有效内容**。
 *
 *   schema 说「不能是空字符串」→ 模型写「待补充」
 *   schema 说「数组不能是空的」→ 模型写 [] 但另一个字段写「暂无」
 *   → 每一项单独看都合规，合起来看是零信息。
 *
 * 这是最典型的「错误结果」形态：**格式完美、内容为零**。
 */
export function checkNotHollow(value: unknown): ValidationIssue[] {
  const issues: ValidationIssue[] = []
  const leaves = countLeaves(value)
  if (leaves === 0) {
    issues.push({
      path: '$',
      message: '输出没有任何内容（所有字段都是空值）',
      level: 'error',
    })
    return issues
  }
  const eff = effectiveLength(value)
  if (eff === 0) {
    issues.push({
      path: '$',
      message: `输出内容全为空值或占位符（${leaves} 个字段全部没有有效信息）`,
      level: 'error',
    })
  }
  return issues
}

/**
 * 检查 ②：占位符冒充内容
 *
 * ★ 单独成一项，而不是并进 ① ——
 *   因为它是**局部**问题：整体可能有真内容，但某个关键字段是「待补充」。
 *   这种错误提示要精确到字段，才能让模型针对性重试。
 */
export function checkNoPlaceholders(value: unknown): ValidationIssue[] {
  const issues: ValidationIssue[] = []
  const flat = flatten(value)

  for (const [path, v] of Object.entries(flat)) {
    if (typeof v !== 'string') continue
    const t = v.trim()
    if (t.length === 0) continue
    if (isPlaceholder(t)) {
      issues.push({
        path,
        message: `内容是占位符「${t}」，等于没有填写`,
        level: 'error',
      })
    }
  }
  return issues
}

/**
 * 检查 ③：数组元素重复
 *
 * ★ 小模型「卡住」的典型表现：输出 10 条一模一样的工作经历。
 *   每一项单独看都合法（都是字符串），但整体是退化输出。
 *
 * 判据：同一数组里**非空元素的去重后数量**显著少于总数。
 *   完全重复（去重后 1 个）→ error
 *   大量重复（去重后 < 60%）→ warning
 */
export function checkNoDuplicateFlood(value: unknown): ValidationIssue[] {
  const issues: ValidationIssue[] = []

  const visit = (v: unknown, path: string): void => {
    if (Array.isArray(v)) {
      const items = v.filter((x) => effectiveLength(x) > 0).map((x) => JSON.stringify(x))
      if (items.length >= 3) {
        const uniq = new Set(items)
        if (uniq.size === 1) {
          issues.push({
            path,
            message: `数组有 ${items.length} 项，但内容完全相同（疑似模型卡住重复输出）`,
            level: 'error',
          })
        } else if (uniq.size / items.length < 0.6) {
          issues.push({
            path,
            message: `数组有 ${items.length} 项，但只有 ${uniq.size} 项不同（大量重复）`,
            level: 'warning',
          })
        }
      }
      v.forEach((x, i) => visit(x, `${path}[${i}]`))
      return
    }
    if (v && typeof v === 'object') {
      for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
        visit(x, `${path}.${k}`)
      }
    }
  }

  visit(value, '$')
  return issues
}

/**
 * 检查 ④：输出与输入的规模比例异常
 *
 * ★ 前提：必须能拿到**原始输入**。没有输入时这项检查直接跳过（不是误报）。
 *
 * 判据（保守，避免误报）：
 *   - 输入有实质内容（有效长度 ≥ 200 字）
 *   - 输出有效长度 / 输入有效长度 < 0.05 → error（输出小得离谱）
 *   - 输出有效长度 > 输入有效长度 × 8 → warning（膨胀，可能是复读）
 *
 * ★ 为什么用 0.05 而不是 0.5：
 *   「抽取」类任务输出天然远短于输入（1:10 很正常），
 *   但 1:20 以下就说明模型可能只吐了骨架。
 *   取值偏保守 → 误报少。
 */
export function checkOutputScale(
  value: unknown,
  inputText: string | undefined,
): ValidationIssue[] {
  const issues: ValidationIssue[] = []
  if (!inputText) return issues

  const inLen = effectiveLength(inputText)
  // 输入本身太短 → 没有比例基准可比，跳过
  if (inLen < 200) return issues

  const outLen = effectiveLength(value)
  const ratio = outLen / inLen

  if (ratio < 0.05) {
    issues.push({
      path: '$',
      message: `输出内容只有原文的 ${(ratio * 100).toFixed(1)}%，信息量明显不足（原文 ${inLen} 字 → 输出 ${outLen} 字）`,
      level: 'error',
    })
  } else if (ratio > 8) {
    issues.push({
      path: '$',
      message: `输出内容是原文的 ${ratio.toFixed(1)} 倍，异常膨胀（可能是模型复读）`,
      level: 'warning',
    })
  }
  return issues
}

/**
 * 检查 ⑤：原文字段里凭空多出的「结论性断言」
 *
 * ★ 只在能拿到原文时检查。
 *
 * 判据：输出里出现了**原文完全没有**的关键信息性词汇，且该词属于
 *       「结论 / 评价 / 承诺」类（最适合/不适合/推荐/建议/承诺/保证/一定能）。
 *
 * ★ 为什么只查这一类词：
 *   普通词（公司名、技能名）逐一比对原文成本高，且模型合理地会做改写；
 *   但「保证 / 一定能 / 最适合」这类**结论性断言**是简历里的硬伤 ——
 *   它把模型的主观判断伪装成了对候选人的客观评价。
 *
 * 这类断言**只可能来自模型**，原文里有的话也会被检出 ——
 * 所以额外要求：该词**不在原文中**。
 */
const ASSERTION_WORDS = [
  '最适合', '不适合', '强烈推荐', '推荐入职', '一定能', '保证', '承诺',
  '必然', '绝对可以', '完美匹配', '首选',
]

export function checkNoFabricatedAssertions(
  value: unknown,
  inputText: string | undefined,
): ValidationIssue[] {
  const issues: ValidationIssue[] = []
  if (!inputText) return issues

  const outText = collectStrings(value).join('\n')
  const inText = inputText.replace(/\s+/g, '')

  for (const word of ASSERTION_WORDS) {
    if (outText.includes(word) && !inText.includes(word)) {
      issues.push({
        path: '$',
        message: `输出里出现了原文没有的结论性断言「${word}」—— 模型不应替用户下判断`,
        level: 'error',
      })
    }
  }
  return issues
}

/**
 * 检查 ⑥：所有必填字段都是「同一个值」
 *
 * ★ 小模型的另一种退化：把每个字段都填成同一个字符串。
 *   schema 全过、业务规则大概也没覆盖，但内容毫无意义。
 */
export function checkNoUniformFiller(value: unknown): ValidationIssue[] {
  const issues: ValidationIssue[] = []
  if (!value || typeof value !== 'object' || Array.isArray(value)) return issues

  const flat = flatten(value)
  const vals = Object.entries(flat)
    .filter(([, v]) => typeof v === 'string' && v.trim().length > 0)
    .map(([, v]) => (v as string).trim())

  if (vals.length >= 3) {
    const uniq = new Set(vals)
    if (uniq.size === 1) {
      issues.push({
        path: '$',
        message: `所有 ${vals.length} 个文本字段都是同一个值「${[...uniq][0]}」，疑似退化输出`,
        level: 'error',
      })
    }
  }
  return issues
}

// ─────────────────────────────────────────────────────────────
// 汇总入口
// ─────────────────────────────────────────────────────────────

export interface SanityOptions {
  /** 原始输入文本 —— 有它才能做比例检查与断言检查 */
  inputText?: string
  /** 要跳过哪些检查（按名字） */
  skip?: string[]
}

/** 检查项名字 —— 供 skip 配置与测试引用 */
export const SANITY_CHECKS = {
  hollow: 'hollow',
  placeholder: 'placeholder',
  duplicate: 'duplicate',
  scale: 'scale',
  assertion: 'assertion',
  uniform: 'uniform',
} as const

/**
 * ★ 结果整体合理性校验 —— 汇总入口
 *
 * @param value 模型输出的已解析 JSON
 * @param opts.inputText 原始输入（可选）
 * @param opts.skip 要跳过的检查名
 */
export function checkSanity(value: unknown, opts: SanityOptions = {}): SanityResult {
  const skip = new Set(opts.skip ?? [])
  const issues: ValidationIssue[] = []

  if (!skip.has(SANITY_CHECKS.hollow)) issues.push(...checkNotHollow(value))
  if (!skip.has(SANITY_CHECKS.placeholder)) issues.push(...checkNoPlaceholders(value))
  if (!skip.has(SANITY_CHECKS.duplicate)) issues.push(...checkNoDuplicateFlood(value))
  if (!skip.has(SANITY_CHECKS.uniform)) issues.push(...checkNoUniformFiller(value))
  if (!skip.has(SANITY_CHECKS.scale)) issues.push(...checkOutputScale(value, opts.inputText))
  if (!skip.has(SANITY_CHECKS.assertion)) {
    issues.push(...checkNoFabricatedAssertions(value, opts.inputText))
  }

  return { ok: issues.every((i) => i.level !== 'error'), issues }
}
