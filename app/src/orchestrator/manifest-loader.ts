/**
 * 场景包加载器 —— 把声明式 manifest.yaml 变成可执行的步骤
 *
 * 【为什么需要这个模块】
 *
 * 场景包是「声明式」的：manifest.yaml 里只有步骤的**元信息**，
 * 三样东西要运行时才确定：
 *
 *   1. schema_ref  →  去 schemas/ 读 JSON Schema
 *   2. prompt_ref  →  去 prompts/  读模板文本
 *   3. businessRules[].check → **一段 JS 源码字符串**，要编译成函数
 *
 * 第 3 点是本模块的核心：业务规则写在 YAML 里是为了让场景包作者
 * 不必碰 TypeScript 就能加语义校验。代价是这段代码必须被 eval。
 *
 * 【eval 的安全边界】
 *
 * 这段代码以**场景包作者**为信任边界 —— 不是用户输入。
 * 场景包要么随应用内置，要么来自已签名的第三方包（M4 计划）。
 * 里仍然做了三层收敛，让「手滑写错」不会变成「静默失效」：
 *
 *   ① 编译期捕获语法错误 → 加载时立刻报错，而不是运行时才发现规则没生效
 *   ② 规则函数签名固定为 (value, ctx) => string | null
 *   ③ 执行期捕获异常 → 异常记为 warning 而不是让整个流程崩掉
 *
 * ⚠️ 注意：new Function 拿到的是**宿主环境的全局对象**。
 *   如果将来要支持「用户自己写场景包」，必须换成 QuickJS / Worker 隔离。
 *   这一条已写进 docs/development-plan.md 的风险登记册。
 *
 * 【YAML → TS 的字段映射】
 *
 * manifest.yaml 用 snake_case（`schema_ref` / `prompt_ref` / `schema_name`），
 * 因为它面向「非程序员也能读懂」的声明式场景；
 * TS 侧用 camelCase。两者的转换只在这一处发生。
 */

import { parse as parseYaml } from 'yaml'

import type {
  BusinessRule,
  JSONSchema,
  LLMStep,
  ScenarioManifest,
  Step,
} from './types'
import type { PreflightOptions } from './preflight.ts'
import type { BudgetOptions } from './budget.ts'
import { assertScenarioOffline } from './offline.ts'
import type { ScenarioSource } from './host.ts'
import { basename, isAbsolute, resolve } from './paths.ts'

// ─────────────────────────────────────────────────────────────
// 类型
// ─────────────────────────────────────────────────────────────

/** 已编译好业务规则的 LLM 步骤 */
export interface LoadedLLMStep extends Omit<LLMStep, 'businessRules'> {
  /** 编译后的业务规则 */
  businessRules: CompiledRule[]
  /** 原始 schema（已解析） */
  resolvedSchema: JSONSchema
  /** 原始 prompt 模板文本 */
  resolvedPrompt: string
}

/** 编译后的业务规则 */
export interface CompiledRule extends Omit<BusinessRule, 'check'> {
  check: (value: unknown, ctx?: { upstream?: Record<string, unknown> }) => string | null
  /** 编译时的源码，出错时用于定位 */
  source: string
}

export type LoadedStep = LoadedLLMStep | Step

export interface LoadedScenario {
  /** 场景目录绝对路径 */
  dir: string
  /** 原始 manifest（已解析 YAML） */
  manifest: ScenarioManifest
  /** 步骤（已解析 schema / prompt / 规则） */
  steps: LoadedStep[]
  /** ★★ 输入预检配置（第十八轮新增）—— 从 manifest 的 `preflight:` 段读出 */
  preflight?: PreflightOptions
  /** ★★★ 运行预算配置（第二十二轮新增）—— 从 manifest 的 `budget:` 段读出 */
  budget?: BudgetOptions
}

// ─────────────────────────────────────────────────────────────
// 编译业务规则
// ─────────────────────────────────────────────────────────────

