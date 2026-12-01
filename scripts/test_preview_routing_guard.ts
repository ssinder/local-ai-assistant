/**
 * ★★★★★ 守卫：预览渲染分支不许「漏 import」（第三十八轮新增）★★★★★
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【这个守卫守的是一个真实的产品级缺陷】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★★ 症状：`main.ts` 用了 `renderTextPreview` 但**忘了 import** ★★★★
 *   → 走到「产出是纯文本」的分支时浏览器抛 `ReferenceError`
 *   → ★★ **8 个场景的预览全白屏**
 *     （code-explain / summarize / table-analyze / translate /
 *       email-polish / invoice-booking / meeting-notes / paper-polish）
 *
 * ★★★★ 为什么它能潜伏这么久（三重掩护）★★★★：
 *   ① **Vite 构建不报** —— 它只做转译，不做作用域检查
 *      → 未定义标识符要到**运行时**才炸
 *   ② **类型检查当时是假的** —— `scripts/typecheck.ts` 只做转译
 *      → 也不做类型检查 → 也不报
 *   ③ **e2e 与单测都直接 import 渲染器**（`from 'output-preview.ts'`）
 *      → **绕过了 `main.ts` 的分支选择逻辑**
 *      → 从未执行到那个调用点
 *   → ★★★ 判据：**测试必须走产品那条路径**
 *     否则测试验的是「工具能用」，产品验的是「接线对不对」
 *     —— **两者可以一个绿一个崩**
 *
 * ★★ 现在怎么守住：
 *   ① `tsc --noEmit` 能抓住「漏 import」（已接进主链）
 *   ② 本守卫**额外**检查「`main.ts` 里调用的每个渲染器都真的被 import 了」
 *      → 因为 tsc 只在**类型**层面抓，而将来若有人改用 `any` 或
 *        `// @ts-ignore` 绕过 → 本守卫还在
 */

import { readFileSync, readdirSync, existsSync } from 'node:fs'
import { resolve } from 'node:path'
// ★ 第三十八轮：本守卫**自己**用共享断言工具
//   （否则它会被「新增测试不许自带 check 副本」那条守卫抓住 —— 讽刺但正确）
import { createAsserter } from './test_assert.ts'

const ROOT = resolve(import.meta.dirname, '..')
const MAIN_TS = resolve(ROOT, 'app/src/main.ts')
const OUTPUT_PREVIEW = resolve(ROOT, 'app/src/orchestrator/output-preview.ts')
const PREVIEW_KINDS = resolve(ROOT, 'app/src/orchestrator/preview-kinds.ts')

const asserter = createAsserter()
const check = asserter.check

function section(title: string): void {
  console.log(`\n\x1b[1m${title}\x1b[0m`)
}

/**
 * ★ 剥掉注释（行注释 + 块注释）
 *
 * ★★★ 为什么必须剥（记忆里的铁律：断言前要剥掉注释）★★★
 *   `main.ts` 里我写了长注释说明「renderTextPreview 曾经漏 import」
 *   → 那些注释里**也出现了** `renderTextPreview`
 *   → 不剥注释 → 判据把注释里的名字当成 import → **假绿**
 *   → ★ 而且注释里说的恰恰是「曾经漏过」→ 判据要能反映真实代码状态
 */
function stripComments(src: string): string {
  // ★★★ 注意：`^\s*` 里的 `\s` 会**匹配换行** → 会误删空行后的内容
  //   → 用 `^[ \t]*` 只匹配行首空白（这跟 main.ts 的 import 提取是同一个坑）
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')  // 块注释
    .replace(/^[ \t]*\/\/.*$/gm, '')       // 行注释
}

