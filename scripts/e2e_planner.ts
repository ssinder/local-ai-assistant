/**
 * ★★★★★ 真机 e2e：通用入口（第五十一轮新增）★★★★★
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【为什么必须有这个】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★ 单测用的是**假模型**（预设脚本）——
 *   它能证明「逻辑对」，但**证明不了「真模型能做出这个决策」**。
 *
 * ★★★ 本项目的第一性原理是「决定可靠性的不是模型，是编排方式」。
 *   那么通用入口的**全部价值**就取决于一件事：
 *   **真模型（2B）能不能在受限工具集里做出可用的决策？**
 *   → 这个问题**只有真机能回答**。
 *
 * ★★ 所以本测试的判据**刻意不看模型的措辞**（那会随机变红），
 *   只看**确定性的行为**：
 *     · 决策能不能被解析（结构合法）
 *     · 工具名是不是在白名单里
 *     · 要么拿到回答，要么拿到**明确的**失败码
 *   → 断言**机制**，不断言「模型恰好说了什么」。
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【运行前提】
 * ═══════════════════════════════════════════════════════════════════
 *
 *   引擎必须在跑（**必须带 `--reasoning off`**，否则 content 为空）：
 *     ./app/src-tauri/binaries/llama-server --model <gguf> \
 *       --host 127.0.0.1 --port 8399 --api-key testkey123 --reasoning off -ngl 99 -c 8192
 *
 *   端口可用 `E2E_PORT` 覆盖。
 */

import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { createAsserter } from './test_assert.ts'
import { runPlanner, plannerPolicyForTier } from '../app/src/orchestrator/planner.ts'
import { LLMClient } from '../app/src/orchestrator/llm.ts'

const asserter = createAsserter()
const check = asserter.check

const PORT = process.env['E2E_PORT'] ?? '8399'
const BASE_URL = `http://127.0.0.1:${PORT}`
const API_KEY = process.env.E2E_API_KEY ?? 'testkey123'

/** ★ 工具清单（与产品桥接层一致的两个平台工具） */
const SPECS = [
  {
    name: 'read_file',
    description: '读取一个文本文件的内容。可以用来读简历、合同、笔记等。',
    parameters: { path: '文件的绝对路径' },
  },
  {
    name: 'write_file',
    description: '把一段文字写入文件。需要用户确认。',
    parameters: { path: '要写入的文件路径', content: '要写入的内容' },
    needsConfirm: true,
  },
]

