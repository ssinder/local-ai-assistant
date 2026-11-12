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
  check: (value: unknown, ctx?: BusinessRuleContext) => string | null
}

/**
 * ★★★★ 业务规则的上下文（第三十三轮新增）
 *
 * ★★★ 为什么必须补 arrayIndex：
 *   业务规则对**数组**输出逐元素校验时（validateBusiness 的数组分支），
 *   规则只拿到「元素本身」——
 *   → 它无法知道「我是第几个元素」，
 *   → 于是只能拿**所有元素的合并文本**去比对，
 *   → 结果是「张冠李戴」查不出来：
 *     条款 2 的引用即使来自条款 3 的原文，也照样通过。
 *
 *   ★★★ 这不是「理论上可能」—— 这是第三十三轮真机跑出来的：
 *     quote_from_source 的描述写的是「能在**被判定条款**的原文中找到」，
 *     但实现里根本没有「被判定条款」这个概念，
 *     只有一段合并的 raw 文本 → **声明与实现不一致**，
 *     而护栏一旦「看起来在检查、实际查的不是那件事」，
 *     它就退化成了「只会放行的自检」——比没有护栏更危险。
 *
 * ★★★ 修复方式：
 *   数组分支逐元素校验时，把当前下标通过 ctx.arrayIndex 传给规则。
 *   → 规则就能按「第 i 条」精确取到对应的原文。
 *
 * ★ 下标从 0 开始（与数组下标一致），避免「1-based 还是 0-based」的歧义。
 */
export interface BusinessRuleContext {
  /** 上游步骤的输出（跨步骤一致性校验用） */
  upstream?: Record<string, unknown>
  /**
   * ★★★ 当前元素在数组里的下标（0 起）——
   *   只有当本次校验的是数组的某个元素时才有值；
   *   校验对象本身不是数组元素时为 undefined。
   */
  arrayIndex?: number
  /** 当前元素所属数组的长度（便于规则判断「是否最后一项」） */
  arrayLength?: number
}

/** 兼容旧的 name 字段写法 */
type RuleLike = BusinessRule | { name: string; check: (value: unknown) => string | null }

function ruleId(r: RuleLike): string {
  return 'id' in r ? r.id : r.name
}

/**
 * 第 ② 层：schema 校验
 * 校验类型、必填字段、枚举值、额外字段
 *
 * ★★ 第十八轮重写：把「schema 里写了但代码从不看」的关键字全部接上。
 *
 *   重写前只覆盖：type / required / enum / additionalProperties /
 *                maxItems / minLength / maxLength
 *   重写后补齐：minItems / pattern / minimum / maximum /
 *                exclusiveMinimum / exclusiveMaximum / multipleOf /
 *                minProperties / maxProperties /
 *                allOf / anyOf / oneOf / not / type 为数组（null 联合）
 *
 *   ★ 为什么这件事优先级这么高：
 *     一个**从未生效的约束比没有约束更危险**。
 *     场景包作者在 schema 里写了 `pattern`，看到「我写了约束」就放心了，
 *     但代码根本不看它 → 那条约束成了一句空承诺。
 *     而空承诺比诚实地说「我没做这层检查」更糟 ——
 *     它让人以为有保护，实际没有。
 */
