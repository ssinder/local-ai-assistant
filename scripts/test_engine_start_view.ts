/**
 * engine-start-view.ts 测试（第三十七轮）。
 *
 * 【验什么】
 *   1. 形状不对不抛错、不显示 undefined/NaN
 *   2. ★ 不编造百分比（模型加载没有真实进度 —— 假进度比没进度更糟）
 *   3. 阶段切换必更新、loading 每秒更新、避免刷屏
 */
import assert from 'node:assert/strict'
import {
  engineStartText, shouldUpdateMessage, progressDot,
} from '../app/src/orchestrator/engine-start-view.ts'

let pass = 0
let fail = 0
function check(name: string, fn: () => void) {
  try {
    fn()
    pass++
    console.log(`  ✓ ${name}`)
  } catch (e) {
    fail++
    console.log(`  ✗ ${name}  ${(e as Error).message}`)
  }
}

console.log('\n=== 1. 文案渲染 ===')
{
  check('正常文案', () => assert.equal(engineStartText({ phase: 'loading', message: '正在加载模型…', waitedSecs: 3 }), '正在加载模型…'))
  check('带秒数', () => assert.ok(engineStartText({ phase: 'loading', message: '模型还在加载中（已等待 8 秒）', waitedSecs: 8 }).includes('8 秒')))
  check('null → 通用文案', () => assert.ok(engineStartText(null).includes('正在启动')))
  check('undefined → 通用文案', () => assert.ok(engineStartText(undefined).includes('正在启动')))
  check('空 message → 通用文案', () => assert.ok(engineStartText({ phase: 'loading', message: '', waitedSecs: 1 }).includes('正在启动')))
  check('不显示 undefined/NaN', () => {
    const t = engineStartText({ phase: 'loading', message: undefined as unknown as string, waitedSecs: NaN })
    assert.ok(!t.includes('undefined') && !t.includes('NaN'))
  })
}

console.log('\n=== 2. ★ 不编造百分比 ===')
{
  const samples = [
    { phase: 'loading', message: '正在加载模型…', waitedSecs: 3 },
    { phase: 'loading', message: '已等待 20 秒', waitedSecs: 20 },
  ]
  for (const s of samples) {
    check(`无假百分比（${s.waitedSecs}s）`, () => {
      assert.ok(!engineStartText(s).includes('%'))
    })
  }
}

console.log('\n=== 3. 更新节流 ===')
{
  check('阶段变化必更新', () => assert.equal(shouldUpdateMessage({ phase: 'loading', message: 'x', waitedSecs: 0 }, 'preparing'), true))
  check('同阶段 loading 有秒数 → 更新', () => assert.equal(shouldUpdateMessage({ phase: 'loading', message: 'x', waitedSecs: 5 }, 'loading'), true))
  check('同阶段非 loading → 不更新（防刷屏）', () => assert.equal(shouldUpdateMessage({ phase: 'preparing', message: 'x', waitedSecs: 0 }, 'preparing'), false))
  check('null → 不更新', () => assert.equal(shouldUpdateMessage(null, 'loading'), false))
  check('waitedSecs=0 的 loading → 不更新', () => assert.equal(shouldUpdateMessage({ phase: 'loading', message: 'x', waitedSecs: 0 }, 'loading'), false))
}

console.log('\n=== 4. 阶段点 ===')
{
  check('ready → ✓', () => assert.equal(progressDot('ready'), '✓'))
  check('failed → !', () => assert.equal(progressDot('failed'), '!'))
  check('loading → …', () => assert.equal(progressDot('loading'), '…'))
}

console.log(`\n${'='.repeat(50)}\n通过 ${pass} / 失败 ${fail}\n${'='.repeat(50)}`)
if (fail > 0) process.exit(1)
