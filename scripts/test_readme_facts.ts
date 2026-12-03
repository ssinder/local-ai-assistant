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

// ★★★ 关于「允许取整 / 下界」的语义（本轮修过 bug）★★★
//
//   原实现：`n === assertionCount || Math.floor(assertionCount / 10) === n || ...`
//   → 真实值 3275 时，`Math.floor(3275/10)` = **327**
//   → 所以它只接受「327+」这种写法，**不接受「3270」**（明明是合理的向下取整）
//   → 判据名不副实：写的是「向下取整到十位」，实际做的是「除以十」
//
// ★★ 正确语义：
//   ① **带 `+` 的写法 = 下界** → 只要真实值 ≥ 它就算对
//      → 「3200+ 处断言」在真实值 3324 时仍然成立
//      → 而且**永远不会过期** —— 断言数只增不减，下界不会说谎
//   ② **不带 `+` 的写法 = 精确值或向下取整**
//      → 「3270 处断言」在真实值 3275 时成立（向下取整到十位）
//      → 「3300 处断言」不成立（向上取整 = 夸大）
const isRoundedDown = (n: number, real: number): boolean => {
  if (!Number.isFinite(n) || n <= 0) return false
  if (n === real) return true
  // 向下取整到十位或百位
  return Math.floor(real / 10) * 10 === n || Math.floor(real / 100) * 100 === n
}

/**
 * 解析 README 里的断言数（中英文都支持）
 * @returns 数字；带 `+` 时第二个返回值为 true（表示这是下界写法）
 */
function parseAssertionCount(src: string): { n: number; isLowerBound: boolean } | null {
  // ★ 中英文两种写法都要认：
  //   中文：「3200+ 处断言」「3324 处断言」
  //   英文：「3,200+ assertions」「3,324 assertions」
  const m = src.match(/([\d,]+)\s*(\+?)\s*(?:处断言|断言|assertions?)/)
  if (!m) return null
  const n = Number(m[1]!.replace(/[,+]/g, ''))
  if (!Number.isFinite(n)) return null
  return { n, isLowerBound: m[2] === '+' }
}

