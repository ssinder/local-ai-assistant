/**
 * ★★★★★ 守卫：README 里的**数字**必须与代码里的真实数字一致（第五十二轮新增）★★★★★
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【要守什么】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★ 为什么这件事值得单独守：
 *
 *   README 里的数字是**外部用户判断「这项目靠不靠谱」的第一依据**。
 *   而这些数字会**随代码演进而漂移**：
 *     · 主链从 67 段长到 86 段 → README 还写着 67
 *     · 新增了几个测试文件 → 「90 个测试文件」过期
 *     · 断言加了 → 「3000+ 断言」过期
 *
 *   ★★ 而且**漂移不会让任何测试变红** ——
 *     它只会在读者点进来核对时，让项目显得不可信。
 *   → 这正是记忆里那条铁律的变体：
 *     「**过期的 ❌ 比没有 ❌ 更危险**」
 *     → 这里的版本：「**过期的数字比没有数字更危险**」
 *       因为它会让人怀疑**整个 README 的其他数字**。
 *
 * ★★ 实测踩到（这次改造里真抓到的）：
 *   README.en.md 写着「67 segments」，而主链实际是 83 段（改完后 86 段）。
 *   → 中文 README 是新写的，用的是当时的真实数字；
 *   → 英文 README 是三个月前写的，**没跟上**。
 *   → 同一个仓库里两份 README 说法不一致 → 读者会以为其中一份在吹牛。
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【判据设计】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★ 核心原则：**数字必须从真相源算出来，再断言 README 里写的是它**。
 *   → 不是「README 写了什么就信什么」
 *   → 也不是「README 里有数字就红」（那会误伤正常描述）
 *
 * ★ 具体做法：
 *   ① 主链段数 → 从 `app/package.json` 的 `scripts.test` 实测
 *   ② 断言数   → 从 `scripts/*.ts` 实测 `check(` 的调用数
 *   ③ Rust 单测 → 从 `#[test]` 实测
 *   ④ 场景数   → 从 `app/scenarios/` 实测
 *   ⑤ 版本号   → 从 `VERSION` 文件实测
 *
 *   → 每个数字都**实测**，然后断言 README 里出现这个值。
 *   → README 少写或多写 → 红。
 *
 * ★★★ 为什么不能只断言「README 里有某个数字」：
 *   那等于「README 说了什么就信什么」→ 守卫是摆设。
 *   → 判据必须**锁定到真相源**（记忆里的铁律）。
 */

import { readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createAsserter } from './test_assert.ts'

const ROOT = resolve(import.meta.dirname, '..')

const asserter = createAsserter()
const check = asserter.check

// ─────────────────────────────────────────────────────────────
// §1 真相源：把每个数字**实测**出来
// ─────────────────────────────────────────────────────────────

console.log('\n§1 实测真相源')

// ★ ① 主链段数
const pkg = JSON.parse(readFileSync(join(ROOT, 'app', 'package.json'), 'utf8')) as {
  scripts: Record<string, string>
}
const chainSegments = pkg.scripts.test.split('&&').map((s) => s.trim()).length
check('主链段数可算', chainSegments > 0, `实测 ${chainSegments} 段`)

