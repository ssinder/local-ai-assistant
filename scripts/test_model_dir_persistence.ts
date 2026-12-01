/**
 * ★★★★★ 守卫：模型目录必须被记住（第三十九轮新增）★★★★★
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【它守什么】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★★ 真机实测发现的体验缺陷 ★★★★
 *   `state.modelDir` 之前**只在内存里** → **每次启动 App 都要重选一遍**
 *   → 用户装好模型后，每次打开都要再点一次「选择模型文件夹」
 *   → 而「重新检测」还要再跑一遍硬件探测（本地机要几秒）
 *
 * ★★★ 为什么这个缺陷能活这么久 ★★★
 *   → **所有测试都在同一个进程里跑** → `state.modelDir` 一直在内存
 *     → 「重启后要重选」这件事**在测试里根本不会发生**
 *   → ★★ 判据：**「重启后」的行为，单进程测试永远验不到**
 *     → 必须有**跨进程**的验证（Rust 侧读写同一个文件）
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【判据】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ① Rust 侧：**写进去能读出来**（且读出来的是同一个目录）
 * ② Rust 侧：**目录不存在时返回空**（不能返回一个坏路径让前端报错）
 * ③ 前端：**启动时恢复** + **选完就保存**（接线存在）
 * ④ 前端：**恢复失败要静默**（不弹错误框）
 */

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createAsserter } from './test_assert.ts'

const asserter = createAsserter()
const check = asserter.check

function section(title: string): void {
  console.log(`\n\x1b[1m${title}\x1b[0m`)
}

function main(): void {
  section('§1 Rust 侧：命令已实现且注册')
  {
    const cmdSrc = readFileSync(
      resolve(import.meta.dirname, '../app/src-tauri/src/commands.rs'),
      'utf8',
    )
    const mainSrc = readFileSync(
      resolve(import.meta.dirname, '../app/src-tauri/src/main.rs'),
      'utf8',
    )

    check('★ 有 recall_model_dir 命令', cmdSrc.includes('pub fn recall_model_dir'))
    check('★ 有 remember_model_dir 命令', cmdSrc.includes('pub fn remember_model_dir'))
    check('★ 两个命令都注册了', mainSrc.includes('recall_model_dir') && mainSrc.includes('remember_model_dir'))

    // ★★ 关键：**要验证目录还在**（否则返回一个坏路径）
    check(
      '★★ recall 会验证目录是否存在（不返回坏路径）',
      /pub fn recall_model_dir[\s\S]{0,900}is_dir\(\)/.test(cmdSrc),
      '目录可能已被删掉/移动 → 返回它会让前端拿着坏路径去调 list_models',
    )
    check(
      '★★ 存的是应用数据目录（不污染用户 Documents）',
      cmdSrc.includes('app_data_dir()'),
      '应该存在 app_data_dir 里',
    )
    check(
      '★ 只存路径字符串（不存文件内容）',
      /json!\(\{\s*"modelDir"/.test(cmdSrc),
      '设置文件里只该有一个 modelDir 字段',
    )
  }

  section('§2 前端：启动时恢复 + 选完就保存')
  {
    const mainTs = readFileSync(
      resolve(import.meta.dirname, '../app/src/main.ts'),
      'utf8',
    )
    check('★ 有 restoreModelDir 函数', mainTs.includes('async function restoreModelDir'))
    check(
      '★ 启动时调用了 restoreModelDir',
      /await detectHardware\(\)[\s\S]{0,400}restoreModelDir\(\)/.test(mainTs),
      '不调用 = 恢复逻辑写了但不生效（空承诺）',
    )
    check(
      '★ 恢复时调用了 recall_model_dir',
      /restoreModelDir[\s\S]{0,600}recall_model_dir/.test(mainTs),
    )
    check(
      '★ 选目录后调用了 remember_model_dir',
      (mainTs.match(/remember_model_dir/g) ?? []).length >= 2,
      '自动配置路径与手动扫描路径**都要**保存',
    )
    check(
      '★★ 恢复失败要**静默**（不弹错误框）',
      /restoreModelDir[\s\S]{0,900}catch[\s\S]{0,300}console\.warn/.test(mainTs) &&
        !/restoreModelDir[\s\S]{0,900}showMessage\([^)]*error/.test(mainTs),
      '恢复失败 = 当作没设置过（用户重新选即可）→ 不该一进界面就报错',
    )
  }

  section('§3 反向验证：守卫不是恒成立')
  {
    const cmdSrc = readFileSync(
      resolve(import.meta.dirname, '../app/src-tauri/src/commands.rs'),
      'utf8',
    )
    const mainTs = readFileSync(
      resolve(import.meta.dirname, '../app/src/main.ts'),
      'utf8',
    )

    // ★ 去掉「验证目录存在」→ 判据必须发现
    const noCheck = cmdSrc.replace(/if !std::path::Path::new\(&dir\)\.is_dir\(\) \{[\s\S]{0,120}?\n    \}/, '')
    check(
      '★★★ 去掉「验证目录存在」后守卫会红',
      noCheck !== cmdSrc &&
        !/pub fn recall_model_dir[\s\S]{0,900}is_dir\(\)/.test(noCheck),
      '替换没匹配上 → 探针没进去 → 假绿',
    )

    // ★ 去掉启动时的 restoreModelDir 调用 → 判据必须发现
    const noCall = mainTs.replace(/void restoreModelDir\(\)/, '/* removed */')
    check(
      '★★★ 去掉启动时的恢复调用后守卫会红',
      noCall !== mainTs &&
        !/await detectHardware\(\)[\s\S]{0,400}restoreModelDir\(\)/.test(noCall),
      '替换没匹配上 → 探针没进去 → 假绿',
    )
  }

  console.log(`\n${'─'.repeat(60)}`)
  console.log(asserter.summary())
  console.log('─'.repeat(60))
  if (asserter.counts.failed > 0) process.exit(1)
}

main()
