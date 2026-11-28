/**
 * trace.ts 测试 —— 事件溯源与回放对比。
 *
 * 【验什么】
 *   1. 事件按序收集，聚合指标正确
 *   2. ★★★ 隐私红线：trace 里绝不出现用户输入 / 产出物 / 文件路径
 *   3. JSONL 往返（形状不对降级为 null，展示层不抛错）
 *   4. 回放对比：同序列判一致，不同失败模式判不一致
 *   5. run-id 不含用户信息
 */
import assert from 'node:assert/strict'
import {
  TraceCollector, newRunId, traceToJSONL, traceFromJSONL, compareTraces,
  type RunTrace,
} from '../app/src/orchestrator/trace.ts'
import type { RunnerEvent } from '../app/src/orchestrator/runner.ts'
import type { RunResult } from '../app/src/orchestrator/types.ts'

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

const fakeResult = (over: Partial<RunResult> = {}): RunResult => ({
  scenarioId: 'resume-rewrite',
  ok: true,
  steps: [
    { stepId: 'a', ok: true, attempts: 1, latencyMs: 10, degraded: false },
    { stepId: 'b', ok: true, attempts: 1, latencyMs: 20, degraded: false },
  ],
  totalLatencyMs: 30,
  ...over,
})

const ev = (type: RunnerEvent['type'], stepId?: string, detail?: string): RunnerEvent =>
  ({ type, stepId, detail })

console.log('\n=== 1. 事件收集与聚合 ===')
{
  const c = new TraceCollector('resume-rewrite', { runId: 'fixed', now: 1000 })
  c.push(ev('step_start', 'a'))
  c.push(ev('step_ok', 'a'))
  c.push(ev('step_retry', 'b', 'VALIDATION_FAILED at step b'))
  c.push(ev('step_ok', 'b'))
  c.push(ev('check_pass', 'b', 'check ok'))
  c.push(ev('check_fail', 'b', 'CHECK_PLACEHOLDER detected'))
  const t = c.finish(fakeResult())
  check('事件数正确', () => assert.equal(t.events.length, 6))
  check('重试数正确', () => assert.equal(t.summary.retries, 1))
  check('校验计数正确', () => assert.equal(t.summary.checksPassed, 1))
  check('校验失败计数正确', () => assert.equal(t.summary.checksFailed, 1))
  check('步骤/失败数来自 RunResult', () => {
    assert.equal(t.summary.steps, 2)
    assert.equal(t.summary.failedSteps, 0)
  })
  check('错误码被提取（白名单形状）', () => {
    assert.equal(t.events[2].code, 'VALIDATION_FAILED')
    assert.equal(t.events[5].code, 'CHECK_PLACEHOLDER')
  })
}

console.log('\n=== 2. ★ 隐私红线：trace 不得含用户数据 ===')
{
  // 构造带大量用户数据的事件与结果 —— 这些数据绝不能进 trace
  const c = new TraceCollector('paper-polish', { runId: 'privacy', now: 2000 })
  c.push(ev('step_start', 'split', '处理文件 /Users/张三/求职/阿里终面.pdf'))
  c.push(ev('step_ok', 'split', '林小芸，1995年5月生，现居成都市锦江区'))
  const result = fakeResult({
    finalValue: { 姓名: '林小芸', 电话: '13800000000' },
    steps: [{
      stepId: 'split',
      ok: true,
      attempts: 1,
      latencyMs: 5,
      degraded: false,
      value: '整篇论文原文……',
    }],
  })
  const line = traceToJSONL(c.finish(result))
  check('trace 不含文件绝对路径', () => assert.ok(!line.includes('/Users/')))
  check('trace 不含用户姓名', () => assert.ok(!line.includes('林小芸')))
  check('trace 不含电话号码', () => assert.ok(!line.includes('13800000000')))
  check('trace 不含产出物内容', () => assert.ok(!line.includes('整篇论文原文')))
  check('detail 里的自由文本被丢弃（只留码形状）', () => {
    const t = traceFromJSONL(line)!
    assert.ok(t.events.every((e) => e.code === undefined))
  })
}

console.log('\n=== 3. JSONL 往返与降级 ===')
{
  const c = new TraceCollector('contract-review', { runId: 'rt', now: 3000 })
  c.push(ev('step_start', 'scan'))
  c.push(ev('scenario_end'))
  const line = traceToJSONL(c.finish(fakeResult({ scenarioId: 'contract-review' })))
  check('单行（无换行）', () => assert.ok(!line.includes('\n')))
  const back = traceFromJSONL(line)
  check('往返后 runId 一致', () => assert.equal(back?.runId, 'rt'))
  check('往返后事件数一致', () => assert.equal(back?.events.length, 2))
  check('坏 JSON 降级为 null', () => assert.equal(traceFromJSONL('{bad'), null))
  check('形状不对降级为 null', () => assert.equal(traceFromJSONL('{"v":1,"events":null}'), null))
}

console.log('\n=== 4. 回放对比 ===')
{
  const mk = (fails: boolean): RunTrace => {
    const c = new TraceCollector('resume-rewrite', { runId: fails ? 'b' : 'a', now: 4000 })
    c.push(ev('step_start', 'x'))
    c.push(ev(fails ? 'step_fail' : 'step_ok', 'x'))
    c.push(ev('scenario_end'))
    return c.finish(fakeResult({ ok: !fails }))
  }
  const a = mk(false)
  const a2 = mk(false)
  const b = mk(true)
  check('相同轨迹判一致', () => {
    const d = compareTraces(a, a2)
    assert.equal(d.sameEventSequence, true)
    assert.equal(d.sameOutcome, true)
  })
  check('不同失败模式判不一致', () => {
    const d = compareTraces(a, b)
    assert.equal(d.sameOutcome, false)
  })
  check('聚合差值可计算', () => {
    const d = compareTraces(a, b)
    assert.equal(typeof d.retriesDelta, 'number')
    assert.equal(typeof d.latencyDeltaMs, 'number')
  })
}

console.log('\n=== 5. run-id 无用户信息 ===')
{
  const id = newRunId(12345, () => 0.5)
  check('形状正确', () => assert.match(id, /^run-[0-9a-z]+-[0-9a-z]+$/))
  check('不含时间戳明文', () => assert.ok(!id.includes('12345')))
}

console.log(`\n${'='.repeat(50)}\n通过 ${pass} / 失败 ${fail}\n${'='.repeat(50)}`)
if (fail > 0) process.exit(1)
