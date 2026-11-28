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
  buildFitHint,
  buildAlternativeHint,
  buildSpeedHint,
  buildMemoryHint,
  buildFitBadge,
  buildModelCardSubtitle,
  formatDownloadSize,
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
      measured: true,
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

// ── 第十四轮：三档适配 ────────────────────────────────────

section('三档适配提示')

{
  // ★ 宽裕 → 不打扰用户
  check('宽裕档不提示', buildFitHint('comfortable') === '')

  // ★ 紧张 → 必须明确告诉用户「会慢」
  const tight = buildFitHint('tight')
  check('紧张档给出提示', tight.length > 0)
  check('紧张提示说明会变慢', /慢/.test(tight), tight)
  check('紧张提示给出可操作建议', /关掉|关闭/.test(tight), tight)
  // ★★ 「能跑但很慢」比「跑不动」更危险 —— 必须有警示语气
  check('紧张提示带警示标记', tight.includes('⚠️'), tight)

  // ★ 阻塞 → 由 blockedReason 负责，不重复
  check('阻塞档不重复提示', buildFitHint('blocked') === '')

  // ★ 未知 → 兜底为空
  check('未知适配度不提示', buildFitHint(undefined) === '')
}

section('更流畅的替代品')

{
  // ★ 没有替代品 → 不提示
  check('无替代品时不提示', buildAlternativeHint(undefined) === '')

  const alt = {
    fileName: 'qwen3.5-2b-q4km.gguf',
    sizeLabel: '2B',
    measuredAccuracy: 80,
    measured: true,
    accuracyDelta: -12,
  }
  const hint = buildAlternativeHint(alt)
  check('替代品给出提示', hint.length > 0)
  check('替代品提示写出文件名', hint.includes('qwen3.5-2b-q4km.gguf'), hint)
  check('替代品提示说明更流畅', /流畅/.test(hint), hint)
  check('替代品提示给出准确率差', /12/.test(hint), hint)
  // ★★★ 关键：不自动改选 —— 必须告诉用户「可以自己切换」
  check('替代品提示保留用户选择权', /切换|自己在/.test(hint), hint)

  // ★ 未实测的替代品 → 不编造准确率
  const unmeasured = buildAlternativeHint({
    ...alt,
    measured: false,
    measuredAccuracy: 60,
  })
  check('未实测替代品不显示百分比', !/\d+%/.test(unmeasured), unmeasured)
  check('未实测替代品说明没数据', /没有.*实测/.test(unmeasured), unmeasured)
}

section('速度预期')

{
  // ★ 没有速度信息 → 不提示
  check('无速度预期时不提示', buildSpeedHint(undefined) === '')

  const s = { label: '流畅', detail: '秒出结果，等待时间很短', slowTps: 34, fastTps: 80 }
  const hint = buildSpeedHint(s)
  check('速度提示给出档位名', hint.includes('流畅'), hint)
  check('速度提示给出体感说明', hint.includes('秒出'), hint)
  // ★★★ 关键：不出现精确 tok/s 数字 —— 我们没在用户机器上测过
  check('速度提示不含 tok/s 数字', !/tok\/s|\d+\.\d+/.test(hint), hint)
}

section('模型卡：下载体积 vs 运行内存')

{
  // ★★★ 核心断言：下载体积与运行内存**必须分开显示**
  //
  //   这是竞品调研带回来的核心修正（GPT4All 模型表）：
  //     `Filesize 4.66 GB` | `RAM Required 8 GB`
  //
  //   用户看到「2.74 GB」会自然推断「跑起来就吃 2.74GB 内存」，
  //   于是下载 8GB 模型到 8GB 电脑上 → 直接卡死。
  // ★ 第四十九轮：措辞改成「要留 3.5 GB 内存给它」（去掉「运行约需」这个术语）
  //   ★ 数字必须保留 —— 这是第十四轮的安全提示（下载前必须知道要留多少内存）
  check('内存需求有值时给出文案', buildMemoryHint(3.5) === '要留 3.5 GB 内存给它', buildMemoryHint(3.5))
  check('内存需求为 undefined 时不显示', buildMemoryHint(undefined) === '')
  check('内存需求为 NaN 时不显示', buildMemoryHint(Number.NaN) === '')
  check('内存需求为 Infinity 时不显示', buildMemoryHint(Number.POSITIVE_INFINITY) === '')

  // ★ 下载体积格式化
  check('GB 体积格式化', formatDownloadSize(2_740_937_888) === '2.74 GB', formatDownloadSize(2_740_937_888))
  check('MB 体积格式化', formatDownloadSize(532_517_120) === '533 MB', formatDownloadSize(532_517_120))
  check('B 体积格式化', formatDownloadSize(512) === '512 B')

  // ★★★ 副标题必须同时包含下载体积与运行内存
  const sub = buildModelCardSubtitle({
    sizeBytes: 2_740_937_888,
    requiredMemoryGb: 4.0,
    fitLevel: 'comfortable',
  })
  check('副标题含下载体积', sub.includes('2.74 GB'), sub)
  check('副标题含运行内存', sub.includes('4.0 GB'), sub)
  check('副标题含适配状态', sub.includes('流畅'), sub)
  // ★★★ 关键：两个数字都必须在，且**不能被合成一个**
  check(
    '★ 下载体积与运行内存是两个独立数字',
    sub.includes('2.74 GB') && sub.includes('4.0 GB') && sub !== '2.74 GB',
    sub,
  )

  // ★ 没有内存信息时，只显示下载体积（不编造）
  const subNoMem = buildModelCardSubtitle({ sizeBytes: 532_517_120 })
  check('无内存信息时不编造', !/GB 内存/.test(subNoMem), subNoMem)
  check('无内存信息仍显示体积', subNoMem.includes('533 MB'), subNoMem)

  // ★ 三档徽标
  check('流畅档徽标', buildFitBadge('comfortable') === '流畅')
  check('会慢档徽标', buildFitBadge('tight') === '会慢')
  check('跑不动档徽标', buildFitBadge('blocked') === '跑不动')
  check('未知适配度无徽标', buildFitBadge(undefined) === '')

  // ★ Blocked 的模型必须显式标出来 —— 不能让用户以为能跑
  const blockedSub = buildModelCardSubtitle({
    sizeBytes: 2_740_937_888,
    requiredMemoryGb: 4.0,
    fitLevel: 'blocked',
  })
  check('★ 跑不动的模型在卡上可见', blockedSub.includes('跑不动'), blockedSub)
}

// ── 汇总 ──────────────────────────────────────────────────

console.log(`\n${'─'.repeat(50)}`)
console.log(`通过 ${passed} · 失败 ${failed}`)
if (failed > 0) {
  console.log('\n✗ 有测试失败')
  process.exit(1)
}
console.log('✓ 全部通过')
