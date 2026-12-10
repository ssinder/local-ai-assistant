/**
 * ★★★★★ 守卫：输出目录必须从源文件路径推导（2026-12-10）★★★★★
 *
 * 【背景：0.3.2 真机测试报回的严重问题】
 *   `buildScenarioInputs` 的**单文件分支从不给 sourceDir 赋值**，
 *   一直依赖「选文件时顺手记进 `state.scenario.dirs[cfg.id]`」这条侧信道。
 *   拖放 / 恢复上次目录 / 切过场景之后侧信道可能为空 → 输出路径变成 `/输出/xxx` → 写文件失败。
 *   （此前被「弹窗显示未渲染的 {{output.path}}」遮住，0.3.2 渲染真实路径后才显形。）
 *
 * 【要守什么】
 *   1. ★ 单文件分支必须**从文件路径本身**推导 sourceDir（不再只靠侧信道）
 *   2. ★ 目录算不出来时必须**拒绝运行**（不许往 `/输出` 写）
 *   3. 多文件分支仍然取第一个文件的目录；纯文本分支仍然用用户选的目录
 */
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createAsserter } from './test_assert.ts'

const ROOT = resolve(import.meta.dirname, '..')
const asserter = createAsserter()
const check = asserter.check

const main = readFileSync(join(ROOT, 'app/src/main.ts'), 'utf8')
const fn = main.slice(
  main.indexOf('function buildScenarioInputs'),
  main.indexOf('async function pickDirForScenario'),
)

console.log('\n§1 单文件分支必须自己算目录')
check('★ 单文件分支给 sourceDir 赋值', /sourceDir = derived || s\.dirs\[cfg\.id\]/.test(fn))
check('★ 目录是从源文件路径推导的', /const derived = sourceFile\.replace\(/.test(fn))
check('★ 注释里记下了这个真实缺陷（防止有人改回去）', fn.includes('单文件分支**从不给 sourceDir 赋值**'))

console.log('\n§2 ★ 算不出来就拒绝运行')
check('★ 返回前检查 sourceDir 非空', /if \(!sourceDir\) return null/.test(fn))
check('★ 注释说明「不要往 /输出 写」', fn.includes('/输出'))

console.log('\n§3 其它两个分支没被改坏')
check('多文件分支仍取第一个文件的目录', /sourceDir = paths\[0\]!\.replace\(/.test(fn))
check('纯文本分支仍用用户选的目录', /sourceDir = chosen/.test(fn))
check('输出路径仍基于 inputs.sourceDir',
  main.includes('const outDir = `${inputs.sourceDir}/输出`'))

console.log(`\n${'─'.repeat(60)}`)
console.log(asserter.summary())
console.log('─'.repeat(60))
if (asserter.counts.failed > 0) process.exit(1)
