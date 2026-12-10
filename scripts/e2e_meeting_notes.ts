/**
 * ★★★★★ 会议纪要场景 —— 真机端到端验收（第五十轮新增）★★★★★
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【这个场景验什么】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★★ 会议纪要撞的是**框架的新边界**：
 *   ① 产出是**结构化行动项**（每项三个子字段：谁/做什么/什么时候）
 *      → 现有场景的产出要么纯文本、要么表格、要么单条记录
 *      → **没有一个是「结构化的列表，每项内部还有子字段」**
 *   ② 输入是**口语**（碎片化、带口水词）→ 要先清洗
 *
 * ★★ 核心验证：
 *   ① 产出的行动项**结构完整**（三个字段都在）
 *   ② 负责人**真的来自转写**（业务规则生效）
 *   ③ 产出文件**真的写出来了**
 */

import { mkdtempSync, writeFileSync, existsSync, readFileSync } from 'node:fs'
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

/** ★ 一段真实的口语转写（含口水词） */
const TRANSCRIPT = `张三：那个 嗯 今天我们主要就是说 上线的时间问题啊
李四：就是说 我觉得可以下周三上线 嗯 反正准备得差不多了
张三：好 那就下周三 张三负责把部署脚本写完 下周三之前
李四：我负责写数据迁移脚本 呃 月底之前弄好
王五：对了 灰度比例还没定 这个要再看看 下次会议再说
张三：嗯 就这样吧 散会
`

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

  const workdir = mkdtempSync(join(tmpdir(), 'e2e-meeting-'))
  const transcriptPath = join(workdir, '转写.txt')
  writeFileSync(transcriptPath, TRANSCRIPT, 'utf8')
  const outPath = join(workdir, '会议纪要.md')

  // ══════════════════════════════════════════════════
  // §1 真机全链路
  // ══════════════════════════════════════════════════
  section('§1 真机全链路')
  {
    const source = nodeScenarioSource(SCENARIOS_ROOT)
    const loaded = await loadScenario('meeting-notes', {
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
      input: { file: transcriptPath },
      output: { path: outPath },
      grantedPaths: [workdir],
      maxRetries: 1,
      exposeOutputs: ['notes'],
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

    check('★ 流程成功', !err, `错误：${err?.slice(0, 300)}`)
    check('★ 走了清洗', executed.includes('clean'), `实际：${executed.join(', ')}`)
    check('★ 走了整理', executed.includes('write_notes'), `实际：${executed.join(', ')}`)
    check('★ 走了排版', executed.includes('render'), `实际：${executed.join(', ')}`)

    // ── 产出文件 ──
    check('★ 纪要文件写出来了', existsSync(outPath), `路径：${outPath}`)
    if (existsSync(outPath)) {
      const md = readFileSync(outPath, 'utf8')
      check('★ 纪要有实质内容', md.trim().length > 50, `长度 ${md.length}`)
      check('★ 含议题节', md.includes('## 议题'))
      check('★ 含行动项节', md.includes('## 行动项'))
      console.log(`  · 纪要前 300 字：${md.slice(0, 300).replace(/\n/g, ' / ')}`)
    }

    // ── 结构化行动项（★ 本场景的核心边界）──
    const notes = outputs['notes'] as
      | {
          议题?: Array<{ 标题?: string; 讨论了什么?: string; 结论?: string }>
          行动项?: Array<{ 负责人?: string; 要做什么?: string; 什么时候之前?: string }>
          待确认?: string[]
        }
      | undefined
    if (notes) {
      const actions = notes['行动项'] ?? []
      const topics = notes['议题'] ?? []
      check('★ 有议题', topics.length >= 1, `实际 ${topics.length} 个`)
      check(
        '★ 议题有标题与讨论内容',
        topics.every((t) => (t['标题'] ?? '').trim() && (t['讨论了什么'] ?? '').trim()),
        `实际：${JSON.stringify(topics[0])}`,
      )
      check('★ 有行动项', actions.length >= 1, `实际 ${actions.length} 条`)
      check(
        '★ 行动项每条都有「要做什么」（结构完整）',
        actions.every((a) => (a['要做什么'] ?? '').trim().length > 0),
        `实际：${JSON.stringify(actions)}`,
      )
      check(
        '★ 行动项有负责人字段（哪怕为空）',
        actions.every((a) => typeof a['负责人'] === 'string'),
        `实际：${JSON.stringify(actions[0])}`,
      )
      check(
        '★ 负责人**都在转写里出现过**（业务规则生效）',
        actions.every((a) => {
          const who = (a['负责人'] ?? '').trim()
          if (!who) return true
          return ['张三', '李四', '王五'].includes(who)
        }),
        `实际：${JSON.stringify(actions.map((a) => a['负责人']))}`,
      )
      check(
        '★ 提到了转写里的具体事（部署脚本 / 迁移脚本）',
        JSON.stringify(notes).includes('部署脚本') ||
          JSON.stringify(notes).includes('迁移脚本'),
        `实际：${JSON.stringify(notes).slice(0, 300)}`,
      )
      check(
        '★ 提到了转写里的时间（下周三 / 月底）',
        JSON.stringify(notes).includes('下周三') ||
          JSON.stringify(notes).includes('月底'),
        `实际：${JSON.stringify(notes).slice(0, 300)}`,
      )
      check(
        '★ 没有把口水词写进纪要（清洗生效）',
        !JSON.stringify(notes).includes('那个') && !JSON.stringify(notes).includes('就是说'),
        `实际：${JSON.stringify(notes).slice(0, 200)}`,
      )
    }
  }

  // ══════════════════════════════════════════════════
  // §2 判决性实验
  // ══════════════════════════════════════════════════
  section('§2 判决性实验')
  {
    const source = nodeScenarioSource(SCENARIOS_ROOT)
    const loaded = await loadScenario('meeting-notes', {
      source,
      scenariosRoot: SCENARIOS_ROOT,
    })
    const rule = loaded.steps
      .find((s) => s.type === 'llm')
      ?.businessRules?.find((r) => r.id === 'owners_from_transcript')
    check('规则已加载', !!rule)

    if (rule) {
      const ctx = { upstream: { cleaned: { speakers: ['张三', '李四'] } } }
      // ★ 编造的名字必须被拦
      const fake = {
        议题: [{ 标题: 'x', 讨论了什么: 'y' }],
        行动项: [{ 负责人: '王五', 要做什么: '写脚本' }],
      }
      const verdict = rule.check(fake, ctx)
      check(
        '★ 编造的负责人被拦下（王五不在名单里）',
        typeof verdict === 'string' && verdict.length > 0,
        `实际返回：${String(verdict)}`,
      )

      // ★ 真实的名字不该被拦
      const real = {
        议题: [{ 标题: 'x', 讨论了什么: 'y' }],
        行动项: [{ 负责人: '张三', 要做什么: '写部署脚本' }],
      }
      check(
        '★ 真实负责人不被拦（防过度拦截）',
        rule.check(real, ctx) === null,
        `实际返回：${String(rule.check(real, ctx))}`,
      )

      // ★ 没有说话人时无法校验 → 放行
      const noSpeakers = { upstream: { cleaned: { speakers: [] } } }
      check(
        '★ 没有说话人标记时放行（无法校验）',
        rule.check(fake, noSpeakers) === null,
      )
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
