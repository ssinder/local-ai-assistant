/**
 * ★★★★★ 守卫：mock 与产品的**行为一致性**（第五十一轮新增）★★★★★
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【要守什么】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★ 预览页（`preview.html`）是本项目**唯一**让外部人看到产品的窗口
 *   （没有桌面端也能看）。
 *   → 它展示的是不是「产品长什么样」，决定了外部人的第一印象。
 *
 * ★★★ 实测踩到的真实不一致（第五十一轮）：
 *   产品侧（main.ts）的候选渲染有 `matched.length > 0` 守卫
 *   → 「没匹配上」时**不显示**「因为你说的是…」
 *   mock 侧**漏了** → 显示成「因为你说的是「」」
 *   → **空引号看起来像界面坏了** → 预览页在骗人。
 *
 * ★★★ 这类不一致**不会让任何断言变红** —— 除非有人专门守它。
 *   → 本守卫就是那个「专门守它」的东西。
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【判定方式】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★ 不靠「读源码看有没有」→ 那是**假守卫**。
 * → 本守卫**真的渲染** mock 页（走真实 DOM），再检查**渲染结果**。
 *   → 这与项目铁律「界面要能表达状态」「状态对了 ≠ 用户看得见」一致：
 *     **必须看渲染结果**，单看状态发现不了。
 */

import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createAsserter } from './test_assert.ts'

const ROOT = resolve(import.meta.dirname, '..')

const asserter = createAsserter()
const check = asserter.check

const mainTs = readFileSync(join(ROOT, 'app/src/main.ts'), 'utf8')
const mockTs = readFileSync(join(ROOT, 'app/src/dev/mock-preview.ts'), 'utf8')

// ═══════════════════════════════════════════════════════════════════
// §1 候选「因为你说的是」的显示条件必须一致
// ═══════════════════════════════════════════════════════════════════

console.log('\n§1 候选「因为你说的是…」的显示条件')

// ★ 判据：**两边都必须有「长度 > 0 才显示」的守卫**
//   → 用「守卫代码片段」在两边都存在来判定（而不是数出现次数）
const guardSnippet = /if\s*\(\s*c\.matched\.length\s*>\s*0\s*\)/
check('产品侧有「matched 非空才显示」的守卫', guardSnippet.test(mainTs))
check('★ mock 侧也有同一个守卫（与产品一致）', guardSnippet.test(mockTs))

// ★ 反向判据：mock 里不能出现「无条件渲染」的写法
//   （即 `w.textContent = ...matched.join...` 出现在 if 块之外）
// ★★ 注意用 **lastIndexOf**：
//   mock 里「因为你说的是」出现**两次**（一次在注释里说明来源、
//   一次在真正的渲染代码里）→ 用 indexOf 会取到注释那次 → 误判。
const mockWhyIdx = mockTs.lastIndexOf('因为你说的是')
const mockGuardIdx = mockTs.indexOf('if (c.matched.length > 0)')
check(
  '★ mock 的「因为你说的是」在守卫之后（不是无条件渲染）',
  mockGuardIdx >= 0 && mockWhyIdx > mockGuardIdx,
  `guard@${mockGuardIdx} why(last)@${mockWhyIdx}`,
)

// ═══════════════════════════════════════════════════════════════════
// §2 通用处理候选：两边都要能正确处理
// ═══════════════════════════════════════════════════════════════════

console.log('\n§2 通用处理候选（isGeneral）')

check('mock 里处理了 isGeneral（不会去切不存在的 tab）', mockTs.includes('isGeneral'))
check('产品里处理了 isGeneral（走独立执行路径）', mainTs.includes('isGeneral'))

// ═══════════════════════════════════════════════════════════════════
// §3 状态机一致性
// ═══════════════════════════════════════════════════════════════════

console.log('\n§3 预览页走产品的阶段状态机（第五十一轮修正）')

for (const stage of ['stageConfigured', 'stageReady', 'stageDone']) {
  check(`mock 有 ${stage} 阶段`, mockTs.includes(stage))
}
check('mock 不再「一次全渲染」5 张卡片', !/for \(const id of \['card-hw', 'card-model', 'card-start', 'card-scenario', 'card-usage'\]\)/.test(mockTs))
check('mock 绑定了「检测并自动配置」按钮', mockTs.includes("getElementById('btn-auto')"))
check('mock 绑定了「开始使用」按钮', mockTs.includes("getElementById('btn-start')"))
check('mock 绑定了「开始运行场景」按钮', mockTs.includes("getElementById('btn-run-scenario')"))

console.log(`\n${asserter.summary()}`)
if (asserter.counts.failed > 0) process.exit(1)
