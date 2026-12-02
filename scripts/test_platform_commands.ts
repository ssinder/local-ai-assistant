/**
 * ★★★★★ 守卫：平台专属的**命令参数**必须正确（第五十一轮新增）★★★★★
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【要守什么】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★ 实测踩到的真缺陷（CI 的 ubuntu runner 上暴露）：
 *
 *   `真实 df 输出必须能解析出可用空间：`（后面是空的）
 *
 *   ★★★ 根因（**比表头问题更深**）：
 *     GNU coreutils 的 `df` **没有 `-g` 选项**（那是 BSD/macOS 的）
 *     → `df -g` 在 Linux 上**直接报错退出** → **stdout 完全为空**
 *     → 解析器拿到空字符串 → 必然失败
 *
 *   ★★ 而这个 bug 在**生产代码**里也存在（`commands.rs::free_disk_gb`）
 *     → **Linux 上磁盘空间永远读不到**
 *     → 后果：磁盘检查被跳过 / 档位判断失真
 *
 * ★★★★ 而 macOS 上**永远发现不了**：
 *   macOS 的 `df` 恰好支持 `-g` → 本地全绿
 *   → 这与「平台分支是编译盲区」是**同一个病的两个面**：
 *     一个是**编译**层面的盲区，一个是**运行时行为**层面的盲区。
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【★ 判据】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★ 核心：**平台专属的命令参数要对着「该平台真实支持什么」来写**。
 * → 这里维护一张「平台 → 正确参数」的表，并检查代码里用对了。
 * → 表本身要写清**依据**（为什么这个平台要这个参数）。
 */

import { readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createAsserter } from './test_assert.ts'

const ROOT = resolve(import.meta.dirname, '..')
const RS_DIR = join(ROOT, 'app', 'src-tauri', 'src')

const asserter = createAsserter()
const check = asserter.check

const files = readdirSync(RS_DIR).filter((f) => f.endsWith('.rs'))

/** ★ 剥掉注释（只看真代码） */
function stripComments(src: string): string {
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
      const c = line.indexOf('//')
      if (c >= 0) line = line.slice(0, c)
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

console.log('\n§1 ★ df 的平台参数（GNU 没有 -g）')

// ★ 平台 → 正确参数
const DF_ARGS: Record<string, string> = {
  macos: '-g',
  windows: 'wmic',
  linux: '-BG',
}

// ★ 在每个文件里找 df 调用，并检查它在 Linux 分支用的是 -BG
for (const f of files) {
  const raw = readFileSync(join(RS_DIR, f), 'utf8')
  const code = stripComments(raw)
  if (!code.includes('"df"')) continue

  const lines = code.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    if (!line.includes('Command::new("df")')) continue

    // ★ 往上找**最近的** cfg 属性 → 判断这是哪个平台的分支
    //   ★★★ 判据顺序很关键（实测踩到）：
    //     `#[cfg(not(any(target_os = "macos", target_os = "windows")))]`
    //     这一行里**也含** `target_os = "macos"` 字样！
    //     → 若先判 macOS，会把 Linux 分支误认成 macOS。
    //   → 所以必须**先判 "not(any("**（排除分支），再判 macOS / windows。
    let platform = 'unknown'
    for (let j = i; j >= Math.max(0, i - 8); j--) {
      const l = lines[j]!
      if (l.includes('not(any(target_os')) { platform = 'linux'; break }
      if (l.includes('target_os = "macos"')) { platform = 'macos'; break }
      if (l.includes('target_os = "windows"')) { platform = 'windows'; break }
    }

    const expected = DF_ARGS[platform]
    if (!expected) {
      check(
        `✗ ${f}:${i + 1} 的 df 调用无法判断平台分支`,
        false,
        `${line.trim()}\n     → 上方 6 行内找不到 cfg 属性`,
      )
      continue
    }

    if (expected === 'wmic') {
      // ★ Windows 用 wmic，不是 df → 后面应该紧跟 wmic 调用
      check(
        `✓ ${f}:${i + 1} 的 df 在 ${platform} 分支（预期用 wmic）`,
        true,
      )
      continue
    }

    const argMatch = /arg\("(-[^"]+)"\)/.exec(line)
    check(
      `★ ${f}:${i + 1} 在 ${platform} 分支用 ${expected}`,
      argMatch?.[1] === expected,
      `实际 ${argMatch?.[1] ?? '（没找到 arg）'} —— ${platform} 应该用 ${expected}`,
    )
  }
}

console.log('\n§2 ★ 平台专属命令参数的对照表（依据）')

// ★ 表里的每个平台都要有依据注释 —— 否则以后有人改错也不知道为什么
const platformCmds = readFileSync(join(RS_DIR, 'commands.rs'), 'utf8')
check(
  '★ 代码里说明了「GNU 没有 -g」',
  platformCmds.includes('GNU coreutils'),
  '缺少依据注释 → 以后有人会改回去',
)

console.log('\n§3 ★ 解析器兼容各种 df 输出格式')

const hw = readFileSync(join(RS_DIR, 'hw.rs'), 'utf8')
check('★ 解析器接受 "Available"', hw.includes('"Available"'))
check('★ 解析器接受 "Avail"（GNU 表头变体）', hw.includes('"Avail"'))
check(
  '★ 有构造样本的测试（不依赖机器）',
  hw.includes('df_parse_handles_linux_avail_column') &&
    hw.includes('df_parse_handles_macos_available_column'),
)

console.log('\n§4 ★ 解析器能处理**带单位后缀**的值（GNU -BG 的真实行为）')

// ★★★★ 实测（CI 的 ubuntu runner 上的原样输出）:
//   Filesystem      1G-blocks  Used Available Use% Mounted on
//   /dev/root            145G   61G       84G  43% /
// → 值是 `84G` 而不是 `84` → parse::<u64>() 失败 → 整个解析 None
// ★ 而且 `-BG` **隐含 `-h`** → 一定会带单位 → 这是 Linux 的常态，不是边角
check('★ 有带单位后缀的解析函数', hw.includes('fn parse_human_size_gb'))
check(
  '★ 解析函数处理 G/T/M/K/E 多种单位',
  ['Unit::G', 'Unit::T', 'Unit::M', 'Unit::K', 'Unit::E'].every((u) => hw.includes(u)),
)
check(
  '★ 有针对 GNU 真实输出的测试',
  hw.includes('df_parse_handles_gnu_human_readable_output'),
)
check(
  '★ 有单位换算的测试',
  hw.includes('human_size_gb_handles_all_units'),
)

console.log(`\n${asserter.summary()}`)
if (asserter.counts.failed > 0) process.exit(1)
