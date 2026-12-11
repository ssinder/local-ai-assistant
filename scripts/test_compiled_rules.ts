/**
 * ★★★★★ 守卫：预编译业务规则（2026-12-11）★★★★★
 *
 * 【背景】
 *   业务规则原来在**运行时**用 `new Function` 编译 → 必须给 CSP 开 `'unsafe-eval'`
 *   （真机实测：不开的话 9/10 场景加载失败）。
 *   现在改成**构建期预编译** → 产品运行时只查表 → CSP 可以把 unsafe-eval 删掉。
 *
 * 【要守什么】
 *   1. ★ 内置场景的每一条 check 源码都必须有预编译版本（**防漂移**）
 *   2. ★ 生成文件里不能有 manifest 里已经不存在的规则（过期条目）
 *   3. ★ 共享函数名必须与 RULE_SCOPE 一致（加了共享函数没重新生成 → 规则里会 ReferenceError）
 *   4. ★ 未预编译 + 没有显式声明 → **必须抛错**（产品绝不静默 eval）
 *   5. ★ 产品 source（Tauri / 已安装包）不允许运行时编译
 *   6. 生成文件必须**已被 git 跟踪**（防「本地有、仓库里没有」）
 */
import { readdirSync, readFileSync, existsSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join, resolve } from 'node:path'
import { createAsserter } from './test_assert.ts'
import { parse as parseYaml } from '../app/node_modules/yaml/dist/index.js'
import {
  COMPILED_RULE_FACTORIES,
  COMPILED_RULE_SHARED_NAMES,
} from '../app/src/orchestrator/compiled-rules.generated.ts'
import {
  compileRule,
  compileRuleForTest,
  ruleScopeNames,
  loadScenario,
  listScenarios,
} from '../app/src/orchestrator/manifest-loader.ts'
import { nodeScenarioSource } from './test_host.ts'
import { createTauriScenarioSource } from '../app/src/orchestrator/host.ts'
import {
  createPackageScenarioSource,
  createCompositeScenarioSource,
} from '../app/src/orchestrator/package-source.ts'

const ROOT = resolve(import.meta.dirname, '..')
const asserter = createAsserter()
const check = asserter.check

/** 从 manifest 收集全部 check 源码 */
function collect(steps: unknown, out: Set<string>): void {
  if (!Array.isArray(steps)) return
  for (const raw of steps) {
    if (!raw || typeof raw !== 'object') continue
    const step = raw as Record<string, unknown>
    const rules = step.businessRules ?? step.business_rules
    if (Array.isArray(rules)) {
      for (const r of rules) {
        if (!r || typeof r !== 'object') continue
        const c = (r as Record<string, unknown>).check
        if (typeof c === 'string' && c.trim().length > 0) out.add(c)
      }
    }
    if (Array.isArray(step.body)) collect(step.body, out)
  }
}

const manifestSources = new Set<string>()
const scenariosDir = join(ROOT, 'app/scenarios')
for (const d of readdirSync(scenariosDir, { withFileTypes: true })) {
  if (!d.isDirectory()) continue
  const p = join(scenariosDir, d.name, 'manifest.yaml')
  if (!existsSync(p)) continue
  const doc = parseYaml(readFileSync(p, 'utf8')) as Record<string, unknown> | null
  if (doc && typeof doc === 'object') collect(doc.steps, manifestSources)
}

console.log('\n§1 ★ 覆盖与防漂移')
{
  const generated = new Set(Object.keys(COMPILED_RULE_FACTORIES))
  const missing = [...manifestSources].filter((s) => !generated.has(s))
  const stale = [...generated].filter((s) => !manifestSources.has(s))
  check('★ 内置规则的每一条源码都有预编译版本', missing.length === 0,
    `缺 ${missing.length} 条 → 跑 npm run gen:rules`)
  check('★ 生成文件里没有过期条目', stale.length === 0,
    `多出 ${stale.length} 条 → 跑 npm run gen:rules`)
  check('规则数量合理（不是空壳）', manifestSources.size >= 10, `只有 ${manifestSources.size} 条`)
}