export class RuleCompileError extends Error {
  constructor(ruleId: string, cause: unknown) {
    super(
      `业务规则「${ruleId}」编译失败: ${(cause as Error)?.message ?? String(cause)}\n` +
      `  → check 必须是形如 (value, ctx) => { ... } 的箭头函数表达式。`,
    )
    this.name = 'RuleCompileError'
  }
}

/**
 * 把 YAML 里的 check 源码编译成可调用的函数。
 *
 * ★ 语义陷阱（已在 test_collapse_guard.ts 里踩过一次）：
 *   new Function('value','ctx', 'return (' + src + ')')
 *   返回的是**工厂** —— 调用它拿到的还是那个箭头函数，不是校验结果。
 *   正确做法：工厂**不声明参数**，先无参调用一次拿到函数本体。
 */
export function compileRule(ruleId: string, src: string): CompiledRule {
  let factory: () => CompiledRule['check']
  try {
    factory = new Function(`return (${src})`) as () => CompiledRule['check']
  } catch (e) {
    throw new RuleCompileError(ruleId, e)
  }

  let fn: CompiledRule['check']
  try {
    fn = factory()
  } catch (e) {
    throw new RuleCompileError(ruleId, e)
  }

  if (typeof fn !== 'function') {
    throw new RuleCompileError(ruleId, new Error('check 求值后不是函数'))
  }

  return {
    id: ruleId,
    description: '',
    check: fn,
    source: src,
  }
}

// ─────────────────────────────────────────────────────────────
// 模板变量
// ─────────────────────────────────────────────────────────────

/**
 * 运行时变量表 —— 模板里可以引用的所有名字
 *
 * 命名空间（与 manifest 里的写法一一对应）：
 *   {{input.file}}        运行时输入
 *   {{steps.read_resume.value}}  上游步骤的输出
 *   {{output.path}}       输出参数（如导出路径）
 *
 * ★ 扁平兜底：像 {{raw_text}}、{{target_role}} 这种**不带前缀**的写法，
 *   会在三个命名空间里依次查找（input → steps 的 output 名 → output）。
 *   这是为了兼容 manifest 里已有的 prompt_ref 写法。
 */
export interface TemplateVars {
  input: Record<string, unknown>
  /** 步骤 id → 该步骤的输出变量名 */
  stepOutputs: Record<string, string>
  /** 步骤 id → 该步骤的输出值 */
  stepValues: Record<string, unknown>
  output: Record<string, unknown>
}

export interface TemplateResolution {
  text: string
  /** 没解析到的变量名 */
  missing: string[]
  /**
   * ★★★ 原始值 —— 当模板**整体就是一个占位符**时保留其原始类型
   *
   * ★★★ 第二十一轮新增。这是修一个**真实引擎缺陷**：
   *
   *   缺陷：`script` 步骤的参数渲染只对字符串生效，
   *     `clauses: "{{steps.read_contract.value}}"` 会被
   *     `stringify()` 变成一段 **JSON 字符串**，
   *     而下游工具期望的是**数组** —— 参数类型在步骤之间「变形」了。
   *
   *   ★★ 为什么这个缺陷在 resume-rewrite 里永远不会暴露：
   *     那个场景的 script 步骤参数**全是路径字符串**，
   *     从来没有传递过结构化对象。
   *     → 这就是「一个场景跑通 ≠ 引擎通用」的直接证据。
   *
   * ★ 修法：**整体就是一个占位符**时保留原始类型；
   *   否则仍走 stringify（prompt 模板需要的是文本）。
   *   → 判定依据是「整串 trim 后是否恰好等于一个 {{...}}」。
   */
  raw?: unknown
}

/**
 * ★★★ 按路径取值 —— 支持 `a.b.c` 形式的嵌套访问（第二十一轮新增）
 *
 * ★ 中间任一段不存在就返回 undefined（而不是抛错）：
 *   模板渲染会把它记进 `missing`，由调用方决定是报错还是容忍。
 *
 * ★ 数组下标也支持：`hits.0.ruleName` → 数组第 0 项的 ruleName。
 */
