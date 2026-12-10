/**
 * ★★★★★ 守卫：场景加载失败必须可见（2026-12-10）★★★★★
 *
 * 【背景：真机实测 9/10 个功能静默消失】
 *   加载失败只写进 console.warn → 用户以为「功能不存在」，
 *   意图路由连带失效（说「帮我改简历」被判成无匹配）。
 *
 * 【要守什么】
 *   1. 失败要**收集**并**渲染到界面**，不能只 console.warn
 *   2. 面板要给出**底层错误原文**（掩盖原因就没法修）
 *   3. 要能**复制诊断信息**（验证人才能把它带回来）
 *   4. loadModule 的失败要带上底层 import 错误
 */
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createAsserter } from './test_assert.ts'
import {
  buildLoadFailureView, buildLoadFailureReport,
} from '../app/src/ui/scenario-load-view.ts'

const ROOT = resolve(import.meta.dirname, '..')
const asserter = createAsserter()
const check = asserter.check

console.log('\n§1 视图模型')
{
  const empty = buildLoadFailureView([])
  check('没有失败 → 不显示', empty.visible === false && empty.rows.length === 0)
  check('空报告', buildLoadFailureReport([]) === '')

  const v = buildLoadFailureView([
    { id: 'resume-rewrite', message: '代码模块加载失败：tools/x.ts\n  → 底层错误：boom' },
    { id: 'translate', message: '' },
  ])
  check('有失败 → 显示', v.visible === true)
  check('标题说清「有几个没加载」', v.title.includes('2'))
  check('★ 说明里讲清「不是不存在，是没加载成功」', v.hint.includes('不是「不存在」'))
  check('每条都带 id 与原文', v.rows[0].id === 'resume-rewrite' && v.rows[0].message.includes('boom'))
  check('★ 没有错误信息也不留空', v.rows[1].message.length > 0)

  const report = buildLoadFailureReport([{ id: 'a', message: 'm' }])
  check('★ 诊断文本含 id 与消息', report.includes('[a]') && report.includes('m'))
}

console.log('\n§2 接线：不能只 console.warn')
{
  const main = readFileSync(join(ROOT, 'app/src/main.ts'), 'utf8')
  const fn = main.slice(
    main.indexOf('async function initScenarioController'),
    main.indexOf('function renderScenarioLoadFailures'),
  )
  check('★ 失败被收集进数组', fn.includes('failures.push('))
  check('★ 失败被渲染到界面', fn.includes('renderScenarioLoadFailures(failures)'))
  check('★ 收集的是底层错误原文', fn.includes('(e as Error)?.message'))
  check('有渲染函数', main.includes('function renderScenarioLoadFailures'))
  check('★ 面板有「复制诊断信息」', main.includes('btn-copy-load-errors'))
  check('★ 复制有兜底（WKWebView 可能没有 clipboard）', main.includes('document.execCommand'))
  check('页面有容器', readFileSync(join(ROOT, 'app/src/index.html'), 'utf8').includes('id="scenario-load-errors"'))
}

console.log('\n§3 ★ loadModule 必须带底层原因')
{
  const host = readFileSync(join(ROOT, 'app/src/orchestrator/host.ts'), 'utf8')
  check('★ import 失败被包成带底层错误的异常',
    /代码模块加载失败[\s\S]{0,200}底层错误/.test(host))
  check('★ 模块不存在时也带上键形态线索', host.includes('键形态'))
}

console.log(`\n${'─'.repeat(60)}`)
console.log(asserter.summary())
console.log('─'.repeat(60))
if (asserter.counts.failed > 0) process.exit(1)