async function main(): Promise<void> {
  const mainSrc = readFileSync(MAIN_TS, 'utf8')
  const previewSrc = readFileSync(OUTPUT_PREVIEW, 'utf8')

  section('§1 预览渲染器清单（来自真相源）')
  {
    // ★ 真相源 = output-preview.ts 的导出
    const exported = [...previewSrc.matchAll(/export function (render\w+)/g)].map(
      (m) => m[1]!,
    )
    check(
      '★ 找到了预览渲染器导出',
      exported.length >= 3,
      `实际：${JSON.stringify(exported)}`,
    )
    check(
      '★ 含 renderTextPreview（纯文本渲染器）',
      exported.includes('renderTextPreview'),
      `实际：${JSON.stringify(exported)}`,
    )
    console.log(`  · 渲染器清单：${exported.join(', ')}`)
  }

  section('§2 main.ts 用到的渲染器都真的 import 了')
  {
    // ★★★ 核心判据：**只查预览渲染器**（output-preview.ts 的导出清单）★★★
    //
    //   ★★ 第一版写错了（教训）：
    //     我用 `/\b(render[A-Z]\w*)\s*\(/g` 匹配所有 render* 调用
    //     → 它把 `renderPrivacyBoundary` / `renderDiagnosticPanel` 等
    //       **完全不相干**的函数也匹配进来了 → 误报一堆
    //   → ★ 判据必须**限定范围**：只查「预览渲染器」
    //     → 范围来自**真相源**（output-preview.ts 的导出），不靠猜
    const previewRenderers = new Set(
      [...previewSrc.matchAll(/export function (render\w+)/g)].map((m) => m[1]!),
    )

    // ★ main.ts 里实际调用了哪些预览渲染器
    const called = new Set<string>()
    for (const m of mainSrc.matchAll(/\b(render[A-Z]\w*)\s*\(/g)) {
      if (previewRenderers.has(m[1]!)) called.add(m[1]!)
    }
    check(
      '★ main.ts 里确实调用了预览渲染器',
      called.size >= 2,
      `实际调用：${JSON.stringify([...called])}`,
    )

    // ★ 提取 main.ts 里的 import 语句
    // ★★★ 关键：**先剥掉注释**（否则注释里的名字会被当成 import → 假绿）★★★
    const mainCode = stripComments(mainSrc)

    // ★★★ 判据修正（第二版踩的坑）：
    //   `[^}]*` 是**贪婪**的 → 它会跨越多个 import 语句
    //   → 把后面某个 import 的内容也吞进同一个「块」→ 判据失真
    //   → 改成 `[^}]*?`（非贪婪）→ 每个 import 语句独立匹配
    const importBlock = [...mainCode.matchAll(/import\s*\{([^}]*?)\}\s*from/g)]
      .map((m) => m[1] ?? '')
      .join('\n')
    // ★ 别名也算（「renderOutputPreview as renderOutputPreviewHtml」）
    const imported = new Set<string>()
    for (const m of importBlock.matchAll(/(\w+)(?:\s+as\s+\w+)?/g)) {
      imported.add(m[1]!)
    }

    const missing = [...called].filter((name) => !imported.has(name))
    check(
      '★★ main.ts 调用的预览渲染器**全部有 import**（不许漏）',
      missing.length === 0,
      missing.length > 0
        ? `这些渲染器被调用但没有 import（运行时 ReferenceError）：${missing.join(', ')}`
        : '',
    )

    // ★★★ 判决性实验：模拟「删掉 import」→ 必须被抓到 ★★★
    //   （证明这个守卫不是恒成立）
    // ★ 行级精确删除（用 [ \t] 而不是 \s —— \s 会匹配换行，导致误删多行）
    // ★ 用 mainCode（已剥注释）而不是 mainSrc ——
    //   否则注释里的 `renderTextPreview` 也在 → 模拟删不掉 → 判决性实验假绿
    const simulated = mainCode.replace(/^[ \t]*renderTextPreview,[ \t]*\r?\n/m, '')
    const simImported = new Set<string>()
    const simImportBlock = [...simulated.matchAll(/import\s*\{([^}]*?)\}\s*from/g)]
      .map((m) => m[1] ?? '')
      .join('\n')
    for (const m of simImportBlock.matchAll(/(\w+)(?:\s+as\s+\w+)?/g)) {
      simImported.add(m[1]!)
    }
    check(
      '★★★ 判决性实验：删掉 import 后守卫**真的会红**',
      !simImported.has('renderTextPreview') && imported.has('renderTextPreview'),
      `模拟前 imported 有无 renderTextPreview：${imported.has('renderTextPreview')}；` +
        `模拟后：${simImported.has('renderTextPreview')}`,
    )
  }

  section('§3 所有预览 kind 都有渲染分支')
  {
    // ★★★ 只取 `PREVIEW_KIND_VALUES` 数组里的值 ★★★
    //
    //   ★★ 第一版写错了（教训）：
    //     我用 `/'([a-z-]+)'/g` 匹配全文 → 把 `OUTPUT_ROLES` 的
    //     'primary' / 'extra' 也当成了预览类型 → 误报
    //   → ★ 判据必须**锁定到那个数组**，不能扫全文
    const kindsSrc = readFileSync(PREVIEW_KINDS, 'utf8')
    const arrMatch = kindsSrc.match(/PREVIEW_KIND_VALUES\s*=\s*\[([\s\S]*?)\]/m)
    const kinds = arrMatch
      ? [...arrMatch[1]!.matchAll(/'([a-z-]+)'/g)].map((m) => m[1]!)
      : []
    check('★ 找到了预览类型白名单', kinds.length > 0, `实际：${JSON.stringify(kinds)}`)

    // ★★★ 判据修正（第一版写错了）：
    //   `changes` 与 `generic` 走的是**默认渲染器**（renderOutputPreview）
    //   → 它们**不需要**显式的 `if (kind === ...)` 分支
    //   → 我第一版要求「每个 kind 都有显式分支」→ 把默认分支的两个误报了
    //   → ★ 判据必须区分「显式分支」与「默认兜底」
    const DEFAULT_KINDS = new Set(['changes', 'generic'])
    const unrouted = kinds.filter(
      (k) => !DEFAULT_KINDS.has(k) && !mainSrc.includes(`'${k}'`),
    )
    check(
      '★★ 非默认的预览类型在 main.ts 里都有对应分支',
      unrouted.length === 0,
      unrouted.length > 0
        ? `这些类型没有分支（会落到默认渲染器）：${unrouted.join(', ')}`
        : '',
    )
    check(
      '★ 默认渲染器兜底存在（changes / generic 靠它）',
      mainSrc.includes('renderOutputPreview'),
      '默认分支缺失 → 未覆盖的 kind 会渲染成空白',
    )
    console.log(`  · 预览类型：${kinds.join(', ')}`)
  }

  section('§4 每个 text 产出场景都有 text 渲染器兜底')
  {
    // ★★★ 关键：产出是纯文本的场景**必须**走 text 渲染器 ★★★
    //   → 否则复用 `changes` 渲染器（按「【第 N 段】」分块）
    //     → 纯文本没这个标记 → **预览空白且无报错**
    const scenariosDir = resolve(ROOT, 'app/scenarios')
    const scenarioDirs = readdirSync(scenariosDir).filter(
      (d) => !d.startsWith('_') && existsSync(resolve(scenariosDir, d, 'manifest.yaml')),
    )

    let textScenarios = 0
    for (const d of scenarioDirs) {
      const man = readFileSync(resolve(scenariosDir, d, 'manifest.yaml'), 'utf8')
      if (!/kind:\s*text/.test(man)) continue
      textScenarios++
    }
    check(
      '★ 有 text 产出的场景（它们依赖 text 渲染器）',
      textScenarios > 0,
      `实际 ${textScenarios} 个`,
    )
    check(
      '★ main.ts 有 text 分支（这些场景的预览靠它）',
      mainSrc.includes("=== 'text'"),
      '缺少 text 分支 → 纯文本产出场景预览空白',
    )
    console.log(`  · text 产出场景：${textScenarios} 个`)
  }

  console.log(`\n${'─'.repeat(60)}`)
  console.log(asserter.summary())
  console.log('─'.repeat(60))
  if (asserter.counts.failed > 0) process.exit(1)
}

main().catch((e) => {
  console.error('守卫崩溃：', e)
  process.exit(1)
})