function getPath(root: unknown, path: string[] | string): unknown {
  const segs = Array.isArray(path) ? path : path.split('.').filter((x) => x.length > 0)
  let cur: unknown = root
  for (const seg of segs) {
    if (cur === null || cur === undefined) return undefined
    if (Array.isArray(cur)) {
      const i = Number(seg)
      if (!Number.isInteger(i) || i < 0 || i >= cur.length) return undefined
      cur = cur[i]
      continue
    }
    if (typeof cur !== 'object') return undefined
    cur = (cur as Record<string, unknown>)[seg]
  }
  return cur
}

/**
 * 渲染模板。
 *
 * 未解析到的变量**保留原文**（不替换成空串）——
 * 空串会让模型以为「这里没有值」，比留着 {{xxx}} 让它报错更糟。
 * 同时把缺失名单返回给调用方，用于在执行前就报错。
 */
export function renderTemplate(tpl: string, vars: TemplateVars): TemplateResolution {
  const missing: string[] = []

  // ★★★ 第二十一轮：整串就是一个占位符 → 保留原始类型
  //
  //   这是「script 步骤消费上游结构化输出」的前提。
  //   若不特殊处理，`{{steps.x.value}}` 会被 stringify 成 JSON 字符串。
  const sole = /^\s*\{\{\s*([^}]+?)\s*\}\}\s*$/.exec(tpl)
  if (sole) {
    const key = sole[1]!.trim()
    const v = lookup(key, vars)
    if (v === undefined) {
      missing.push(key)
      return { text: tpl, missing }
    }
    return {
      text: stringify(v),
      missing,
      raw: v,
    }
  }

  const text = tpl.replace(/\{\{\s*([^}]+?)\s*\}\}/g, (_m, expr: string) => {
    const key = expr.trim()
    const v = lookup(key, vars)
    if (v === undefined) {
      missing.push(key)
      return `{{${key}}}`
    }
    return stringify(v)
  })
  return { text, missing }
}

function lookup(key: string, vars: TemplateVars): unknown {
  // 显式命名空间
  if (key.startsWith('input.')) return getPath(vars.input, key.slice('input.'.length))
  if (key.startsWith('output.')) return getPath(vars.output, key.slice('output.'.length))
  if (key.startsWith('steps.')) {
    const rest = key.slice('steps.'.length)
    // ★★★ 按**第一个**点切分步骤 id 与字段路径（第二十一轮修正）
    //
    //   ★ 为什么不能用 lastIndexOf：
    //     `steps.scan_rules.value.hits` 用 lastIndexOf 会切成
    //     stepId=`scan_rules.value` / field=`hits` → 永远找不到。
    //   ★ 步骤 id 是标识符，不含点 → 第一个点就是 id 与路径的分界。
    const dot = rest.indexOf('.')
    if (dot < 0) return undefined
    const stepId = rest.slice(0, dot)
    const remainder = rest.slice(dot + 1)
    if (!(stepId in vars.stepValues)) return undefined

    // ★★★ 支持嵌套路径（steps.<id>.value.<字段>）
    //
    //   为什么需要：
    //     上游步骤的输出常常是**结构化对象**（如规则扫描结果
    //     `{hits, hitCount, highCount}`），
    //     场景作者需要引用它的**某一个字段**，
    //     而不是整个对象 stringify 成一坨 JSON 塞进 prompt。
    //
    //   ★ 没有它的话，「script 产出结构化数据 → LLM 步骤消费其中一部分」
    //     这条用法就没法写 —— 而这正是 contract-review 的核心链路。
    if (!remainder.startsWith('value')) return undefined
    const path = remainder.slice('value'.length).split('.').filter((x) => x.length > 0)
    if (path.length === 0) return vars.stepValues[stepId]
    return getPath(vars.stepValues[stepId], path)
  }

  // 扁平兜底：input 优先，其次步骤的 output 名
  if (key in vars.input) return vars.input[key]
  for (const [stepId, outName] of Object.entries(vars.stepOutputs)) {
    if (outName === key) return vars.stepValues[stepId]
  }
  if (key in vars.output) return vars.output[key]
  return undefined
}

