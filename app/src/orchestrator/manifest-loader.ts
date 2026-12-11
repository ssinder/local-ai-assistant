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

// ★★★ 预编译业务规则（2026-12-11）：产品运行时**只查表、不 eval** ★★★
//   由 gen:rules 从各场景 manifest 生成；守卫 test_compiled_rules 防漂移。
import { COMPILED_RULE_FACTORIES } from './compiled-rules.generated.ts'

import {
  PREVIEW_KIND_VALUES,
  OUTPUT_ROLES,
} from './preview-kinds.ts'
import type {
  BusinessRule,
  ForEachStep,
  JSONSchema,
  LLMStep,
  ScenarioManifest,
  Step,
} from './types'
import type { PreflightOptions } from './preflight.ts'
// ★ 共享的数字规则库（第三十七轮）—— 业务规则通过 RULE_SCOPE 注入使用
import * as numbersModule from './numbers.ts'
import type { BudgetOptions } from './budget.ts'
import {
  assertScenarioOffline,
  type OfflineCheckableStep,
  type ToolNetworkScope,
} from './offline.ts'
import { getPath as stepRefGetPath, resolveStepRef } from './step-ref.ts'
import type { ScenarioSource } from './host.ts'
import type { ScriptTool } from './runner.ts'
import type { ScenarioInputDecl, ScenarioOutputDecl } from './types.ts'
import { basename, isAbsolute, resolve } from './paths.ts'
import {
  checkLoadedScenarioContract,
  formatProductViolations,
} from './scenario-contract.ts'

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
  check: (
    value: unknown,
    ctx?: {
      upstream?: Record<string, unknown>
      /** 第三十三轮新增：当前元素在数组里的下标（0 起） */
      arrayIndex?: number
      /** 第三十三轮新增：当前元素所属数组的长度 */
      arrayLength?: number
    },
  ) => string | null
  /** 编译时的源码，出错时用于定位 */
  source: string
}

/**
 * 已加载的步骤
 *
 * ★ 第二十八轮：`foreach` 的 body 里也要能放 llm 步骤 ——
 *   所以 LoadedStep 的定义要容纳「嵌套了已解析步骤的 foreach」。
 */
export type LoadedStep = LoadedLLMStep | Step | LoadedForEachStep

/**
 * 已加载的 foreach 步骤 —— body 里的步骤都已解析完毕
 */
export interface LoadedForEachStep extends Omit<ForEachStep, 'body'> {
  body: LoadedStep[]
}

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
  /**
   * ★★★★★ 场景自带的工具（第四十二轮新增）★★★★*
   *
   * ★★★ 为什么场景包要能自带工具：
   *   平台工具表里 9 个工具有 **7 个是领域专用**
   *   （合同规则库 / 论文解析 / Word 回写…）——
   *   全部硬编码在引擎里 → **每加一个场景特有能力都要改引擎源码**。
   *   → 12 个场景 = 12 次改引擎。
   *
   * ★★ 场景工具的权限边界**自动**落在 Rust 授权之内：
   *   场景工具拿到的 `ctx.io` 在产品运行时是 Tauri 版，
   *   每次 read/write 都会 `invoke` 到 Rust 的 `perms.check()`。
   *   → 场景工具**绕不过**授权。
   */
  tools?: Record<string, ScriptTool>
  /**
   * ★ 场景工具的**网络能力声明**（按工具名）
   *
   * ★ 未声明 = 视为 `network`（最危险）→ local-only 场景加载失败。
   *   → 白名单语义：忘了声明 = 会被拦住，而不是偷偷联网。
   */
  toolScopes?: Record<string, ToolNetworkScope>
}

// ─────────────────────────────────────────────────────────────
// 编译业务规则
// ─────────────────────────────────────────────────────────────

