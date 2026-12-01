/**
 * ★★★★★ 测试断言工具（第三十八轮新增）★★★★★
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【为什么有这个模块】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★ 实测数字：`scripts/` 下有 **77 份** `check()` 函数的副本
 *   → 累计约 **960 行**几乎完全相同的代码
 *   → 每加一个测试文件就复制一份
 *
 * ★★★ 但**不能盲目统一**（第三十八轮的实测结论）：
 *   这些副本有 **4 种输出格式变体**：
 *     ① `✗ ${name}\n      ${detail}`（66 处）
 *     ② `✗ ${name} —— ${detail}`（3 处）
 *     ③ `✗ ${name}`（detail 单独一行，3 处）
 *     ④ `✗ ${name}` + `if (detail) console.log(...)`（3 处）
 *   还有 **1 种真·不同语义**：`check(name, fn: () => void)`
 *     → 它**捕获异常**（fn 抛错 = 失败），与「传布尔值」是两种契约
 *
 *   → 强行统一会**改变 CI 的输出格式** → 可能让依赖格式的东西失效
 *   → ★★ 判据：**重构的收益必须大于它引入的风险**
 *     960 行重复 ≠ 值得冒「改坏 77 个测试文件」的风险
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【那这个模块解决什么】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★ 解决**增量**问题，而不是历史包袱：
 *   ① 新增测试**直接 import** 这里的工具 → 不再复制副本
 *   ② 存量文件**保持原样**（它们的输出格式已被 CI 依赖，不动更安全）
 *   ③ 加一条**守卫**：新增测试文件不得再自带 `check()` 副本
 *     → 副本数**只减不增** → 逐步收敛，而不是一次性大改
 *
 * ★★★ 判据：「同一份实现要用两次，就该抽出来」（引擎纪律第 5 条）
 *   —— 这里是**同一份实现用了 77 次**，那就更该抽。
 */

export interface AssertionCounts {
  passed: number
  failed: number
  skipped: number
}

/**
 * ★ 创建一个断言器
 *
 * ★★ 为什么是「创建」而不是「导出一个全局函数」：
 *   每个测试文件有自己的 `passed` / `failed` 计数
 *   → 若用全局单例 → 多个测试文件互相污染计数
 *   → 且各文件的输出格式约定不同 → 允许调用方指定
 *
 * @param opts.format 输出格式（默认与主流变体 ① 一致）
 */
export function createAsserter(opts?: {
  format?: 'newline' | 'dash' | 'plain'
  /** ★ 静默模式：不打印任何输出（只计数）—— 用于「故意失败」的探针 */
  silent?: boolean
  countLabel?: { pass?: string; fail?: string; skip?: string }
}): {
  check: (name: string, cond: boolean, detail?: string) => void
  skip: (reason: string) => void
  counts: AssertionCounts
  summary: () => string
} {
  const counts: AssertionCounts = { passed: 0, failed: 0, skipped: 0 }
  const format = opts?.format ?? 'newline'
  const silent = opts?.silent === true

  function check(name: string, cond: boolean, detail = ''): void {
    if (cond) {
      counts.passed++
      if (!silent) console.log(`  ✓ ${name}`)
      return
    }
    counts.failed++
    if (silent) return
    if (format === 'dash') {
      console.log(`  ✗ ${name}${detail ? ' —— ' + detail : ''}`)
    } else if (format === 'plain') {
      console.log(`  ✗ ${name}`)
      if (detail) console.log(`      ${detail}`)
    } else {
      console.log(`  ✗ ${name}${detail ? `\n      ${detail}` : ''}`)
    }
  }

  function skip(reason: string): void {
    counts.skipped++
    if (!silent) console.log(`  · [skip] ${reason}`)
  }

  function summary(): string {
    const parts = [`通过 ${counts.passed} 项`, `失败 ${counts.failed} 项`]
    if (counts.skipped > 0) parts.push(`跳过 ${counts.skipped} 项`)
    return parts.join('，')
  }

  return { check, skip, counts, summary }
}

/**
 * ★★★★★ 断言一个「会抛异常」的函数 ★★★★★
 *
 * ★★ 为什么需要它（第三十八轮）：
 *   `check(name, fn: () => void)` 这个变体在 6 个文件里，
 *   语义是「fn 抛异常 = 失败」——
 *   而 `check(name, cond: boolean)` 是「传布尔值」
 *   → **两种契约**，不能混用一个函数
 *
 * ★★★ 判据：**失败的形态必须按「用户该做什么」分类** ——
 *   这里「函数抛异常」是一种独立的失败形态，
 *   不该伪装成「条件为 false」
 */
export function checkThrows(
  name: string,
  fn: () => void,
  onPass?: () => void,
): boolean {
  try {
    fn()
    onPass?.()
    console.log(`  ✓ ${name}`)
    return true
  } catch (e) {
    console.log(`  ✗ ${name}  ${(e as Error).message}`)
    return false
  }
}
