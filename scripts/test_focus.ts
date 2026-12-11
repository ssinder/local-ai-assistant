/**
 * ★★★★★ 守卫：场景选择器收纳 + 一键开始（2026-12-09）★★★★★
 *
 * 【要守什么】
 *   1. 「已确定场景」的判定：路由命中 / 拖了文件 / 自己点过 tab —— 任一成立才收起
 *   2. ★ 收起 ≠ 删除：tab 必须仍在 DOM 里（兜底能力不能丢）
 *   3. ★ 初始必须展开（否则用户失去「自己选」的路）
 *   4. 回车：已就绪直接开始，否则只做路由
 *   5. 就绪后焦点交给「开始」按钮
 */
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createAsserter } from './test_assert.ts'
import { shouldCollapsePicker } from '../app/src/ui/focus.ts'

const ROOT = resolve(import.meta.dirname, '..')
const asserter = createAsserter()
const check = asserter.check

console.log('\n§1 判定')
check('什么都没确定 → 不收起', shouldCollapsePicker({ routed: false, filesAssigned: false, userPicked: false }) === false)
check('路由命中 → 收起', shouldCollapsePicker({ routed: true, filesAssigned: false, userPicked: false }) === true)
check('拖了文件 → 收起', shouldCollapsePicker({ routed: false, filesAssigned: true, userPicked: false }) === true)
check('自己点过 tab → 收起', shouldCollapsePicker({ routed: false, filesAssigned: false, userPicked: true }) === true)
check('★ 判据不恒成立（两种输入结果不同）',
  shouldCollapsePicker({ routed: false, filesAssigned: false, userPicked: false }) !==
  shouldCollapsePicker({ routed: true, filesAssigned: false, userPicked: false }))

console.log('\n§2 ★ 结构：收起 ≠ 删除')
for (const f of ['app/src/index.html', 'app/src/preview.html']) {
  // ★ 判据必须剥注释（解释「为什么不用 <details>」的注释会命中 <details）
  const html = readFileSync(join(ROOT, f), 'utf8')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
  check(`${f} 有折叠容器`, html.includes('id="picker-details"'))
  // ★ 判据：截取整个容器块，再看 tabs 在不在里面
  const start = html.indexOf('id="picker-details"')
  const block = html.slice(start, html.indexOf('id="installed-list"', start))
  check(`${f} ★ tab 仍在折叠容器里（没被删掉）`, block.includes('id="scenario-tabs"'))
  check(`${f} ★ 初始展开（aria-expanded="true"）`,
    /id="picker-summary"[\s\S]{0,120}aria-expanded="true"/.test(html))
  check(`${f} 有折叠标题按钮`, /<button[^>]*id="picker-summary"/.test(html))
  check(`${f} ★ 内容区有 id 供 aria-controls 指向`, html.includes('id="picker-body"'))
  // ★★★ 2026-12-11：页面里不许再有 <details>（真机实测辅助技术展不开）★★★
  check(`${f} ★ 不再使用 <details>`, !/<details/.test(html))
  check(`${f} 隐私边界改成按钮式披露`,
    /id="privacy-toggle"[\s\S]{0,160}aria-expanded="false"/.test(html) &&
    html.includes('id="privacy-boundary" hidden'))
}

console.log('\n§3 接线')
{
  const main = readFileSync(join(ROOT, 'app/src/main.ts'), 'utf8')
  const ctrl = readFileSync(join(ROOT, 'app/src/ui/scenario-controller.ts'), 'utf8')
  check('main.ts 用纯函数判定', main.includes('shouldCollapsePicker(') && main.includes("from './ui/focus.ts'"))
  check('三种「已确定」都会置位',
    main.includes('scenarioDecided.routed = true') &&
    main.includes('scenarioDecided.filesAssigned = true') &&
    main.includes('scenarioDecided.userPicked = true'))
  check('★ 控制器仍然渲染 tab（兜底没被删）', ctrl.includes("querySelector('#scenario-tabs')"))
  check('回车：已就绪直接开始', /keydown[\s\S]{0,600}scenarioController\.run\(\)/.test(main))
  check('★ 回车未就绪时只做路由（不硬跑）', main.includes('void handleIntentRoute()'))
  check('就绪后焦点交给「开始」按钮', /plan\.canRun[\s\S]{0,300}runBtn\.focus\(\)/.test(main))
  check('切语言时同步折叠标题', main.includes('renderPickerSummary()'))
  const mock = readFileSync(join(ROOT, 'app/src/dev/mock-preview.ts'), 'utf8')
  check('★ 预览页与产品一致（也收起）',
    mock.includes("getElementById('picker-summary')") && mock.includes("getElementById('picker-body')"))
}

console.log(`\n${'─'.repeat(60)}`)
console.log(asserter.summary())
console.log('─'.repeat(60))
if (asserter.counts.failed > 0) process.exit(1)
