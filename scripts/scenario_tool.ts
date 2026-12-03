/**
 * ★★★★★ 场景贡献工具：脚手架 + 校验器（第五十四轮新增）★★★★★
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【这个工具解决什么问题】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★ 生态的门槛只有一个问题：**第一次提交的人，多久能跑通？** ★★★
 *
 *   现在的路径对一个新人来说：
 *     ① 读 621 行的 docs/scenario-authoring.md
 *     ② 在 10 个场景里找一个最像的，抄它的 manifest.yaml
 *     ③ 抄 contract.yaml
 *     ④ 不知道字段拼错了会怎样 —— 直到提交后 CI 才告诉他
 *     ⑤ 手写三套测试文件（曾经 400 行复制粘贴）
 *
 *   → 目标：**10 分钟内**提交一个可用场景包，且**不需要会编程**。
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【★ 安全边界：只收纯声明式场景包】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★ 这是本设计最关键的一条 ★★★
 *
 *   场景包有两个**代码执行入口**：
 *     ① `businessRules[].check` → 一段 JS 源码 → `new Function` 编译
 *     ② `tools[]` → 场景自带模块 → 动态 `import()`
 *
 *   ★ 两者都能拿到宿主全局对象 → 外部场景包等于**任意代码执行**。
 *   ★ 这正是 CONTRIBUTING.md 说「开放外部场景等于开一个安全洞」的原因。
 *
 * ★★ 解法：**不是「先开放再修安全」，而是「只收不触发 eval 的场景」** ★★
 *   → v1 只接受**纯声明式**场景包：无 `businessRules[].check`、无 `tools/`
 *   → 安全洞**天然关闭** —— 因为那两个入口根本没被触发
 *   → 生态**立刻可开**，不需要先做 QuickJS/Worker 隔离
 *
 *   ★ 这与本项目「声明式场景包」的主张天然一致：
 *     → 顺带一提，这正是本项目区别于 n8n/Flowise 的地方：
 *       它们靠可视化编排，本项目靠**声明**——而声明天然是可校验的。
 *
 *   ⚠️ 内置场景不受此限制（它们随源码发版、经过人工审查）。
 */

import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join, resolve, basename } from 'node:path'
import { parse as parseYaml } from '../app/node_modules/yaml/dist/index.js'

import { loadScenario } from '../app/src/orchestrator/manifest-loader.ts'
import { nodeScenarioSource } from './test_host.ts'

const ROOT = resolve(import.meta.dirname, '..')
const SCENARIOS_ROOT = join(ROOT, 'app', 'scenarios')
const SCHEMA_PATH = join(ROOT, 'app', 'scenarios-schema', 'manifest.schema.json')

// ─────────────────────────────────────────────────────────────
// 结果收集
// ─────────────────────────────────────────────────────────────

interface Problem {
  level: 'error' | 'warn'
  where: string
  message: string
  hint?: string
}

const problems: Problem[] = []

function err(where: string, message: string, hint?: string): void {
  problems.push({ level: 'error', where, message, hint })
}
function warn(where: string, message: string, hint?: string): void {
  problems.push({ level: 'warn', where, message, hint })
}

// ─────────────────────────────────────────────────────────────
// 脚手架
// ─────────────────────────────────────────────────────────────

/**
 * ★ 生成一个新场景包骨架
 *
 * ★★ 关键设计：**骨架必须「不改也能过校验」** ★★
 *   → 否则新人前 3 分钟全在校验错误里打转 → 直接劝退
 *   → 所以模板里的每个字段都是合法取值，且步骤数与契约一致
 */
