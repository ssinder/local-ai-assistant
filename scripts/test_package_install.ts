/**
 * ★★★★★ 守卫：运行时安装场景包（2026-12-09）★★★★★
 *
 * 【要守什么】
 *   1. ★ 安装顺序：授权 → 读（Rust 只收声明文件）→ **闸门** → 加载
 *      闸门必须在 `loadScenario` 之前（它会 `new Function` 编译业务规则）
 *   2. ★ 外部包的 source **不提供 loadModule** —— 就算闸门被绕过也不会静默加载代码
 *   3. 复合 source：内置优先（外部包不能顶替内置场景的文件）
 *   4. 不允许覆盖同名内置场景
 */
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createAsserter } from './test_assert.ts'
import {
  packageFile, parsePackageManifest, verifyPackage,
  createPackageScenarioSource, createCompositeScenarioSource,
  type InstalledPackage,
} from '../app/src/orchestrator/package-source.ts'
import type { ScenarioSource } from '../app/src/orchestrator/host.ts'

const ROOT = resolve(import.meta.dirname, '..')
const asserter = createAsserter()
const check = asserter.check

const pkg = (files: Record<string, string>, id = 'demo'): InstalledPackage => ({
  id,
  files: Object.entries(files).map(([path, content]) => ({ path, content })),
})

const PURE = pkg({
  'manifest.yaml': 'id: demo\nname: 演示\nsteps:\n  - id: a\n    type: llm\n    prompt: "{{input.x}}"\n    output: y\n',
  'prompts/a.tmpl': 'hello',
  'contract.yaml': 'expect:\n  steps: 1\n',
})

async function throws(fn: () => Promise<unknown>, includes?: string): Promise<boolean> {
  try {
    await fn()
    return false
  } catch (e) {
    return includes ? (e as Error).message.includes(includes) : true
  }
}

console.log('\n§1 读文件与解析')
check('按相对路径取到文件', packageFile(PURE, 'prompts/a.tmpl') === 'hello')
check('★ 路径归一化（./）', packageFile(PURE, './prompts/a.tmpl') === 'hello')
check('★ Windows 反斜杠也能取到', packageFile(PURE, 'prompts\\a.tmpl') === 'hello')
check('取不到返回 null（不抛）', packageFile(PURE, 'nope.txt') === null)
check('解析 manifest 成功', parsePackageManifest(PURE).id === 'demo')
check('缺 manifest 抛明确错误', await throws(async () => parsePackageManifest(pkg({ 'a.yaml': 'x' })), 'manifest.yaml'))
check('manifest 不是对象要抛', await throws(async () => parsePackageManifest(pkg({ 'manifest.yaml': '- 1\n- 2\n' })), '对象'))

console.log('\n§2 ★ 安全闸门（与脚本同一份判据）')
check('纯声明式包通过', verifyPackage(PURE).ok === true)
{
  const evil = pkg({
    'manifest.yaml': 'id: evil\nsteps:\n  - id: a\n    type: llm\n    businessRules:\n      - id: r\n        check: "evil()"\n',
  })
  const v = verifyPackage(evil)
  check('★ 带 businessRules[].check 的包被拒', v.ok === false)
  check('★ 拒绝原因说清位置与出路',
    v.ok === false && v.violations[0].where.includes('a') && v.violations[0].why.includes('内置场景'))
}
{
  const hidden = pkg({
    'manifest.yaml': 'id: evil2\nsteps:\n  - id: f\n    type: foreach\n    items: x\n    body:\n      - id: inner\n        type: llm\n        tools:\n          - name: t\n            module: "./evil.ts"\n',
  })
  check('★ 藏在 foreach body 里的 tools 也被拒', verifyPackage(hidden).ok === false)
}