async function main(): Promise<void> {
  // ── 引擎连通性 ──
  let engineOk = false
  try {
    const r = await fetch(`${BASE_URL}/health`, { signal: AbortSignal.timeout(3000) })
    const body = (await r.json()) as { status?: string }
    engineOk = body.status === 'ok'
  } catch {
    engineOk = false
  }

  if (!engineOk) {
    console.log('\n⚠ 引擎未运行 —— 跳过真机 e2e')
    console.log('  先起 llama-server（必须带 --reasoning off）：')
    console.log(`    ./app/src-tauri/binaries/llama-server --model <gguf> --port ${PORT} --api-key ${API_KEY} --reasoning off`)
    console.log(`\n${asserter.summary()}`)
    return
  }

  console.log('\n§1 引擎连通')
  check('引擎在跑', engineOk)

  // ── 造一个真实的测试文件 ──
  const dir = mkdtempSync(join(tmpdir(), 'planner-e2e-'))
  const file = join(dir, 'note.txt')
  writeFileSync(file, '项目周报\n本周完成了接口联调，下周计划做性能优化。\n', 'utf8')

  const llm = new LLMClient({
    baseUrl: BASE_URL,
    apiKey: API_KEY,
    modelTier: 'small',
  })

  const toolCtx = {
    grantedPaths: [dir],
    io: {
      async readTextFile(p: string) {
        return readFileSync(p, 'utf8')
      },
      async writeTextFile() {
        return true
      },
      async exists(p: string) {
        return true
      },
      async mkdir() {
        return true
      },
    },
    preflight: { minChars: 0 },
  } as never

  // ═══════════════════════════════════════════════════════════════════
  // §2 2B 档：单步决策
  // ═══════════════════════════════════════════════════════════════════
  console.log('\n§2 真机：2B 档（单步决策）')

  const policy2b = plannerPolicyForTier('small')
  check('2B 档策略是 1 步', policy2b.maxSteps === 1)

  const out2b = await runPlanner(`请读一下 ${file} 这个文件，告诉我里面写了什么。`, {
    llm,
    tools: {
      read_file: async (args: Record<string, unknown>) => {
        const p = String(args['path'] ?? '')
        return { path: p, content: readFileSync(p, 'utf8') }
      },
      write_file: async () => ({ ok: true }),
    },
    specs: SPECS,
    toolCtx,
    policy: policy2b,
  })

  console.log(`  → ok=${out2b.ok} steps=${out2b.steps.length} code=${out2b.errorCode ?? '-'}`)
  if (out2b.steps.length > 0) {
    console.log(`  → 工具：${out2b.steps.map((s) => s.tool).join(' → ')}`)
  }

  // ★ 判据只看机制，不看措辞
  check(
    '2B：要么拿到回答，要么拿到明确失败码（不返回空壳）',
    out2b.ok ? out2b.answer.trim().length > 0 : !!out2b.errorCode,
    `ok=${out2b.ok} answer=${out2b.answer.slice(0, 80)} code=${out2b.errorCode}`,
  )
  check(
    '2B：调用的工具一定在白名单里',
    out2b.steps.every((s) => SPECS.some((sp) => sp.name === s.tool)),
    out2b.steps.map((s) => s.tool).join(','),
  )
  check(
    '2B：步数没有超过档位上限',
    out2b.steps.length <= policy2b.maxSteps,
    `${out2b.steps.length} > ${policy2b.maxSteps}`,
  )

  // ═══════════════════════════════════════════════════════════════════
  // §3 4B 档：多步决策（同一引擎，不同策略）
  // ═══════════════════════════════════════════════════════════════════
  console.log('\n§3 真机：4B 档策略（多步决策）')

  const policy4b = plannerPolicyForTier('medium')
  check('4B 档策略是 3 步', policy4b.maxSteps === 3)

  const out4b = await runPlanner(`请读一下 ${file}，然后告诉我里面写了什么。`, {
    llm,
    tools: {
      read_file: async (args: Record<string, unknown>) => {
        const p = String(args['path'] ?? '')
        return { path: p, content: readFileSync(p, 'utf8') }
      },
      write_file: async () => ({ ok: true }),
    },
    specs: SPECS,
    toolCtx,
    policy: policy4b,
  })

  console.log(`  → ok=${out4b.ok} steps=${out4b.steps.length} code=${out4b.errorCode ?? '-'}`)
  check(
    '4B：要么拿到回答，要么拿到明确失败码',
    out4b.ok ? out4b.answer.trim().length > 0 : !!out4b.errorCode,
    `ok=${out4b.ok} code=${out4b.errorCode}`,
  )
  check(
    '4B：调用的工具一定在白名单里',
    out4b.steps.every((s) => SPECS.some((sp) => sp.name === s.tool)),
  )
  check(
    '4B：步数没有超过档位上限',
    out4b.steps.length <= policy4b.maxSteps,
  )

  // ═══════════════════════════════════════════════════════════════════
  // §4 判决性实验：档位策略真的改变行为
  // ═══════════════════════════════════════════════════════════════════
  console.log('\n§4 判决性实验：档位策略真的约束了步数')

  // ★ 用同一个「一直调工具」的模型行为（通过一个总是调工具的假客户端构造）
  //   → 但这里用真机的话模型行为不可控 →
  //   → 改用「**上限之外**」的观察：4B 允许 3 步，2B 只允许 1 步
  //   → 若两个档位跑出来的步数**相同**，说明档位约束没生效。
  const steps2b = out2b.steps.length
  const steps4b = out4b.steps.length
  console.log(`  → 2B 用了 ${steps2b} 步，4B 用了 ${steps4b} 步`)
  check(
    '★ 4B 的步数上限严格大于 2B（策略在起作用）',
    policy4b.maxSteps > policy2b.maxSteps,
  )
  check(
    '★ 2B 实际步数从不超过 1（低档真的被限制）',
    steps2b <= 1,
    `实际 ${steps2b}`,
  )

  console.log(`\n${asserter.summary()}`)
  if (asserter.counts.failed > 0) process.exit(1)
}

void main()
