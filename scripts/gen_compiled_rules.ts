/**
 * ★★★ 生成「预编译业务规则」（2026-12-11）★★★
 *
 * ## 为什么需要
 *
 * 业务规则（`businessRules[].check`）是一段 JS 源码表达式。
 * 原来在**运行时**用 `new Function` 编译 → 必须给 CSP 开 `'unsafe-eval'`
 * （真机实测：不开的话 9/10 场景加载失败）。
 *
 * ★ 但 `unsafe-eval` 削弱纵深防御。**真正的修法是构建期预编译**：
 *   把每条内置规则的源码在生成期**原样**写成工厂函数，
 *   产品运行时只做**查表**，**完全不再 eval** → CSP 可以把 `unsafe-eval` 删掉。
 *
 * ## 键为什么用「源码本身」
 *
 * 零哈希、零碰撞、零跨环境不一致风险；而且**源码改了，键就变了**，
 * 查不到就会明确报错（不会静默用旧规则）。
 *
 * ## 用法
 *
 *   npm run gen:rules          # 重新生成（改过任何 manifest 的 check 之后必须跑）
 *   scripts/test_compiled_rules.ts  # 守卫：内置规则必须全部有预编译版本（防漂移）
 */
import { readdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parse as parseYaml } from '../app/node_modules/yaml/dist/index.js'

const ROOT = resolve(import.meta.dirname, '..')
const SCENARIOS = join(ROOT, 'app/scenarios')
const OUT = join(ROOT, 'app/src/orchestrator/compiled-rules.generated.ts')

/** 递归收集 steps（含 foreach body）里的 check 源码 */
function collectRules(steps: unknown, out: Map<string, string[]>): void {
  if (!Array.isArray(steps)) return
  for (const raw of steps) {
    if (!raw || typeof raw !== 'object') continue
    const step = raw as Record<string, unknown>
    const rules = step.businessRules ?? step.business_rules
    if (Array.isArray(rules)) {
      for (const r of rules) {
        if (!r || typeof r !== 'object') continue
        const check = (r as Record<string, unknown>).check
        if (typeof check === 'string' && check.trim().length > 0) {
          const where = `${String(step.id ?? '?')}/${String((r as Record<string, unknown>).id ?? '?')}`
          const list = out.get(check) ?? []
          list.push(where)
          out.set(check, list)
        }
      }
    }
    if (Array.isArray(step.body)) collectRules(step.body, out)
  }
}

const sources = new Map<string, string[]>()
const scenarioDirs = readdirSync(SCENARIOS, { withFileTypes: true })
  .filter((d) => d.isDirectory() && existsSync(join(SCENARIOS, d.name, 'manifest.yaml')))
  .map((d) => d.name)
  .sort()

for (const id of scenarioDirs) {
  const raw = readFileSync(join(SCENARIOS, id, 'manifest.yaml'), 'utf8')
  const doc = parseYaml(raw) as Record<string, unknown> | null
  if (!doc || typeof doc !== 'object') continue
  const before = new Map(sources)
  collectRules(doc.steps, sources)
  // 记下每条规则来自哪个场景（只用于生成文件里的注释）
  for (const [src, wheres] of sources) {
    if (before.get(src) === wheres) continue
    const list = sources.get(src)!
    if (!list.some((w) => w.startsWith(id + ':'))) {
      list[list.length - 1] = `${id}:${list[list.length - 1]}`
    }
  }
}

// ★ 注入给规则的共享函数名 —— 必须与 manifest-loader 的 RULE_SCOPE 同口径
const loaderSrc = readFileSync(join(ROOT, 'app/src/orchestrator/manifest-loader.ts'), 'utf8')
const scopeBlock = loaderSrc.slice(
  loaderSrc.indexOf('const RULE_SCOPE'),
  loaderSrc.indexOf('export function compileRule'),
)
const sharedNames = [...scopeBlock.matchAll(/^\s{2}([A-Za-z_][A-Za-z0-9_]*):/gm)].map((m) => m[1])
if (sharedNames.length === 0) {
  console.error('✗ 没解析出 RULE_SCOPE 的共享函数名 —— 生成器需要更新')
  process.exit(1)
}

const entries = [...sources.entries()]
  .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  .map(
    ([src, wheres]) =>
      `  ${JSON.stringify(src)}: (__shared__) => { const { ${sharedNames.join(', ')} } = __shared__; return (${src}) },` +
      ` // ${wheres.join(', ')}`,
  )

const header = `// @ts-nocheck
/* eslint-disable */
/**
 * ★★★ 自动生成 —— 请勿手改 ★★★
 *
 * 由 gen:rules（scripts/gen_compiled_rules.ts）从
 * 各场景目录下的 manifest.yaml 的 businessRules[].check 生成。
 *
 * ★ 注意：本注释里**不能出现「星号+斜杠」这样的字符序列**（路径通配符就会踩到）——
 *   否则会提前结束注释块，生成文件直接语法错误（真踩过）。
 *
 * ★ 为什么存在：让产品运行时**只查表、不 eval**，
 *   从而不需要给 CSP 开 \`'unsafe-eval'\`（真机实测：不开的话 9/10 场景加载失败）。
 *
 * ★ 键就是**源码本身**：源码改了键就变 → 查不到会明确报错（不会静默用旧规则）。
 * ★ 守卫：scripts/test_compiled_rules.ts（内置规则必须全部有预编译版本，防漂移）
 */

/** 共享函数名列表（必须与 manifest-loader 的 RULE_SCOPE 一致，守卫会比对） */
export const COMPILED_RULE_SHARED_NAMES = ${JSON.stringify(sharedNames.join(', '))}

/** 源码 → 工厂（调用后直接返回 check 函数本体） */
export const COMPILED_RULE_FACTORIES: Record<string, (shared: Record<string, unknown>) => unknown> = {
${entries.join('\n')}
}
`

writeFileSync(OUT, header)
console.log(`✓ 已生成 ${OUT.replace(ROOT + '/', '')}`)
console.log(`  场景目录 ${scenarioDirs.length} 个 · 规则源码 ${sources.size} 条 · 共享函数 ${sharedNames.length} 个`)
