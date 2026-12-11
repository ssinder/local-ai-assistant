/**
 * ★★★★★ 守卫：拖放 → 字段分配（2026-12-09）★★★★★
 *
 * 【要守什么】
 *   1. 按场景声明的 accept 分配；必填优先；files 收全部、file 只收一个
 *   2. ★ 类型不匹配的文件**不硬塞**，必须明确拒绝并说明支持什么
 *   3. ★ 没有场景时不能瞎分配（要说「先选一个功能」）
 *   4. 分配后仍缺的必填项要如实列出；缺了就不能说「可以开始」
 *   5. 提示语不甩术语，且必须说清下一步
 */
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createAsserter } from './test_assert.ts'
import { planDrop, scenarioLabel, type DropPlanInput } from '../app/src/ui/drop-entry.ts'
import type { ScenarioView } from '../app/src/ui/scenario-view.ts'

const ROOT = resolve(import.meta.dirname, '..')
const asserter = createAsserter()
const check = asserter.check

const field = (name: string, kind: 'file' | 'files' | 'text', required: boolean, accept?: string[]) => ({
  name, kind, required, label: name, id: `in-x-${name}`, accept,
})

const view = (fields: ScenarioView['fields']): ScenarioView => ({
  id: 'x', tab: '审合同', title: '审合同', runLabel: '开始审查',
  fields, capabilities: [], detailsTitle: '详细说明', outputs: [],
})

const base = (over: Partial<DropPlanInput> = {}): DropPlanInput => ({
  files: [], view: null, values: {}, ...over,
})

console.log('\n§1 没有场景时不能瞎分配')
{
  const p = planDrop(base({ files: ['/a/合同.docx'] }))
  check('★ 全部拒绝且原因是「还没有功能」', p.rejected.length === 1 && p.rejected[0].reason === 'no-scenario')
  check('不产生任何分配', p.assignments.length === 0)
  check('不能说可以运行', p.canRun === false)
  check('★ 提示用户先选功能', p.message.includes('先说说想做什么'))
}

console.log('\n§2 按 accept 分配')
{
  const v = view([field('file', 'file', true, ['.docx', '.pdf', '.txt', '.md'])])
  const p = planDrop(base({ view: v, files: ['/a/合同.docx'] }))
  check('分配到 file 字段', p.assignments.length === 1 && p.assignments[0].field === 'file')
  check('★ 必填齐了 → 可以运行', p.canRun && p.stillMissing.length === 0)
  check('提示说清「可以开始了」', p.message.includes('可以开始'))

  const p2 = planDrop(base({ view: v, files: ['/a/合同.docx', '/b/补充.txt'] }))
  check('★ file 字段只收一个（不多塞）', p2.assignments[0].paths.length === 1)
  check('多出来的文件被拒绝并说明原因',
    p2.rejected.length === 1 && p2.rejected[0].reason === 'unsupported')
  check('提示里列出支持的格式', p2.message.includes('支持'))
}

console.log('\n§3 files 字段收全部')
{
  const v = view([field('files', 'files', true, ['.pdf', '.jpg', '.txt'])])
  const p = planDrop(base({ view: v, files: ['/a/1.pdf', '/b/2.jpg', '/c/3.txt'] }))
  check('★ 全部收进 files 字段', p.assignments[0].paths.length === 3)
  check('没有拒绝', p.rejected.length === 0)
  check('可以运行', p.canRun)
}

console.log('\n§4 ★ 类型不匹配必须拒绝，不能硬塞')
{
  const v = view([field('file', 'file', true, ['.csv'])])
  const p = planDrop(base({ view: v, files: ['/a/合同.docx'] }))
  check('不分配', p.assignments.length === 0)
  check('拒绝原因是「不支持」', p.rejected[0].reason === 'unsupported')
  check('★ 不能说可以运行（必填还空着）', p.canRun === false)
  check('提示点名不处理的格式', p.message.includes('.docx'))
  check('★ 提示点名支持的格式', p.message.includes('.csv'))
}

console.log('\n§5 还缺什么要如实说')
{
  const v = view([
    field('file', 'file', true, ['.txt']),
    field('target_role', 'text', true),
  ])
  const p = planDrop(base({ view: v, files: ['/a/简历.txt'] }))
  check('文件分配成功', p.assignments.length === 1)
  check('★ 仍缺的必填项被列出', p.stillMissing.length === 1 && p.stillMissing[0] === 'target_role')
  check('★ 缺必填 → 不能说可以运行', p.canRun === false)
  check('提示里说清还差什么', p.message.includes('还差') && p.message.includes('target_role'))
}

