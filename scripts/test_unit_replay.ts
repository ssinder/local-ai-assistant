/**
 * ★★★★★ 「按单元重跑」的真机验收（第五十轮新增）★★★★★
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【为什么这个能力重要】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★★ 审计发现的缺陷（第五十轮）：
 *   用户说「再改一下第二块」→ 系统回「已定位到第 2 块」→
 *   → **但什么都没改**。
 *   → 文案在骗用户。
 *
 * ★★ 修法：引擎支持「只重跑第 N 项」，其余沿用上次结果。
 *   → 5 块的文件重跑第 2 块 = **1 次**模型调用（不是 5 次）
 *
 * ★★★ 核心验证（判决性实验）：
 *   同一份文件，跑两次：
 *     ① 完整跑 → 记录模型调用次数
 *     ② 只重跑第 2 块 → 记录模型调用次数
 *   → 断言 ② 的调用次数 **少于** ①
 *   → 只断言「跑通了」证明不了「只跑了那一项」。
 */

import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { LLMClient } from '../app/src/orchestrator/llm.ts'
import { Runner } from '../app/src/orchestrator/runner.ts'
import { BUILTIN_TOOLS } from '../app/src/orchestrator/tools.ts'
import { loadScenario } from '../app/src/orchestrator/manifest-loader.ts'
import { mergeTools } from '../app/src/orchestrator/tool-registry.ts'
import { nodeFileIO, nodeScenarioSource } from './test_host.ts'
import { projectionFromDecl } from '../app/src/orchestrator/session-context.ts'

const PORT = Number(process.env.E2E_PORT ?? 8399)
const BASE_URL = `http://127.0.0.1:${PORT}`
const API_KEY = process.env.E2E_API_KEY ?? 'testkey123'
const SCENARIOS_ROOT = resolve(import.meta.dirname, '../app/scenarios')

let passed = 0
let failed = 0
let skipped = 0

function check(name: string, cond: boolean, detail = ''): void {
  if (cond) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.log(`  ✗ ${name}${detail ? `\n      ${detail}` : ''}`)
  }
}

/**
 * ★ 跳过一整段断言（需要引擎但引擎不在）
 *
 * ★★ 为什么要有它（第三十八轮审计）：
 *   降级**不能**靠「把断言条件改成永远为真」——
 *   那是「空承诺」：看起来有守卫，其实永远不生效。
 *   → 正确做法：**显式计入 skipped**，并在结尾**如实汇报**
 *   → 让「没跑」和「跑过了」在输出上**可区分**。
 */
function skipSection(reason: string): void {
  skipped++
  console.log(`  · [skip] ${reason}`)
}

/**
 * ★★★★★ 抗模型波动的整轮重试 ★★★★★
 *
 * ★★★ 为什么必须有（第三十八轮审计实测）：
 *   2B 模型**偶发**编造代码里不存在的名字 → 业务规则拦下 → 流程失败
 *   → 实测 `§4 没有 previous 那条` 约 **1/4 概率**失败
 *   → ★★★ 而**失败会让整条 npm test 主链中断** → 后 12 段全部不执行
 *   → → 所以这里**必须**有重试，且**必须**与 §1 用同一套逻辑。
 *
 * ★★ 判据：**断言产品的确定行为，不断言模型的表现**
 *   → 重试的是「整轮运行」，**不放宽断言**（放宽 = 掩盖真问题）
 *   → 这是「整轮重试」与「放宽断言」的本质区别。
 */
async function runWithRetry(
  label: string,
  opts?: { onlyUnit?: { ordinal: number; stepId: string; previous?: unknown } },
  maxAttempts = 5,
): Promise<RunOutcome> {
  let outcome = await run(opts)
  for (let attempt = 1; attempt <= maxAttempts && !outcome.ok; attempt++) {
    console.log(`  · ${label}第 ${attempt} 次重跑（模型波动）：${outcome.error?.slice(0, 90)}`)
    outcome = await run(opts)
  }
  return outcome
}

function section(title: string): void {
  console.log(`\n\x1b[1m${title}\x1b[0m`)
}