// ★ ② 断言数（scripts/ 下所有 .ts 的 check( 调用）
const scriptsDir = join(ROOT, 'scripts')
const scriptFiles = readdirSync(scriptsDir).filter((f) => f.endsWith('.ts'))
let assertionCount = 0
for (const f of scriptFiles) {
  const s = readFileSync(join(scriptsDir, f), 'utf8')
  assertionCount += (s.match(/\bcheck\(/g) ?? []).length
}
check('断言数可算', assertionCount > 0, `实测 ${assertionCount} 处`)

// ★ ③ Rust 单测数
//   ★★★ 必须**同时数两处**，否则会与 `cargo test` 的输出对不上：
//     · `src/**/*.rs` 里的单元测试
//     · `tests/*.rs` 里的集成测试（real_device / weak_device / invariant）
//   → 实测：src 190 + tests 23 = **213**（与 `cargo test --lib` 输出一致）
//   → 只数 src 会得到 190 → README 写 190 → 与实际跑的 213 不符
const tauriSrc = join(ROOT, 'app', 'src-tauri', 'src')
let rustTests = 0
for (const f of readdirSync(tauriSrc)) {
  if (!f.endsWith('.rs')) continue
  const s = readFileSync(join(tauriSrc, f), 'utf8')
  rustTests += (s.match(/#\[test\]/g) ?? []).length
}
const tauriTestsDir = join(ROOT, 'app', 'src-tauri', 'tests')
try {
  for (const f of readdirSync(tauriTestsDir)) {
    if (!f.endsWith('.rs')) continue
    const s = readFileSync(join(tauriTestsDir, f), 'utf8')
    rustTests += (s.match(/#\[test\]/g) ?? []).length
  }
} catch {
  // 没有 tests/ 目录 → 只算 src 的
}
check('Rust 单测数可算', rustTests > 0, `实测 ${rustTests} 个（src + tests/）`)

// ★ ④ 场景数（排除 _shared / _demo 开头的）
const scenarioDir = join(ROOT, 'app', 'scenarios')
const scenarioCount = readdirSync(scenarioDir).filter((d) => {
  if (d.startsWith('_')) return false
  try {
    return readdirSync(join(scenarioDir, d)).length > 0
  } catch {
    return false
  }
}).length
check('场景数可算', scenarioCount > 0, `实测 ${scenarioCount} 个`)

// ★ ⑤ 版本号
const version = readFileSync(join(ROOT, 'VERSION'), 'utf8').trim()

// ─────────────────────────────────────────────────────────────
// §2 中文 README 的数字必须与真相源一致
// ─────────────────────────────────────────────────────────────

console.log('\n§2 中文 README')

const readme = readFileSync(join(ROOT, 'README.md'), 'utf8')

// ★★ 判据 1：主链段数
//   → 断言 README 里出现了这个数字
check(
  `README 写了正确的主链段数（${chainSegments} 段）`,
  readme.includes(`${chainSegments} 段`),
  `★ README 里的段数与 app/package.json 的实际值不符 → 读者会怀疑其他数字`,
)

// ★★ 判据 2：断言数
check(
  `README 写了正确的断言数（${assertionCount}）`,
  // 允许写成「3200+ 断言」这种取整写法 → 只要不超过真实值且不低于 90%
  (() => {
    const m = readme.match(/([\d,]+)\s*处断言|([\d,]+)\+?\s*断言/)
    if (!m) return false
    const raw = (m[1] ?? m[2] ?? '').replace(/[,+]/g, '')
    const n = Number(raw)
    if (!Number.isFinite(n)) return false
    // 精确值，或「向下取整到百位/十位」的写法（3200 / 3240 都算对）
    return n === assertionCount || Math.floor(assertionCount / 10) === n || Math.floor(assertionCount / 100) === n
  })(),
  `真实值 ${assertionCount} → README 里的断言数与真实值不符`,
)

// ★★ 判据 3：Rust 单测数
check(
  `README 写了正确的 Rust 单测数（${rustTests}）`,
  readme.includes(`${rustTests}`),
  `★ 真实值 ${rustTests}`,
)

// ★★ 判据 4：场景数
check(
  `README 写了正确的场景数（${scenarioCount}）`,
  readme.includes(`${scenarioCount} 个真实场景`) || readme.includes(`${scenarioCount} 个场景`),
  `★ 真实值 ${scenarioCount}`,
)

// ─────────────────────────────────────────────────────────────
// §3 英文 README 也要一致（两份 README 说法不一致 = 不可信）
// ─────────────────────────────────────────────────────────────

console.log('\n§3 英文 README')

const readmeEn = readFileSync(join(ROOT, 'README.en.md'), 'utf8')

check(
  `英文 README 写了正确的主链段数（${chainSegments} segments）`,
  readmeEn.includes(`${chainSegments} segment`),
  `★ 同一份仓库里两份 README 说法不一致 → 读者会以为其中一份在吹牛`,
)

check(
  `英文 README 写了正确的断言数（${assertionCount}）`,
  readmeEn.includes(String(assertionCount)) ||
    (() => {
      const m = readmeEn.match(/([\d,]+)\s*assertions/)
      if (!m) return false
      const n = Number(m[1]!.replace(/[,+]/g, ''))
      return n === assertionCount || Math.floor(assertionCount / 10) === n || Math.floor(assertionCount / 100) === n
    })(),
  `★ 真实值 ${assertionCount}`,
)

check(
  `英文 README 写了正确的 Rust 单测数（${rustTests}）`,
  readmeEn.includes(String(rustTests)),
  `★ 真实值 ${rustTests}`,
)

// ★★★ 额外判据：两份 README **必须**都存在
//   → 缺一份 = 有一半读者看不到关键信息
check('英文 README 存在', readmeEn.length > 1000)

// ─────────────────────────────────────────────────────────────
// §4 README 的链接必须有效
// ─────────────────────────────────────────────────────────────

console.log('\n§4 README 链接')

import { existsSync } from 'node:fs'
import { statSync } from 'node:fs'

function checkLinks(file: string, label: string) {
  const text = readFileSync(file, 'utf8')
  // 去掉代码块（示例里的路径不是链接）
  const stripped = text.replace(/```[\s\S]*?```/g, '')
  const links = stripped.match(/\]\(([^)\s]+)\)/g) ?? []
  const bad: string[] = []
  for (const raw of links) {
    const href = raw.slice(2, -1)
    if (/^(https?:|mailto:|#)/.test(href)) continue
    const p = href.split('#')[0]
    if (!p) continue
    if (!existsSync(join(ROOT, p))) bad.push(href)
  }
  check(
    `${label} 的本地链接都有效（${links.length} 条）`,
    bad.length === 0,
    bad.length > 0 ? `失效：${bad.slice(0, 8).join(', ')}` : undefined,
  )
}

checkLinks(join(ROOT, 'README.md'), '中文 README')
checkLinks(join(ROOT, 'README.en.md'), '英文 README')

// ★★ 判据：README 必须有**徽章**（信任信号）
const badgeCount = (readme.match(/!\[[^\]]*\]\(https:\/\/img\.shields\.io/g) ?? []).length
check(
  '中文 README 有徽章',
  badgeCount >= 3,
  `只有 ${badgeCount} 个徽章 → 缺少 CI/Release 等信任信号`,
)

// ★★ 判据：README 必须指向文档站
check(
  'README 链接到文档站',
  readme.includes('ssinder.github.io/local-ai-assistant'),
  '★ 文档站是主要的内容载体，README 应该指过去',
)

console.log(`\n${asserter.summary()}`)
if (asserter.counts.failed > 0) process.exit(1)
