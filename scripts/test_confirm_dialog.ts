/**
 * ★★★★★ 守卫：确认弹窗与权限门禁（2026-12-10）★★★★★
 *
 * 【背景：真机实测推翻了一个从未被测试的假设】
 *   `window.confirm` 在 Tauri 的 WKWebView 里**既不弹框也不返回** → Promise 永久悬空
 *   → 所有「最后一步要存文件」的场景永久转圈。
 *   而 CI 全绿，是因为 e2e 注入的是**桩**，产品自己的确认实现从未被执行。
 *
 * 【要守什么】
 *   1. ★ 产品路径**不得**再出现 `window.confirm` / `alert` / `prompt`
 *   2. ★ 弹窗必须可取消（Esc / 关闭）与**有超时**（绝不无限等待）
 *   3. ★ 默认焦点在「拒绝」（误触回车不会直接放行写文件）
 *   4. ★ runner：没有确认通道时**明确失败**，不静默放行（除非显式声明）
 */
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createAsserter } from './test_assert.ts'
import {
  buildConfirmView, resolveChoice, resolveCancel, CONFIRM_TIMEOUT_MS,
} from '../app/src/ui/confirm-view.ts'

const ROOT = resolve(import.meta.dirname, '..')
const asserter = createAsserter()
const check = asserter.check

console.log('\n§1 视图模型')
{
  const v = buildConfirmView('步骤「export」需要写入：/a/输出/x.json', ['允许', '拒绝'])
  check('有两个按钮', v.buttons.length === 2)
  check('第一个是「允许」且为主按钮', v.buttons[0].value === '允许' && v.buttons[0].primary === true)
  check('★ Esc / 关闭 / 超时 一律算「拒绝」', resolveCancel(v) === '拒绝')
  check('点「允许」返回允许', resolveChoice(v, '允许') === '允许')
  check('★ 未知值不放大成允许（回落拒绝）', resolveChoice(v, '乱填') === '拒绝')
  check('★ 有超时（不是无限等待）', v.timeoutMs === CONFIRM_TIMEOUT_MS && v.timeoutMs > 0)
  check('缺选项时也有默认的允许/拒绝',
    buildConfirmView('q', []).buttons.map((b) => b.value).join(',') === '允许,拒绝')
}

console.log('\n§2 ★ 产品路径不得再用 window.confirm')
{
  const main = readFileSync(join(ROOT, 'app/src/main.ts'), 'utf8')
  const dialog = readFileSync(join(ROOT, 'app/src/ui/confirm-dialog.ts'), 'utf8')
  check('★ main.ts 里没有 window.confirm', !/window\.confirm\s*\(/.test(main))
  check('★ main.ts 里没有 alert / prompt', !/\bwindow\.(alert|prompt)\s*\(/.test(main))
  check('main.ts 用的是自绘弹窗', main.includes("from './ui/confirm-dialog.ts'") && main.includes('askInApp('))
  check('★ 弹窗有 Esc 取消', dialog.includes("e.key === 'Escape'"))
  check('★ 弹窗有超时兜底', dialog.includes('setTimeout') && dialog.includes('resolveCancel'))
  check('★ 焦点默认落在「拒绝」', dialog.includes('denyBtn?.focus()'))
  check('★ 同时只允许一个确认（上一个按取消收掉）', dialog.includes('if (active) active.cleanup()'))
  check('页面有弹窗容器', readFileSync(join(ROOT, 'app/src/index.html'), 'utf8').includes('id="confirm-root"'))
}

console.log('\n§3 ★ runner：没有确认通道必须明确失败')
{
  const runnerRaw = readFileSync(join(ROOT, 'app/src/orchestrator/runner.ts'), 'utf8')
  // ★ 判据必须**剥掉注释**再匹配 —— 否则「解释旧行为的注释」会让判据误报自己
  //   （本仓库踩过四次「注释干扰判据」）
  const runner = runnerRaw
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1')
  check('★ 不再是「有 confirm 才检查」的静默放行',
    !/step\.requiresPermission && this\.opts\.confirm/.test(runner))
  check('★ 没有确认通道时抛 PERMISSION_CONFIRM_UNAVAILABLE',
    runner.includes('PERMISSION_CONFIRM_UNAVAILABLE'))
  check('★ 放行必须显式声明（allowUnconfirmedPermission）',
    runner.includes('allowUnconfirmedPermission'))
  check('用户拒绝仍然是 CANCELLED', runner.includes("err.errorCode = 'CANCELLED'"))
}

console.log('\n§4 错误码必须登记（否则会被降级成 OTHER）')
{
  const codes = readFileSync(join(ROOT, 'app/src/orchestrator/error-codes.json'), 'utf8')
  check('★ PERMISSION_CONFIRM_UNAVAILABLE 在白名单里', codes.includes('PERMISSION_CONFIRM_UNAVAILABLE'))
}

console.log(`\n${'─'.repeat(60)}`)
console.log(asserter.summary())
console.log('─'.repeat(60))
if (asserter.counts.failed > 0) process.exit(1)
