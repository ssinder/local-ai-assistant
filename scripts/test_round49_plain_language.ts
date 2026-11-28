/**
 * ★★★★★ 第四十九轮：界面「一眼看懂」的守卫 ★★★★★
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【这个文件守什么】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★ 产品自己的设计原则写着：
 *   「不用『模型』『后端』『档位』这类术语：
 *     说『快 / 更好』，说『电脑配置』，说『引擎』」
 *
 * ★★ 但第四十九轮实机截图发现：**界面根本没做到**：
 *   - 硬件卡片 6 行全是术语（内存/当前可用/「推荐档位」「计算方式」/…）
 *   - 模型卡显示 `qwen3.5-4b-q4km.gguf` + 「运行约需 4.5 GB 内存」
 *   - 用量统计显示「平均 2.5 万 「token」「撞预算」 2 次」
 *
 * ★★★ 而这类退化**没有任何测试会发现** ——
 *   因为「文案变得难懂」不会让任何断言变红。
 * → 所以必须写成**可执行断言**。
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【判据】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★ 一条信息该不该出现在界面上，问三个问题：
 *   ① 用户能据此做决定吗？  ② 用户能理解吗？  ③ 它服务于用户当前要做的事吗？
 *   ★ 全部否定 → **删掉**（不是折叠 —— 折叠仍是认知负担）。
 */

import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

import {
  buildVerdict,
  plainFormatLabel,
  plainTokenUsage,
  plainBudgetHit,
} from '../app/src/ui/plain-language.ts'
import {
  buildModelCardSubtitle,
  buildAutoModelSubtitle,
  plainModelName,
} from '../app/src/orchestrator/auto-setup.ts'

const ROOT = resolve(import.meta.dirname, '..')

let pass = 0
let fail = 0

function check(name: string, cond: boolean, detail = ''): void {
  if (cond) {
    pass++
    console.log(`  ✓ ${name}`)
  } else {
    fail++
    console.log(`  ✗ ${name}${detail ? `\n      ${detail}` : ''}`)
  }
}

function section(title: string): void {
  console.log(`\n=== ${title} ===`)
}

// ══════════════════════════════════════════════════════════════
// 1. ★ 电脑配置 → 一句话结论
// ══════════════════════════════════════════════════════════════

section('1. ★ 电脑配置 → 一句话结论')

{
  const v = buildVerdict(16, 9.2, '苹果芯片显卡加速')
  check('★★★ 结论是一句话', v.text.length < 30, v.text)
  check('★★★ 结论不含术语', !/内存|档位|后端|GPU|CPU|GB/.test(v.text), v.text)
  check('★★★ 详情在折叠区里', !!v.detail, 'details 里才该有技术信息')

  const tight = buildVerdict(8, 5, '纯 CPU')
  check('★★★ 内存紧张时说清楚是「慢」', tight.level === 'warn' && /慢/.test(tight.text), tight.text)

  const low = buildVerdict(4, 2, '纯 CPU')
  check('★★★ 内存很少时也是 warn', low.level === 'warn', low.text)

  const ok = buildVerdict(32, 20, '苹果芯片显卡加速')
  check('★★★ 内存充足时是 ok', ok.level === 'ok', ok.text)
}

// ══════════════════════════════════════════════════════════════
// 2. ★ 格式名 → 用户熟悉的东西
// ══════════════════════════════════════════════════════════════

section('2. ★ 格式名 → 用户熟悉的东西')

{
  check('★★★ docx → Word 文件', plainFormatLabel('.docx') === 'Word 文件')
  check('★★★ txt → 文本文件', plainFormatLabel('.txt') === '文本文件')
  check('★★★ pdf → PDF 文件', plainFormatLabel('.pdf') === 'PDF 文件')
  check('★★★ 未知扩展名 → 文件', plainFormatLabel('.xyz') === '文件')
  check('★★★ 不含技术名',
    !/纯文本|Markdown|JSON|CSV|Excel/.test(plainFormatLabel('.md')))
}

// ══════════════════════════════════════════════════════════════
// 3. ★ token / 撞预算 → 人话
// ══════════════════════════════════════════════════════════════

section('3. ★ token / 撞预算 → 人话')

{
  check('★★★ 万级 → 万字', plainTokenUsage(25_000) === '2.5 万字', plainTokenUsage(25_000))
  check('★★★ 千级 → 千字', plainTokenUsage(5000) === '5.0 千字', plainTokenUsage(5000))
  check('★★★ 小数字 → 字', plainTokenUsage(800) === '800 字', plainTokenUsage(800))
  check('★★★ 不含 token 字样', !/token/i.test(plainTokenUsage(25_000)))

  check('★★★ 撞预算 1 次 → 说后果', /缩短/.test(plainBudgetHit(1)), plainBudgetHit(1))
  check('★★★ 撞预算 0 次 → 空串', plainBudgetHit(0) === '')
  check('★★★ 撞预算不含「预算」二字', !/预算/.test(plainBudgetHit(2)), plainBudgetHit(2))
}

