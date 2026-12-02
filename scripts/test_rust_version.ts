/**
 * ★★★★★ 守卫：Rust 最低版本声明必须**处处一致**（第五十一轮新增）★★★★★
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【要守什么】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★ 实测踩到的真缺陷（首次 CI 构建直接失败）：
 *
 *   `error: feature edition2024 is required`
 *   `Caused by: failed to parse manifest at .../icu_locale_core-2.4.0/Cargo.toml`
 *
 *   → 根因：CI 固定 `toolchain: '1.77'`，而依赖链实际需要 **1.90**
 *     （实测降级链：1.77 ✗ edition2024 → 1.85 ✗ uuid 要 1.89
 *      → 1.89 ✗ tauri-utils 要 1.90 → **1.90 ✓**）
 *
 * ★★★ 为什么必须守：
 *   ① 这个报错**完全看不出是版本问题**（只说「feature edition2024 is required」）
 *      → 不知道的人会以为要改依赖，而不是改 toolchain
 *   ② 版本号散在**四处**（Cargo.toml / ci.yml / release.yml / CONTRIBUTING）
 *      → 改一处忘三处 = CI 再次红
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【★ 为什么判据是「实测过的下限」而不是「当前最新」】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★ 不能写 `stable` —— 那样每次依赖更新都可能突然要求更高版本，
 *   而报错又看不出原因 → 变成「随机红」。
 * ★ 也不能写太高的版本 —— 会把用旧 Rust 的人挡在门外。
 * → 正确做法：**钉在实测能编译的那个版本**，并让守卫盯着它。
 */

import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createAsserter } from './test_assert.ts'

const ROOT = resolve(import.meta.dirname, '..')

const asserter = createAsserter()
const check = asserter.check

/** ★ 实测得出的最低可用版本（实测链见 CONTRIBUTING.md 的表格） */
const MIN_RUST = '1.90'

function read(rel: string): string {
  return readFileSync(join(ROOT, rel), 'utf8')
}

// ═══════════════════════════════════════════════════════════════════
// §1 Cargo.toml 的 rust-version
// ═══════════════════════════════════════════════════════════════════

console.log('\n§1 Cargo.toml 的 rust-version')

const cargoToml = read('app/src-tauri/Cargo.toml')
const rustVersionMatch = /^rust-version\s*=\s*"([^"]+)"/m.exec(cargoToml)
check('Cargo.toml 声明了 rust-version', rustVersionMatch !== null)
check(
  `★ Cargo.toml 的 rust-version 是 ${MIN_RUST}`,
  rustVersionMatch?.[1] === MIN_RUST,
  `实际 ${rustVersionMatch?.[1]}`,
)

// ═══════════════════════════════════════════════════════════════════
// §2 两个 workflow 的 toolchain
// ═══════════════════════════════════════════════════════════════════

console.log('\n§2 GitHub Actions 的 toolchain')

for (const wf of ['.github/workflows/ci.yml', '.github/workflows/release.yml']) {
  const content = read(wf)
  const toolchains = [...content.matchAll(/toolchain:\s*'([^']+)'/g)].map((m) => m[1])
  check(`${wf} 声明了 toolchain`, toolchains.length > 0)
  check(
    `★ ${wf} 的 toolchain 是 ${MIN_RUST}`,
    toolchains.every((t) => t === MIN_RUST),
    `实际 ${toolchains.join(', ')}`,
  )
  check(
    `★ ${wf} 没有残留旧的 toolchain`,
    !toolchains.includes('1.77'),
    `实际 ${toolchains.join(', ')}`,
  )
}

// ═══════════════════════════════════════════════════════════════════
// §3 文档声明
// ═══════════════════════════════════════════════════════════════════

console.log('\n§3 文档里的版本声明')

const contributing = read('CONTRIBUTING.md')
// ★ 判据放宽：只要文档里出现「Rust 要 <版本>+」或「Rust <版本>+」即算声明了
//   （实际文案是「### ★ 为什么 Rust 要 1.90+」，硬编码 'Rust 1.90+' 会误报）
check(
  `★ CONTRIBUTING.md 声明了 Rust ${MIN_RUST}+`,
  new RegExp(`Rust[^\\n]{0,12}${MIN_RUST.replace('.', '\\.')}\\+`).test(contributing),
  '未找到正确的版本声明',
)
check(
  '★ CONTRIBUTING.md 保留了「实测降级链」的说明',
  contributing.includes('edition2024') && contributing.includes('tauri-utils'),
  '缺少「为什么是这个版本」的实测依据',
)

// ═══════════════════════════════════════════════════════════════════
// §4 release workflow 的交叉编译 targets
// ═══════════════════════════════════════════════════════════════════

console.log('\n§4 交叉编译 targets（实测：Intel 项需要 x86_64-apple-darwin）')

const release = read('.github/workflows/release.yml')
for (const t of ['aarch64-apple-darwin', 'x86_64-apple-darwin', 'x86_64-pc-windows-msvc']) {
  check(`★ release.yml 声明了 target ${t}`, release.includes(t))
}

console.log(`\n${asserter.summary()}`)
if (asserter.counts.failed > 0) process.exit(1)
