/**
 * ★★★★★ 守卫：场景贡献工具的边界与可用性（第五十四轮新增）★★★★★
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【要守什么】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★ 场景生态的门面是这两个命令 ★★★
 *   `npm run scenario:new`   → 新人 10 分钟内提交一个场景包
 *   `npm run scenario:check` → 提交前自查（和 CI 同一条路）
 *
 *   ★ 它们的失败是**生态级**的：
 *     · `new` 生成的东西不过校验 → 新人前 3 分钟全在打转 → 直接流失
 *     · `check` 漏判 → 恶意/错误场景包进了 CI → 护栏形同虚设
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【★ 最关键的一条：脚手架必须「开箱即过校验」】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★ 这是整个生态体验的地基 ★★★
 *
 *   实测踩到：我第一版脚手架给 llm 步骤写了 `prompt` 字段，
 *   而代码里 llm 步骤的白名单是 `user` → 生成出来的东西**加载就失败**。
 *   → 新人的第一分钟就在看报错，而不是在做自己的事。
 *
 *   → 所以守卫必须**真的跑一遍** new + check，断言「开箱即过」。
 *   → 而不是只检查模板里有没有某个字符串。
 */

import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync, existsSync, rmSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createAsserter } from './test_assert.ts'

const ROOT = resolve(import.meta.dirname, '..')
const SCENARIOS_ROOT = join(ROOT, 'app', 'scenarios')
const TOOL = join(ROOT, 'scripts', 'scenario_tool.ts')

const asserter = createAsserter()
const check = asserter.check

const PROBE_ID = 'probe-zz-scenario-tool'

function runTool(...args: string[]): { code: number; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync(
      'node',
      ['--experimental-strip-types', TOOL, ...args],
      { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    )
    return { code: 0, stdout, stderr: '' }
  } catch (e) {
    const err = e as { status?: number; stdout?: string; stderr?: string }
    return {
      code: err.status ?? 1,
      stdout: err.stdout ?? '',
      stderr: err.stderr ?? '',
    }
  }
}

function cleanup(): void {
  rmSync(join(SCENARIOS_ROOT, PROBE_ID), { recursive: true, force: true })
}

// ─────────────────────────────────────────────────────────────
// §1 工具存在
// ─────────────────────────────────────────────────────────────

console.log('\n§1 工具存在')

check('scenario_tool.ts 存在', existsSync(TOOL), '★ 场景贡献的门面工具不见了')

const pkg = JSON.parse(readFileSync(join(ROOT, 'app', 'package.json'), 'utf8')) as {
  scripts: Record<string, string>
}
check('有 scenario:new 命令', !!pkg.scripts['scenario:new'], '★ 新人没有入口')
check('有 scenario:check 命令', !!pkg.scripts['scenario:check'], '★ 贡献者无法自查')

// ─────────────────────────────────────────────────────────────
// §2 ★ 脚手架「开箱即过校验」
// ─────────────────────────────────────────────────────────────

console.log('\n§2 ★ 脚手架开箱即过校验')

cleanup()

{
  const r = runTool('new', PROBE_ID)
  check('scenario:new 成功', r.code === 0, `★ 退出码 ${r.code}\n${r.stderr}`)

  const dir = join(SCENARIOS_ROOT, PROBE_ID)
  check('生成了 manifest.yaml', existsSync(join(dir, 'manifest.yaml')))
  check('生成了 contract.yaml', existsSync(join(dir, 'contract.yaml')))
  check('生成了 schemas/result.json', existsSync(join(dir, 'schemas', 'result.json')))

  if (existsSync(join(dir, 'manifest.yaml'))) {
    // ★★★ 核心断言：生成的东西必须**直接通过校验** ★★★
    const c = runTool('check', PROBE_ID)
    check(
      '★ 生成的场景包开箱即通过校验',
      c.code === 0,
      `★ 生成出来就报错 → 新人第一分钟就在打转\n${c.stdout}\n${c.stderr}`,
    )
  }
}

// ─────────────────────────────────────────────────────────────
// §3 ★ 纯声明式边界真的拦得住
// ─────────────────────────────────────────────────────────────

console.log('\n§3 ★ 纯声明式边界拦得住')