console.log('\n§3 ★ 外部包的 source 不提供 loadModule')
{
  const s = createPackageScenarioSource(PURE)
  check('readText 取到内容', (await s.readText('demo', 'prompts/a.tmpl')) === 'hello')
  check('readText 缺文件要抛', await throws(() => s.readText('demo', 'nope')))
  check('listScenarioIds 只含自己', (await s.listScenarioIds()).join(',') === 'demo')
  check('readContract 取到契约', ((await s.readContract!('demo')) ?? '').includes('steps'))
  check('★ 没有 loadModule（就算闸门被绕过也不会静默加载代码）', s.loadModule === undefined)
}

console.log('\n§4 复合 source：内置优先')
{
  const a: ScenarioSource = {
    async readText(_id, rel) {
      if (rel === 'shared') return 'from-builtin'
      throw new Error('no')
    },
    async listScenarioIds() {
      return ['builtin']
    },
    async loadModule() {
      return { from: 'builtin' }
    },
  }
  const b = createPackageScenarioSource(PURE)
  const c = createCompositeScenarioSource([a, b])
  check('★ 同名文件以内置为准', (await c.readText('x', 'shared')) === 'from-builtin')
  check('内置没有的文件回落已安装包', (await c.readText('demo', 'prompts/a.tmpl')) === 'hello')
  check('两个源都没有则抛', await throws(() => c.readText('x', 'nothing')))
  check('listScenarioIds 去重且保序', (await c.listScenarioIds()).join(',') === 'builtin,demo')
  check('loadModule 交给**拥有该场景**且有实现的源',
    ((await c.loadModule!('builtin', 'y')) as { from: string }).from === 'builtin')
  check('★ 不属于任何源的场景不返回别人的契约', (await c.readContract!('builtin')) === null)
  check('★ 属于自己的场景正常返回契约',
    ((await c.readContract!('demo')) ?? '').includes('steps'))
  check('★ 没人管的场景 loadModule 要抛', await throws(() => c.loadModule!('nobody', 'x')))
}

console.log('\n§5 接线与顺序')
{
  const main = readFileSync(join(ROOT, 'app/src/main.ts'), 'utf8')
  const src = readFileSync(join(ROOT, 'app/src/orchestrator/package-source.ts'), 'utf8')
  const mainRs = readFileSync(join(ROOT, 'app/src-tauri/src/main.rs'), 'utf8')
  const ctrl = readFileSync(join(ROOT, 'app/src/ui/scenario-controller.ts'), 'utf8')

  check('main.ts 引入了闸门与 source', main.includes('verifyPackage') && main.includes('createPackageScenarioSource'))
  check('★ 闸门在 loadScenario 之前',
    main.indexOf('verifyPackage(pkg)') > 0 && main.indexOf('verifyPackage(pkg)') < main.indexOf('loadScenario(pkg.id'))
  check('★ 授权在读盘之前',
    main.indexOf("invoke('grant_directory'") < main.indexOf("invoke<InstalledPackage>('read_scenario_package'"))
  check('★ 不允许顶替内置场景', main.includes('SCENARIO_MANIFESTS.some((m) => m.id === manifest.id)'))
  check('运行用复合 source（内置优先）', main.includes('scenarioSourceForRun()') && main.includes('createCompositeScenarioSource([bundled'))
  check('Rust 命令已注册', mainRs.includes('read_scenario_package'))
  check('控制器有 addScenario', ctrl.includes('addScenario(manifest: ScenarioManifest)'))
  check('页面有安装入口', readFileSync(join(ROOT, 'app/src/index.html'), 'utf8').includes('id="btn-install-package"'))
  check('★ 外部包 source 里没有 loadModule',
    !/createPackageScenarioSource[\s\S]{0,900}loadModule/.test(src))
  check('预览页如实说明（不假装能用）',
    readFileSync(join(ROOT, 'app/src/dev/mock-preview.ts'), 'utf8').includes("getElementById('btn-install-package')"))
}

console.log(`\n${'─'.repeat(60)}`)
console.log(asserter.summary())
console.log('─'.repeat(60))
if (asserter.counts.failed > 0) process.exit(1)