console.log('\n§6 不需要文件的功能')
{
  const v = view([field('text', 'text', true)])
  const p = planDrop(base({ view: v, files: ['/a/x.txt'] }))
  check('★ 拒绝原因是「不需要文件」', p.rejected[0].reason === 'no-field')
  check('提示说清这一点', p.message.includes('不需要文件'))
}

console.log('\n§7 边界')
{
  const v = view([field('file', 'file', true, ['.txt'])])
  check('空数组不炸', planDrop(base({ view: v, files: [] })).assignments.length === 0)
  check('重复路径去重',
    planDrop(base({ view: v, files: ['/a/x.txt', '/a/x.txt'] })).assignments[0].paths.length === 1)
  check('空白路径被忽略',
    planDrop(base({ view: v, files: ['  ', ''] })).rejected.length === 0)
  check('★ 扩展名大小写不敏感',
    planDrop(base({ view: v, files: ['/a/X.TXT'] })).assignments.length === 1)
  check('★ 无扩展名的文件不会被硬塞',
    planDrop(base({ view: v, files: ['/a/README'] })).assignments.length === 0)
  check('accept 缺省 = 什么都收',
    planDrop(base({ view: view([field('file', 'file', true)]), files: ['/a/x.bin'] }))
      .assignments.length === 1)
  check('已有值不会被覆盖丢失（files 追加）', (() => {
    const v2 = view([field('files', 'files', true, ['.txt'])])
    const p = planDrop(base({ view: v2, files: ['/b/2.txt'], values: { files: '/a/1.txt' } }))
    return p.assignments[0].paths.length === 1 && p.canRun
  })())
}

console.log('\n§7b ★ 提示里永远不许出现 undefined（2026-12-11 真机实测报回）')
{
  check('场景名按 tab → title → id 取', scenarioLabel({ tab: '审合同', title: 'T', id: 'i' }) === '审合同')
  check('tab 缺失用 title', scenarioLabel({ title: 'T', id: 'i' }) === 'T')
  check('title 也缺失用 id', scenarioLabel({ id: 'i' }) === 'i')
  check('★ 全缺失用兜底文案（不是 undefined）',
    scenarioLabel({}) === '这个功能' && scenarioLabel(null) === '这个功能')

  // ★ 造一个「名字全空」的场景，确认提示里没有 undefined
  const weird = {
    id: '', tab: '', title: '', runLabel: '', capabilities: [], detailsTitle: '', outputs: [],
    fields: [{ name: 'file', kind: 'file' as const, required: true, label: '文件', id: 'in-x-file', accept: ['.txt'] }],
  } as never
  const p = planDrop({ files: ['/a/x.txt'], view: weird, values: {} })
  check('★ 分配成功也不出现 undefined', !p.message.includes('undefined'), p.message)
  const p2 = planDrop({ files: ['/a/x.docx'], view: weird, values: {} })
  check('★ 拒绝时也不出现 undefined', !p2.message.includes('undefined'), p2.message)
}

console.log('\n§8 接线：控制器有 assignFiles，拖放走授权路径')
{
  const ctrl = readFileSync(join(ROOT, 'app/src/ui/scenario-controller.ts'), 'utf8')
  const main = readFileSync(join(ROOT, 'app/src/main.ts'), 'utf8')
  check('控制器有 assignFiles 公共方法', ctrl.includes('assignFiles('))
  // ★ 方法体较长，窗口取 3000 字符（判据是「方法里调了 grantDir / 标了 ready」）
  check('★ assignFiles 走 grantDir（不绕过授权）', /assignFiles\([\s\S]{0,3000}grantDir/.test(ctrl))
  check('★ assignFiles 标记文件状态为 ready', /assignFiles\([\s\S]{0,3000}'ready'/.test(ctrl))
  check('main.ts 引入并调用 planDrop', main.includes('planDrop') && main.includes("from './ui/drop-entry.ts'"))
  check('main.ts 调 assignFiles', main.includes('assignFiles('))
  check('★ 拖放路径必须过 pick/授权，不能自己读文件',
    !/read_binary|read_file/.test(main.split('planDrop')[0] ?? ''))
}

console.log(`\n${'─'.repeat(60)}`)
console.log(asserter.summary())
console.log('─'.repeat(60))
if (asserter.counts.failed > 0) process.exit(1)