function stringify(v: unknown): string {
  if (typeof v === 'string') return v
  if (v === null || v === undefined) return ''
  if (typeof v === 'object') return JSON.stringify(v)
  return String(v)
}

// ─────────────────────────────────────────────────────────────
// 加载
// ─────────────────────────────────────────────────────────────

export interface LoadOptions {
  /**
   * ★★★ 场景包来源（第十九轮新增）—— **必填**
   *
   * ★ Node 宿：读磁盘上的 app/scenarios/<id>/
   * ★ Tauri 宿主：读构建时打进 bundle 的场景包
   *
   * ★★ 为什么必填而不是「缺省读磁盘」：
   *   缺省读磁盘就意味着 `manifest-loader.ts` 必须 import node:fs，
   *   而这个模块**会被前端直接 import** ——
   *   → Vite 打包失败，或者在 WebView 里运行时报错。
   *
   *   必填 = 每个调用方必须显式声明场景包从哪来，
   *   没有「默认行为」可依赖，也就不会有人不小心走了磁盘路径。
   */
  source: ScenarioSource
  /**
   * 场景根目录（含各场景子目录）
   *
   * ★ 仅用于**拼错误提示里的绝对路径**（用户看得懂）。
   *   真正的读取走 `source`。
   */
  scenariosRoot?: string
}

/**
 * ★★★ 读场景包文件 —— 走宿主源
 *
 * ★ 第十九轮：原来这里是 `readFileSync`（顶层 import node:fs），
 *   这会让整个模块**无法在浏览器里打包** ——
 *   而产品运行时必须能在浏览器里跑。
 *
 * ★ 所以改成走 `ScenarioSource`：
 *   - Node 宿主 → 读磁盘
 *   - Tauri 宿主 → 读构建时打进 bundle 的场景包
 */
async function readMaybe(
  source: ScenarioSource,
  scenarioId: string,
  relPath: string,
): Promise<string | null> {
  try {
    return await source.readText(scenarioId, relPath)
  } catch {
    return null
  }
}

/**
 * 加载单个场景。
 *
 * ★★★ 第十九轮：改为 **async**。
 *
 * ★ 为什么必须改成 async：
 *   场景包来源在两个宿主里形态完全不同 ——
 *     Node 版：读磁盘（同步也能做）
 *     Tauri 版：读构建时打进 bundle 的模块（**必然异步**）
 *   如果保留同步 API，Tauri 宿主就做不到 ——
 *   而这恰恰会逼着人在前端另写一条加载路径，
 *   那就是 R41「定义了但没接线」的变种：**测试跑的是 A，产品跑的是 B**。
 *
 *   ★ 宁可改签名，也不留两条路径。
 *
 * @param scenarioId 场景目录名，如 'resume-rewrite'
 */
