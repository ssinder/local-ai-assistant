/**
 * ★★★★★ 守卫：CI 会跑的 Python 脚本必须**有 UTF-8 保护**（第五十一轮新增）★★★★★
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【要守什么】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★ 实测踩到的真缺陷（GitHub Actions 的 Windows runner）：
 *
 *   UnicodeEncodeError: 'charmap' codec can't encode characters
 *   in position 0-1: character maps to <undefined>
 *
 *   ★★★ 根因：Windows 的 `sys.stdout` 默认编码是 **cp1252**，
 *     而脚本日志里有 ✅ ❌ 💡 ★ → 等字符
 *     → `print()` 直接抛异常
 *     → ★ **连「打印日志」这一步都会崩** —— 不是显示不好看，是跑不完。
 *
 * ★★★ 为什么需要守：
 *   ① 这个坑**只在 Windows 上出现** —— 本机 macOS 永远测不出来
 *   ② 修一个脚本很容易，**漏一个就再挂一次 CI**
 *   ③ 判据必须**从 workflow 反推**（CI 实际跑哪些脚本），
 *     而不是「我记得哪些脚本有 emoji」
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【★ 判据：从 workflow 里解析出实际被调用的脚本】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★ 不硬编码脚本名单 —— 名单会过期。
 * → 每次都从 `.github/workflows/*.yml` 里 grep 出 `python3 ... scripts/xxx.py`，
 *   对**每一个**都断言它有 UTF-8 保护。
 * → ★ 这样「新增一个 CI 脚本却忘了加保护」会被当场抓住。
 */

import { execFileSync } from 'node:child_process'
import { readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createAsserter } from './test_assert.ts'

const ROOT = resolve(import.meta.dirname, '..')
const WF_DIR = join(ROOT, '.github', 'workflows')

const asserter = createAsserter()
const check = asserter.check

/** ★ 从 workflow 里找出所有被调用的 Python 脚本 */
function findCalledScripts(): string[] {
  const found = new Set<string>()
  for (const f of readdirSync(WF_DIR)) {
    if (!f.endsWith('.yml') && !f.endsWith('.yaml')) continue
    const content = readFileSync(join(WF_DIR, f), 'utf8')
    // 匹配 python3 / python 后跟脚本路径
    for (const m of content.matchAll(/python3?\s+((?:\.\.\/)?scripts\/[\w.-]+\.py)/g)) {
      found.add(m[1]!.replace('../', ''))
    }
  }
  return [...found]
}

console.log('\n§1 CI 实际调用的 Python 脚本')

const called = findCalledScripts()
check('★ 找到了 CI 会跑的 Python 脚本', called.length > 0, `实际 ${called.join(', ')}`)
console.log(`  → ${called.join(', ')}`)

console.log('\n§2 每个脚本都必须有 UTF-8 保护')

for (const rel of called) {
  const full = join(ROOT, rel)
  const content = readFileSync(full, 'utf8')

  const hasImport = /import\s+utf8_stdout/.test(content)
  const hasSelfCall = /utf8_stdout\.force_utf8\(\)|_force_utf8_stdout\(\)/.test(content)

  check(
    `★ ${rel} 有 UTF-8 保护（import utf8_stdout）`,
    hasImport,
    '缺少 utf8_stdout 的 import → 在 Windows 上打印 emoji 会崩',
  )
  check(
    `★ ${rel} 确实调用了 UTF-8 强制函数`,
    hasSelfCall,
    'import 了但没调用 → 等于没保护',
  )
}

console.log('\n§3 共享模块自身可用')

const helper = readFileSync(join(ROOT, 'scripts', 'utf8_stdout.py'), 'utf8')
check('★ utf8_stdout.py 存在且导出了 force_utf8', /def force_utf8\(/.test(helper))
check('★ utf8_stdout.py 用了 errors="replace"（日志不该让流程失败）', /errors="replace"/.test(helper))

// ★ 真跑一次自检（它自己就会打印 emoji）
try {
  const out = execFileSync('python3', [join(ROOT, 'scripts', 'utf8_stdout.py')], {
    encoding: 'utf8',
    timeout: 30000,
  })
  check('★ utf8_stdout.py 自检能跑通', out.includes('UTF-8'), out.slice(0, 120))
} catch (e) {
  check('★ utf8_stdout.py 自检能跑通', false, String(e).slice(0, 200))
}

console.log(`\n${asserter.summary()}`)
if (asserter.counts.failed > 0) process.exit(1)