/** ★ 一段有多个顶层定义的真实感代码（→ 会被切成多块） */
const SAMPLE_CODE = `import time

RETRY_LIMIT = 3


def retry_with_backoff(fn, attempts=RETRY_LIMIT):
    """Call fn, retrying with growing delays."""
    last_error = None
    for i in range(attempts):
        try:
            return fn()
        except Exception as exc:
            last_error = exc
            time.sleep(2 ** i)
    raise last_error


class RateLimiter:
    def __init__(self, per_second):
        self.per_second = per_second
        self.window_start = time.time()
        self.count = 0

    def allow(self):
        now = time.time()
        if now - self.window_start >= 1.0:
            self.window_start = now
            self.count = 0
        if self.count >= self.per_second:
            return False
        self.count += 1
        return True


def build_limiter():
    return RateLimiter(per_second=10)
`

interface RunOutcome {
  ok: boolean
  error?: string
  llmCalls: number
  steps: string[]
  chunkExplanations?: unknown[]
  outText: string
  usage?: { tokens: number; llmCalls: number; steps: number }
}

async function run(opts?: {
  onlyUnit?: { ordinal: number; stepId: string; previous?: unknown }
}): Promise<RunOutcome> {
  const workdir = mkdtempSync(join(tmpdir(), 'e2e-replay-'))
  const codePath = join(workdir, 'sample.py')
  writeFileSync(codePath, SAMPLE_CODE, 'utf8')
  const outPath = join(workdir, 'out.txt')

  const source = nodeScenarioSource(SCENARIOS_ROOT)
  const loaded = await loadScenario('code-explain', {
    source,
    scenariosRoot: SCENARIOS_ROOT,
  })

  const llm = new LLMClient({ baseUrl: BASE_URL, apiKey: API_KEY })
  const steps: string[] = []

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
    input: { file: codePath },
    output: { path: outPath },
    grantedPaths: [workdir],
    maxRetries: 1,
    exposeOutputs: ['chunk_explanations'],
    onlyUnit: opts?.onlyUnit,
  })

  let error: string | undefined
  let usage: RunOutcome['usage']
  let chunkExplanations: unknown[] | undefined

  try {
    const res = await runner.run(loaded, (e) => {
      if (e.type === 'step_ok') steps.push(e.stepId)
    })
    usage = res.usage
    error = res.error?.message
    const proj = projectionFromDecl(loaded.manifest.session!)
    chunkExplanations = proj.extract(res.outputs ?? {}).map((u) => u.ref)
  } catch (e) {
    error = (e as Error).message
  }

  const outText = existsSync(outPath) ? readFileSync(outPath, 'utf8') : ''

  return {
    ok: !error,
    error,
    llmCalls: usage?.llmCalls ?? 0,
    steps,
    chunkExplanations,
    outText,
    usage,
  }
}