export function validateSchema(value: unknown, schema: JSONSchema, path = '$'): ValidationResult {
  const issues: ValidationIssue[] = []

  const check = (val: unknown, sch: JSONSchema, p: string) => {
    // ── 类型 ────────────────────────────────────────────────
    //
    // ★ type 可能是数组形式：`['string','null']` 表示「字符串或 null」。
    //   这是 JSON Schema 的标准语义，之前完全没实现 ——
    //   而它恰好是「这一项没查到就填 null」这类真实需求的标准写法。
    if (sch.type !== undefined) {
      const types = Array.isArray(sch.type) ? sch.type : [sch.type]
      if (!types.some((t) => matchesType(val, t))) {
        issues.push({
          path: p,
          message: `期望 ${types.join(' 或 ')}，实际 ${describeType(val)}`,
          level: 'error',
        })
        return
      }
    }

    // ── 枚举 ────────────────────────────────────────────────
    if (sch.enum && sch.enum.length > 0) {
      if (!sch.enum.includes(val as string | number | boolean)) {
        issues.push({
          path: p,
          message: `值 "${String(val)}" 不在允许的枚举 [${sch.enum.join(', ')}] 中`,
          level: 'error',
        })
      }
    }

    // ── 数值约束（number / integer 都适用）──────────────────
    if (typeof val === 'number') {
      if (sch.minimum !== undefined && val < sch.minimum) {
        issues.push({ path: p, message: `数值 ${val} 小于下限 ${sch.minimum}`, level: 'error' })
      }
      if (sch.maximum !== undefined && val > sch.maximum) {
        issues.push({ path: p, message: `数值 ${val} 超过上限 ${sch.maximum}`, level: 'error' })
      }
      if (sch.exclusiveMinimum !== undefined && val <= sch.exclusiveMinimum) {
        issues.push({ path: p, message: `数值 ${val} 必须大于 ${sch.exclusiveMinimum}`, level: 'error' })
      }
      if (sch.exclusiveMaximum !== undefined && val >= sch.exclusiveMaximum) {
        issues.push({ path: p, message: `数值 ${val} 必须小于 ${sch.exclusiveMaximum}`, level: 'error' })
      }
      if (sch.multipleOf !== undefined && sch.multipleOf > 0) {
        // ★ 用取模的容差判断，避免浮点误差把 0.3 判成不是 0.1 的整数倍
        const ratio = val / sch.multipleOf
        if (Math.abs(ratio - Math.round(ratio)) > 1e-9) {
          issues.push({
            path: p,
            message: `数值 ${val} 必须是 ${sch.multipleOf} 的整数倍`,
            level: 'error',
          })
        }
      }
    }

    // ── 字符串约束 ──────────────────────────────────────────
    if (typeof val === 'string') {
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
      if (sch.pattern !== undefined) {
        // ★ 正则编译失败要**报出来**，不能静默跳过 ——
        //   静默跳过 = 约束形同虚设，而且用户永远不知道。
        try {
          const re = new RegExp(sch.pattern)
          if (!re.test(val)) {
            issues.push({
              path: p,
              message: `内容 "${truncate(val)}" 不符合要求的格式（${sch.pattern}）`,
              level: 'error',
            })
          }
        } catch (e) {
          issues.push({
            path: p,
            message: `schema 的 pattern 正则无效（${sch.pattern}）：${(e as Error).message}`,
            level: 'error',
          })
        }
      }
    }

    // ── 组合关键字 ──────────────────────────────────────────
    //
    // ★ allOf / anyOf / oneOf / not 是「组合约束」——
    //   场景包作者很可能拿它表达「这个字段要么是 A 要么是 B，但绝不是 C」，
    //   而之前代码完全忽略它们。
    if (sch.allOf && sch.allOf.length > 0) {
      for (const sub of sch.allOf) {
        const r = validateSchema(val, sub, p)
        for (const i of r.issues) issues.push(i)
      }
    }
    if (sch.anyOf && sch.anyOf.length > 0) {
      const ok = sch.anyOf.some((sub) => validateSchema(val, sub, p).ok)
      if (!ok) {
        issues.push({
          path: p,
          message: `不满足任何一个候选结构（anyOf，共 ${sch.anyOf.length} 个候选）`,
          level: 'error',
        })
      }
    }
    if (sch.oneOf && sch.oneOf.length > 0) {
      const n = sch.oneOf.filter((sub) => validateSchema(val, sub, p).ok).length
      if (n !== 1) {
        issues.push({
          path: p,
          message: `应恰好满足 1 个候选结构，实际满足 ${n} 个（oneOf）`,
          level: 'error',
        })
      }
    }
    if (sch.not !== undefined) {
      if (validateSchema(val, sch.not, p).ok) {
        issues.push({ path: p, message: `命中了明确禁止的结构（not）`, level: 'error' })
      }
    }

    // ── 按类型分派 ──────────────────────────────────────────
    //
    // ★ 关键：**用实际值判断**，而不是只看 sch.type。
    //   因为 type 可能是数组（联合类型），而组合关键字可能不含 type。
    const actual = actualType(val)

    if (actual === 'object') {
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

      // 字段数量
      const n = Object.keys(obj).length
      if (sch.minProperties !== undefined && n < sch.minProperties) {
        issues.push({
          path: p,
          message: `字段数 ${n} 少于下限 ${sch.minProperties}`,
          level: 'error',
        })
      }
      if (sch.maxProperties !== undefined && n > sch.maxProperties) {
        issues.push({
          path: p,
          message: `字段数 ${n} 超过上限 ${sch.maxProperties}`,
          level: 'error',
        })
      }
    } else if (actual === 'array') {
      const arr = val as unknown[]
      // ★ 数组长度上限 —— 小模型常输出 20 条「工作经历」这种明显异常
      if (sch.maxItems !== undefined && arr.length > sch.maxItems) {
        issues.push({
          path: p,
          message: `数组有 ${arr.length} 项，超过上限 ${sch.maxItems}`,
          level: 'error',
        })
      }
      if (sch.minItems !== undefined && arr.length < sch.minItems) {
        issues.push({
          path: p,
          message: `数组有 ${arr.length} 项，少于下限 ${sch.minItems}`,
          level: 'error',
        })
      }
      if (sch.items) {
        arr.forEach((item, i) => check(item, sch.items!, `${p}[${i}]`))
      }
    } else if (actual === 'string') {
      // 字符串约束已在上面统一处理
    } else if (actual === 'integer' && sch.type === 'integer') {
      // 整数性已在类型判定里处理
    }
  }

  check(value, schema, path)
  return { ok: issues.every((i) => i.level !== 'error'), issues }
}

