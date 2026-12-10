/**
 * ★★★★★ 邮件润色场景 —— 真机端到端验收（第三十五轮新增）★★★★★
 *
 * ★★ 核心验证：
 *   ① 纯文本场景**能跑起来**（框架扩展的验证 —— 原来连跑都做不到）
 *   ② 结构**原样保留**（称呼/结尾/落款都在）
 *   ③ 数字与日期**没被改动**（业务规则生效）
 *   ④ 产出文件真的写出来了
 */

import { mkdtempSync, writeFileSync, existsSync, readFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { LLMClient } from '../app/src/orchestrator/llm.ts'
import { Runner } from '../app/src/orchestrator/runner.ts'
import { BUILTIN_TOOLS } from '../app/src/orchestrator/tools.ts'
import { loadScenario } from '../app/src/orchestrator/manifest-loader.ts'
import { mergeTools } from '../app/src/orchestrator/tool-registry.ts'
import { nodeFileIO, nodeScenarioSource } from './test_host.ts'

const PORT = Number(process.env.E2E_PORT ?? 8399)
const BASE_URL = `http://127.0.0.1:${PORT}`
const API_KEY = process.env.E2E_API_KEY ?? 'testkey123'
const SCENARIOS_ROOT = resolve(import.meta.dirname, '../app/scenarios')

let passed = 0
let failed = 0

function check(name: string, cond: boolean, detail = ''): void {
  if (cond) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.log(`  ✗ ${name}${detail ? `\n      ${detail}` : ''}`)
  }
}

function section(title: string): void {
  console.log(`\n\x1b[1m${title}\x1b[0m`)
}

const EMAIL = `李总：

您好，关于合同的事想跟您确认一下，附件是修改后的版本，主要是第 3 条的付款方式改了，麻烦您 30 号之前看一下。

顺颂时祺

张三`

