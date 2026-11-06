/**
 * 自动配置编排的测试
 *
 * ★★★ 验证的是**闭环的行为**，不是单个函数的细节：
 *   检测 → 选型 → 启动 → 运行时验证 → 不通过就换 → 兜底
 *
 * 用法：node --experimental-strip-types scripts/test_auto_setup.ts
 */
import {
  runAutoSetup,
  toModelTier,
  TIER_TO_MODEL_TIER,
  buildLimitingHint,
  buildUnmeasuredNote,
  formatAccuracy,
} from '../app/src/orchestrator/auto-setup.ts'
import { LLMClient } from '../app/src/orchestrator/llm.ts'
import type { AutoConfigureResult } from '../app/src/orchestrator/types.ts'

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
  console.log(`\n── ${title} ──`)
}

const GOOD_OUTPUT = JSON.stringify({
  姓名: '林小芸',
  所在城市: '成都市',
  学校: '四川大学',
  专业: '护理学',
  学历: '本科',
  毕业时间: '2017',
  公司: [],
  项目名称: [],
})

const COLLAPSED_OUTPUT = JSON.stringify({
  姓名: '林小芸',
  所在城市: '成都市',
  学校: '',
  专业: '',
  学历: '',
  毕业时间: '',
  公司: [],
  项目名称: [],
})

function fakeClient(out: string): LLMClient {
  return {
    chat: async (opts: { user: string }) => ({
      ok: true,
      content: out,
      reasoningLength: 0,
      latencyMs: 1,
    }),
  } as unknown as LLMClient
}

/** 造一个 autoconfigure 结果 */
function autoOf(over: Partial<AutoConfigureResult> = {}): AutoConfigureResult {
  const base: AutoConfigureResult = {
    device: {
      totalMemoryGb: 16,
      availableMemoryGb: 12,
      cpuCores: 8,
      freeDiskGb: 100,
      backend: 'metal',
      tier: 'standard',
      tierName: '标准',
      tierDesc: '内存 8-16GB',
      measuredAccuracyPercent: 80,
    },
    selection: {
      fileName: 'qwen3.5-2b-q4km.gguf',
      sizeBytes: 1_280_835_840,
      tier: 'standard',
      reason: '你的电脑是标准档',
      measuredAccuracy: 80,
      degradedNote: '',
      rejected: [],
      canRun: true,
      blockedReason: '',
    },
    modelPath: '/models/qwen3.5-2b-q4km.gguf',
    knownModel: true,
  }
  return { ...base, ...over }
}

// ── 1. 档位映射（跨语言接线契约）────────────────────────────

section('1. 档位映射（Rust ↔ TS 接线契约）')

{
  check('minimal → tiny', toModelTier('minimal') === 'tiny')
  check('standard → small', toModelTier('standard') === 'small')
  check('performance → medium', toModelTier('performance') === 'medium')
  check('未知档位有兜底', toModelTier(undefined) === 'medium')
  check('三档都有映射', Object.keys(TIER_TO_MODEL_TIER).length === 3)
}

// ── 2. 完整闭环 ────────────────────────────────────────────

section('2. 完整闭环')

{
  // 自动选中的模型通过验证 → 直接采用
  const started: string[] = []
  const r = await runAutoSetup({
    auto: autoOf(),
    candidates: [{ name: 'qwen3.5-2b-q4km.gguf', path: '/models/qwen3.5-2b-q4km.gguf' }],
    startClient: async (p) => {
      started.push(p)
      return fakeClient(GOOD_OUTPUT)
    },
  })

  check('通过了运行时验证', r.verified, r.verifyDiagnosis)
  check('采用了自动选中的模型', r.modelPath === '/models/qwen3.5-2b-q4km.gguf')
  check('只启动了一个模型', started.length === 1)
  check('没有错误摘要', r.summary === '')
}

{
  // ★★★ 自动选中的塌陷 → 自动换下一个候选
  const started: string[] = []
  const stopped: string[] = []
  const outs: Record<string, string> = {
    '/models/bad.gguf': COLLAPSED_OUTPUT,
    '/models/good.gguf': GOOD_OUTPUT,
  }
  const r = await runAutoSetup({
    auto: autoOf({
      selection: {
        ...autoOf().selection,
        fileName: 'bad.gguf',
      },
      modelPath: '/models/bad.gguf',
    }),
    candidates: [
      { name: 'bad.gguf', path: '/models/bad.gguf' },
      { name: 'good.gguf', path: '/models/good.gguf' },
    ],
    startClient: async (p) => {
      started.push(p)
      return fakeClient(outs[p])
    },
    stopClient: async (p) => {
      stopped.push(p)
    },
  })

  check('自动换到了好模型', r.modelPath === '/models/good.gguf', `实际 ${r.modelPath}`)
  check('验证通过', r.verified)
  check('两个模型都试过了', r.attempts.length === 2, `实际 ${r.attempts.length}`)
  check('塌陷的模型被停掉了', stopped.includes('/models/bad.gguf'))
}

{
  // ★★★ 全部候选都塌陷 → 兜底回自动选中的模型 + 明确提示
  const r = await runAutoSetup({
    auto: autoOf(),
    candidates: [{ name: 'qwen3.5-2b-q4km.gguf', path: '/models/qwen3.5-2b-q4km.gguf' }],
    startClient: async () => fakeClient(COLLAPSED_OUTPUT),
  })

  check('仍然给出模型路径（不拦死用户）', r.modelPath === '/models/qwen3.5-2b-q4km.gguf')
  check('标记为「未通过验证」', !r.verified)
  check('摘要说明了原因', r.summary.includes('漏') || r.summary.includes('检测'), r.summary)
  check('摘要给了下一步', r.summary.includes('→'), r.summary)
}

