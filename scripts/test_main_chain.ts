/**
 * ★★★★★ 守卫：测试主链的**结构**必须干净（第五十一轮新增）★★★★★
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【要守什么】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★ 实测踩到的两个问题（都在 CI 上暴露）：
 *
 *   ① **主链有重复段**
 *      我用脚本往 package.json 的主链里插入新测试时，
 *      用了「replace 一个已存在的片段」的写法
 *      → 每次执行都命中**第一次**出现的位置 → **越插越乱**
 *      → 实测主链从 79 段膨胀到 **96 段**，其中 7 段重复
 *      → 后果：CI 日志里同一个测试跑两遍 → **浪费时间 + 掩盖真实失败**
 *      → 而且「重复」这件事**本地看不出来**（测试全绿），只有数一遍才知道
 *
 *   ② **主链漏了新测试**
 *      新加的守卫如果没接进主链 → CI 上根本不跑 → **等于没加**
 *      （本项目的老问题：记忆里记着「第 53 段中断，后 12 段从未执行」）
 *
 * ★★ 判据：
 *   ① 主链里不允许有重复的 `npm run xxx`
 *   ② 所有 `test:*` 脚本（除了少数明确排除的）都必须在主链里
 *   ③ 主链不能为空、必须有足够长度
 */

import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createAsserter } from './test_assert.ts'

const ROOT = resolve(import.meta.dirname, '..')
const PKG = join(ROOT, 'app', 'package.json')

const asserter = createAsserter()
const check = asserter.check

const pkg = JSON.parse(readFileSync(PKG, 'utf8')) as {
  scripts: Record<string, string>
}

const main = pkg.scripts['test'] ?? ''

console.log('\n§1 主链基本形态')

const cmds = main.match(/npm run ([\w:-]+)/g)?.map((s) => s.replace('npm run ', '')) ?? []
check('★ 主链存在', main.length > 0)
check('★ 主链有足够长度（> 40 段）', cmds.length > 40, `实际 ${cmds.length} 段`)

console.log('\n§2 ★ 主链不许有重复段')

const seen = new Set<string>()
const dups: string[] = []
for (const c of cmds) {
  if (seen.has(c)) dups.push(c)
  seen.add(c)
}
check(
  '★ 主链没有重复的测试段',
  dups.length === 0,
  dups.length > 0 ? `重复 ${dups.length} 次：${[...new Set(dups)].join(', ')}` : '',
)

console.log('\n§3 ★ 所有测试脚本都要在主链里（漏接 = 没跑）')

/**
 * ★ 明确排除的脚本 —— 判据是**语义**（「需要真机引擎」），不是名字前缀。
 *
 * ★★★ 实测踩到的坑：
 *   原本只排除 `test:e2e` 前缀 → 漏了 `test:code-explain-e2e`
 *   （它叫 `...-e2e` 而不是 `e2e-...`）→ 守卫误报。
 *   → 正确判据：**名字里含 `e2e`**（不管是前缀还是后缀）。
 *
 * · `*e2e*` —— 需要真机引擎（llama-server 在跑），在 `test:e2e:all` 里
 * · `typecheck*` / `build` / `dev` / `preview` —— 不是测试
 * · `tauri` / `shot` —— 不是测试
 */
const EXCLUDED_PREFIXES = ['typecheck', 'build', 'dev', 'preview', 'tauri', 'shot']
const isExcluded = (k: string): boolean =>
  EXCLUDED_PREFIXES.some((p) => k.startsWith(p)) || k.includes('e2e')

const allTestScripts = Object.keys(pkg.scripts).filter(
  (k) => k.startsWith('test:') && !isExcluded(k),
)

const missing = allTestScripts.filter((s) => !seen.has(s))
check(
  '★ 所有 test:* 脚本都在主链里',
  missing.length === 0,
  missing.length > 0 ? `漏了 ${missing.length} 个：${missing.join(', ')}` : '',
)

console.log('\n§4 ★ 主链里的命令都存在（拼写错误 = 静默跳过）')

const notExist = cmds.filter((c) => !(c in pkg.scripts))
check(
  '★ 主链引用的脚本都存在',
  notExist.length === 0,
  notExist.length > 0 ? `不存在：${notExist.join(', ')}` : '',
)

console.log(`\n${asserter.summary()}`)
if (asserter.counts.failed > 0) process.exit(1)