// ══════════════════════════════════════════════════════════════
// 4. ★★★ 模型卡副标题：不重复、不含术语
// ══════════════════════════════════════════════════════════════

section('4. ★ 模型卡副标题')

{
  // ★★★ 完整版副标题**必须保持完整** ——
  //   第十四轮竞品调研的结论：下载体积与运行内存必须分开显示，
  //   否则用户会推断「模型多大就吃多少内存」→ 下载大模型到小内存电脑 → 卡死。
  //   → 简化**不能**动这个函数（我试过，被既有测试打回）。
  const full = buildModelCardSubtitle({
    sizeBytes: 2_740_937_888,
    requiredMemoryGb: 4.5,
    fitLevel: 'comfortable',
  })
  check('★★★ 完整副标题保留下载体积', full.includes('2.74 GB'), full)
  check('★★★ 完整副标题保留运行内存（安全提示不能丢）', full.includes('4.5 GB'), full)

  // ★★ 简化版只用于「自动选中的那个」—— 用户不需要判断能不能跑
  const auto = buildAutoModelSubtitle(2_740_937_888)
  check('★★★ 简化副标题不含「内存」', !/内存/.test(auto), auto)
  check('★★★ 简化副标题只说体积', auto.includes('占') && auto.includes('GB'), auto)

  // ★★★ 友好名：用户比较的维度只有「速度」与「质量」
  const small = plainModelName(533_000_000)
  const big = plainModelName(2_740_937_888)
  check('★★★ 小模型 → 说速度', /快/.test(small), small)
  check('★★★ 大模型 → 说质量', /质量/.test(big), big)
  check('★★★ 友好名不含文件名特征',
    !/\.gguf|qwen|q4km|\d+b\b/i.test(small + big), small + ' | ' + big)
  check('★★★ 友好名不含术语', !/档位|参数|量化|后端/.test(small + big))
}

// ══════════════════════════════════════════════════════════════
// 5. ★★★ 界面源码里不许出现技术术语（可见区域）
// ══════════════════════════════════════════════════════════════

section('5. ★★★ 界面源码不许出现技术术语')

{
  // ★ 只查**会渲染给用户看**的地方：
  //   - main.ts 的渲染模板（不是注释）
  //   - index.html 的静态文本
  //   - mock-preview.ts 的渲染模板
  const BANNED = [
    { w: 'token', why: '计费单位，不是信息' },
    { w: '档位', why: '产品原则明令禁止' },
    { w: '后端', why: '产品原则明令禁止' },
    { w: '计算方式', why: '已改成「用显卡还是 CPU」' },
    { w: '推荐档位', why: '已改成「处理能力」' },
    { w: '撞预算', why: '内部机制，用户只关心后果' },
    { w: '纯文本', why: '用户熟悉的是「文本文件」' },
  ]

  const files = [
    'app/src/main.ts',
    'app/src/index.html',
    'app/src/dev/mock-preview.ts',
    'app/src/ui/file-state.ts',
  ]

  for (const rel of files) {
    const src = readFileSync(join(ROOT, rel), 'utf8')
    // ★ 剥掉注释（注释里的说明是必要的，不能因为提到术语就要求删）
    //   ★★ 连 **HTML 注释** 也要剥 ——
    //     index.html 里有一大段 HTML 注释在解释「为什么只记数字」，
    //     里面提到 token 是**必要的解释**，不能因此要求改注释。
    const code = src
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(/^\s*\/\/.*$/gm, '')
    const found: string[] = []
    for (const { w } of BANNED) {
      if (code.includes(w)) found.push(w)
    }
    check(`★★★ ${rel} 里没有技术术语`, found.length === 0, `发现：${found.join('、')}`)
  }
}

// ══════════════════════════════════════════════════════════════
// 6. ★★★ 场景声明的 hint 也要人话
// ══════════════════════════════════════════════════════════════

section('6. ★★★ 场景声明的 hint')

{
  const { readdirSync } = await import('node:fs')
  const scenariosDir = join(ROOT, 'app/scenarios')
  for (const id of readdirSync(scenariosDir)) {
    const manifestPath = join(scenariosDir, id, 'manifest.yaml')
    if (!existsSyncSafe(manifestPath)) continue
    const src = readFileSync(manifestPath, 'utf8')
    if (!src.includes('hint:')) continue
    const hints = [...src.matchAll(/hint:\s*(.+)/g)].map((m) => m[1]!)
    const jargon = hints.filter((h) => /纯文本|Markdown|JSON|\.docx|\.txt/.test(h))
    check(`★★★ 「${id}」的 hint 不用术语`, jargon.length === 0, jargon.join(' | '))
  }
}

function existsSyncSafe(p: string): boolean {
  try {
    readFileSync(p)
    return true
  } catch {
    return false
  }
}

// ══════════════════════════════════════════════════════════════
// 汇总
// ══════════════════════════════════════════════════════════════

console.log(`\n${'─'.repeat(60)}`)
console.log(`通过 ${pass} 项，失败 ${fail} 项`)
if (fail > 0) {
  console.log('\n✗ 有断言未通过')
  process.exit(1)
}
console.log('✓ 全部通过')
