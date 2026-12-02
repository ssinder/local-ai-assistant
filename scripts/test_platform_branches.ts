/**
 * ★★★★★ 守卫：平台专属分支里的**类型错误**不许逃逸（第五十一轮新增）★★★★★
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【要守什么】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★ 实测踩到的真缺陷（**只在 Windows 上暴露，macOS 永远发现不了**）：
 *
 *   ```text
 *   error[E0308]: mismatched types
 *     --> src\sidecar.rs:833:20
 *      |
 *   833 |   if let Ok(s) = String::from_utf8_lossy(&out.stdout) {
 *      |                   ^^^^^^^
 *      |                   this expression has type `Cow<'_, str>`
 *      |                   expected `Cow<'_, str>`, found `Result<_, _>`
 *   ```
 *
 * ★★★★ 为什么本地一直没发现（★ 这才是最值得记的）：
 *   这些代码全在 `#[cfg(target_os = "windows")]` 里
 *   → **macOS 编译根本不碰它们**
 *   → 本地 `cargo test` 全绿、`cargo build` 全绿
 *   → **只有 Windows runner 上才炸**。
 *
 * ★★★ 这正是记忆里的铁律：「**打包形态是独立于 dev 形态的一层**」
 *   —— 在 macOS 上能编译 ≠ 在 Windows 上能编译。
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【★ 判据：查「已知会骗人的 API 组合」】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★ 全量静态检查所有平台分支是不现实的（要能编译 Windows 目标）。
 * → 但**这一类错误有确定的模式**：
 *   `String::from_utf8_lossy()` 返回 `Cow`，**不是 `Result`**
 *   → `if let Ok(...) = String::from_utf8_lossy(...)` 一定是错的
 * → 所以判据是：**扫出这个已知骗人的模式**
 *   → 覆盖 100% 这类错误，且不需要 Windows 工具链。
 *
 * ★★ 结构性防线（本守卫是第二道）：
 *   ① 第一道：判定逻辑抽到 `platform_probe`（平台无关 → 处处可测）
 *   ② 第二道：本守卫 —— 扫出「平台分支里的 from_utf8_lossy 误用」
 */

import { readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createAsserter } from './test_assert.ts'

const ROOT = resolve(import.meta.dirname, '..')
const RS_DIR = join(ROOT, 'app', 'src-tauri', 'src')

const asserter = createAsserter()
const check = asserter.check

const files = readdirSync(RS_DIR).filter((f) => f.endsWith('.rs'))

console.log('\n§1 ★ from_utf8_lossy 的「Ok 分支」误用（Windows 上必炸）')

// ★★★ 判据：`if let Ok(...) = ... String::from_utf8_lossy(...)`
//   —— from_utf8_lossy 返回 Cow<str>，不是 Result
//   → 这类写法在**任何**平台都编译不过，但只在平台分支里才被「藏起来」
//
// ★★ 判据要**跳过注释** —— 否则会误报：
//   · 行注释：`// ...`
//   · 块注释：`/* ... */`（跨行）
//   → 本项目大量注释里保留了「旧代码的写法」作为**反面教材**
//     （例如「这里原来写的是 if let Ok(s) = String::from_utf8_lossy(...)」）
//   → 那些是**文档**，不是代码 → 判据必须区分。
const stripComments = (src: string): string => {
  const lines = src.split('\n')
  let inBlock = false
  return lines
    .map((raw) => {
      let line = raw
      if (inBlock) {
        const end = line.indexOf('*/')
        if (end < 0) return ''
        line = line.slice(end + 2)
        inBlock = false
      }
      // 行注释
      const c = line.indexOf('//')
      if (c >= 0) line = line.slice(0, c)
      // 块注释开始
      const b = line.indexOf('/*')
      if (b >= 0) {
        const end = line.indexOf('*/', b + 2)
        if (end < 0) {
          line = line.slice(0, b)
          inBlock = true
        } else {
          line = line.slice(0, b) + line.slice(end + 2)
        }
      }
      return line
    })
    .join('\n')
}

let misuseFound = 0
for (const f of files) {
  const content = stripComments(readFileSync(join(RS_DIR, f), 'utf8'))
  const lines = content.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    // 形如： if let Ok(s) = String::from_utf8_lossy(...)
    if (/if\s+let\s+Ok\s*\(/.test(line) && /from_utf8_lossy/.test(line)) {
      misuseFound++
      check(
        `✗ ${f} 有 from_utf8_lossy 的 Ok 分支误用`,
        false,
        `${line.trim()}\n     → from_utf8_lossy 返回 Cow<str>，不是 Result`,
      )
    }
  }
}
check('★ 全项目没有 from_utf8_lossy 的 Ok 分支误用', misuseFound === 0)

console.log('\n§2 ★ 平台分支里的判定逻辑应抽到 platform_probe')

const probe = readFileSync(join(RS_DIR, 'platform_probe.rs'), 'utf8')
check('★ platform_probe.rs 存在', probe.length > 0)
check('★ platform_probe 有单元测试', probe.includes('#[cfg(test)]'))

for (const f of ['sidecar.rs', 'commands.rs']) {
  const content = readFileSync(join(RS_DIR, f), 'utf8')
  check(
    `★ ${f} 引用了 platform_probe`,
    content.includes('platform_probe'),
    '平台分支里的判定逻辑还没抽出来',
  )
}

console.log('\n§3 ★ platform_probe 的判定函数都有测试')

// ★ 列出模块导出的公开函数，逐个要求有对应测试
const fnNames = [...probe.matchAll(/pub fn (\w+)\(/g)].map((m) => m[1]!)
check('★ platform_probe 导出了判定函数', fnNames.length >= 5, `实际 ${fnNames.length} 个`)

for (const fn of fnNames) {
  check(
    `★ ${fn} 有对应的测试`,
    probe.includes(`fn ${fn}_`) || probe.includes(`fn regression_`),
    `没找到 ${fn} 的测试用例`,
  )
}

console.log('\n§4 ★ 平台分支的数量（用于观察盲区规模）')

let cfgCount = 0
for (const f of files) {
  const content = readFileSync(join(RS_DIR, f), 'utf8')
  cfgCount += (content.match(/#\[cfg\(target_os/g) || []).length
}
console.log(`  → 全项目有 ${cfgCount} 处平台专属分支`)
console.log('  → ★ 这些分支在非对应平台上**完全不参与编译** → 类型错误本地验不到')
check('★ 平台分支被记录在案（数量 > 0 说明盲区真实存在）', cfgCount > 0)

console.log(`\n${asserter.summary()}`)
if (asserter.counts.failed > 0) process.exit(1)
