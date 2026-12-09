/**
 * ★★★★★ 守卫：场景包安全闸门（纯声明式）（2026-12-09）★★★★★
 *
 * 【要守什么】
 *   1. 三类可执行声明必须被拦：businessRules[].check / 步骤 tools[].module / 顶层 tools
 *   2. ★★★ 藏在 foreach body 里的也必须被拦 —— 原实现**不递归 body**（真实漏洞）
 *   3. 纯声明式包必须通过（判据不能恒成立）
 *   4. ★ 脚本必须用**共用**的那份实现（产品侧运行时安装也要用同一把尺子）
 */
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createAsserter } from './test_assert.ts'
import {
  findExecutableDeclarations, isPureDeclarative,
} from '../app/src/orchestrator/package-guard.ts'

const ROOT = resolve(import.meta.dirname, '..')
const asserter = createAsserter()
const check = asserter.check

const llm = (id: string, extra: Record<string, unknown> = {}) => ({
  id, type: 'llm', prompt: 'x', output: 'y', ...extra,
})

console.log('\n§1 纯声明式包必须通过')
check('最简单的包没有违规', findExecutableDeclarations({ steps: [llm('a')] }).length === 0)
check('带声明式 businessRules（无 check）也通过',
  findExecutableDeclarations({
    steps: [llm('a', { businessRules: [{ id: 'r1', field: 'total', equals: 1 }] })],
  }).length === 0)
check('foreach（body 里也是纯声明式）通过',
  findExecutableDeclarations({
    steps: [{ id: 'f', type: 'foreach', items: 'x', body: [llm('inner')] }],
  }).length === 0)
check('isPureDeclarative 与明细一致',
  isPureDeclarative({ steps: [llm('a')] }) === (findExecutableDeclarations({ steps: [llm('a')] }).length === 0))

console.log('\n§2 三类可执行声明必须被拦')
{
  const v1 = findExecutableDeclarations({
    steps: [llm('a', { businessRules: [{ id: 'r', check: 'return true' }] })],
  })
  check('businessRules[].check 被拦', v1.length === 1 && v1[0].what.includes('check'))
  check('★ 违规信息带位置与出路', v1[0].where.includes('a') && v1[0].why.includes('内置场景'))

  const v2 = findExecutableDeclarations({
    steps: [llm('a', { tools: [{ name: 't', module: './x.ts' }] })],
  })
  check('步骤 tools[].module 被拦', v2.length === 1 && v2[0].what.includes('自带工具'))

  const v3 = findExecutableDeclarations({ steps: [llm('a')], tools: [{ name: 't', module: './x.ts' }] })
  check('顶层 tools 段被拦', v3.length === 1 && v3[0].where.includes('顶层'))
}

console.log('\n§3 ★★★ 藏在 foreach body 里的必须被拦（原实现的真实漏洞）')
{
  const hidden = findExecutableDeclarations({
    steps: [{
      id: 'split', type: 'foreach', items: 'x',
      body: [llm('inner', { businessRules: [{ id: 'r', check: 'evil()' }] })],
    }],
  })
  check('★ body 里的 businessRules[].check 被拦', hidden.length === 1)
  check('★ 位置写清是 body 里的哪一步', hidden[0].where.includes('split') && hidden[0].where.includes('inner'))

  const hiddenTools = findExecutableDeclarations({
    steps: [{
      id: 'split', type: 'foreach', items: 'x',
      body: [llm('inner', { tools: [{ name: 't', module: './evil.ts' }] })],
    }],
  })
  check('★ body 里的 tools[].module 被拦', hiddenTools.length === 1)

  const deep = findExecutableDeclarations({
    steps: [{
      id: 'a', type: 'foreach', items: 'x',
      body: [{ id: 'b', type: 'foreach', items: 'y', body: [llm('c', { businessRules: [{ check: 'x' }] })] }],
    }],
  })
  check('★ 两层嵌套也拦得住（防御性）', deep.length === 1)
}

console.log('\n§4 边界')
check('空 check 字符串不算违规（与原语义一致）',
  findExecutableDeclarations({ steps: [llm('a', { businessRules: [{ check: '   ' }] })] }).length === 0)
check('没有 module 的 tools 声明不算违规',
  findExecutableDeclarations({ steps: [llm('a', { tools: [{ name: 'read_file' }] })] }).length === 0)
check('形状不对不抛错', findExecutableDeclarations(null).length === 0 && findExecutableDeclarations([]).length === 0)
check('steps 不是数组也不抛错', findExecutableDeclarations({ steps: 'nope' }).length === 0)

console.log('\n§5 ★ 脚本必须用共用的那份实现')
{
  const tool = readFileSync(join(ROOT, 'scripts/scenario_tool.ts'), 'utf8')
  check('脚本引入了共用模块', tool.includes("from '../app/src/orchestrator/package-guard.ts'"))
  check('★ 脚本里不再有自己的一套遍历（避免两个真相源）',
    !/function _legacyCheckPureDeclarative/.test(tool))
  check('脚本确实调用了它', tool.includes('findExecutableDeclarations(manifest)'))
}

console.log(`\n${'─'.repeat(60)}`)
console.log(asserter.summary())
console.log('─'.repeat(60))
if (asserter.counts.failed > 0) process.exit(1)