/** 判断一个值是否匹配某个 JSON Schema 类型名 */
function matchesType(val: unknown, t: string): boolean {
  switch (t) {
    case 'object':
      return typeof val === 'object' && val !== null && !Array.isArray(val)
    case 'array':
      return Array.isArray(val)
    case 'string':
      return typeof val === 'string'
    case 'number':
      return typeof val === 'number' && Number.isFinite(val)
    case 'integer':
      return typeof val === 'number' && Number.isInteger(val)
    case 'boolean':
      return typeof val === 'boolean'
    case 'null':
      return val === null
    default:
      // 未知类型名 → 不判定（不误伤）
      return true
  }
}

/** 值的实际类型名 —— 用于「实际是什么」的错误文案 */
function actualType(val: unknown): string {
  if (val === null) return 'null'
  if (Array.isArray(val)) return 'array'
  if (typeof val === 'number') return Number.isInteger(val) ? 'integer' : 'number'
  return typeof val
}

/** 错误文案里的类型描述 */
function describeType(val: unknown): string {
  if (val === null) return 'null'
  if (Array.isArray(val)) return 'array'
  return typeof val
}

/** 截断长文本，避免错误信息把 prompt 撑爆 */
function truncate(s: string, n = 40): string {
  return s.length > n ? `${s.slice(0, n)}…` : s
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
  ctx?: BusinessRuleContext,
): ValidationResult {
  const issues: ValidationIssue[] = []
  for (const rule of rules) {
    try {
      // ★★★★ 第二十一轮：根数组时**逐元素**校验（第二十一轮新增）
      //
      //   ★ 为什么需要：
      //     场景的 LLM 步骤经常要输出一个**数组**
      //     （如「逐条判定每一份条款」）。
      //     而业务规则的写法是 `value['字段名']` —— 那是**对象**的写法。
      //     对数组直接跑 → 取不到字段 → 规则永远返回「字段为空」→
      //     **无论模型输出什么都会失败**。
      //
      //   ★★★ 这个缺口在 resume-rewrite 里也暴露不了：
      //     那个场景的 LLM 步骤输出的是**对象**，不是数组。
      //     → 又一个「一个场景跑通 ≠ 引擎通用」的实例。
      //
      //   ★ 语义：数组里**每个元素**都要通过；
      //     任一元素不通过 → 报出**具体是第几个**（带下标路径）。
      if (Array.isArray(value)) {
        value.forEach((item, idx) => {
          // ★★★★ 第三十三轮：把下标传给规则（第三十三轮新增）
          //   ★ 规则需要知道「我是第几个元素」才能做逐条对应校验 ——
          //     否则只能拿合并文本比对 → 张冠李戴查不出来。
          const itemCtx: BusinessRuleContext = {
            ...(ctx ?? {}),
            arrayIndex: idx,
            arrayLength: value.length,
          }
          const msg = rule.check(item, itemCtx)
          if (msg) {
            issues.push({
              path: `$[${idx}]`,
              message: `[${ruleId(rule)}] ${msg}`,
              level: 'error',
            })
          }
        })
        continue
      }

      const msg = rule.check(value, ctx)
      if (msg) issues.push({ path: '$', message: `[${ruleId(rule)}] ${msg}`, level: 'error' })
    } catch (e) {
      // ★★★ 第三十二轮修正：校验器异常 = **规则失效** = 校验失败 ★★★
      //
      // ★★★ 原来这里 level 是 'warning' → `ok` 仍是 true → 整条规则**永久失效**：
      //   业务规则是场景作者写在 YAML 里、用 `new Function` 编译的 JS 片段。
      //   规则里一个手滑（比如 `para['body']` 而 `para` 是 undefined）
      //   就会让**整条规则失效**，而流程正常成功、产出照常交付。
      //
      // ★★ 这比「规则报错」危险得多：
      //   报错 = 用户知道出问题了；
      //   静默失效 = 用户拿到一份「通过了长度守恒检查」但实际没检查的结果。
      //   ★ 与项目铁律一致：「护栏失效比没有护栏更危险」。
      //
      // ★ 为什么不能靠「重试」解决：
      //   规则代码里的 bug 不会因为重试而消失 —— 重试只会烧掉 token
      //   然后以「重试耗尽」的形式失败，把「配置错误」伪装成「模型不行」。
      //   → 明确报错，让场景作者去修规则。
      issues.push({
        path: '$',
        message:
          `[${ruleId(rule)}] 校验器异常: ${(e as Error).message}\n` +
          `  → 这条业务规则**已失效**（校验器自身报错），不能算「检查通过」。\n` +
          `  → 请检查场景 manifest 里这条规则的 check 代码。`,
        level: 'error',
      })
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
  ctx?: BusinessRuleContext,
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