export function scaffoldScenario(id: string): { ok: boolean; dir: string } {
  // ★ id 校验 —— 与 schema 的 pattern 一致
  if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) {
    err('参数', `场景 id「${id}」不合法`, '只能用小写字母、数字和连字符，且以字母或数字开头')
    return { ok: false, dir: '' }
  }

  const dir = join(SCENARIOS_ROOT, id)
  if (existsSync(dir)) {
    err('参数', `场景「${id}」已经存在了`, '换个名字，或者直接在那个目录里改')
    return { ok: false, dir }
  }

  mkdirSync(join(dir, 'schemas'), { recursive: true })

  // ── manifest.yaml ──────────────────────────────────────
  const manifest = `# ★ ${id} 场景清单
#
# 【每一步做什么】
#   script  = 确定性工具（程序算，结果可复现）
#   llm    = 模型生成内容（必须给 schema 约束输出）
#   branch = 按上一步的结果分流
#   foreach= 对数组逐项执行
#
# 【完整字段说明】app/scenarios-schema/manifest.schema.json
# 【开发指南】docs/scenario-authoring.md

id: ${id}
name: ${id}
version: 1.0.0
description: 一句话说明这个场景做什么（显示在场景列表里）
privacy: local-only

# ★ 触发词 —— 用户输入里出现这些词就路由到这个场景
triggers:
  - ${id}

# ★ 最低配置要求
minRamGB: 6
minModelTier: small

ui:
  tab: ${id}
  title: ${id}
  runLabel: 开始
  intro: 一句话说明这个场景做什么。
  detailsTitle: 详细说明
  details: |
    **不会做什么：**这里写清楚这个场景的边界。

inputs:
  - name: file
    type: file
    label: 要处理的文件
    required: true
    accept: [".txt", ".md"]
    hint: 可以用文本文件或 Markdown 文件。

outputs:
  - name: report
    role: primary
    label: 处理完成，结果已保存到：
    file: ${id}-结果.md
    kind: text
    preview: text
    previewTitle: 结果速览

capabilities:
  - kind: does
    text: 说明这个场景会做什么
  - kind: not
    text: 说明这个场景不会做什么
  - kind: guard
    text: 说明有什么保障

steps:
  - id: read_doc
    type: script
    label: 读取文件
    tool: read_file
    args:
      path: '{{input.file}}'
    output: raw_text

  - id: analyze
    type: llm
    label: 分析内容
    system: |
      你是一个严谨的助手。只依据用户提供的原文作答，不要编造原文中没有的信息。
    user: |
      请分析以下内容：

      {{upstream.raw_text}}

      按 schema 要求的结构输出。
    schema: schemas/result.json
    output: report
`
  writeFileSync(join(dir, 'manifest.yaml'), manifest, 'utf8')

  // ── schemas/result.json ────────────────────────────────
  const schema = {
    $schema: 'http://json-schema.org/draft-07/schema#',
    title: `${id} 的输出结构`,
    type: 'object',
    additionalProperties: false,
    required: ['summary', 'items'],
    properties: {
      summary: {
        type: 'string',
        description: '一句话结论',
        minLength: 1,
      },
      items: {
        type: 'array',
        description: '逐项结果',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['title', 'detail'],
          properties: {
            title: { type: 'string', description: '这一项的标题', minLength: 1 },
            detail: { type: 'string', description: '这一项的说明' },
          },
        },
      },
    },
  }
  writeFileSync(join(dir, 'schemas', 'result.json'), JSON.stringify(schema, null, 2), 'utf8')

  // ── contract.yaml ──────────────────────────────────────
  const contract = `# ★ 场景契约 —— 「我期望什么」的声明
#
# 【为什么需要这个】
#   通用契约套件会自动遍历所有场景包验证这里的声明。
#   → 你**不用写测试**，只需要在这里写清楚「我期望产出什么」。
#
# 【必须与 manifest 对得上】
#   outputs[].name 要与某一步的 output 一致；
#   inputs[].name 要与 manifest 的 inputs 对得上。

expect:
  # 步骤数（不含 foreach body 里的步骤）
  steps: 2

  outputs:
    - name: report
      kind: text
      preview: true
      file: true

  inputs:
    - name: file
      type: file
      required: true

  usesForeach: false
  hasBusinessRules: false
`
  writeFileSync(join(dir, 'contract.yaml'), contract, 'utf8')

  return { ok: true, dir }
}

// ─────────────────────────────────────────────────────────────
// 校验器
// ─────────────────────────────────────────────────────────────

/**
 * ★ 校验一个场景包
 *
 * ★★★ 核心纪律：**走产品真正的那条路** ★★★
 *   → 用 `loadScenario`（产品加载器）而不是自己再读一遍 YAML
 *   → 否则测的是「YAML 长得对」，产品验的却是「声明能不能兑现」
 *     两者可以一个绿一个崩（第四十六轮的教训）
 */
