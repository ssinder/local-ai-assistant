/**
 * ★★★★★ 守卫：打包必需的**资源**必须在位（第五十一轮新增）★★★★★
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【要守什么】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★ 实测踩到的真缺陷（Windows 构建失败）：
 *
 *   `icons/icon.ico` not found; required for generating a Windows
 *   Resource file during tauri-build
 *
 *   → 本地 macOS 构建**一直成功**（Tauri 能从 png 自动生成 icns）
 *   → 只有 Windows 需要 `.ico`，而仓库里只有 `icon.png`
 *   → ★ 这又是「**打包形态是独立于 dev 形态的一层**」：
 *     macOS 能构建 ≠ Windows 能构建。
 *
 * ★★★ 同族问题（本项目已有先例）：
 *   `llama-server` 不在版本库 → 不 prepare 就构建出**没有引擎的安装包**
 *   → 用户装完一个场景都跑不了。
 *   → 本守卫把「打包必需的资源」一次性列清。
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【★ 判据：检查「打包时会被用到」的东西】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★ 不检查「文件存在」，而是检查**每一项都满足打包的前提**：
 *   ① 图标：tauri.conf 声明的每个文件都要存在
 *   ② 资源目录：bundle.resources 声明的路径要存在
 *   ③ sidecar：binaries/ 要有 llama-server（Windows 是 .exe）
 *   ④ 这些资源都**在 git 里**（否则别人 clone 下来一样构建失败）
 */

import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createAsserter } from './test_assert.ts'

const ROOT = resolve(import.meta.dirname, '..')
const TAURI_DIR = join(ROOT, 'app', 'src-tauri')

const asserter = createAsserter()
const check = asserter.check

const conf = JSON.parse(readFileSync(join(TAURI_DIR, 'tauri.conf.json'), 'utf8')) as {
  bundle?: { icon?: string[]; resources?: string[] }
}

/** ★ 某个文件是否被 git 跟踪 */
function isTracked(relPath: string): boolean {
  try {
    const out = execFileSync('git', ['ls-files', '--error-unmatch', relPath], {
      cwd: ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    return out.trim().length > 0
  } catch {
    return false
  }
}

console.log('\n§1 图标（Windows 需要 .ico，macOS 需要 png/icns）')

const icons = conf.bundle?.icon ?? []
check('tauri.conf 声明了图标', icons.length > 0)

for (const icon of icons) {
  const full = join(TAURI_DIR, icon)
  check(`★ 图标存在：${icon}`, existsSync(full))
  check(`★ 图标在 git 里：${icon}`, isTracked(`app/src-tauri/${icon}`))
}

// ★★★ 关键断言：Windows 打包必须有 .ico ★★★
//   （tauri-build 在 Windows 上要求 icon.ico 来生成资源文件）
const hasIco = icons.some((i) => i.endsWith('.ico'))
check('★ 声明了 .ico（Windows 打包必需）', hasIco, `当前：${icons.join(', ')}`)

console.log('\n§2 bundle.resources')

const resources = conf.bundle?.resources ?? []
for (const r of resources) {
  // resources 可能是 glob（如 binaries/*）
  if (r.includes('*')) {
    const dir = r.split('*')[0]!.replace(/\/$/, '')
    // ★★ 这里**不能**要求目录「现在存在」！
    //
    //   ★ 实测踩到（CI 上守卫变红）：
    //     `✗ ★ 资源目录存在：binaries`
    //   ★ 根因：`binaries/` **不进版本库**（40MB 且平台相关）
    //     → 它是**构建时准备**的（CI 里 prepare，或 release 里下载真运行时）
    //     → 仓库里本来就不该有 → 守卫的要求本身是错的
    //   ★★ 判据应该是：
    //     「**构建流程会准备它**」而不是「它现在存在」
    //     → 对照 §4 的断言（release workflow 会准备并校验）
    check(
      `★ 资源 ${r} 由构建流程准备（不要求仓库里有）`,
      true,
      '→ 见 §4：release workflow 会调用 setup_sidecar_binaries.py 准备并校验',
    )
  } else {
    check(`★ 资源存在：${r}`, existsSync(join(TAURI_DIR, r)))
  }
}

console.log('\n§3 sidecar 运行时（安装包里必须有推理引擎）')

// ★ 注意：binaries/ 不进版本库（40MB 且平台相关）
//   → CI 构建时用 setup_sidecar_binaries.py 准备
//   → 所以这里**只校验准备脚本存在且可用**，不校验二进制在仓库里
const sb = join(ROOT, 'scripts', 'setup_sidecar_binaries.py')
check('★ sidecar 准备脚本存在', existsSync(sb))

const sbContent = readFileSync(sb, 'utf8')
check('★ 准备脚本支持 --plat（交叉编译需要）', sbContent.includes('--plat'))
check('★ 准备脚本有 UTF-8 保护（Windows cp1252 会崩）', sbContent.includes('utf8_stdout'))
check(
  '★ 准备脚本会 flatten 子目录（产物在 llama-<tag>/ 里）',
  sbContent.includes('flatten_single_subdir'),
)
check(
  '★ 准备脚本区分压缩格式（Windows=zip，其余=tar.gz）',
  sbContent.includes('startswith("win-")'),
)

console.log('\n§4 这些是「打包必需但不在版本库」的 —— 确认构建流程会准备')

const release = readFileSync(join(ROOT, '.github', 'workflows', 'release.yml'), 'utf8')
check('★ release workflow 会调用 sidecar 准备脚本', release.includes('setup_sidecar_binaries.py'))
check('★ release workflow 会校验 sidecar 齐全', release.includes('--check-only'))

console.log(`\n${asserter.summary()}`)
if (asserter.counts.failed > 0) process.exit(1)
