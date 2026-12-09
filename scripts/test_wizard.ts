/**
 * ★★★★★ 守卫：首启三步向导（2026-12-09）★★★★★
 *
 * 【要守什么】
 *   1. 步骤推导：只有「选出了能跑的模型」才进第 2 步；只有「引擎起来了」才进第 3 步
 *   2. ★ 第 1 步的详情卡片（你的电脑 / 已选模型）在检测跑完前**不能**显示（空卡片比不显示更糟）
 *   3. 隐私卡片**永远**可见（它不在向导管理范围内）
 *   4. ★ 展开只放开「已完成的步骤」，**未来步骤必须保持隐藏**
 *   5. ★ 卡片可见性只有 `applyWizard` 一个出口 —— 散落的 `style.display = 'block'` 会让向导失效
 *   6. 预览页（mock）必须走同一份向导，否则外部人看到的不是产品
 */
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createAsserter } from './test_assert.ts'
import {
  currentStep, cardsForStep, wizardVisibility, isCardVisible, renderWizardBar,
  WIZARD_CARDS, wizardSteps, type WizardState,
} from '../app/src/ui/wizard.ts'

const ROOT = resolve(import.meta.dirname, '..')
const asserter = createAsserter()
const check = asserter.check

const S = (detected: boolean, configured: boolean, engineReady: boolean): WizardState => ({
  detected, configured, engineReady,
})
const eq = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

console.log('\n§1 步骤推导')
check('什么都没做 → 第 1 步', currentStep(S(false, false, false)) === 1)
check('检测过但没选出能跑的模型 → 仍第 1 步', currentStep(S(true, false, false)) === 1)
check('★ 跑不动时不能推进（否则用户被推去点「启动」）', currentStep(S(true, false, true)) === 1)
check('选好模型 → 第 2 步', currentStep(S(true, true, false)) === 2)
check('引擎起来 → 第 3 步', currentStep(S(true, true, true)) === 3)
check('三步定义齐全且顺序正确',
  wizardSteps().length === 3 && eq(wizardSteps().map((s) => s.id), [1, 2, 3]))

console.log('\n§2 每步显示哪些卡片')
check('第 1 步（未检测）只有自动配置', eq(cardsForStep(1, false), ['card-auto']))
check('★ 第 1 步（检测后）才有硬件与模型卡片',
  eq(cardsForStep(1, true), ['card-auto', 'card-hw', 'card-model']))
check('第 2 步只有「开始」', eq(cardsForStep(2, true), ['card-start']))
check('第 3 步是场景 + 用量', eq(cardsForStep(3, true), ['card-scenario', 'card-usage']))
check('★ 隐私卡片不在向导管理范围内（永远可见）',
  !(WIZARD_CARDS as readonly string[]).includes('card-privacy'))
check('向导管理的卡片互不重复', new Set(WIZARD_CARDS).size === WIZARD_CARDS.length)

console.log('\n§3 可见性（展开只放开已完成步骤）')
{
  const s2 = S(true, true, false)
  const v = wizardVisibility(s2)
  check('第 2 步：开始可见', isCardVisible('card-start', s2))
  check('第 2 步：第 1 步的卡片默认折叠', !isCardVisible('card-auto', s2))
  check('★ 展开后历史卡片可见', isCardVisible('card-auto', s2, true))
  check('★ 展开也不放开未来步骤的卡片', !isCardVisible('card-scenario', s2, true))
  check('展开只放开「已完成的步骤」',
    v.past.includes('card-auto') && v.past.includes('card-hw') &&
    v.future.includes('card-scenario') && v.future.includes('card-usage'))
  const all = [...v.show, ...v.past, ...v.future]
  check('本步 / 过去 / 未来 互补且不重叠（不丢卡片）',
    new Set(all).size === all.length && WIZARD_CARDS.every((id) => all.includes(id)),
    `归类结果：${JSON.stringify(all)}`)
}

console.log('\n§4 步骤条 HTML')
{
  const html1 = renderWizardBar(S(false, false, false))
  const html3 = renderWizardBar(S(true, true, true))
  check('写明当前是第几步', html1.includes('第 1 步 / 共 3 步'))
  check('当前步有 current 标记', html1.includes('wiz-current'))
  check('三步标题都在', wizardSteps().every((s) => html1.includes(s.title)))
  check('有可访问的导航语义', html1.includes('aria-label="上手步骤"'))
  check('第 3 步写明进度', html3.includes('第 3 步 / 共 3 步'))
  check('★ 已完成的步骤打勾', html3.includes('✓'))
  check('有「查看上一步的详情」开关', html3.includes('id="wiz-toggle"'))
  check('展开后文案变成「收起」', renderWizardBar(S(true, true, true), true).includes('收起上一步的详情'))
  check('★ 第 1 步（没有已完成步骤）不显示开关', !html1.includes('id="wiz-toggle"'))
  check('★ 第 2 步（有过往步骤）显示开关',
    renderWizardBar(S(true, true, false)).includes('id="wiz-toggle"'))
  check('提示语不含技术黑话',
    ['tok/s', 'GGUF', 'VRAM', 'Metal', 'Vulkan'].every((bad) => !html1.includes(bad)))
}

console.log('\n§5 ★ 接线：可见性只有 applyWizard 一个出口')
{
  const main = readFileSync(join(ROOT, 'app/src/main.ts'), 'utf8')
  const code = main
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1')
  const offenders = code.match(/\$\('#card-[a-z]+'\)\.style\.display\s*=/g) ?? []
  const calls = (code.match(/applyWizard\(\)/g) ?? []).length

  check('main.ts 引入了向导模块', main.includes("from './ui/wizard.ts'"))
  check('有 applyWizard 且它管全部卡片',
    main.includes('function applyWizard()') && main.includes('for (const id of WIZARD_CARDS)'))
  check('★ 主流程不再直接改卡片 display（否则向导会被覆盖）',
    offenders.length === 0, `仍有直接设置：${offenders.join(', ')}`)
  check('关键节点都调用了 applyWizard', calls >= 6, `applyWizard 只出现 ${calls} 次`)
  check('绑定了「查看上一步的详情」开关', main.includes("closest('#wiz-toggle')"))

  const html = readFileSync(join(ROOT, 'app/src/index.html'), 'utf8')
  check('页面有步骤条容器', html.includes('id="wizard-bar"'))
  check('★ 向导管理的每张卡片在页面里真实存在',
    WIZARD_CARDS.every((id) => html.includes(`id="${id}"`)))
}

console.log('\n§6 ★ 预览页必须走同一份向导（不许骗人）')
{
  const mock = readFileSync(join(ROOT, 'app/src/dev/mock-preview.ts'), 'utf8')
  const prev = readFileSync(join(ROOT, 'app/src/preview.html'), 'utf8')
  check('mock 引入了同一份向导模块', mock.includes("from '../ui/wizard.ts'"))
  check('mock 用 applyMockWizard 应用可见性', mock.includes('function applyMockWizard()'))
  check('★ mock 不再用 showCard 散落控制', !/function showCard\(/.test(mock))
  check('预览页有步骤条容器', prev.includes('id="wizard-bar"'))
}

console.log(`\n${'─'.repeat(60)}`)
console.log(asserter.summary())
console.log('─'.repeat(60))
if (asserter.counts.failed > 0) process.exit(1)