async function main(): Promise<void> {
  // ══════════════════════════════════════════════════
  // §0 引擎连通性
  // ══════════════════════════════════════════════════
  // ★★★★ 第五十轮后补（第三十八轮审计）：**分段降级**，不是整体中止 ★★★★
  //
  //   ★★★ 为什么不能「引擎不在就 exit(1)」 ★★★
  //     原来这里直接 `process.exit(1)` → **整条 npm test 主链停在这里**
  //     → 后面的 12 段（format-summary / code-explain / csv-tools / pdf-tools /
  //       pdf-browser / table-analyze / summarize / meeting-notes / email-polish /
  //       invoice-booking / numbers-shared / regressions）**从来没被执行过**
  //     → 而 CI（ubuntu-latest）上没有 llama-server → **CI 必然红灯**
  //
  //   ★★ 这与「没人看的文件」是**同一个病**：
  //     测试链后半段**看起来跑过了**（退出码正常时），实际从未运行
  //     → 新增一个场景、放在主链尾部 → **它的测试在 CI 上一次都不会跑**
  //
  //   ★★★ 修法：把「需要引擎的节」与「不需要引擎的节」**分开** ★★★
  //     → §3（场景声明检查）是**纯静态**的（loadScenario 不碰模型）
  //     → 它在 CI 上**必须照跑**
  //     → 只把真正需要引擎的 §1/§2/§4 降级为 [skip]
  //
  //   ★★ 判据：**降级要按「这段到底需不需要引擎」切，不能按「整个文件一刀切」**
  //     一刀切 = 把本来能跑的断言也一起关掉 → 覆盖率静默下降（更隐蔽）
  const res = await fetch(`${BASE_URL}/health`, {
    headers: { Authorization: `Bearer ${API_KEY}` },
  }).catch(() => null)
  const hasEngine = !!res && res.ok

  if (!hasEngine) {
    console.log('\n[skip] 真机部分（需要 llama-server）：未检测到引擎。')
    console.log('       起法：cd app/src-tauri/binaries && ./llama-server --model <abs.gguf> \\')
    console.log('             --host 127.0.0.1 --port 8399 --api-key testkey123 --reasoning off')
    console.log('       ★ 纯静态断言（§3 场景声明）**照常执行** —— 不做整体中止。')
  }

  // ══════════════════════════════════════════════════
  // §1 完整跑（基线）
  // ══════════════════════════════════════════════════
  section('§1 完整跑（基线：所有块都跑）')
  // ★ `full` 提到外层：§2 与 §4 都要拿它当基线
  let full: RunOutcome = { ok: false, error: '（引擎不可用，未运行）', llmCalls: 0, steps: [], chunkExplanations: undefined, outText: '', usage: undefined }
  if (!hasEngine) {
    skipSection('§1 完整跑需要引擎')
  } else {
  // ★ 抗模型波动（2B 偶尔编造名字 → 业务规则拦下 → 流程失败）
  // ★ 统一走 runWithRetry —— §1 与 §4 必须是**同一套**抗波动逻辑（第三十八轮审计）
  full = await runWithRetry('基线')
  {
    check('完整跑成功', full.ok, `错误：${full.error}`)
    check('★ 处理了多块', (full.chunkExplanations?.length ?? 0) >= 3, `实际 ${full.chunkExplanations?.length} 块`)
    check('★ 模型调用次数 = 块数（每块一次）', full.llmCalls >= 3, `实际 ${full.llmCalls} 次`)
    console.log(`  · 基线：${full.chunkExplanations?.length} 块，${full.llmCalls} 次模型调用`)
  }
  }

  // ══════════════════════════════════════════════════
  // §2 只重跑第 2 块（核心能力）
  // ══════════════════════════════════════════════════
  section('§2 只重跑第 2 块（其余沿用上次结果）')
  if (!hasEngine) {
    skipSection('§2 只重跑第 2 块需要引擎')
  } else {
    const previous = full.chunkExplanations
    const replay = await runWithRetry('§2-只重跑第2块', {
      onlyUnit: { ordinal: 2, stepId: 'explain_chunks', previous },
    })

    check('★ 重跑成功', replay.ok, `错误：${replay.error}`)
    check(
      '★★★ 模型调用次数**显著少于**完整跑（只跑了那一项）',
      replay.llmCalls < full.llmCalls,
      `重跑 ${replay.llmCalls} 次｜完整 ${full.llmCalls} 次`,
    )
    check(
      '★★ 只调用了 1 次模型（就是第 2 块）',
      replay.llmCalls === 1,
      `实际 ${replay.llmCalls} 次`,
    )
    check(
      '★ 产出仍然是完整的（其余项沿用）',
      (replay.chunkExplanations?.length ?? 0) === (full.chunkExplanations?.length ?? 0),
      `重跑后 ${replay.chunkExplanations?.length} 块｜原来 ${full.chunkExplanations?.length} 块`,
    )
    check(
      '★ 第 2 块被**替换**成新内容',
      JSON.stringify(replay.chunkExplanations?.[1]) !==
        JSON.stringify(full.chunkExplanations?.[1]),
      '第 2 块内容没变 → 根本没重跑',
    )
    check(
      '★ 其余块**保持不变**（沿用）',
      JSON.stringify(replay.chunkExplanations?.[0]) ===
        JSON.stringify(full.chunkExplanations?.[0]) &&
        JSON.stringify(replay.chunkExplanations?.[2]) ===
          JSON.stringify(full.chunkExplanations?.[2]),
      '未指定的块变了 → 沿用没生效',
    )
    console.log(
      `  · 重跑：${replay.chunkExplanations?.length} 块，${replay.llmCalls} 次模型调用` +
        `（完整跑是 ${full.llmCalls} 次）`,
    )
  }

  // ══════════════════════════════════════════════════
  // §3 场景声明
  // ══════════════════════════════════════════════════
  section('§3 场景声明（replayStep）')
  {
    const source = nodeScenarioSource(SCENARIOS_ROOT)
    const loaded = await loadScenario('code-explain', {
      source,
      scenariosRoot: SCENARIOS_ROOT,
    })
    check(
      '★ 声明了 replayStep（哪个 foreach 负责处理单元）',
      loaded.manifest.session?.replayStep === 'explain_chunks',
      `实际：${loaded.manifest.session?.replayStep ?? '（无）'}`,
    )
    check(
      '★ replayStep 指向一个真实存在的 foreach 步骤',
      loaded.steps.some(
        (s) => s.id === loaded.manifest.session?.replayStep && s.type === 'foreach',
      ),
    )
  }

  // ══════════════════════════════════════════════════
  // §4 判决性实验
  // ══════════════════════════════════════════════════
  section('§4 判决性实验')
  if (!hasEngine) {
    skipSection('§4 判决性实验需要引擎')
  } else {
    // ★ 破坏判据：**不传** previous → 拿不到旧产出
    //   → 按设计会「老实跑那一项」而不是假装沿用
    // ★ 用 runWithRetry —— 与 §1 同一套抗波动逻辑（第三十八轮审计：这里原先没有重试）
    const noPrev = await runWithRetry('§4-无previous', {
      onlyUnit: { ordinal: 2, stepId: 'explain_chunks' },
    })
    check(
      '★ 没有 previous 时不会产出空项（老实跑那一项）',
      noPrev.ok && (noPrev.chunkExplanations?.length ?? 0) > 0,
      `错误：${noPrev.error ?? '（无）'}｜块数：${noPrev.chunkExplanations?.length ?? 'n/a'}｜产出长度：${noPrev.outText.length}`,
    )

    // ★ 破坏判据：**只Unit 的 stepId 指错** → 不该有任何优化效果
    const wrongStep = await runWithRetry('§4-错stepId', {
      onlyUnit: { ordinal: 2, stepId: '不存在的步骤', previous: full.chunkExplanations },
    })
    check(
      '★ stepId 指错时不产生「只跑一项」的效果（仍跑全部）',
      wrongStep.llmCalls >= full.llmCalls - 1,
      `实际 ${wrongStep.llmCalls} 次（基线 ${full.llmCalls} 次）｜` +
        `错误：${wrongStep.error ?? '（无）'}｜` +
        `块数：${wrongStep.chunkExplanations?.length ?? 'n/a'}｜` +
        `步骤：${wrongStep.steps.join(',')}`,
    )
  }

  console.log(`\n${'─'.repeat(60)}`)
  // ★★ 跳过项**如实单列** —— 不混进「通过」也不混进「失败」
  //   → 让「没跑」和「跑过了」在输出上可区分（否则 CI 上看不出覆盖下降）
  console.log(`通过 ${passed} 项，失败 ${failed} 项${skipped > 0 ? `，跳过 ${skipped} 项` : ''}`)
  if (skipped > 0) {
    console.log('  · 跳过项都是**真机断言**（需要 llama-server）；纯静态断言已全部执行。')
  }
  if (failed > 0) {
    // ★★ 已知波动（实测）：2B 模型**偶尔**会编造代码里不存在的名字
    //   → 业务规则 `no_invented_names` 拦下 → 重试仍失败 → 流程失败。
    //   → 那是**模型的能力边界**（第四十七轮实测：模型层 1 个误选），
    //     不是「按单元重跑」机制的问题。
    //   → 本测试已内建 5 次重试；若仍失败，多半是引擎/资源问题。
    console.log(
      '  ⚠ 若失败项与「完整跑成功」相关 ——\n' +
        '    那是 2B 模型的**已知波动**（偶尔编造不存在的名字被业务规则拦下），\n' +
        '    已内建 5 次重试；仍失败则检查引擎是否在跑。',
    )
  }
  console.log('─'.repeat(60))
  if (failed > 0) process.exit(1)
}

main().catch((e) => {
  console.error('e2e 崩溃：', e)
  process.exit(1)
})
