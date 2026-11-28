/**
 * diagnostic-view.ts 测试 —— 诊断面板渲染。
 *
 * 【验什么】
 *   1. 正常 trace 渲染出摘要卡片 + 时间线
 *   2. ★ 展示层不抛错：形状不对（null / 坏字段 / NaN）一律降级，不让面板消失
 *   3. ★ 隐私：渲染结果不含用户内容（事件里即使混进自由文本也只显示 stepId/类型/数字）
 *   4. XSS：stepId 与 errorCode 被转义
 *   5. 事件类型有中文名，未知类型也要显示而不是空白
 *   6. ★ 错误码有中文解释（第三十五轮）
 *   7. ★ 首屏失败的中文可操作提示（第三十五轮）
 */
import assert from 'node:assert/strict'
import {
  renderDiagnostic,
  describeErrorCode,
  friendlyFailureText,
} from '../app/src/orchestrator/diagnostic-view.ts'
import type { RunTrace } from '../app/src/orchestrator/trace.ts'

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

const goodTrace: RunTrace = {
  v: 1,
  runId: 'run-test',
  scenarioId: 'resume-rewrite',
  startedAt: 1000,
  events: [
    { t: 0, type: 'step_start', stepId: 'read_resume' },
    { t: 120, type: 'step_ok', stepId: 'read_resume' },
    { t: 500, type: 'step_retry', stepId: 'extract_profile', code: 'VALIDATION_FAILED' },
    { t: 900, type: 'check_fail', stepId: 'extract_profile' },
    { t: 1000, type: 'scenario_end' },
  ],
  summary: {
    ok: false,
    steps: 3,
    failedSteps: 1,
    retries: 1,
    checksPassed: 0,
    checksWarned: 0,
    checksFailed: 1,
    totalLatencyMs: 1000,
    errorCode: 'VALIDATION_FAILED',
  },
}

console.log('\n=== 1. 正常渲染 ===')
{
  const html = renderDiagnostic(goodTrace)
  check('渲染出统计卡片', () => assert.ok(html.includes('重试次数')))
  check('重试数正确显示', () => assert.match(html, /<b>1<\/b> 重试次数/))
  check('失败步骤数正确', () => assert.match(html, /<b>1<\/b> 失败步骤/))
  check('时间线渲染', () => assert.ok(html.includes('diag-timeline')))
  check('错误码显示', () => assert.ok(html.includes('VALIDATION_FAILED')))
  check('事件有中文名', () => assert.ok(html.includes('检查拦下')))
  check('步骤耗时可见', () => assert.ok(html.includes('+500ms')))
  check('隐私说明上屏', () => assert.ok(html.includes('不含你的文档内容')))
}

console.log('\n=== 2. ★ 展示层不抛错 ===')
{
  check('null → 空串', () => assert.equal(renderDiagnostic(null), ''))
  check('undefined → 空串', () => assert.equal(renderDiagnostic(undefined), ''))
  check('版本不对 → 空串', () => assert.equal(renderDiagnostic({ ...goodTrace, v: 2 } as RunTrace), ''))
  check('events 非数组 → 不抛错', () => {
    const broken = { ...goodTrace, events: null } as unknown as RunTrace
    const html = renderDiagnostic(broken)
    assert.ok(html.includes('diag-cards'))
  })
  check('NaN 耗时 → 0（不显示 NaN）', () => {
    const broken = { ...goodTrace, summary: { ...goodTrace.summary, totalLatencyMs: NaN } }
    const html = renderDiagnostic(broken)
    assert.ok(!html.includes('NaN'))
  })
  check('数字字段缺失 → 0（不显示 undefined）', () => {
    const broken = { ...goodTrace, summary: { ok: true } } as unknown as RunTrace
    const html = renderDiagnostic(broken)
    assert.ok(!html.includes('undefined'))
    assert.match(html, /<b>0<\/b> 执行步骤/)
  })
}

console.log('\n=== 3. ★ 隐私：不渲染用户内容 ===')
{
  const trace: RunTrace = {
    ...goodTrace,
    events: [
      { t: 1, type: 'step_ok', stepId: '林小芸的简历.txt', detail: '13800000000 /Users/张三/合同.pdf' },
    ],
  }
  const html = renderDiagnostic(trace)
  check('不渲染 detail 里的电话', () => assert.ok(!html.includes('13800000000')))
  check('不渲染 detail 里的路径', () => assert.ok(!html.includes('/Users/')))
  check('stepId 来自 manifest 常量可显示', () => assert.ok(html.includes('林小芸的简历.txt')))
}

console.log('\n=== 4. XSS 转义 ===')
{
  const trace: RunTrace = {
    ...goodTrace,
    summary: { ...goodTrace.summary, errorCode: '<img src=x onerror=alert(1)>' },
    events: [{ t: 0, type: 'step_fail', stepId: '<script>evil</script>' }],
  }
  const html = renderDiagnostic(trace)
  check('errorCode 被转义', () => assert.ok(!html.includes('<img')))
  check('stepId 被转义', () => assert.ok(!html.includes('<script>')))
  check('转义后内容仍可见为文本', () => assert.ok(html.includes('&lt;script&gt;')))
}

console.log('\n=== 5. 未知事件类型 ===')
{
  const trace: RunTrace = {
    ...goodTrace,
    events: [{ t: 5, type: 'future_event' as RunTrace['events'][number]['type'] }],
  }
  const html = renderDiagnostic(trace)
  check('未知类型也显示（不空白）', () => assert.ok(html.includes('future_event')))
}

console.log('\n=== 6. ★ 错误码中文解释（第三十五轮）===')
{
  check('常见码有中文', () => {
    assert.ok(describeErrorCode('VALIDATION_FAILED').includes('检查'))
    assert.ok(describeErrorCode('TIER_CEILING_EXCEEDED').includes('内存'))
  })
  check('未知码给通用中文，不露裸英文', () => {
    assert.equal(describeErrorCode('SOMETHING_NEW'), '运行出错')
  })
  check('诊断里显示「中文（原码）」', () => {
    const html = renderDiagnostic(goodTrace)
    assert.ok(html.includes('结果没通过内容检查'))
    assert.ok(html.includes('VALIDATION_FAILED')) // 原码保留供排障
    assert.ok(html.includes('diag-code-raw'))
  })
}

console.log('\n=== 7. ★ 首屏失败中文提示（第三十五轮）===')
{
  check('主句可操作 + 保留技术细节', () => {
    const msg = friendlyFailureText('检测电脑配置', '请确认权限后重试', new Error('Permission denied'))
    assert.ok(msg.includes('没能完成'))
    assert.ok(msg.includes('请确认权限后重试'))
    assert.ok(msg.includes('Permission denied'))
  })
  check('长错误被截断（不刷屏）', () => {
    const msg = friendlyFailureText('自动配置', '重试', new Error('x'.repeat(500)))
    assert.ok(msg.includes('…'))
    assert.ok(msg.length < 260)
  })
  check('非 Error 对象也不抛', () => {
    const msg = friendlyFailureText('检测', '重试', { weird: true })
    assert.ok(msg.includes('重试'))
  })
}

console.log(`\n${'='.repeat(50)}\n通过 ${pass} / 失败 ${fail}\n${'='.repeat(50)}`)
if (fail > 0) process.exit(1)