export async function checkScenario(id: string): Promise<void> {
  const dir = join(SCENARIOS_ROOT, id)
  if (!existsSync(dir)) {
    err(id, '场景目录不存在', `应该放在 ${dir}`)
    return
  }

  // ── L1 YAML 语法 ───────────────────────────────────────
  const manifestPath = join(dir, 'manifest.yaml')
  if (!existsSync(manifestPath)) {
    err(`${id}/manifest.yaml`, '缺少场景清单文件', '每个场景包都必须有 manifest.yaml')
    return
  }

  let manifestText: string
  try {
    manifestText = readFileSync(manifestPath, 'utf8')
  } catch (e) {
    err(`${id}/manifest.yaml`, `读取失败：${(e as Error).message}`)
    return
  }

  let parsed: Record<string, unknown>
  try {
    const doc = parseYaml(manifestText)
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
      err(`${id}/manifest.yaml`, '不是合法的 YAML 对象', '顶层应该是一个对象')
      return
    }
    parsed = doc as Record<string, unknown>
  } catch (e) {
    err(`${id}/manifest.yaml`, `YAML 语法错误：${(e as Error).message}`)
    return
  }

  // ── L2 纯声明式检查（★ 生态安全的关键）─────────────────
  //   ★ 内置场景豁免 —— 它们随源码发版、经过人工审查，
  //     带 tools / businessRules 是设计如此（不是「外部贡献」）。
  if (!isBuiltinScenario(id)) {
    checkPureDeclarative(id, parsed)
  }

  // ── L3 加载器（产品真正的加载路径）─────────────────────
  try {
    await loadScenario(id, {
      source: nodeScenarioSource(SCENARIOS_ROOT),
      scenariosRoot: SCENARIOS_ROOT,
    })
  } catch (e) {
    err(`${id}/manifest.yaml`, `加载失败：${(e as Error).message}`)
  }

  // ── L4 契约存在性 ──────────────────────────────────────
  const contractPath = join(dir, 'contract.yaml')
  if (!existsSync(contractPath)) {
    warn(
      `${id}/contract.yaml`,
      '缺少场景契约文件',
      '强烈建议补上 —— 有了它，通用契约套件会自动验证你的场景，不用写测试',
    )
  }
}

/**
 * ★ 这个场景是**内置**的吗？
 *
 * ★★★ 判据：**git 已跟踪的文件** ★★★
 *
 *   为什么用 git 而不是硬编码白名单：
 *     · 硬编码白名单 = 新增内置场景要记得改这里 → **迟早会忘** → 误判
 *     · git 跟踪 = 客观事实：「这个场景随源码发版」= 「它经过人工审查」
 *   → 外部贡献者提的 PR 里，新场景的文件在合并前**不在 git 里** → 自动按外部处理
 *   → 合并后它就变成内置场景了 → 后续修改按内置规则走
 *
 * ★ 为什么内置场景要豁免「纯声明式」检查：
 *   内置场景**随源码发版、经过人工审查** → 带 tools / businessRules 是设计如此
 *   → 用同一把尺子量它们是不对的（它们本来就不是「外部输入」）
 */