export async function loadScenario(
  scenarioId: string,
  opts: LoadOptions,
): Promise<LoadedScenario> {
  const source = opts.source
  const scenariosRoot = opts.scenariosRoot ?? ''
  const dir = isAbsolute(scenarioId)
    ? scenarioId
    : resolve(scenariosRoot, scenarioId)

  const manifestPath = resolve(dir, 'manifest.yaml')
  // ★ 场景在宿主源里的键 —— 通常就是目录名。
  //   用 basename 而不是整个绝对路径：宿主源（Tauri 版）按
  //   `scenarios/<场景id>/<相对路径>` 组织，绝对路径用不上。
  const scenarioKey = basename(dir)
  const raw = await readMaybe(source, scenarioKey, 'manifest.yaml')
  if (raw === null) throw new Error(`场景清单不存在: ${manifestPath}`)

  const doc = parseYaml(raw) as Record<string, unknown>
  if (!doc || typeof doc !== 'object') {
    throw new Error(`场景清单不是合法的 YAML 对象: ${manifestPath}`)
  }

  const manifest = normalizeManifest(doc, manifestPath)

  // ★★★★★ 离线不变量：加载时就校验，不等到运行时
  //
  //   场景声明 `privacy: local-only` 却在某个脚本步骤里用了
  //   能联网的工具 —— 这时**加载就该失败**。
  //
  //   ★ 为什么不能等到运行时：
  //     运行时才发现 → 用户已经点了「开始」，
  //     可能已经跑完了前几步（读到了简历原文）。
  //     加载时发现 → 场景根本进不来，泄密路径被彻底堵死。
  assertScenarioOffline({
    id: manifest.id,
    privacy: manifest.privacy,
    steps: (manifest.steps as Step[]).map((s) => ({
      id: s.id,
      type: s.type,
      tool: s.type === 'script' ? (s as { tool?: string }).tool : undefined,
    })),
  })

  const steps: LoadedStep[] = []
  for (const s of manifest.steps as Step[]) {
    steps.push(await loadStep(s, source, scenarioKey))
  }

  // ★ 输入预检配置（第十八轮新增）
  //
  //   从 manifest 的 `preflight:` 段读出，供 Runner 在流程开始前使用。
  //   解析失败要**明确报错**而不是静默忽略 ——
  //   静默忽略 = 场景作者以为自己配了检查，实际上没有。
  const preflight = parsePreflight(doc['preflight'], manifestPath)

  // ★ 运行预算配置（第二十二轮新增）
  //
  //   从 manifest 的 `budget:` 段读出，供 Runner 使用。
  //   解析失败**明确报错** —— 与 preflight 同样的理由：
  //   静默忽略 = 场景作者以为自己配了预算，实际上没有。
  const budget = parseBudget(doc['budget'], manifestPath)

  return { dir, manifest, steps, preflight, budget }
}

/**
 * 解析 manifest 的 `budget:` 段。
 *
 * ★ 与 preflight 同样的原则：
 *   拼错的配置项如果被静默忽略，用户会以为预算生效了，
 *   而实际上根本没有 —— 这正是我们要消灭的那类「空承诺」。
 *
 * ★ 每一项都要校验为**正数**：
 *   maxSteps: 0 会让流程一步都跑不了，
 *   而它必须是一个「明显的错」而不是「悄悄生效的怪值」。
 */
function parseBudget(raw: unknown, manifestPath: string): BudgetOptions | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`场景清单的 budget 段必须是对象: ${manifestPath}`)
  }
  const o = raw as Record<string, unknown>
  const out: BudgetOptions = {}

  const numericKeys: Array<keyof BudgetOptions> = [
    'totalTokenBudget',
    'maxSteps',
    'maxToolCalls',
    'maxRepeatCalls',
    'perToolCallCap',
  ]

  for (const k of numericKeys) {
    const v = o[k]
    if (v === undefined) continue
    const n = Number(v)
    if (!Number.isFinite(n) || n <= 0) {
      throw new Error(
        `场景清单的 budget.${k} 必须是正数，当前值 ${String(v)}: ${manifestPath}`,
      )
    }
    out[k] = n
  }

  return out
}

/**
 * 解析 manifest 的 `preflight:` 段。
 *
 * ★ 为什么解析失败要报错：
 *   一个拼错的配置项如果被静默忽略，用户会以为检查生效了，
 *   而实际上根本没有 —— 这正是我们要消灭的那类「空承诺」。
 */
function parsePreflight(raw: unknown, manifestPath: string): PreflightOptions | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`场景清单的 preflight 段必须是对象: ${manifestPath}`)
  }
  const o = raw as Record<string, unknown>
  const out: PreflightOptions = {}

  if (o['minChars'] !== undefined) {
    const n = Number(o['minChars'])
    if (!Number.isFinite(n) || n < 0) {
      throw new Error(`场景清单的 preflight.minChars 必须是非负数: ${manifestPath}`)
    }
    out.minChars = n
  }

  if (o['expectExtensions'] !== undefined) {
    const arr = o['expectExtensions']
    if (!Array.isArray(arr) || arr.some((x) => typeof x !== 'string')) {
      throw new Error(`场景清单的 preflight.expectExtensions 必须是字符串数组: ${manifestPath}`)
    }
    out.expectExtensions = arr as string[]
  }

  if (o['expectKeywords'] !== undefined) {
    const arr = o['expectKeywords']
    if (!Array.isArray(arr) || arr.some((x) => typeof x !== 'string')) {
      throw new Error(`场景清单的 preflight.expectKeywords 必须是字符串数组: ${manifestPath}`)
    }
    out.expectKeywords = arr as string[]
  }

  return out
}