check(
  `README 写了正确的断言数（${assertionCount}）`,
  // ★★★ 支持三种写法（这三种都是诚实的）：
  //   ① 精确：「3324 处断言」
  //   ② 向下取整：「3320 处断言」
  //   ③ 带 + 的保守下界：「3200+ 处断言」—— **推荐写法**
  //      → 因为断言数会被「守卫自己新增断言」持续推高，
  //        精确写法必然反复过期 → 逼着人不停改 README → 最后干脆不改守卫。
  //      → 写成下界则**永远不会过期**，且不说谎。
  (() => {
    const parsed = parseAssertionCount(readme)
    if (!parsed) return false
    if (parsed.isLowerBound) return parsed.n <= assertionCount
    return isRoundedDown(parsed.n, assertionCount)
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

// ★★★ 反向判据：**任何**段数写法都必须等于真实值 ★★★
//
//   ★ 为什么要这条：原判据只检查「正确值在不在」，
//     → 于是「88-segment」和「87-segment」能同时存在，守卫照样绿。
//     → 实测踩到：README.md 改成 88 段后，README.en.md 里
//        「88 segments」改了，但徽章行的「87-segment」没改 → 事实不一致。
//
//   ★ 判据：**扫出所有段数写法，逐个比对** ——
//     不管写成 "87 段" / "87段" / "87-segment" / "87 segments"，
//     只要数字不是真实值就红。
const staleSegmentNumbers = (src: string): number[] => {
  const found: number[] = []
  // 中文：「87 段」「87段测试链」
  for (const m of src.matchAll(/(\d+)\s*段/g)) found.push(Number(m[1]))
  // 英文：「87-segment」「87 segments」「87-segment test chain」
  for (const m of src.matchAll(/(\d+)[\s-]segment/g)) found.push(Number(m[1]))
  return found
}

{
  const staleZh = staleSegmentNumbers(readme).filter((n) => n !== chainSegments)
  check(
    `中文 README 里没有过期的段数（真实 ${chainSegments}）`,
    staleZh.length === 0,
    staleZh.length > 0 ? `★ 出现过期段数：${[...new Set(staleZh)].join(', ')}` : undefined,
  )
  const staleEn = staleSegmentNumbers(readmeEn).filter((n) => n !== chainSegments)
  check(
    `英文 README 里没有过期的段数（真实 ${chainSegments}）`,
    staleEn.length === 0,
    staleEn.length > 0 ? `★ 出现过期段数：${[...new Set(staleEn)].join(', ')}` : undefined,
  )
}

check(
  `英文 README 写了正确的断言数（${assertionCount}）`,
  (() => {
    const parsed = parseAssertionCount(readmeEn)
    if (!parsed) return false
    if (parsed.isLowerBound) return parsed.n <= assertionCount
    return isRoundedDown(parsed.n, assertionCount)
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

// ─────────────────────────────────────────────────────────────
// §5 守卫自检：取整语义必须真的成立
// ─────────────────────────────────────────────────────────────
//
// ★★★ 为什么需要这个 ★★★
//
//   上面那个「允许取整」的判据，本轮修过一个 bug：
//   原来写的是 `Math.floor(assertionCount / 10) === n`
//   → 真实值 3275 时它只接受「327」，**不接受「3270」**
//   → 判据说「允许向下取整到十位」，实际不是。
//
//   ★★ 而这个 bug 有一个恶劣性质：**它会让合法的 README 变红**。
//   → 于是最省事的「修法」是把守卫删掉或放宽 → 守卫就此失效。
//   → 所以必须给守卫本身配反向用例。
//
// ★ 判据：把 isRoundedDown 的语义钉死 ——
//   ✓ 精确值合法
//   ✓ 向下取整到十位/百位合法
//   ✗ 向上取整非法（夸大）
//   ✗ 超出真实值非法
//   ✗ 差太远非法

console.log('\n§5 取整语义自检')

// ★★ 下界语义（新增）：带 `+` 的写法只要求「真实值 ≥ 写的数」
const isLowerBoundOk = (n: number, real: number): boolean => n > 0 && n <= real

check('取整：精确值合法', isRoundedDown(3275, 3275))
check('取整：向下取整到十位合法', isRoundedDown(3270, 3275))
check('取整：向下取整到百位合法', isRoundedDown(3200, 3275))
check(
  '取整：向上取整非法（不能夸大）',
  !isRoundedDown(3280, 3275),
  '★ 向上取整 = 夸大断言数 → 不可信',
)
check('取整：超过真实值非法', !isRoundedDown(4000, 3275))
check('取整：差太远非法', !isRoundedDown(3000, 3275))
check('取整：0 与负数非法', !isRoundedDown(0, 3275) && !isRoundedDown(-10, 3275))
check(
  '取整：NaN 非法',
  !isRoundedDown(Number.NaN, 3275),
)

// ★★★ 下界语义自检 —— 这条判据是本轮新增的，必须自己也被验一遍 ★★★
//   → 「3200+」在真实值涨到 3400 时仍应成立（永不过期）
//   → 但「3400+」在真实值 3324 时不成立（夸大）
check('下界：真实值高于下界时合法', isLowerBoundOk(3200, 3324))
check('下界：真实值等于下界时合法', isLowerBoundOk(3200, 3200))
check('下界：下界高于真实值时非法', !isLowerBoundOk(3400, 3324))
check('下界：0 与负数非法', !isLowerBoundOk(0, 3324) && !isLowerBoundOk(-1, 3324))
check(
  '下界：NaN 非法',
  !isLowerBoundOk(Number.NaN, 3324),
)

console.log(`\n${asserter.summary()}`)
if (asserter.counts.failed > 0) process.exit(1)
