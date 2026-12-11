/**
 * ★★★★★ 守卫：CSP 与运行时编译（2026-12-10）★★★★★
 *
 * 【背景：真机测试定位到 9/10 场景加载失败的根因】
 *   内置场景的 `businessRules[].check` 由 `compileRule` 用 `new Function` 编译，
 *   而 CSP 没有 `script-src 'unsafe-eval'` → **运行时编译被浏览器安全策略挡掉**。
 *   唯一没有 step 级业务规则的 table-analyze 因此能加载 —— 这解释了「1/10」。
 *
 * 【为什么这是可接受的临时方案】
 *   · eval 只用于编译**内置、随源码发版、经人工审查**的规则源码
 *   · 第三方场景包**不能**带 `check`（package-guard 会拒，见 test_package_guard）
 *   · WebView 不加载任何远程内容，connect-src 仍锁死在本机回环
 *   ★ 但它确实削弱了纵深防御 → **真正的修法是构建期预编译规则**（见 upgrade-plan）
 *
 * 【要守什么】
 *   1. CSP 必须有 script-src 'self' 'unsafe-eval'（否则 9/10 场景全废）
 *   2. ★ 产品代码里 `new Function` 只能出现在 compileRule（不许到处 eval）
 *   3. ★ 第三方包仍然不能带 check（闸门没被放宽）
 *   4. 文档里必须写清这是临时方案与移除计划
 */
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createAsserter } from './test_assert.ts'

const ROOT = resolve(import.meta.dirname, '..')
const asserter = createAsserter()
const check = asserter.check

console.log('\n§1 CSP')
{
  const conf = JSON.parse(readFileSync(join(ROOT, 'app/src-tauri/tauri.conf.json'), 'utf8')) as {
    app: { security: { csp: string } }
  }
  const csp = conf.app.security.csp
  const scriptSrc = csp.split(';').map((s) => s.trim()).find((s) => s.startsWith('script-src')) ?? ''
  check('★ 有显式 script-src', scriptSrc.length > 0, csp)
  check('★ script-src 含 self（不许放开远程脚本）', scriptSrc.includes("'self'"))
  // ★★★ 2026-12-11：业务规则已改为**构建期预编译** → 产品运行时不再 eval
  //   → CSP 里的 'unsafe-eval' **必须已经移除**（留着就是白白削弱纵深防御）
  check('★ script-src 不再含 unsafe-eval（规则已预编译）',
    !scriptSrc.includes("'unsafe-eval'"), `还留着 → 纵深防御被无谓削弱：${scriptSrc}`)
  check('★ default-src 仍是 self', csp.includes("default-src 'self'"))
  check('★ connect-src 仍锁死本机回环', csp.includes('127.0.0.1') && !csp.includes('*://'))
}

console.log('\n§2 ★ 产品里的 eval 只能有一处')
{
  const hits: string[] = []
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name)
      if (statSync(p).isDirectory()) {
        if (name === 'node_modules') continue
        walk(p)
      } else if (name.endsWith('.ts')) {
        const src = readFileSync(p, 'utf8')
        if (/new Function\s*\(/.test(src)) hits.push(p.replace(ROOT + '/', ''))
      }
    }
  }
  walk(join(ROOT, 'app/src'))
  check('★ new Function 只出现在 compileRule 所在的模块',
    hits.length === 1 && hits[0].endsWith('orchestrator/manifest-loader.ts'),
    `实际：${hits.join(', ')}`)
}

console.log('\n§3 ★ 第三方包仍然不能带 check（闸门没被放宽）')
{
  const guardSrc = readFileSync(join(ROOT, 'app/src/orchestrator/package-guard.ts'), 'utf8')
  check('闸门仍然拦 businessRules[].check', guardSrc.includes("r.check"))
  check('闸门仍然拦 tools[].module', guardSrc.includes('tl.module'))
}

console.log('\n§4 文档必须记录这段历史与结论')
{
  const plan = readFileSync(join(ROOT, 'docs/upgrade-plan.md'), 'utf8')
  check('★ 方案里记录了 unsafe-eval 的来龙去脉', plan.includes('unsafe-eval'))
  check('★ 方案里记录了「构建期预编译规则」', plan.includes('预编译'))
  check('★ 方案里写明它已被移除', plan.includes('已移除') || plan.includes('不再需要'))
}

console.log(`\n${'─'.repeat(60)}`)
console.log(asserter.summary())
console.log('─'.repeat(60))
if (asserter.counts.failed > 0) process.exit(1)