/**
 * 列出所有场景 id
 *
 * ★ 第十九轮：改为 async，走宿主源。
 */
export async function listScenarios(opts: LoadOptions): Promise<string[]> {
  return opts.source.listScenarioIds()
}

function normalizeManifest(doc: Record<string, unknown>, path: string): ScenarioManifest {
  const required = ['id', 'name', 'version']
  for (const k of required) {
    if (!doc[k]) throw new Error(`场景清单缺少必填字段「${k}」: ${path}`)
  }
  if (!Array.isArray(doc.steps) || doc.steps.length === 0) {
    throw new Error(`场景清单没有 steps: ${path}`)
  }
  return doc as unknown as ScenarioManifest
}

async function loadStep(
  step: Step,
  source: ScenarioSource,
  scenarioKey: string,
): Promise<LoadedStep> {
  if (step.type === 'llm') {
    // ★ manifest 里是 snake_case（面向非程序员的声明式场景），
    //   TS 侧是 camelCase。转换只在这一处发生。
    const llm = step as LLMStep & {
      schema_ref?: string
      prompt_ref?: string
      schema_name?: string
    }

    const schemaRef = llm.schemaRef ?? llm.schema_ref
    const promptRef = llm.promptRef ?? llm.prompt_ref
    const schemaName = llm.schemaName ?? llm.schema_name

    // schema
    let schema: JSONSchema
    if (schemaRef) {
      const txt = await readMaybe(source, scenarioKey, schemaRef)
      if (txt === null) throw new Error(`schema 文件不存在: ${schemaRef}`)
      schema = JSON.parse(txt) as JSONSchema
    } else if (llm.schema) {
      schema = llm.schema
    } else {
      throw new Error(`LLM 步骤「${llm.id}」既没有 schema 也没有 schema_ref`)
    }

    // prompt
    let prompt: string
    if (promptRef) {
      const txt = await readMaybe(source, scenarioKey, promptRef)
      if (txt === null) throw new Error(`prompt 模板不存在: ${promptRef}`)
      prompt = txt
    } else {
      prompt = llm.user ?? ''
    }

    // 业务规则
    const rules: CompiledRule[] = (llm.businessRules ?? []).map((r) => {
      const src = typeof r.check === 'string' ? r.check : r.check.toString()
      const compiled = compileRule(r.id, src)
      compiled.description = r.description ?? ''
      return compiled
    })

    const {
      schema_ref: _sr,
      prompt_ref: _pr,
      schema_name: _sn,
      ...rest
    } = llm
    return {
      ...rest,
      schema,
      schemaName,
      resolvedSchema: schema,
      resolvedPrompt: prompt,
      businessRules: rules,
    } as LoadedLLMStep
  }

  return step
}

// ─────────────────────────────────────────────────────────────
// 场景路由
// ─────────────────────────────────────────────────────────────

/**
 * 按触发词把用户输入路由到场景。
 *
 * ★ 匹配规则：**最长触发词优先**。
 *   简单遍历会让「简历」抢走「简历改写」，而后者才是用户真正想要的。
 */
export function routeScenario(
  scenarios: { manifest: ScenarioManifest }[],
  input: string,
): ScenarioManifest | null {
  const text = input.toLowerCase()
  let best: { s: ScenarioManifest; len: number } | null = null

  for (const { manifest } of scenarios) {
    for (const trig of manifest.triggers ?? []) {
      const t = trig.toLowerCase()
      if (!text.includes(t)) continue
      if (!best || t.length > best.len) {
        best = { s: manifest, len: t.length }
      }
    }
  }
  return best?.s ?? null
}