export class RuleCompileError extends Error {
  constructor(ruleId: string, cause: unknown) {
    // ★★★★ 第五十轮：报出**出错的那一行** ★★★★
    //
    //   ★★★★ 实测踩到的：
    //     我在规则的注释里写了 `#     「负责人不得为空」规则…`
    //     —— `#` 是 **YAML 注释符**，但在 JS 里**不是**注释符
    //     （JS 用 `//`）→ 编译报 "Invalid or unexpected token"。
    //     → 而那个错误**没指出行号** → 我得逐行试才找到。
    //   → 修法：把源码逐行喂给编译器，找出**第一条报错的行**。
    const msg = (cause as Error)?.message ?? String(cause)
    const src = (cause as { source?: string })?.source ?? ''
    let lineHint = ''
    if (src) {
      const lines = src.split('\n')
      for (let i = 0; i < lines.length; i++) {
        const candidate = lines.slice(0, i + 1).join('\n')
        try {
          new Function(`return (${candidate})`)
        } catch (e2) {
          if ((e2 as Error)?.message === msg) {
            lineHint =
              `\n  → 出错在第 ${i + 1} 行：${lines[i]!.trim()}\n` +
              `  → 规则里的注释要用 **//**（JS 的注释符），不是 **#**（YAML 的）`
            break
          }
        }
      }
    }
    super(
      `业务规则「${ruleId}」编译失败: ${msg}\n` +
        `  → check 必须是形如 (value, ctx) => { ... } 的箭头函数表达式。` +
        lineHint,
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
/**
 * ★★★ 注入给业务规则的共享能力（第二十九轮新增）★★★
 *
 * ★ 规则里可以用 `extractDataNumbers(text)` 拿「数据型数字」——
 *   而这份定义在 `paper-tools.ts` 里，与溯源报告用的是**同一个函数**。
 *
 * ★ 为什么用 `with` 注入而不是拼接源码：
 *   拼接源码会把实现**复制进每个规则** → 又变成两份实现。
 */
const RULE_SCOPE: Record<string, unknown> = {
  extractDataNumbers: (text: string): string[] =>
    (text ?? '').match(
      /(?:\d+\.\d+|\d+%|\d+e-?\d+|\d+\s*(?:层|倍|万|亿|个|次|人|元|天|小时|分钟|秒|张|轮|批))/gi,
    ) ?? [],
  // ★★★★★ 第三十七轮：共享的数字规则库 ★★★★★
  //
  //   ★★★★ 为什么要有（审计实测的重复）：
  //     「数字必须原样保留」这条规则在 **4 个场景各写一遍**
  //     （translate / email-polish / summarize ×3 / invoice-booking）
  //     → 而且**每个的判据都略有不同**：
  //       translate 的正则不匹配千分位，summarize 的匹配
  //       translate 还有「中文数量单位要放行」的特殊逻辑，别的场景没有
  //     → 同一份语义**多个真相源** → 必然漂移（第四十七轮的审计结论）。
  //
  //   ★★ 共享的是「**事实性**的底层能力」，不是「方向」：
  //     · extractNumbers      —— 提取数字（千分位规范化）
  //     · isMeaningfulNumber  —— 「这个数字值得校验吗」
  //     · findMissingNumbers  —— 输出**少了**原文哪些数字（防漏译/防改动）
  //     · findExtraNumbers    —— 输出**多了**原文哪些数字（防编造）
  //   → 方向（少了 vs 多了）是**场景语义**，各场景自己选，不强行统一。
  //
  //   ★★ 为什么放引擎的 RULE_SCOPE 而不是只放 `_shared/`：
  //     业务规则是用 `new Function` 编译的 → **不能 import**（见上面的注释）
  //     → 共享函数必须**注入**进来。
  //     而 `numbers.ts` 本身放在**引擎层** → 场景工具也能直接 import 它
  //     → 两处共用**一份真相源**，不存在第二份实现。
  // ★★★ 必须用**具名导入的直接引用**，不能写 `sharedNumbers.xxx` ★★★
  //   → 因为这些函数会被**绑定到规则的作用域**执行（`new Function`），
  //     而那个作用域**没有** `sharedNumbers` 这个变量 →
  //     → ReferenceError: sharedNumbers is not defined
  //   → ★★★ 这是「闭包跨执行上下文」的经典坑：
  //     箭头函数捕获的是**定义处**的模块作用域，
  //     但执行时那个作用域**不在栈上**。
  extractNumbers: numbersModule.extractNumbers,
  isMeaningfulNumber: numbersModule.isMeaningfulNumber,
  findMissingNumbers: numbersModule.findMissingNumbers,
  findExtraNumbers: numbersModule.findExtraNumbers,
  // ★ 给数字加千分位（`1280` → `1,280`）——
  //   用户看到的原文可能是「1,280」，而提取时规范化成了「1280」
  //   → 比对时要**两个形态都试** → 否则误报。
  withThousands: numbersModule.withThousands,
  // ★ 宽松档（第三十七轮）：「小于 100 的整数」当编号/月份/序号 → 不校验
  //   → table-analyze 场景实测踩到的误伤（「缺失了 6 月、7 月」被当成编造数字）
  isLooseNumber: numbersModule.isLooseNumber,
  findExtraNumbersLoose: numbersModule.findExtraNumbersLoose,
  findExtraNumbersLooseNumeric: numbersModule.findExtraNumbersLooseNumeric,
  // ★★ 推断豁免（第三十八轮）：模型自己标了「约」「推算」的数字**不算编造**
  //   → 表格分析场景的核心能力就是推断，把推断判成编造 = 禁掉这个场景
  isMarkedAsInference: numbersModule.isMarkedAsInference,
  findExtraNumbersWithInference: numbersModule.findExtraNumbersWithInference,
  isDerivableNumber: numbersModule.isDerivableNumber,
  findExtraNumbersSmart: numbersModule.findExtraNumbersSmart,
}

/** ★ 共享函数名（守卫用它比对生成文件是否过期） */
export function ruleScopeNames(): string[] {
  return Object.keys(RULE_SCOPE)
}

/**
 * ★★★ 把 YAML 里的 check 源码变成可调用的函数（2026-12-11 改为预编译优先）★★★
 *
 * 顺序：
 *   ① **预编译表**（产品默认）—— 只查表，**不 eval** → CSP 不需要 unsafe-eval
 *   ② 查不到 + **显式** allowRuntimeCompile（仅测试宿主）→ 运行时编译
 *   ③ 查不到 + 没有显式声明 → **明确报错**（绝不静默 eval）
 */
export function compileRule(
  ruleId: string,
  src: string,
  opts?: { allowRuntimeCompile?: boolean },
): CompiledRule {
  let fn: CompiledRule['check']
  try {
    const precompiled = COMPILED_RULE_FACTORIES[src]
    if (precompiled) {
      // ★★★ 预编译路径：工厂直接返回 check 函数本体 ★★★
      fn = precompiled(RULE_SCOPE) as CompiledRule['check']
    } else if (opts?.allowRuntimeCompile) {
      // ★ 仅测试宿主：必须**显式**声明才允许运行时编译
      const sharedNames = Object.keys(RULE_SCOPE).join(', ')
      const factory = new Function(
        '__shared__',
        `const { ${sharedNames} } = __shared__; return (${src})`,
      ).bind(undefined, RULE_SCOPE) as () => CompiledRule['check']
      fn = factory()
    } else {
      throw new Error(
        '这条规则没有预编译版本（产品运行时**不 eval**）。\n' +
          '  → 内置场景：跑 gen:rules 重新生成\n' +
          '  → 第三方场景包：不允许带 businessRules[].check（纯声明式闸门会拦）',
      )
    }
  } catch (e) {
    // ★ 把源码一起带上去 → 错误信息能指出**哪一行**（第五十轮新增）
    throw new RuleCompileError(ruleId, Object.assign(e as Error, { source: src }))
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

/**
 * ★ 仅测试用：允许运行时编译的 compileRule。
 *   ★ 产品路径**绝不**用它（守卫会断言它只被 scripts/ 引用）。
 */
export function compileRuleForTest(ruleId: string, src: string): CompiledRule {
  return compileRule(ruleId, src, { allowRuntimeCompile: true })
}

/** ★ 旧实现保留作对照（勿用）：运行时 new Function 编译 —— 正是它逼着 CSP 开 unsafe-eval */
function _legacyCompileRule(ruleId: string, src: string): CompiledRule {
  let factory: () => CompiledRule['check']
  try {
    // ★★★ 把共享的纯函数**注入**到规则的作用域里（第二十九轮新增）★★★
    //
    //   ★★★ 为什么需要这个：
    //     业务规则是用 `new Function` 编译的 → 它**不能 import**，
    //     所以「数据型数字的正则」如果在 YAML 里写一份、
    //     而溯源报告在 paper-tools.ts 里写一份 → 就是**两份实现**。
    //     → 改一处忘一处 → 数据检查静默失效（R19 的形态）。
    //
    //   ★★ 修法：把纯函数层的实现注入进来，YAML 里直接调用。
    //     → 「一处定义，多处复用」在「无法 import」的约束下依然成立。
    //
    //   ★★★ 注入的是**函数本身**，不是值 ——
    //     正则带 `g` 标志时有 `lastIndex` 状态，
    //     共享同一个正则实例会导致「连续 match 结果不对」。
    //     → 所以注入的是 `extractDataNumbers`（每次新建正则）。
    //   ★★ 用**解构**而不是 `with`：
    //     `with` 在严格模式下是非法的语法，
    //     而 `new Function` 创建的函数是否严格取决于函数体 ——
    //     → 一旦有人给这里加了 `'use strict'`，所有规则会**集体失效**。
    //     → 解构没有这个坑。
    //
    // ★★★★ 第三十七轮：改成**自动注入全部**（不再手写名字列表）★★★·
    //
    //   ★★★★ 为什么（实测踩到的）：
    //     我往 `RULE_SCOPE` 加了 4 个共享函数（数字规则库），
    //     但这里的解构列表**只写了 `extractDataNumbers`** →
    //     → 规则里调 `findMissingNumbers` → **ReferenceError**
    //     → 而这个错误发生在**运行时**（编译期不报错，因为它是自由变量）
    //     → 场景直接失败，报错信息是「xxx is not defined」——
    //       **完全不指向真正的原因**（共享函数没注入）。
    //
    //   ★★ 这与「Runner 新增字段忘了接线」是**同一族**（第四十七轮）：
    //     **新增能力必须同时验证「声明了」与「消费了」**。
    //   → 修法：**自动从 RULE_SCOPE 生成解构列表** → 以后加函数不用再改这里。
    const sharedNames = Object.keys(RULE_SCOPE).join(', ')
    factory = new Function(
      '__shared__',
      `const { ${sharedNames} } = __shared__; return (${src})`,
    ).bind(undefined, RULE_SCOPE) as () => CompiledRule['check']
  } catch (e) {
    // ★ 把源码一起带上去 → 错误信息能指出**哪一行**（第五十轮新增）
    throw new RuleCompileError(ruleId, Object.assign(e as Error, { source: src }))
  }

  let fn: CompiledRule['check']
  try {
    fn = factory()
  } catch (e) {
    throw new RuleCompileError(ruleId, Object.assign(e as Error, { source: src }))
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
 *
 * ★★★ 第二十八轮修正：这个函数搬到 `step-ref.ts` 了。
 *   原因：它和「步骤引用解析」是同一件事（按点分路径取值），
 *   两处各写一份 → 迟早漂移（比如一边支持数组下标、另一边不支持）。
 *   → 统一从 `step-ref.ts` 引入，这里只保留别名以免改动既有调用点。
 */
const getPath = stepRefGetPath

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

  // ★★★ `steps.` 命名空间 —— 交给共享解析器（第二十八轮修正）
  //
  // ★★★ 为什么改用共享解析器（`resolveStepRef`）：
  //   原来的实现**只认步骤 id**：
  //     `if (!(stepId in vars.stepValues)) return undefined`
  //   → 场景里写 `steps.rule_scan.value.hits`（**输出名**）就找不到。
  //
  //   ★★★ 后果（比"看起来不一致"严重）：
  //     模板变量解析失败 → 渲染时记入 `missing` → 步骤直接报错。
  //     而 `items:` / `basedOn:` 走的是另一套解析器 → 两套语义。
  //     → 场景作者要在三个地方记三套规则。
  //
  //   ★★ 修法：**一处定义，三处复用**（`step-ref.ts`）。
  //     现在 `steps.<步骤id>.*` 与 `steps.<输出名>.*` 都能解析，
  //     且与 `items:` / `basedOn:` 的语义完全一致。
  if (key.startsWith('steps.')) {
    return resolveStepRef(key, {
      stepValues: vars.stepValues,
      stepOutputs: vars.stepOutputs,
    })
  }

  // 扁平兜底：input 优先，其次步骤的 output 名
  //
  // ★★★ 第二十八轮修正：整键匹配失败后，要**按路径再试一次**
  //
  //   ★★★ 为什么必须这样（一个真实的引擎缺陷）：
  //     循环变量 `paragraph` 是一个**对象**（含 body / index / chars 等字段）。
  //     场景里写 `{{paragraph.body}}` 想取它的 body 字段 ——
  //     但扁平兜底只做 `key in vars.input`（整键匹配），
  //     而 `paragraph.body` **不是** input 的键 → 找不到 → 报「变量未解析」。
  //
  //   ★★ 后果（很隐蔽）：
  //     这个缺陷在**前两个场景里永远不会暴露** ——
  //     resume-rewrite 的 input 是 `{file, target_role}`（都是字符串），
  //     contract-review 的 input 同样。
  //     → 只有「循环变量是对象」这种新用法才会撞上。
  //     ★ 这正是「一个场景跑通 ≠ 引擎通用」的又一次实例。
  //
  //   ★★ 修法：**先整键，再按路径**。
  //     整键优先是为了不破坏既有语义
  //     （`{{target_role}}` 这种直接引用必须还是拿到字符串本身，
  //      而不是被当成路径去解析）。
  if (key in vars.input) return vars.input[key]
  // ★ 路径解析兜底 —— 支持 `循环变量.字段.子字段`
  if (key.includes('.')) {
    const v = getPath(vars.input, key)
    if (v !== undefined) return v
  }
  for (const [stepId, outName] of Object.entries(vars.stepOutputs)) {
    if (outName === key) return vars.stepValues[stepId]
  }
  // ★★★ 第二十八轮修正：输出名 + 字段路径（`{{paper_split.paragraphs}}`）
  //
  //   ★ 为什么要加这一条：
  //     上面那条只能匹配**整键**（输出名完全相等）。
  //     而「输出名 + 字段路径」是**最自然**的写法 ——
  //     场景作者看到上游产出叫 `paper_split`，
  //     自然会写 `paper_split.bodyParagraphs` 而不是
  //     `steps.split_paper.value.bodyParagraphs`。
  //     → 之前必须写最长的那种，理由还不明显。
  if (key.includes('.')) {
    const v = resolveStepRef(key, {
      stepValues: vars.stepValues,
      stepOutputs: vars.stepOutputs,
    })
    if (v !== undefined) return v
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
  if (raw === null) {
    // ★★★★ 第四十轮：产出 `SCENARIO_NOT_FOUND` 错误码
    //
    // ★ 为什么必须带码：
    //   「找不到场景」与「场景包坏了」是**完全不同**的问题 ——
    //     前者：用户选错了 / 应用安装不全 → 重装或换场景
    //     后者：开发时改了 manifest → 修配置
    //   而过去两者都是一句「场景清单不存在: <绝对路径>」——
    //   用户看到路径根本不知道该干什么。
    //
    // ★★★ 为什么要绝对路径也要保留：
    //   路径对**用户**没用，但对**排障**有用（能直接定位到哪个目录缺文件）。
    //   → 两者都留：码给机器分类，路径给人定位。
    const err = new Error(
      `场景「${scenarioId}」不存在或缺少 manifest.yaml\n` +
      `  → 场景包路径：${manifestPath}\n` +
      `  → 如果你是用户：可能是应用安装不完整，请重新安装。\n` +
      `  → 如果你是开发者：确认 scenarios 目录下确实有「${scenarioId}」这个场景包。`,
    ) as Error & { errorCode?: string }
    err.errorCode = 'SCENARIO_NOT_FOUND'
    throw err
  }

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
  // ★★★★★ 第四十二轮：**先加载场景工具**，再做离线校验 ★★★★★
  //
  //   ★★★ 为什么顺序不能反：
  //     离线校验要判断「这个工具有没有联网能力」——
  //     而**场景自带工具**的网络能力是它**自己声明**的（`network: none`）。
  //     → 如果先做离线校验，场景工具的能力还**不知道**，
  //       会被当成「未登记 = 最危险 = network」→ 误报拦下。
  //
  //   ★★ 这正是「白名单语义」的一个必要代价：
  //     场景工具**必须显式声明**网络能力，否则被当成最危险的那种。
  const { tools, toolScopes } = await loadScenarioTools(
    doc['tools'],
    manifest.id,
    source,
    manifestPath,
  )

  assertScenarioOffline({
    id: manifest.id,
    privacy: manifest.privacy,
    // ★ 场景自带工具的网络能力（第四十二轮）
    toolScopes,
    // ★★★★★ 第四十二轮：**递归**展开 foreach.body ★★★★★
    //
    //   ★★★ 原来的漏洞（实测确认）：
    //     这里只映射**顶层**步骤 → `foreach.body` 里的脚本步骤**完全没被检查**。
    //     → `local-only` 场景能在循环体里放联网工具，零 violations。
    //
    //   → 现在递归展开，循环体里的工具同样受离线不变量约束。
    steps: mapOfflineSteps(manifest.steps as Step[]),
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

  // ★★★★★ 场景能力声明（inputs / outputs）—— 第四十二轮新增 ★★★★★
  const { inputs, outputs } = parseScenarioDecls(
    doc,
    manifestPath,
    manifest.steps as Step[],
  )

  const loaded: LoadedScenario = {
    dir,
    manifest: { ...manifest, inputs, outputs } as ScenarioManifest,
    steps,
    preflight,
    budget,
    tools,
    toolScopes,
  }

  // ★★★★★ 第五十轮：**加载期**执行契约校验（只拦 product 类）★★★★★
  //
  //   ★★★ 为什么这一步必须在**产品路径**里：
  //     第四十六轮的教训 —— 测试验「工具能用」，产品验「声明对不对」，
  //     两者可以一个绿一个崩。
  //     → 契约的价值在于**每次加载场景都生效**，
  //       而不是「跑测试时才检查」。
  //
  //   ★★ 为什么只拦 `product` 类：
  //     契约类违规（步骤数对不上等）是**作者对测试的承诺**，
  //     不是产品运行的前提 ——
  //     场景改了一步而契约忘更新，场景**完全能正常工作**，
  //     却因契约过期而加载失败 = 用户平白不能用（守卫越权）。
  //     → 那部分由通用契约套件在测试期拦。
  //
  //   ★★ 为什么契约校验要放在**所有声明都解析完之后**：
  //     校验需要看的是「解析后的结果」——
  //     声明与步骤与产出物三者是否对得上。
  const contractRaw = source.readContract ? await source.readContract(scenarioKey) : null
  const contractViolations = checkLoadedScenarioContract(loaded, contractRaw)
  const productErr = formatProductViolations(loaded, contractViolations)
  if (productErr) {
    throw new Error(productErr)
  }

  return loaded
}

/**
 * ★★★★★ 加载场景包自带的工具（第四十二轮新增）★★★★*
 *
 * ## manifest 里的声明形态
 *
 * ```yaml
 * tools:
 *   - name: split_invoice          # manifest 里 `tool:` 引用的名字
 *     module: tools/split.ts        # 相对场景目录的模块路径
 *     export: splitInvoice          # 模块里导出的函数名（默认用 name）
 *     network: none                 # 网络能力声明（不写 = network = 会被拦）
 * ```
 *
 * ## ★★ 三条纪律
 *
 * ① **网络能力必须显式声明**
 *    未声明 = 视为 `network`（最危险）→ local-only 场景加载失败。
 *    → 白名单语义：忘了声明会被拦住，而不是偷偷联网。
 *
 * ② **场景工具不能覆盖平台工具**
 *    否则场景可以起名叫 `read_file` 的工具、离线校验按名字判定 → 冒充安全工具。
 *    → 由 `tool-registry.ts::registerScenario` 拒绝。
 *
 * ③ **模块路径必须过沙箱**
 *    与 `readText` 同一个判据 —— 否则场景包能 import 目录外的任意模块。
 */
async function loadScenarioTools(
  decl: unknown,
  scenarioId: string,
  source: ScenarioSource,
  manifestPath: string,
): Promise<{
  tools?: Record<string, ScriptTool>
  toolScopes?: Record<string, ToolNetworkScope>
}> {
  if (decl === undefined || decl === null) return {}

  if (!Array.isArray(decl)) {
    throw new Error(
      `场景「${scenarioId}」的 tools 段必须是数组: ${manifestPath}\n` +
      `  → 例：\n` +
      `    tools:\n` +
      `      - name: split_invoice\n` +
      `        module: tools/split.ts\n` +
      `        export: splitInvoice\n` +
      `        network: none`,
    )
  }

  if (!source.loadModule) {
    throw new Error(
      `场景「${scenarioId}」声明了自带工具，但当前宿主不支持加载代码模块: ${manifestPath}\n` +
      `  → 如果这是内置场景，请检查打包配置是否包含了场景的代码模块。`,
    )
  }

  const tools: Record<string, ScriptTool> = {}
  const toolScopes: Record<string, ToolNetworkScope> = {}

  for (const raw of decl as Array<Record<string, unknown>>) {
    const name = String(raw?.['name'] ?? '').trim()
    const modulePath = String(raw?.['module'] ?? '').trim()
    const exportName = String(raw?.['export'] ?? name).trim()
    const network = (raw?.['network'] ?? 'network') as ToolNetworkScope

    if (!name) {
      throw new Error(
        `场景「${scenarioId}」的工具声明缺少 name: ${manifestPath}\n` +
        `  → name 是 manifest 里 `+ '`tool:`' + ` 引用的名字，必须有。`,
      )
    }
    if (!modulePath) {
      throw new Error(
        `场景「${scenarioId}」的工具「${name}」缺少 module: ${manifestPath}\n` +
        `  → module 是相对场景目录的模块路径，如 `+ '`tools/split.ts`' + `。`,
      )
    }
    if (network !== 'none' && network !== 'network') {
      throw new Error(
        `场景「${scenarioId}」的工具「${name}」的 network 声明无效: ${String(network)}\n` +
        `  → 只能是 `+ '`none`' + ` 或 `+ '`network`' + `。`,
      )
    }

    const mod = await source.loadModule(scenarioId, modulePath)
    const fn = (mod as Record<string, unknown>)?.[exportName]
    if (typeof fn !== 'function') {
      throw new Error(
        `场景「${scenarioId}」的模块 ${modulePath} 里没有导出「${exportName}」\n` +
        `  → 可用的导出：${Object.keys(mod as Record<string, unknown>).join('、') || '（无）'}`,
      )
    }

    tools[name] = fn as ScriptTool
    toolScopes[name] = network
  }

  return { tools, toolScopes }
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

/**
 * ★★★★★ 把步骤树映射成「离线检查要看的形状」（第四十二轮新增）★★★★★
 *
 * ★ 为什么要递归：
 *   `foreach.body` 里的脚本步骤**同样受离线不变量约束** ——
 *   「数据不出本机」是本产品唯一不可退让的承诺，
 *   不能因为某个步骤**嵌在循环体里**就绕过它。
 *
 * ★ 为什么不在 `offline.ts` 里做递归：
 *   那一层收到的是**已经拍平**的结构（离线检查关心的是「哪些工具被用到」）；
 *   而这里是**原始的步骤树**（含 `body`）→ 转换在这里做最自然。
 */
/**
 * ★★★★★ 校验场景的 `inputs` / `outputs` 声明（第四十二轮新增）★★★★*
 *
 * ★★★ 为什么必须在**加载期**校验：
 *   声明错了（比如产出名与步骤的 output 对不上），
 *   如果放到运行时才发现 → 用户点了「开始」才报错，白等一场。
 *   → 加载期报错，场景作者开发时就撞到。
 *
 * ★★ 校验什么：
 *   ① `outputs[].name` 必须与某个步骤的 `output:` 对上
 *      —— 否则前端会去取一个**永远不存在**的产出 → 界面永远空白
 *   ② `inputs[].name` 不能重复
 *   ③ `inputs[].name` 的 type 只能是 file / text
 */
function parseScenarioDecls(
  doc: Record<string, unknown>,
  manifestPath: string,
  steps: Step[],
): { inputs?: ScenarioInputDecl[]; outputs?: ScenarioOutputDecl[] } {
  // ── inputs ──
  let inputs: ScenarioInputDecl[] | undefined
  if (doc['inputs'] !== undefined && doc['inputs'] !== null) {
    if (!Array.isArray(doc['inputs'])) {
      throw new Error(`场景清单的 inputs 段必须是数组: ${manifestPath}`)
    }
    const seen = new Set<string>()
    for (const raw of doc['inputs'] as Array<Record<string, unknown>>) {
      const name = String(raw?.['name'] ?? '').trim()
      if (!name) {
        throw new Error(`场景清单的 inputs 里有一项缺少 name: ${manifestPath}`)
      }
      if (seen.has(name)) {
        throw new Error(
          `场景清单的 inputs 里「${name}」重复了: ${manifestPath}\n` +
          `  → 输入名必须唯一（模板里用 {{input.${name}}} 引用）。`,
        )
      }
      seen.add(name)
      const type = String(raw?.['type'] ?? 'text')
      // ★ 第四十三轮：enum（从固定选项里选）也是合法的输入类型
      // ★ 第三十五轮：新增 'dir'（选文件夹 —— 纯文本场景用它指定输出位置）
      if (
        type !== 'file' &&
        type !== 'text' &&
        type !== 'enum' &&
        type !== 'dir' &&
        type !== 'files'
      ) {
        throw new Error(
          `场景清单的输入「${name}」的 type 无效: ${String(type)}\n` +
          `  → 只能是 file、text 或 enum。`,
        )
      }
      // ★ enum 必须给 choices —— 否则渲染出来是一个空的分段控件，
      //   用户点不了任何选项，而必填判定会说「缺这个字段」。
      if (type === 'enum') {
        const choices = Array.isArray(raw?.['choices']) ? raw['choices'] : []
        if (choices.length === 0) {
          throw new Error(
            `场景清单的输入「${name}」是 enum，但没有给 choices: ${manifestPath}\n` +
            `  → enum 必须列出可选项，否则界面渲染不出东西。`,
          )
        }
      }
    }
    inputs = doc['inputs'] as ScenarioInputDecl[]
  }

  // ── outputs ──
  let outputs: ScenarioOutputDecl[] | undefined
  if (doc['outputs'] !== undefined && doc['outputs'] !== null) {
    if (!Array.isArray(doc['outputs'])) {
      throw new Error(`场景清单的 outputs 段必须是数组: ${manifestPath}`)
    }
    // ★ 收集所有步骤声明过的 output 名（含 foreach.body 里的）
    const declared = new Set<string>()
    const collect = (list: Step[]): void => {
      for (const st of list) {
        if (st.type === 'foreach') {
          collect((st as ForEachStep).body ?? [])
          continue
        }
        const o = (st as { output?: string }).output
        if (o) declared.add(o)
      }
    }
    collect(steps)

    for (const raw of doc['outputs'] as Array<Record<string, unknown>>) {
      const name = String(raw?.['name'] ?? '').trim()
      if (!name) {
        throw new Error(`场景清单的 outputs 里有一项缺少 name: ${manifestPath}`)
      }
      if (!declared.has(name)) {
        throw new Error(
          `场景清单声明了产出「${name}」，但没有任何步骤产出它: ${manifestPath}\n` +
          `  → 产出名必须与某个步骤的 output: 一致。\n` +
          `  → 当前步骤声明过的产出名：${[...declared].join('、') || '（无）'}`,
        )
      }
    }
    outputs = doc['outputs'] as ScenarioOutputDecl[]
  }

  return { inputs, outputs }
}

function mapOfflineSteps(steps: Step[]): OfflineCheckableStep[] {
  const out: OfflineCheckableStep[] = []
  for (const s of steps) {
    if (s.type === 'script') {
      out.push({ id: s.id, type: s.type, tool: (s as { tool?: string }).tool })
    } else if (s.type === 'foreach') {
      const fe = s as ForEachStep
      out.push({ id: s.id, type: s.type, body: mapOfflineSteps(fe.body ?? []) })
    } else {
      out.push({ id: s.id, type: s.type })
    }
  }
  return out
}

/**
 * ★★★★★ manifest 的已知顶层键（第四十二轮新增）★★★★★
 *
 * ★★★ 为什么要这张表：
 *   `normalizeManifest` 原本只校验 `id/name/version/steps` 四个字段，
 *   其余键**拼错就被静默忽略** —— 实测：
 *     `Budget:`（大写 B）→ 加载不报错，但 `parseBudget` 读 `doc['budget']`
 *     得 `undefined` → 预算配置**永久失效**，而场景作者完全不知道为什么。
 *
 * ★★ 这是 R19「从未生效的约束比没有约束更危险」的形态：
 *   场景作者看到「我配了预算」就放心了，而那条防护根本没生效。
 *
 * ★★★ 为什么在**加载期**报错（而不是运行时）：
 *   运行时才发现 = 场景作者已经烧了 token、用户已经等了；
 *   加载期 = 一秒内报错，且能精确指出「你是不是想写 budget」。
 */
const KNOWN_MANIFEST_KEYS = new Set([
  'id',
  'name',
  'version',
  'description',
  'icon',
  'privacy',
  'triggers',
  // ★★★★★ 触发词的语境约束（第五十轮新增）★★★★★
  //   ★ 歧义句式（「解释一下」）必须带**场景特有的语境词**才算命中，
  //     否则独占性 = 1 → 置信度满格 → 没有任何回落机会（实测误选）。
  'triggerContext',
  'minRamGB',
  'minModelTier',
  // ★★★★★ 第五十轮：计算后端约束改为「排除」语义 ★★★★★
  //   旧的 `requiresGpu` 与 `backends` 已删除（第五十轮）：
  //     - `requiresGpu` 与 `backends` 语义重叠（两个真相源）
  //     - `backends` 是「允许列表」→ 默认值含全部后端 = 恒成立 = 空承诺
  //   → 统一为 `excludeBackends`（排除列表，缺省 = 无约束）。
  //   ★ 旧键**不在白名单里** → 加载期会报错并给出改名建议
  //     （这正是「拼错键要报错」纪律的延伸：
  //       旧的空承诺字段不会静默失效，而是明确告诉作者改名）。
  'excludeBackends',
  'steps',
  // ★ 配置段
  'budget',
  'preflight',
  // ★ 第四十二轮：平台化声明字段
  'inputs',
  'outputs',
  'ui',
  'tools',
  // ★ 第四十二轮：能力对照（替代长段落 callout）
  'capabilities',
  // ★★★★★ 第五十轮：会话投影声明（让「第二段」这类指代能被表达）
  'session',
])

/**
 * ★ 找出「拼错的键」并给出改法提示
 *
 * ★★★ 为什么用**编辑距离**而不是精确匹配：
 *   拼错的形态通常只有一两个字母之差（`Budget` / `budgets` / `budeget`），
 *   精确匹配只能报「未知键」，作者还得自己猜该写什么。
 *   → 给出「你是不是想写 X」能一步到位。
 */
function findUnknownManifestKeys(doc: Record<string, unknown>): string[] {
  const unknown: string[] = []
  for (const key of Object.keys(doc)) {
    if (KNOWN_MANIFEST_KEYS.has(key)) continue
    unknown.push(key)
  }
  return unknown
}

/** 猜用户是不是想写某个已知键（编辑距离 ≤ 2） */
function suggestManifestKey(key: string): string | null {
  let best: string | null = null
  let bestDist = Infinity
  for (const known of KNOWN_MANIFEST_KEYS) {
    const d = editDistance(key.toLowerCase(), known.toLowerCase())
    if (d < bestDist) {
      bestDist = d
      best = known
    }
  }
  return bestDist <= 2 ? best : null
}

/** 简易编辑距离（Levenshtein）—— 只用于拼写提示，不需要性能 */
function editDistance(a: string, b: string): number {
  if (a === b) return 0
  if (!a.length) return b.length
  if (!b.length) return a.length
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    const cur = [i]
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + cost)
    }
    prev = cur
  }
  return prev[b.length]!
}

function normalizeManifest(doc: Record<string, unknown>, path: string): ScenarioManifest {
  const required = ['id', 'name', 'version']
  for (const k of required) {
    if (!doc[k]) throw new Error(`场景清单缺少必填字段「${k}」: ${path}`)
  }
  if (!Array.isArray(doc.steps) || doc.steps.length === 0) {
    throw new Error(`场景清单没有 steps: ${path}`)
  }

  // ★★★★★ 第四十二轮：未知键在**加载期**报错（不再静默忽略）★★★★★
  //
  //   ★★★ 为什么这必须做（实测确认）：
  //     拼错的配置键 → 加载不报错 → 配置**永久失效** →
  //     场景作者以为防护生效了，实际没有 → R19 的形态。
  //     12 个场景 × 4 个配置段 = 48 个拼错机会。
  const unknown = findUnknownManifestKeys(doc)
  if (unknown.length > 0) {
    const lines = unknown.map((k) => {
      const hint = suggestManifestKey(k)
      return hint
        ? `  - 「${k}」—— 你是想写「${hint}」吗？`
        : `  - 「${k}」—— 场景清单不认识这个字段`
    })
    throw new Error(
      `场景清单有无法识别的字段: ${path}\n` +
      `${lines.join('\n')}\n` +
      `  → 拼错的配置项会被**静默忽略**，看起来配了、实际没生效。\n` +
      `  → 已知字段：${[...KNOWN_MANIFEST_KEYS].join('、')}`,
    )
  }

  // ★★★★★ 第四十五轮：**嵌套字段**的取值白名单校验 ★★★★★
  //
  //   ★★★ 为什么顶层键校验不够：
  //     `KNOWN_MANIFEST_KEYS` 只管**顶层键**——
  //     于是嵌套字段全是自由落体：
  //       - `outputs[].preview: dows`（拼错）→ 加载期不报错
  //         → 落进默认的 `changes` 渲染器 → **静默降级**
  //       - `capabilities[].kind: dows` → 落进 `does` 的默认分支 → 静默降级
  //       - `inputs[].type: flie` → 加载期已修（第四十三轮加 enum 时漏改）
  //
  //   ★ 第四十五轮审计实测：`translate` 声明了 `preview: translate`
  //     而渲染器**没有这个分支** → 界面**没有任何预览**，
  //     而**加载期一声不吭**。
  //     → 这类「拼错 / 写了但没实现」必须**在加载期暴露**。
  assertNestedFieldValues(doc, path)

  // ★★★★★ 第五十轮：解析并校验 `session:` 段 ★★★★★
  const session = parseSessionDecl(doc['session'], path)
  const manifest = doc as unknown as ScenarioManifest
  if (session) manifest.session = session

  return manifest
}

/**
 * ★★★★★ 解析 `session:` 段（会话投影声明）★★★★★
 *
 * ★★ 为什么必须**严格校验**：
 *   第四十六轮的纪律 —— 拼错的配置会被**静默忽略**，
 *   场景作者以为配了投影，实际没有 →
 *   用户说「再改第二段」时系统听不懂，且**没有任何报错**。
 *
 * ★★ 校验的项：
 *   - 必须是对象
 *   - `from` 必填（从哪个产出物取）
 *   - `path` / `titleField` 若给了必须是字符串
 *   - `ordinalBase` 若给了必须是整数
 *   - 键名必须已知（拼错即报错）
 */
const SESSION_KEYS = new Set([
  'from', 'path', 'titleField', 'ordinalBase', 'unitNoun',
  // ★★★★★ 第五十轮：「按单元重跑」的入口 ★★★★★
  'replayStep',
])

function parseSessionDecl(
  raw: unknown,
  manifestPath: string,
): ScenarioManifest['session'] | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`场景清单的 session 段必须是对象: ${manifestPath}`)
  }
  const d = raw as Record<string, unknown>

  for (const k of Object.keys(d)) {
    if (!SESSION_KEYS.has(k)) {
      throw new Error(
        `场景清单的 session 段里有未知的键「${k}」: ${manifestPath}\n` +
        `  → 允许的键：${[...SESSION_KEYS].join('、')}\n` +
        `  → 拼错的键会被静默忽略 = 空承诺（第四十六轮的教训）。`,
      )
    }
  }

  const from = String(d['from'] ?? '').trim()
  if (!from) {
    throw new Error(
      `场景清单的 session 段缺少 from: ${manifestPath}\n` +
      `  → from 是「从哪个产出物取可寻址单元」，例：from: translated`,
    )
  }

  const out: NonNullable<ScenarioManifest['session']> = { from }

  if (d['path'] !== undefined) {
    const p = String(d['path'] ?? '').trim()
    if (!p) {
      throw new Error(`场景清单的 session.path 不能是空串: ${manifestPath}`)
    }
    out.path = p
  }

  if (d['titleField'] !== undefined) {
    const t = String(d['titleField'] ?? '').trim()
    if (!t) {
      throw new Error(`场景清单的 session.titleField 不能是空串: ${manifestPath}`)
    }
    out.titleField = t
  }

  if (d['ordinalBase'] !== undefined) {
    const n = d['ordinalBase']
    if (typeof n !== 'number' || !Number.isInteger(n)) {
      throw new Error(`场景清单的 session.ordinalBase 必须是整数: ${manifestPath}`)
    }
    out.ordinalBase = n
  }

  if (d['replayStep'] !== undefined) {
    const rs = String(d['replayStep'] ?? '').trim()
    if (!rs) {
      throw new Error(`场景清单的 session.replayStep 不能是空串: ${manifestPath}`)
    }
    out.replayStep = rs
  }

  if (d['unitNoun'] !== undefined) {
    const u = String(d['unitNoun'] ?? '').trim()
    if (!u) {
      throw new Error(`场景清单的 session.unitNoun 不能是空串: ${manifestPath}`)
    }
    out.unitNoun = u
  }

  return out
}

/**
 * ★★★★★ 嵌套字段的取值白名单校验（第四十五轮新增）★★★★★
 *
 * ## ★★★ 为什么必须有这一层
 *
 * 顶层键校验（`KNOWN_MANIFEST_KEYS`）能挡住「字段名拼错」，
 * 但挡不住「**取值**拼错」——
 * 而取值拼错的后果是**静默降级**：界面看起来正常，只是少了一部分。
 *
 * ## ★★ 判据
 *
 * 一个字段的取值如果**只能**是某个枚举里的几个值，
 * 那它就该有白名单 —— 因为「枚举之外的取值」一定是写错了，
 * 而不是「想表达某种新意思」。
 */
function assertNestedFieldValues(doc: Record<string, unknown>, path: string): void {
  const problems: string[] = []

  // ── outputs[].preview ──
  // ★ 白名单由**类型**派生（第四十七轮）——
  //   之前这里是手写的字符串数组，而 `types.ts` 的联合类型是另一份 →
  //   两者会漂移（第四十五轮加 translate 时就漂移过一次）。
  const PREVIEW_KINDS = new Set<string>(PREVIEW_KIND_VALUES)
  const outputs = Array.isArray(doc['outputs']) ? (doc['outputs'] as Record<string, unknown>[]) : []
  outputs.forEach((o, i) => {
    if (!o || typeof o !== 'object') return
    const pv = o['preview']
    if (pv !== undefined && !PREVIEW_KINDS.has(String(pv))) {
      problems.push(
        `  - outputs[${i}].preview: ${String(pv)} —— 只能是 ${PREVIEW_KIND_VALUES.join(' / ')}`,
      )
    }
    // ── outputs[].role ──
    const rl = o['role']
    if (rl !== undefined && !OUTPUT_ROLES.includes(String(rl) as (typeof OUTPUT_ROLES)[number])) {
      problems.push(
        `  - outputs[${i}].role: ${String(rl)} —— 只能是 ${OUTPUT_ROLES.join(' / ')}`,
      )
    }
    // ── outputs[].kind ──
    const kd = o['kind']
    if (kd !== undefined && !['json', 'text', 'docx'].includes(String(kd))) {
      problems.push(`  - outputs[${i}].kind: ${String(kd)} —— 只能是 json / text / docx`)
    }
  })

  // ── capabilities[].kind ──
  const CAP_KINDS = new Set(['does', 'not', 'guard'])
  const caps = Array.isArray(doc['capabilities']) ? (doc['capabilities'] as Record<string, unknown>[]) : []
  caps.forEach((c, i) => {
    if (!c || typeof c !== 'object') return
    const k = c['kind']
    if (k !== undefined && !CAP_KINDS.has(String(k))) {
      problems.push(`  - capabilities[${i}].kind: ${String(k)} —— 只能是 does / not / guard`)
    }
  })

  // ── inputs[].type ──
  // ★ 第三十五轮：新增 'dir'（选文件夹 —— 纯文本场景用它指定输出位置）
  // ★ 第三十五轮：新增 'files'（多选文件 —— 票据录入场景）
  const IN_TYPES = new Set(['file', 'text', 'enum', 'dir', 'files'])
  const inputs = Array.isArray(doc['inputs']) ? (doc['inputs'] as Record<string, unknown>[]) : []
  inputs.forEach((inp, i) => {
    if (!inp || typeof inp !== 'object') return
    const t = inp['type']
    if (t !== undefined && !IN_TYPES.has(String(t))) {
      problems.push(`  - inputs[${i}].type: ${String(t)} —— 只能是 file / text / enum / dir / files`)
    }
  })

  // ── privacy ──
  const pv = doc['privacy']
  if (pv !== undefined && !['local-only'].includes(String(pv))) {
    problems.push(`  - privacy: ${String(pv)} —— 本产品只支持 local-only`)
  }

  // ── outputs[] 的角色一致性（第四十七轮新增）──
  //
  // ★★★ 为什么要有这一条：
  //   「哪个是主产出」现在是**声明**（`role: primary`）——
  //   → 但如果声明得**矛盾**（两个 primary、或一个都没有），
  //     前端会静默按顺序兜底 → 用户看到的又是错位的产出。
  //   → 所以矛盾必须在**加载期**暴露。
  //
  // ★ 注意「一个都没有」是**合法**的（老场景包不声明 role）：
  //   缺省按顺序兜底 → 第一个是 primary。
  const outList = Array.isArray(doc['outputs'])
    ? (doc['outputs'] as Record<string, unknown>[])
    : []
  const declaredPrimary = outList.filter(
    (o) => o && typeof o === 'object' && o['role'] === 'primary',
  )
  if (declaredPrimary.length > 1) {
    problems.push(
      `  - 有 ${declaredPrimary.length} 个产出声明了 role: primary —— 只能有一个`,
    )
  }

  if (problems.length > 0) {
    throw new Error(
      `场景清单有无法识别的取值: ${path}\n` +
      `${problems.join('\n')}\n` +
      `  → 拼错的取值会**静默降级**（界面看起来正常，只是少了一部分）。\n` +
      `  → 例如 preview 写错 → 落进默认渲染器 → 预览空白且没有任何报错。`,
    )
  }
}

/**
 * ★★★★★ foreach 的 body 只允许 `llm` / `script`（第四十一轮新增）★★★★★
 *
 * ## ★★★ 这个校验拦下的是什么
 *
 * `types.ts` 的 `ForEachStep.body` 注释早就写明了这条规则，
 * 但注释**不是校验** —— 场景作者照着直觉写就会中招。
 *
 * ### ① body 里放 `branch` → **分支静默失效，且流程报成功**
 *
 * 实测（真实 Runner 路径，第四十一轮探针）：
 * ```
 *   期望工具调用： ["pathTravel", "pathOffice"]        ← 每项只走一条路
 *   实际工具调用： ["pathTravel", "pathOffice", "pathTravel", "pathOffice"]
 *   ok = true                                            ← ★ 流程报成功
 * ```
 *
 * 根因：`applyBranch()` 改写的是**顶层队列**，
 * 而 foreach 的 body 是另一个队列（`runForEach` 里逐个 `runStep`），
 * body 里的 branch 分支只登记了值、**从不改写任何队列**
 * → body 里的所有步骤**全都执行** → 分支的互斥性彻底消失。
 *
 * ★★ 为什么这比「报错失败」危险得多：
 *   报错失败 → 用户知道出事了；
 *   报成功 → 用户拿到一份**结构完整但内容全错**的结果。
 *   票据录入场景会产出「每张发票都填了所有类别的表」，金额科目全错，
 *   而界面显示「完成」。
 *
 * ### ② body 里嵌套 `foreach` → 「跑了多少步」无法估算
 *
 * 预算的 `maxSteps` 是按「场景声明的步骤数」估的，
 * 嵌套后实际步数变成 N×M —— 场景作者写 `maxSteps: 200` 时
 * 根本不知道实际会跑多少 → **预算失去意义**。
 *
 * ## ★★ 为什么不自动豁免，而是直接报错
 *
 * 项目在 `sanity.skip` 上已经确立了这条纪律：
 * **关闭某个约束必须是「显式声明」，而不是引擎发现误伤就自动关**。
 * → 同理：这里不做「智能降级」，直接告诉场景作者「这样写不对，为什么不对，怎么改」。
 */
function assertValidForEachBody(step: Step, forEachId: string, scenarioKey: string): void {
  const type = step.type

  if (type === 'branch') {
    throw new Error(
      `场景「${scenarioKey}」的 foreach 步骤「${forEachId}」里不能放 branch 步骤` +
      `（branch 的 id 是「${step.id}」）。\n` +
      `  → 原因：分支的「路径互斥」靠改写顶层步骤队列实现，` +
      `而 foreach 的循环体是另一个队列 —— 放进去之后每项都会把所有分支都跑一遍，` +
      `而且流程仍然显示成功。\n` +
      `  → 改法：把「分类 → 走不同路」这层逻辑放到 foreach **外面**` +
      `（先分类，再对每一类各起一个 foreach），` +
      `或者在一个 llm 步骤里同时完成分类与处理。`,
    )
  }

  if (type === 'foreach') {
    throw new Error(
      `场景「${scenarioKey}」的 foreach 步骤「${forEachId}」里不能嵌套 foreach` +
      `（内层的 id 是「${step.id}」）。\n` +
      `  → 原因：嵌套后实际执行步数变成「外层项数 × 内层项数」，` +
      `而预算里的 maxSteps 是按声明步数估的 —— 嵌套会让预算失去意义` +
      `（跑失控了也不会被拦住）。\n` +
      `  → 改法：把两层循环拆成两个前后相继的 foreach，` +
      `或者在一个 llm 步骤里一次处理完。`,
    )
  }
}

/**
 * ★★★★★ 步骤级的**未知键校验**（第五十轮新增）★★★★★
 *
 * ★★★★ 为什么要有这一层（实测踩到的空承诺）：
 *   我在 **LLM 步骤**上写了 `guard: { mode: none }`，
 *   以为「分析产出短于表格 → 关掉内容守恒护栏」。
 *   → 但 `guard` 是 **ForEachStep** 的字段，LLM 步骤**没有**它。
 *   → 顶层键有白名单（第四十二轮），**步骤对象却没有** → 静默忽略。
 *   → 场景照常能跑（内容守恒本来就在 foreach 里做），
 *     但作者**以为配了开关，实际没有** → 空承诺。
 *
 * ★★ 白名单按**步骤类型**分（不同类型的字段不同）。
 *   manifest 用 snake_case，TS 侧是 camelCase —— 两套都要认
 *   （因为 `loadStep` 里两种写法都接受）。
 */
const STEP_KEYS: Record<string, Set<string>> = {
  llm: new Set([
    'id', 'type', 'label',
    'system', 'user', 'schema',
    'temperature', 'max_tokens', 'maxTokens',
    'output',
    'prompt_ref', 'promptRef', 'schema_ref', 'schemaRef', 'schema_name', 'schemaName',
    'business_rules', 'businessRules',
    'sanity',
    // ★ `guard` **不属于** LLM 步骤 —— 它是 ForEachStep 的字段
  ]),
  script: new Set([
    'id', 'type', 'label', 'tool', 'args',
    'permission', 'output', 'requires_permission', 'requiresPermission',
  ]),
  branch: new Set([
    'id', 'type', 'label',
    // ★★ 必须照抄 `types.ts::BranchStep` 的真实字段 ★★
    //   我第一版凭印象写成了 `condition`/`then`/`else` →
    //   → **contract-review 场景直接加载失败**（我自己的白名单挡住了产品）。
    //   → 教训：白名单是**契约**，必须对着契约写，不能凭印象。
    'basedOn', 'based_on',
    'branches',
    'output',
  ]),
  foreach: new Set([
    'id', 'type', 'label',
    'items', 'item_var', 'itemVar',
    'body', 'output',
    'on_error', 'onError',
    'max_item_retries', 'maxItemRetries',
    'keep_going', 'keepGoing',
    // ★ `guard` 只属于 foreach
    'guard',
  ]),
}

function assertValidStepKeys(step: Step, scenarioKey: string): void {
  const type = String((step as { type?: unknown }).type ?? '')
  const allowed = STEP_KEYS[type]
  if (!allowed) return

  const unknown = Object.keys(step as unknown as Record<string, unknown>).filter(
    (k) => !allowed.has(k),
  )
  if (unknown.length === 0) return

  const lines = unknown.map((k) => {
    // ★ 给出「你是不是想写」的建议（与顶层的编辑距离提示同风格）
    const hint = suggestManifestKey(k) ?? suggestStepKey(k, allowed)
    return hint
      ? `  - 「${k}」—— 你是想写「${hint}」吗？`
      : `  - 「${k}」—— ${type} 步骤不认识这个字段`
  })
  throw new Error(
    `场景「${scenarioKey}」里有步骤写了无法识别的字段:\n` +
    `${lines.join('\n')}\n` +
    `  → 拼错的字段会被**静默忽略**，看起来配了、实际没生效。\n` +
    `  → ${type} 步骤允许的字段：${[...allowed].join('、')}`,
  )
}

/** ★ 猜用户是不是想写某个步骤字段（编辑距离 ≤ 2） */
function suggestStepKey(key: string, allowed: Set<string>): string | null {
  let best: string | null = null
  let bestDist = 3
  for (const a of allowed) {
    const d = editDistance(key, a)
    if (d < bestDist) {
      bestDist = d
      best = a
    }
  }
  return bestDist <= 2 ? best : null
}

async function loadStep(
  step: Step,
  source: ScenarioSource,
  scenarioKey: string,
): Promise<LoadedStep> {
  // ★★★★★ 第五十轮：**步骤级的未知键也要报错** ★★★★★
  //
  //   ★★★ 实测踩到的空承诺（第五十轮建 table-analyze 场景时）：
  //     我在 **LLM 步骤**上写了 `guard: { mode: none }`，
  //     以为「分析产出短于表格 → 要关掉内容守恒护栏」。
  //     → 但 `guard` 是 **ForEachStep** 的字段，LLM 步骤**没有**它。
  //     → 而加载期**不校验步骤级未知键** → `guard: none` 被**静默忽略**。
  //     → 场景能正常跑（因为内容守恒本来就在 foreach 里做），
  //       但作者以为配了护栏开关，实际**没有**。
  //     → 这就是「空承诺」的又一个形态：**配在了不存在的地方**。
  //
  //   ★★★ 为什么要现在修：
  //     顶层键有白名单（第四十二轮），
  //     但**嵌套的步骤对象没有** → 步骤作者有大量拼错机会。
  //   → 判据与顶层一致：**拼错必须当场报错**，不能静默。
  assertValidStepKeys(step, scenarioKey)

  if (step.type === 'foreach') {
    // ★★★★ 第二十八轮新增：foreach 的 body 也要走同一套解析
    //
    //   ★★★ 为什么不能「只解析顶层」：
    //     body 里通常有 llm 步骤，而 llm 步骤的 schema_ref / prompt_ref
    //     是**相对路径**，必须在同一个场景目录里找。
    //     → 不解析的话，body 里的 llm 步骤会拿到
    //       `{schema: undefined, resolvedPrompt: ''}`，
    //       然后在运行时以「prompt 为空」的方式静默失败。
    //
    //   ★★★ 这正是 R41「定义了但没接线」的典型形态：
    //     类型里加了 foreach，加载器不认它 → 加载成功、运行失败，
    //     而且报错信息与真实原因完全无关。
    const fe = step as ForEachStep
    const body: LoadedStep[] = []
    for (const s of fe.body ?? []) {
      // ★★★★★ 第四十一轮：**加载期**校验 body 里允许的步骤类型 ★★★★★
      //
      //   ★★★ 为什么必须在这里拦（而不是让它在运行时静默失效）：
      //
      //     `types.ts` 的 `ForEachStep.body` 注释明文写着
      //     「只能是 llm / script 步骤 —— **不能嵌套 foreach**，
      //       **也不能有 branch**」。
      //     但那是**注释**，不是**校验** —— 场景作者照着写就会中招。
      //
      //   ★★★ 实测（第四十一轮探针，真实 Runner 路径）：
      //
      //     foreach body 里放 branch + 两个分支目标步骤：
      //       期望工具调用： ["pathTravel", "pathOffice"]
      //       实际工具调用： ["pathTravel", "pathOffice", "pathTravel", "pathOffice"]
      //       ok = true          ← ★★ 流程**报成功**
      //
      //     ★★ 这是本项目最危险的一类缺陷 ——「看起来对但其实错了」：
      //       不报错、不警告、流程成功，
      //       而每个循环项都**跑完了两条路**（分支的互斥性完全失效）。
      //       → 票据录入场景会产出一张「每张发票都填了所有类别的表」，
      //         金额和科目全错，**而界面显示「完成」**。
      //
      //   ★★ 为什么在**加载期**拦，而不是运行期：
      //     运行期再拦 = 已经烧了 token、已经让用户等了；
      //     加载期拦 = 一秒内报错，且错误信息能精确指出是哪个场景的哪个步骤。
      //     → 场景作者在开发阶段就会撞到，而不是在用户手上。
      assertValidForEachBody(s, fe.id, scenarioKey)
      body.push(await loadStep(s, source, scenarioKey))
    }
    return { ...fe, body } as LoadedStep
  }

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
      // ★ 产品宿主（Tauri / 已安装包）**不允许**运行时编译；只有测试宿主显式声明才可以
      const compiled = compileRule(r.id, src, {
        allowRuntimeCompile: source.allowRuntimeRuleCompile === true,
      })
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