// ── 3. 边界情形 ────────────────────────────────────────────

section('3. 边界情形')

{
  // 静态选型就说跑不动 → 根本不启动
  let started = false
  const r = await runAutoSetup({
    auto: autoOf({
      selection: {
        ...autoOf().selection,
        canRun: false,
        blockedReason: '内存不足：需要约 2GB 可用内存，当前只有 1GB。\n→ 请关闭其他占内存的程序后重试。',
      },
      modelPath: '',
    }),
    candidates: [],
    startClient: async () => {
      started = true
      return fakeClient(GOOD_OUTPUT)
    },
  })

  check('没有启动任何模型', !started)
  check('模型路径为空', r.modelPath === '')
  check('把阻塞原因原样透出', r.verifyMessage.includes('内存不足'), r.verifyMessage)
  check('摘要可操作', r.summary.includes('→'))
}

{
  // 跳过验证的快速路径
  const r = await runAutoSetup({
    auto: autoOf(),
    candidates: [],
    startClient: async () => fakeClient(GOOD_OUTPUT),
    shouldVerify: false,
  })

  check('快速路径直接采用', r.modelPath === '/models/qwen3.5-2b-q4km.gguf')
  check('标记为未验证', !r.verified)
  check('诊断说明跳过', r.verifyDiagnosis.includes('跳过'))
}

{
  // ★★★ 启动失败 → 不应被判成「模型塌陷」
  const r = await runAutoSetup({
    auto: autoOf(),
    candidates: [{ name: 'qwen3.5-2b-q4km.gguf', path: '/models/qwen3.5-2b-q4km.gguf' }],
    startClient: async () => {
      throw new Error('模型文件损坏')
    },
  })

  check('仍然兜底给出模型路径', r.modelPath === '/models/qwen3.5-2b-q4km.gguf')
  check(
    '摘要说的是「无法完成检测」而不是「漏内容」',
    r.summary.includes('无法完成检测') && !r.summary.includes('漏掉内容'),
    r.summary,
  )
}

{
  // 所有候选启动都失败 → 摘要要区分「引擎/文件问题」与「模型能力问题」
  const r = await runAutoSetup({
    auto: autoOf(),
    candidates: [{ name: 'a.gguf', path: '/models/a.gguf' }],
    startClient: async () => {
      throw new Error('启动失败')
    },
  })
  check('摘要提到引擎/文件', /引擎|文件|无法完成检测/.test(r.summary), r.summary)
}

// ── 4. 用户提示文案（第十一轮新增）──────────────────────
//
// ★★★ 这组测试守护的是「信息不丢失」与「不编造数据」：
//   上限受限的提示必须出现（用户要靠它知道清磁盘能更强），
//   未实测的模型不得显示成「实测 X%」（那是编造我们没做过的测量）。

section('上限受限提示')

{
  const device = { availableMemoryGb: 6, freeDiskGb: 1 }

  // 磁盘受限
  const diskHint = buildLimitingHint('diskSpace', device)
  check('磁盘受限时给出提示', diskHint.length > 0)
  check('磁盘提示说明了剩余空间', diskHint.includes('1 GB'), diskHint)
  check('磁盘提示给出可操作建议', /清理|清出/.test(diskHint), diskHint)
  check('磁盘提示提到能换更准的模型', /更准|大模型|92/.test(diskHint), diskHint)

  // 内存受限
  const memHint = buildLimitingHint('memory', device)
  check('内存受限时给出提示', memHint.length > 0)
  check('内存提示说明了可用内存', memHint.includes('6 GB'), memHint)
  check('内存提示给出可操作建议', /关掉|关闭/.test(memHint), memHint)

  // 两者都受限
  const bothHint = buildLimitingHint('memoryAndDisk', device)
  check('两者都受限时给出提示', bothHint.length > 0)
  check('两者都受限的提示提到内存', /内存/.test(bothHint), bothHint)
  check('两者都受限的提示提到磁盘', /磁盘/.test(bothHint), bothHint)

  // 没有受限因素 → 不给建议（避免无意义的打扰）
  check('无受限因素时不提示', buildLimitingHint(undefined, device) === '')
}

section('未实测模型不得显示成实测')

{
  check('实测模型不显示额外提示', buildUnmeasuredNote(true) === '')

  const note = buildUnmeasuredNote(false)
  check('未实测模型给出提示', note.length > 0)
  check('未实测提示说明会自动检测', /自动检测/.test(note), note)
  check('未实测提示不含百分比', !note.includes('%'), note)
}

section('准确率展示')

{
  check('实测显示百分比', formatAccuracy(92, true) === '92%')
  check('实测显示实测值', formatAccuracy(76, true) === '76%')
  // ★★★ 关键：未实测时**不能**显示占位数字
  check('未实测不显示数字', formatAccuracy(60, false) === '未实测')
  check('未实测不显示百分号', !formatAccuracy(60, false).includes('%'))
}

// ── 汇总 ──────────────────────────────────────────────────

console.log(`\n${'─'.repeat(50)}`)
console.log(`通过 ${passed} · 失败 ${failed}`)
if (failed > 0) {
  console.log('\n✗ 有测试失败')
  process.exit(1)
}
console.log('✓ 全部通过')
