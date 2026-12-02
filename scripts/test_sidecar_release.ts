/**
 * ★★★★★ 守卫：sidecar 运行时产物的**命名与结构**约定（第五十一轮新增）★★★★★
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【要守什么】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★ 实测踩到的**真缺陷**（GitHub Actions 上 release 构建直接失败）：
 *
 *   ① **压缩格式假设错了**
 *      原实现无条件拼 `llama-{tag}-bin-{plat}.zip`
 *      → 但 llama.cpp 的真实产物是：
 *        macOS / Linux = **.tar.gz**，只有 Windows = .zip
 *      → CI 上 `curl: (56) ... error: 404`
 *
 *   ② **产物在子目录里**
 *      压缩包内结构是 `llama-b12038/llama-server`
 *      → 解压后 `DEST/llama-b12038/llama-server`
 *      → 而 `check_only()` 找 `DEST/llama-server` → **找不到**
 *
 * ★★★ 为什么本机从没发现：
 *   本机的 `binaries/` 是**手工放进去**的 → **从没跑过下载路径**。
 *   → 这正是记忆里的铁律：「**打包形态是独立于 dev 形态的一层**」
 *     ——「dev 态跑通 ≠ 打包后能跑」。
 *
 * ★★★ 本守卫的定位：
 *   **不能**依赖网络（CI 里每次都打 GitHub 太慢且不稳）。
 *   → 所以守的是**「命名规则」本身**：
 *     ① Windows 产物必须是 .zip
 *     ② macOS / Linux 产物必须是 .tar.gz
 *     ③ 解压后必须能把子目录 flatten
 *   → 这些是**可离线断言**的结构性事实。
 */

import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createAsserter } from './test_assert.ts'

const ROOT = resolve(import.meta.dirname, '..')

const asserter = createAsserter()
const check = asserter.check

const script = readFileSync(join(ROOT, 'scripts', 'setup_sidecar_binaries.py'), 'utf8')

// ═══════════════════════════════════════════════════════════════════
// §1 压缩格式规则
// ═══════════════════════════════════════════════════════════════════

console.log('\n§1 压缩格式规则（Windows = .zip，其余 = .tar.gz）')

check(
  '★ 有按平台区分扩展名的逻辑（不是无条件 .zip）',
  /plat\.startswith\(["']win-["']\)/.test(script),
  '未找到「win- 前缀 → zip」的判定',
)

check(
  '★ 扩展名不是硬编码的单一 .zip',
  !/name\s*=\s*f["']llama-\{tag\}-bin-\{plat\}\.zip["']/.test(script),
  '仍存在「无条件拼 .zip」的写法',
)

check(
  '★ 非 zip 走 tarfile 解压',
  /tarfile\.open/.test(script),
)

check(
  '★ zip 走 zipfile 解压',
  /zipfile\.ZipFile/.test(script),
)

// ═══════════════════════════════════════════════════════════════════
// §2 子目录 flatten
// ═══════════════════════════════════════════════════════════════════

console.log('\n§2 子目录 flatten（产物在 llama-<tag>/ 里）')

check('有 flatten 函数', /def flatten_single_subdir/.test(script))
check('flatten 被调用了', /flatten_single_subdir\(DEST\)/.test(script))

check(
  '★ flatten 的触发条件是「恰好一个目录且里面有 llama-server」',
  /has_server/.test(script) && /len\(dirs\)\s*!=\s*1/.test(script),
)

check(
  '★ flatten 用 shutil.move（跨设备安全）',
  /shutil\.move/.test(script),
)

// ═══════════════════════════════════════════════════════════════════
// §3 404 时的诊断提示
// ═══════════════════════════════════════════════════════════════════

console.log('\n§3 下载失败时的可操作提示')

check(
  '★ 404 时给出「查看真实产物名」的命令',
  /gh release view/.test(script),
)

check(
  '★ 提示里说明了产物名规则会变',
  /产物文件名规则变了|release 产物名会随版本调整/.test(script),
)

// ═══════════════════════════════════════════════════════════════════
// §4 平台段映射仍正确
// ═══════════════════════════════════════════════════════════════════

console.log('\n§4 平台段映射')

check('macOS → macos-arm64', /"darwin"\s*:\s*"macos-arm64"/.test(script))
check('Windows vulkan → win-vulkan-x64', /"vulkan"\s*:\s*"win-vulkan-x64"/.test(script))
check('Windows cpu → win-cpu-x64', /"cpu"\s*:\s*"win-cpu-x64"/.test(script))

console.log(`\n${asserter.summary()}`)
if (asserter.counts.failed > 0) process.exit(1)
