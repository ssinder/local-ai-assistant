/**
 * ★★★★★ 守卫：测试断言工具不许被复制（第三十八轮新增）★★★★★
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【要守什么】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★ 实测：`scripts/` 下有 **77 份** `check()` 函数的副本
 *   → 约 **960 行**几乎完全相同的代码
 *   → 每加一个测试文件就复制一份 → 副本数**只增不减**
 *
 * ★★★ 为什么不一次性全部改掉（第三十八轮的判断）：
 *   这些副本有 **4 种输出格式变体** + **1 种真·不同语义**
 *     （`check(name, fn)` 捕获异常）
 *   → 强行统一会**改变 CI 的输出格式**
 *   → ★ 判据：**重构的收益必须大于它引入的风险**
 *     960 行重复 ≠ 值得冒「改坏 77 个测试文件」的风险
 *
 * ★★ 所以本守卫守的是**增量**：
 *   → 新增测试文件**必须** import 共享工具
 *   → 不许再自带 `check()` 副本
 *   → 副本数**只减不增** → 逐步收敛
 *
 * ★★★ 判据（记忆里的铁律）：
 *   「同一份语义只能有一个真相源」+「声明了≠生效了」
 *   → 光有共享模块不够 → 必须有**可执行的守卫**盯着
 */

import { readdirSync, readFileSync } from 'node:fs'
import { execSync } from 'node:child_process'
import { join, resolve } from 'node:path'
// ★ 第三十八轮：本守卫**自己**用共享断言工具（示范 + 让「有人用」成立）
import { createAsserter } from './test_assert.ts'

const ROOT = resolve(import.meta.dirname, '..')
const SCRIPTS = join(ROOT, 'scripts')

const asserter = createAsserter()
const check = asserter.check

function section(title: string): void {
  console.log(`\n\x1b[1m${title}\x1b[0m`)
}

