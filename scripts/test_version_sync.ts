/**
 * ★★★★★ 守卫：版本号必须处处一致（第五十一轮新增）★★★★★
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【要守什么】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★ 实测：版本号**手写在三处**：
 *   ① `app/package.json`            → `"version": "0.1.0"`
 *   ② `app/src-tauri/tauri.conf.json` → `"version": "0.1.0"`
 *   ③ `app/src-tauri/Cargo.toml`    → `version = "0.1.0"`
 *   （外加 `app/package-lock.json` 的两处）
 *
 * ★★★ 为什么这是必须守的：
 *   发布流程要打 tag（`v0.1.0`），而**安装包上显示的版本来自 tauri.conf.json**
 *   → 三处不一致 → 用户看到的版本号和 tag 对不上
 *   → **而且这不会让任何测试变红**（没有任何测试比对版本号）。
 *
 * ★★★ 修法：**根目录 `VERSION` 文件是唯一真相源**，
 *   三处配置由脚本从它同步；本守卫**独立**再验一遍——
 *   → 不靠「脚本跑过了」来相信它，而是**直接读三处文件比对**。
 *
 * ★★ 判据：「同一份语义只能有一个真相源」+「声明了≠生效了」
 *   —— 光有同步脚本不够 → 必须有**可执行的守卫**盯着。
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【为什么同步是「单向」的（VERSION → 三处），而不是双向】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★ 双向同步会问「谁是主？」，答案永远是 VERSION。
 *   → 同步方向唯一 = 不可能产生「两个源互相覆盖」的死循环。
 *   → 守卫反向验证：**手工把某处改成错误值 → 本守卫必红**。
 */

import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
// ★ 本守卫用共享断言工具（示范 + 让「有人用」成立）
import { createAsserter } from './test_assert.ts'

const ROOT = resolve(import.meta.dirname, '..')

const asserter = createAsserter()
const check = asserter.check

/** ★ 读根目录 VERSION（唯一真相源） */
function readCanonicalVersion(): string {
  const raw = readFileSync(join(ROOT, 'VERSION'), 'utf8').trim()
  // ★ 语义化版本格式检查 —— 防止有人写进 `v0.1.0` 或 `0.1` 之类
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(raw)
  if (!m) {
    throw new Error(`VERSION 文件的格式不合法：「${raw}」—— 必须是 x.y.z 且不带 v 前缀`)
  }
  return raw
}

/** ★ 从 JSON 文件里取 version */
function readJsonVersion(relPath: string): string {
  const raw = readFileSync(join(ROOT, relPath), 'utf8')
  const doc = JSON.parse(raw) as { version?: unknown }
  const v = doc.version
  if (typeof v !== 'string') {
    throw new Error(`${relPath} 里没有 version 字段（拿到 ${typeof v}）`)
  }
  return v
}

/** ★ 从 Cargo.toml 里取 version（第 3 行 `version = "x.y.z"`） */
function readCargoVersion(): string {
  const raw = readFileSync(join(ROOT, 'app/src-tauri/Cargo.toml'), 'utf8')
  const m = /^version\s*=\s*"([^"]+)"/m.exec(raw)
  if (!m || !m[1]) {
    throw new Error('Cargo.toml 里找不到顶层 version 字段')
  }
  return m[1]
}

function main(): void {
  const canonical = readCanonicalVersion()

  check('VERSION 文件存在且格式合法', canonical !== '')

  const pkg = readJsonVersion('app/package.json')
  check(
    'app/package.json 的版本与 VERSION 一致',
    pkg === canonical,
    `package.json 是 ${pkg}，VERSION 是 ${canonical}`,
  )

  const tauri = readJsonVersion('app/src-tauri/tauri.conf.json')
  check(
    'tauri.conf.json 的版本与 VERSION 一致',
    tauri === canonical,
    `tauri.conf.json 是 ${tauri}，VERSION 是 ${canonical}`,
  )

  const cargo = readCargoVersion()
  check(
    'Cargo.toml 的版本与 VERSION 一致',
    cargo === canonical,
    `Cargo.toml 是 ${cargo}，VERSION 是 ${canonical}`,
  )

  // ★ package-lock.json —— npm 自己维护，但根 package 那条必须一致
  const lock = JSON.parse(
    readFileSync(join(ROOT, 'app/package-lock.json'), 'utf8'),
  ) as { version?: unknown; packages?: Record<string, { version?: unknown }> }
  check(
    'package-lock.json 的版本与 VERSION 一致',
    lock.version === canonical,
    `package-lock 是 ${String(lock.version)}，VERSION 是 ${canonical}`,
  )
  const rootPkg = lock.packages?.['']
  check(
    'package-lock.json 根包条目的版本与 VERSION 一致',
    rootPkg?.version === canonical,
    `package-lock 根条目是 ${String(rootPkg?.version)}，VERSION 是 ${canonical}`,
  )

  console.log(`\n${asserter.summary()}`)
  // ★ 守卫自己必须能「失败退出」—— 否则 CI 里它只是打印一行。
  if (asserter.counts.failed > 0) process.exit(1)
}

main()