function isBuiltinScenario(id: string): boolean {
  try {
    const out = execFileSync('git', ['ls-files', '--error-unmatch', `app/scenarios/${id}/manifest.yaml`], {
      cwd: ROOT,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    return out.toString().trim().length > 0
  } catch {
    // ★ git 不可用或文件未跟踪 → 视为外部场景（从严）
    return false
  }
}

/**
 * ★★★ 纯声明式检查 ★★★
 *
 * ★ 判据：场景包**不能**包含任何能执行代码的声明。
 *   → `businessRules[].check` → 一段 JS 源码 → `new Function`
 *   → `tools[]` → 场景自带模块 → 动态 `import()`
 *
 * ★ 为什么必须拦：
 *   两者都能拿到宿主全局对象 → 外部场景包等于任意代码执行。
 *   → 这正是「开放外部场景 = 开安全洞」的实质。
 *
 * ★ 怎么解（给贡献者的出路，不是简单的「不行」）：
 *   → 业务规则改用**声明式**写法（见 docs/scenario-authoring.md 的规则 DSL 一节）
 *   → 场景专属工具改成**内置工具**（提 PR 到核心仓，走人工审查）
 */
function checkPureDeclarative(id: string, manifest: Record<string, unknown>): void {
  const steps = Array.isArray(manifest.steps) ? manifest.steps : []

  steps.forEach((raw, idx) => {
    if (!raw || typeof raw !== 'object') return
    const step = raw as Record<string, unknown>
    const stepId = String(step.id ?? `#${idx + 1}`)

    // ★ businessRules[].check
    const rules = step.businessRules ?? step.business_rules
    if (Array.isArray(rules)) {
      rules.forEach((rule, ridx) => {
        if (!rule || typeof rule !== 'object') return
        const r = rule as Record<string, unknown>
        if (typeof r.check === 'string' && r.check.trim().length > 0) {
          err(
            `${id}/manifest.yaml`,
            `步骤「${stepId}」的 businessRules[${ridx}].check 是一段 JS 源码`,
            '★ 外部场景包暂不接受可执行代码（它能访问宿主全局对象）。\n' +
              '    → 改成声明式规则，或把这个场景作为「内置场景」提 PR（走人工审查）',
          )
        }
      })
    }

    // ★ tools（场景自带模块）
    if (step.tools !== undefined) {
      const toolList = Array.isArray(step.tools) ? step.tools : [step.tools]
      for (const t of toolList) {
        if (!t || typeof t !== 'object') continue
        const tl = t as Record<string, unknown>
        if (tl.module) {
          err(
            `${id}/manifest.yaml`,
            `步骤「${stepId}」声明了自带工具「${String(tl.name ?? '?')}」`,
            '★ 外部场景包暂不接受自带代码模块。\n' +
              '    → 如果这个能力该被所有场景共用，提 PR 到核心仓（走人工审查）',
          )
        }
      }
    }
  })

  // ★ 顶层 tools 段
  if (Array.isArray(manifest.tools) && manifest.tools.length > 0) {
    err(
      `${id}/manifest.yaml`,
      '声明了场景自带工具（tools 段）',
      '★ 外部场景包暂不接受自带代码模块。\n' +
        '    → 如果这个能力该被所有场景共用，提 PR 到核心仓（走人工审查）',
    )
  }
}

// ─────────────────────────────────────────────────────────────
// 输出
// ─────────────────────────────────────────────────────────────

export function printProblems(label: string): { errors: number; warnings: number } {
  const errors = problems.filter((p) => p.level === 'error')
  const warnings = problems.filter((p) => p.level === 'warn')

  console.log(`\n${label}`)
  if (problems.length === 0) {
    console.log('  ✓ 全部通过')
  }
  for (const p of problems) {
    const mark = p.level === 'error' ? '✗' : '!'
    console.log(`  ${mark} ${p.where}`)
    console.log(`      ${p.message}`)
    if (p.hint) {
      for (const line of p.hint.split('\n')) console.log(`      ${line}`)
    }
  }
  console.log(`  —— ${errors.length} 个错误，${warnings.length} 个提醒`)
  return { errors: errors.length, warnings: warnings.length }
}

// ─────────────────────────────────────────────────────────────
// CLI
// ─────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const args = process.argv.slice(2)
  const cmd = args[0]

  if (cmd === 'new') {
    const id = args[1]
    if (!id) {
      console.log('用法：npm run scenario:new -- <场景id>')
      process.exit(2)
    }
    const { ok, dir } = scaffoldScenario(id)
    if (!ok) {
      printProblems('场景包创建失败')
      process.exit(1)
    }
    console.log(`\n✓ 已创建场景包骨架：${dir}\n`)
    console.log('接下来：')
    console.log(`  1. 改 manifest.yaml 里的 name / description / triggers`)
    console.log(`  2. 改 schemas/result.json 里的输出结构`)
    console.log(`  3. 改 contract.yaml 里的 expect`)
    console.log(`  4. npm run scenario:check -- ${id}    ← 自查`)
    console.log('')
    return
  }

  if (cmd === 'check') {
    const all = args.includes('--all')
    const ids = all ? listScenarioIds() : args.slice(1).filter((a) => !a.startsWith('--'))

    if (ids.length === 0) {
      console.log('用法：npm run scenario:check -- <场景id> | --all')
      process.exit(2)
    }

    for (const id of ids) {
      await checkScenario(id)
    }
    const { errors, warnings } = printProblems(
      ids.length === 1 ? `场景包校验：${ids[0]}` : `场景包校验：${ids.length} 个场景`,
    )
    process.exit(errors > 0 ? 1 : 0)
  }

  console.log('用法：npm run scenario:new -- <场景id> | npm run scenario:check -- <场景id>')
  process.exit(2)
}

export function listScenarioIds(): string[] {
  try {
    return readdirSync(SCENARIOS_ROOT, { withFileTypes: true })
      .filter((d) => d.isDirectory() && !d.name.startsWith('_'))
      .map((d) => d.name)
      .sort()
  } catch {
    return []
  }
}

// ★ 只有直接运行时才跑 CLI（被 import 时不跑）
if (process.argv[1] && import.meta.url.endsWith(basename(process.argv[1]))) {
  void main()
}