async function main(): Promise<void> {
  section('§0 引擎连通性')
  {
    const res = await fetch(`${BASE_URL}/health`, {
      headers: { Authorization: `Bearer ${API_KEY}` },
    }).catch(() => null)
    check('引擎在跑', !!res && res.ok, '先起 llama-server（要带 --reasoning off）')
    if (!res?.ok) {
      console.log('\n引擎不可用，终止。')
      process.exit(1)
    }
  }

  // ══════════════════════════════════════════════════
  // §1 真机全链路
  // ══════════════════════════════════════════════════
  section('§1 真机全链路（★ 纯文本场景第一次能跑）')
  const workdir = mkdtempSync(join(tmpdir(), 'e2e-email-'))
  const outDir = join(workdir, '输出')
  mkdirSync(outDir, { recursive: true })
  const outPath = join(outDir, '润色后的邮件.txt')

  {
    const source = nodeScenarioSource(SCENARIOS_ROOT)
    const loaded = await loadScenario('email-polish', {
      source,
      scenariosRoot: SCENARIOS_ROOT,
    })
    const llm = new LLMClient({
      baseUrl: BASE_URL,
      apiKey: API_KEY,
      modelTier: 'small',
    })
    const runner = new Runner({
    // ★ 2026-12-10：门禁收紧后必须显式给出确认通道（本测试验的不是权限）
    confirm: async () => '允许',
      llm,
      tools: mergeTools(
        BUILTIN_TOOLS,
        loaded.tools ?? {},
        (n) => loaded.toolScopes?.[n] ?? 'network',
      ) as never,
      io: nodeFileIO(),
      // ★★★ 纯文本场景的输入：**没有文件**，只有文本 + 输出目录
      input: {
        subject: '关于合同评审',
        body: EMAIL,
        out_dir: outDir,
      },
      output: { path: outPath },
      grantedPaths: [workdir, outDir],
      maxRetries: 1,
      exposeOutputs: ['polished'],
    })

    let err: string | undefined
    let outputs: Record<string, unknown> = {}
    const executed: string[] = []
    try {
      const res = await runner.run(loaded, (e) => {
        if (e.type === 'step_ok') executed.push(e.stepId)
      })
      err = res.error?.message
      outputs = res.outputs ?? {}
    } catch (e) {
      err = (e as Error).message
    }

    check('★ 流程成功（★ 纯文本场景能跑了）', !err, `错误：${err?.slice(0, 300)}`)
    check('★ 走了拆结构', executed.includes('split'), `实际：${executed.join(', ')}`)
    check('★ 走了润色', executed.includes('polish'), `实际：${executed.join(', ')}`)
    check('★ 走了装回', executed.includes('reassemble'), `实际：${executed.join(', ')}`)

    // ── 产出文件 ──
    check('★ 邮件写出来了', existsSync(outPath), `路径：${outPath}`)
    if (existsSync(outPath)) {
      const text = readFileSync(outPath, 'utf8')
      check('★ 有实质内容', text.trim().length > 40, `长度 ${text.length}`)
      check('★ ★ 称呼还在', text.includes('李总'), `实际：${text.slice(0, 200)}`)
      check('★ ★ 结尾客套还在', text.includes('顺颂时祺'), `实际：${text.slice(0, 200)}`)
      check('★ ★ 落款还在', text.includes('张三'), `实际：${text.slice(0, 200)}`)
      check('★ 主题显示', text.includes('主题：关于合同评审'))
      console.log(`  · 邮件前 250 字：${text.slice(0, 250).replace(/\n/g, ' / ')}`)
    }

    // ── 业务规则：数字没被改 ──
    const polished = outputs['polished'] as
      | { 润色后正文?: string; 改动说明?: string[] }
      | undefined
    if (polished) {
      const body = String(polished['润色后正文'] ?? '')
      check('★ 润色后正文非空', body.trim().length > 10, `实际长度 ${body.length}`)
      check(
        '★ ★ 数字「30」没被改动（业务规则生效）',
        body.includes('30'),
        `实际：${body.slice(0, 200)}`,
      )
      // ★★★ 判据要查**最终产出的邮件**，不是模型的中间输出 ★★★
      //   → 因为「程序剥掉模型加的结构件」是**装回那一步**做的。
      //   → 查中间值 = 测的是「模型听没听话」，那是**模型的表现**，不该断言。
      //   → 查最终产出 = 测的是「产品给用户的对不对」→ 该断言。
      const finalText = existsSync(outPath) ? readFileSync(outPath, 'utf8') : ''
      check(
        '★ ★ 最终邮件里称呼只出现一次',
        (finalText.match(/李总[:：]/g) ?? []).length === 1,
        `实际出现 ${(finalText.match(/李总[:：]/g) ?? []).length} 次：${finalText.slice(0, 200)}`,
      )
      const closingCount = (finalText.match(/顺颂[时商]祺/g) ?? []).length
      if (closingCount !== 1) {
        console.log('  ── 诊断：模型原始输出 ──')
        console.log('  ' + JSON.stringify(body))
        console.log('  ── 最终邮件（完整）──')
        console.log(finalText.split('\n').map((l) => '  | ' + l).join('\n'))
      }
      check(
        '★ ★ 最终邮件里结尾客套只出现一次',
        closingCount === 1,
        `实际出现 ${closingCount} 次：${finalText.slice(0, 250)}`,
      )
      check(
        '★ ★ 最终邮件里落款只出现一次',
        (finalText.match(/张三/g) ?? []).length === 1,
        `实际出现 ${(finalText.match(/张三/g) ?? []).length} 次`,
      )
    }
  }

  // ══════════════════════════════════════════════════
  // §2 判决性实验
  // ══════════════════════════════════════════════════
  section('§2 判决性实验')
  {
    const source = nodeScenarioSource(SCENARIOS_ROOT)
    const loaded = await loadScenario('email-polish', {
      source,
      scenariosRoot: SCENARIOS_ROOT,
    })
    const rule = loaded.steps
      .find((s) => s.type === 'llm')
      ?.businessRules?.find((r) => r.id === 'facts_preserved')
    check('规则已加载', !!rule)
    if (rule) {
      const ctx = {
        upstream: {
          split_result: {
            parts: { body: '麻烦您 30 号之前看一下，金额是 1200 元。' },
          },
        },
      }
      const changed = rule.check({ 润色后正文: '麻烦您尽快看一下。' }, ctx)
      check(
        '★ 数字被改动时拦下',
        typeof changed === 'string' && changed.length > 0,
        `实际返回：${String(changed)}`,
      )
      const same = rule.check(
        { 润色后正文: '麻烦您在 30 号之前看一下，金额是 1200 元。' },
        ctx,
      )
      check('★ 数字原样时放行（防过度拦截）', same === null, `实际返回：${String(same)}`)
    }
  }

  console.log(`\n${'─'.repeat(60)}`)
  console.log(`通过 ${passed} 项，失败 ${failed} 项`)
  console.log('─'.repeat(60))
  if (failed > 0) process.exit(1)
}

main().catch((e) => {
  console.error('e2e 崩溃：', e)
  process.exit(1)
})