async function main(): Promise<void> {
  section('§1 共享断言工具存在且可用')
  {
    const mod = await import('./test_assert.ts')
    check('导出了 createAsserter', typeof mod.createAsserter === 'function')
    check('导出了 checkThrows', typeof mod.checkThrows === 'function')

    // ★ 判决性实验：断言器真的在计数
    // ★★ 用**独立**的计数器做这个实验 ——
    //   故意触发一次失败，若用它自己的 check() → 输出里会出现一条 `✗`
    //   → 让人以为「守卫自己失败了」（真失败与探针失败混在一起 → 难查）
    const a = mod.createAsserter({ silent: true })
    a.check('通过的断言', true)
    a.check('失败的断言', false, '这是详情') // ★ 故意失败（探针）
    a.skip('跳过的断言')
    check('通过数正确', a.counts.passed === 1, `实际 ${a.counts.passed}`)
    check('失败数正确', a.counts.failed === 1, `实际 ${a.counts.failed}`)
    check('跳过数正确', a.counts.skipped === 1, `实际 ${a.counts.skipped}`)
    check('汇总包含跳过项', a.summary().includes('跳过 1 项'), a.summary())
  }

  section('§2 守卫：新测试不得再自带 check() 副本')
  {
    // ★★★ 判据：用 **git** 判断「新增文件」，不靠时间戳 ★★★
    //
    //   ★★★ 为什么不能用「最近 N 天修改过」（第一版就是这么写的，结果错了）：
    //     「修改过」≠「新增」—— 我这轮改了 5 个存量测试文件
    //     → 它们全被误判成「新增」→ 守卫误报
    //   → ★★ 而 git 给的是**客观事实**：未跟踪 = 新增
    //   → ★ 判据：**判据必须反映真实语义，不能用近似替代**
    //
    //   ★ CI 里 git 可用（actions/checkout 会检出仓库）
    //   → 若 git 不可用 → **跳过本项**（不误报），而不是瞎猜
    let tracked: Set<string> | null = null
    try {
      const out = execSync('git ls-files scripts/', {
        cwd: ROOT,
        encoding: 'utf8',
      })
      tracked = new Set(out.split('\n').filter(Boolean).map((p) => p.split('/').pop() ?? ''))
    } catch {
      tracked = null
    }

    if (tracked === null) {
      console.log('  · [skip] git 不可用 → 无法判断「新增文件」（不误报）')
    } else {
      const files = readdirSync(SCRIPTS).filter(
        (f) => f.endsWith('.ts') && f.startsWith('test_'),
      )

      // ★ 白名单：这些是**合法的**自带副本
      const WHITELIST = new Set([
        // ★ 共享工具本身（它就是提供 check 的）
        'test_assert.ts',
        // ★ 本守卫自己（它需要独立的计数）
        'test_assert_guard.ts',
      ])

      // ★★★ 核心判据：**未被 git 跟踪**的测试文件 = 新增 → 不许自带副本
      const newcomers = files.filter((f) => !tracked!.has(f))
      const offenders: string[] = []
      for (const f of newcomers) {
        if (WHITELIST.has(f)) continue
        const src = readFileSync(join(SCRIPTS, f), 'utf8')
        // ★ 自带 `function check(` 副本 = 没用共享工具
        if (/^function check\s*\(/m.test(src)) offenders.push(f)
      }

      check(
        '★ 新增的测试文件不再自带 check() 副本',
        offenders.length === 0,
        offenders.length > 0
          ? `这些文件复制了断言函数（应改为 import { createAsserter } from './test_assert.ts'）：\n      ${offenders.join('\n      ')}`
          : '',
      )
      check(
        '★ 共享工具真的被用起来了（不是建了没人用）',
        files.some((f) => {
          if (f === 'test_assert.ts') return false
          try {
            return readFileSync(join(SCRIPTS, f), 'utf8').includes("from './test_assert.ts'")
          } catch {
            return false
          }
        }),
        '没有任何测试 import 共享断言工具 → 建了等于没建',
      )
    }
  }

  section('§3 存量副本：只统计不阻断')
  {
    // ★★★ 为什么要单独统计：
    //   让「还剩多少」变成**可见的、可追踪的**
    //   → 将来要做大重构时，有基线可比
    //   → 而现在不阻断（存量改动风险高）
    const files = readdirSync(SCRIPTS).filter((f) => f.endsWith('.ts'))
    const withCheck = files.filter((f) => {
      try {
        return /^function check\s*\(/m.test(readFileSync(join(SCRIPTS, f), 'utf8'))
      } catch {
        return false
      }
    })
    const lines = withCheck.reduce((sum, f) => {
      try {
        const src = readFileSync(join(SCRIPTS, f), 'utf8')
        const m = src.match(/^function check\s*\([\s\S]*?\n\}/m)
        return sum + (m ? m[0].split('\n').length : 0)
      } catch {
        return sum
      }
    }, 0)

    console.log(`  · 存量副本：${withCheck.length} 个文件，约 ${lines} 行`)
    console.log('  · （存量收敛是「大重构」，本轮不阻断；新增已守住）')
    // ★ 基线是**实测值**（不是拍脑袋写的数）
    //   第一版我写的是 77 —— 那是用更窄的匹配式数出来的（`^function check(name: string`）
    //   → 实际是 79（还有 `check(label, ...)` 等变体）
    //   → ★ 教训：**基线数字也要实测**，不能估
    const BASELINE = 79
    check(
      '★ 存量副本数没有**增加**',
      withCheck.length <= BASELINE,
      `实际 ${withCheck.length}（基线 ${BASELINE}）`,
    )
  }

  console.log(`\n${'─'.repeat(60)}`)
  console.log(asserter.summary())
  console.log('─'.repeat(60))
  if (asserter.counts.failed > 0) process.exit(1)
}

main().catch((e) => {
  console.error('守卫崩溃：', e)
  process.exit(1)
})