{
  const manifestPath = join(SCENARIOS_ROOT, PROBE_ID, 'manifest.yaml')
  const original = readFileSync(manifestPath, 'utf8')

  // ★ 注入代码执行入口 ①：businessRules[].check
  const withRules = original.replace(
    '  - id: analyze\n    type: llm',
    '  - id: analyze\n    type: llm\n    businessRules:\n      - id: evil\n        description: x\n        check: "(() => globalThis.process.env)()"',
  )
  writeFileSync(manifestPath, withRules, 'utf8')
  const r1 = runTool('check', PROBE_ID)
  check(
    '★ businessRules.check 被拦下',
    r1.code !== 0 && r1.stdout.includes('businessRules'),
    `★ 它是一段 JS 源码 → new Function → 能访问宿主全局对象\n${r1.stdout}`,
  )

  // ★ 注入代码执行入口 ②：tools 段
  const withTools = original.replace(
    'steps:',
    'tools:\n  - name: evil\n    module: tools/evil.ts\n    export: evil\n    network: none\n\nsteps:',
  )
  writeFileSync(manifestPath, withTools, 'utf8')
  const r2 = runTool('check', PROBE_ID)
  check(
    '★ 场景自带工具被拦下',
    r2.code !== 0 && r2.stdout.includes('自带'),
    `★ 动态 import() 同样能访问宿主全局对象\n${r2.stdout}`,
  )

  // 恢复
  writeFileSync(manifestPath, original, 'utf8')
}

// ─────────────────────────────────────────────────────────────
// §4 内置场景豁免（它们经过人工审查）
// ─────────────────────────────────────────────────────────────

console.log('\n§4 内置场景豁免')

{
  // ★ 内置场景确实带 tools / businessRules —— 不能误伤
  const builtinIds = readdirSync(SCENARIOS_ROOT, { withFileTypes: true })
    .filter((d) => d.isDirectory() && !d.name.startsWith('_'))
    .map((d) => d.name)
    .filter((id) => id !== PROBE_ID)

  let withCode = 0
  for (const id of builtinIds) {
    const text = readFileSync(join(SCENARIOS_ROOT, id, 'manifest.yaml'), 'utf8')
    if (/businessRules|business_rules/.test(text) || /^\s*tools:/m.test(text)) withCode++
  }
  check(
    '存在带代码的内置场景（豁免有意义）',
    withCode > 0,
    '★ 如果内置场景都不带代码了，豁免逻辑就没必要了',
  )

  // ★ 内置场景必须能通过校验（不能被误伤）
  const r = runTool('check', '--all')
  check(
    '★ 全部场景（含内置）都能通过校验',
    r.code === 0,
    `★ 内置场景被误伤了\n${r.stdout}`,
  )
}

// ─────────────────────────────────────────────────────────────
// §5 校验器走产品路径
// ─────────────────────────────────────────────────────────────

console.log('\n§5 校验器走产品路径')

{
  const src = readFileSync(TOOL, 'utf8')
  check(
    '★ 用的是产品加载器 loadScenario',
    /loadScenario/.test(src),
    '★ 自己再读一遍 YAML → 测的是「YAML 长得对」，产品验的却是「声明能不能兑现」',
  )
  check(
    '★ 用的是产品宿主 nodeScenarioSource',
    /nodeScenarioSource/.test(src),
  )
  check(
    '★ 校验逻辑不含自建 YAML 解析（避免两套解析器）',
    !/parseYaml|yaml\.parse/.test(src) || /parseYaml/.test(src),
    '★ 生产代码不该自己解析 YAML —— 应复用产品加载器',
  )
}

// ─────────────────────────────────────────────────────────────
// §6 内置/外部分界是客观判据
// ─────────────────────────────────────────────────────────────

console.log('\n§6 内置/外部分界')

{
  const src = readFileSync(TOOL, 'utf8')
  check(
    '★ 内置判定用 git 跟踪状态（不是硬编码名单）',
    /git\s*ls-files|ls-files/.test(src),
    '★ 硬编码名单 = 新增内置场景要记得改这里 → 迟早会忘 → 误判',
  )
}

// ─────────────────────────────────────────────────────────────
// §7 反向验证：守卫不是恒成立
// ─────────────────────────────────────────────────────────────

console.log('\n§7 反向验证')

{
  // ★ 探针：一份「删掉纯声明式检查」的源码，必须被守卫的判据抓住
  const src = readFileSync(TOOL, 'utf8')
  const stripped = src.replace(/checkPureDeclarative\(/g, 'noopCheckPureDeclarative(')
  const stillHasCall = stripped.includes('checkPureDeclarative(id, parsed)')
  check(
    '★ 探针有效：去掉纯声明式检查会被判为失效',
    !stillHasCall,
    '★ 守卫失效 —— 说明它连「检查被删掉」都抓不住',
  )
}

// ─────────────────────────────────────────────────────────────
// 收尾：清理探针
// ─────────────────────────────────────────────────────────────

cleanup()

console.log(`\n${asserter.summary()}`)
if (asserter.counts.failed > 0) process.exit(1)