console.log('\n§2 ★ 共享函数名一致')
{
  check('生成文件的共享函数名与 RULE_SCOPE 一致',
    COMPILED_RULE_SHARED_NAMES === ruleScopeNames().join(', '),
    `生成：${COMPILED_RULE_SHARED_NAMES}\n实际：${ruleScopeNames().join(', ')}`)
}

console.log('\n§3 预编译路径可用，且不 eval')
{
  const src = [...manifestSources][0]
  const compiled = compileRule('probe', src)
  check('预编译规则能拿到函数', typeof compiled.check === 'function')

  // ★ 未预编译 + 无显式声明 → 必须抛错（这是「产品不 eval」的核心判据）
  let threw = false
  let msg = ''
  try {
    compileRule('ad-hoc', '(value, ctx) => { return null }')
  } catch (e) {
    threw = true
    msg = (e as Error).message
  }
  check('★ 未预编译的规则在产品路径必须抛错', threw)
  check('★ 报错要说清「不 eval」与怎么修', msg.includes('不 eval') && msg.includes('gen:rules'), msg)

  // ★ 显式声明（仅测试）可以编译
  const t = compileRuleForTest('ad-hoc', '(value, ctx) => { return null }')
  check('测试专用入口可以编译临时规则', t.check({}, {}) === null)
}

console.log('\n§4 ★ 产品 source 不允许运行时编译')
{
  const tauri = createTauriScenarioSource({}, undefined)
  check('Tauri source 不允许', tauri.allowRuntimeRuleCompile !== true)
  const pkg = createPackageScenarioSource({ id: 'x', files: [] })
  check('已安装包 source 不允许', pkg.allowRuntimeRuleCompile !== true)
  const comp = createCompositeScenarioSource([tauri, pkg])
  check('复合 source 也不允许（两个源都不允许）', comp.allowRuntimeRuleCompile !== true)
}

console.log('\n§5 入库与生成脚本')
{
  const gen = join(ROOT, 'app/src/orchestrator/compiled-rules.generated.ts')
  check('生成文件存在', existsSync(gen))
  let tracked = false
  try {
    execFileSync('git', ['ls-files', '--error-unmatch', 'app/src/orchestrator/compiled-rules.generated.ts'], {
      cwd: ROOT,
      stdio: 'ignore',
    })
    tracked = true
  } catch {
    tracked = false
  }
  check('★ 生成文件已被 git 跟踪', tracked, '未跟踪 → CI 里不存在，场景会全部加载失败')
  const pkgJson = JSON.parse(readFileSync(join(ROOT, 'app/package.json'), 'utf8')) as {
    scripts: Record<string, string>
  }
  check('package.json 有 gen:rules', typeof pkgJson.scripts['gen:rules'] === 'string')
}

console.log('\n§6 ★ 全量加载冒烟（关掉运行时编译，模拟产品宿主）')
{
  const scenariosRoot = join(ROOT, 'app/scenarios')
  const src = nodeScenarioSource(scenariosRoot) as { allowRuntimeRuleCompile?: boolean }
  // ★ 模拟产品宿主：**不允许**运行时编译
  src.allowRuntimeRuleCompile = false

  const ids = await listScenarios({ source: src, scenariosRoot })
  const failed: string[] = []
  for (const id of ids) {
    try {
      await loadScenario(id, { source: src, scenariosRoot })
    } catch (err) {
      failed.push(`${id}: ${(err as Error).message.slice(0, 160)}`)
    }
  }
  check('场景数量 ≥ 10', ids.length >= 10, `实际 ${ids.length}`)
  check('★ 关掉运行时编译后，全部场景仍能加载', failed.length === 0, failed.join(' | '))
}

console.log(`\n${'─'.repeat(60)}`)
console.log(asserter.summary())
console.log('─'.repeat(60))
if (asserter.counts.failed > 0) process.exit(1)
