/**
 * 合同审查报告预览测试（第三十四轮）。
 *
 * 【验什么】
 *   1. 结构化报告渲染出风险点 / 依据原文 / 建议，且一一对应
 *   2. 严重程度着色（高/中/低）
 *   3. 总体评价显示
 *   4. ★ 展示层不抛错：形状不对（null / 空数组 / 字段缺失）一律降级
 *   5. ★ XSS：报告是模型生成的，每个字段都必须转义
 *   6. 最多显示 N 条 + "其余见文件"提示
 */
import assert from 'node:assert/strict'
import { renderContractReportPreview } from '../app/src/orchestrator/output-preview.ts'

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

const report = {
  风险点: [
    { 规则名称: '付款周期过长', 风险描述: '90 天付款周期明显偏长', 依据原文: '签订之日起 90 日内支付', 严重程度: '高' },
    { 规则名称: '违约金过高', 风险描述: '违约金超过合同总额三成', 依据原文: '违约金为合同总额 30%', 严重程度: '中' },
  ],
  谈判建议: ['要求把付款周期从 90 天改为 30 天', '建议将违约金降至 10% 以内'],
  总体评价: '这份合同在付款与违约条款上对签署方不利，建议重点谈判前两条。',
}

console.log('\n=== 1. 正常渲染 ===')
{
  const html = renderContractReportPreview(report)
  check('渲染出风险条数', () => assert.ok(html.includes('发现 2 条风险')))
  check('风险名称可见', () => assert.ok(html.includes('付款周期过长')))
  check('风险描述可见', () => assert.ok(html.includes('90 天付款周期明显偏长')))
  check('依据原文可见', () => assert.ok(html.includes('签订之日起 90 日内支付')))
  check('建议可见', () => assert.ok(html.includes('要求把付款周期从 90 天改为 30 天')))
  check('总体评价可见', () => assert.ok(html.includes('这份合同在付款与违约条款上')))
  check('严重程度着色-高', () => assert.ok(html.includes('risk-high')))
  check('严重程度着色-中', () => assert.ok(html.includes('risk-mid')))
}

console.log('\n=== 2. 一一对应 ===')
{
  const html = renderContractReportPreview(report)
  // 第 1 条风险应该配第 1 条建议（而不是错配）
  const iRisk = html.indexOf('付款周期过长')
  const iAdvice1 = html.indexOf('要求把付款周期从 90 天改为 30 天')
  const iAdvice2 = html.indexOf('建议将违约金降至 10% 以内')
  check('第 1 条建议紧跟第 1 条风险', () => {
    assert.ok(iRisk >= 0 && iAdvice1 > iRisk)
    assert.ok(iAdvice1 < iAdvice2)
  })
  check('建议条数不足时不渲染空建议', () => {
    const partial = renderContractReportPreview({
      风险点: report.风险点,
      谈判建议: ['只有一条建议'],
      总体评价: '评价',
    })
    assert.ok(!partial.includes('建议：undefined'))
  })
}

console.log('\n=== 3. ★ 展示层不抛错 ===')
{
  check('null → 空串', () => assert.equal(renderContractReportPreview(null), ''))
  check('字符串 → 空串', () => assert.equal(renderContractReportPreview('x'), ''))
  check('空对象 → 空串', () => assert.equal(renderContractReportPreview({}), ''))
  // ★ 第三十五轮：报告存在但没结论 → 给一句说明（不是空串）
  //   空串只用于「形状不对」，用户拿到空报告时界面不能一片空白。
  check('风险空数组 + 无评价 → 提示而非空串', () => {
    const html = renderContractReportPreview({ 风险点: [], 谈判建议: [], 总体评价: '' })
    assert.ok(html.includes('没有可用结论'))
    assert.ok(!html.includes('undefined'))
  })
  check('风险点非数组 → 不抛错', () => {
    const html = renderContractReportPreview({ 总体评价: '有评价', 风险点: 'oops' })
    assert.ok(html.includes('有评价'))
  })
  check('风险项里字段缺失 → 降级不抛', () => {
    const html = renderContractReportPreview({ 风险点: [{}], 谈判建议: [], 总体评价: '' })
    assert.ok(html.includes('第 1 条'))
    assert.ok(!html.includes('undefined'))
  })
}

console.log('\n=== 4. ★ XSS 转义（报告是模型生成的）===')
{
  const evil = renderContractReportPreview({
    风险点: [{
      规则名称: '<img src=x onerror=alert(1)>',
      风险描述: '<script>evil</script>',
      依据原文: '"onload="alert(1)',
      严重程度: '高',
    }],
    谈判建议: ['<b>加粗注入</b>'],
    总体评价: '&<>"\'',
  })
  check('规则名称转义', () => assert.ok(!evil.includes('<img')))
  check('风险描述转义', () => assert.ok(!evil.includes('<script>')))
  check('依据原文转义', () => assert.ok(!evil.includes('"onload="')))
  // ★ 断言「注入的原文不出现」，而不是「没有任何 <b>」——
  //   风险名称本身就用了合法的 <b> 标签（那是模板的一部分，不是注入）。
  check('建议转义', () => assert.ok(!evil.includes('<b>加粗注入</b>')))
  check('建议转义后文本可见', () => assert.ok(evil.includes('&lt;b&gt;加粗注入')))
  check('转义后文本仍可见', () => assert.ok(evil.includes('&lt;img')))
}

console.log('\n=== 5. 最多 N 条 ===')
{
  const many = {
    风险点: Array.from({ length: 8 }, (_, i) => ({
      规则名称: `风险${i}`, 风险描述: '描述', 依据原文: '原文', 严重程度: '低',
    })),
    谈判建议: Array.from({ length: 8 }, (_, i) => `建议${i}`),
    总体评价: '评价',
  }
  const html = renderContractReportPreview(many)
  check('只显示前 5 条', () => {
    assert.ok(html.includes('风险0') && html.includes('风险4'))
    assert.ok(!html.includes('风险5'))
  })
  check('提示其余见文件', () => assert.ok(html.includes('还有 3 条风险')))
}

console.log(`\n${'='.repeat(50)}\n通过 ${pass} / 失败 ${fail}\n${'='.repeat(50)}`)
if (fail > 0) process.exit(1)
