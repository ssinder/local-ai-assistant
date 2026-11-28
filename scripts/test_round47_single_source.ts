/**
 * ★★★★★ 第四十七轮：单一真相源的守卫 ★★★★★
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【本文件验什么】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★★ 第四十七轮架构审计的核心结论：
 *   **这个项目最大的债不是「文件太大」，而是「同一份语义存在多个真相源」**。
 *
 *   本轮收敛了 4 组重复：
 *   ① HTML 转义 —— 9 份实现、**3 份转义单引号 / 5 份不转**（已漂移）
 *   ② 预览渲染器类型 —— 4 处各写一遍（`translate` 只加进 2 处）
 *   ③ 字节格式化 —— 3 份实现、**1000 / 1024 两套口径**
 *   ④ 扩展名判断 —— `paths.ts::extname` 与 4 处手写 `endsWith` 并存
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【为什么要写成守卫】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★ 这些重复**全都不会让任何现有测试变红** ——
 *   它们能跑通、能通过编译、界面上看起来也正常。
 *   → 只有把「只有一份」写成**可执行断言**，才不会退化。
 */

import { readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'

import { escapeHtml, esc } from '../app/src/orchestrator/html.ts'
import { formatBytes } from '../app/src/orchestrator/format.ts'
import { extname } from '../app/src/orchestrator/paths.ts'
import { PREVIEW_KIND_VALUES, OUTPUT_ROLES } from '../app/src/orchestrator/preview-kinds.ts'
import { resolveOutputRoles, buildOutputPaths } from '../app/src/orchestrator/output-roles.ts'

const ROOT = resolve(import.meta.dirname, '..')
const APP_SRC = resolve(ROOT, 'app/src')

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

/** 递归列出所有 .ts 文件 */
function allTsFiles(dir: string): string[] {
  const out: string[] = []
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name)
    if (e.isDirectory()) out.push(...allTsFiles(p))
    else if (e.name.endsWith('.ts')) out.push(p)
  }
  return out
}

// ══════════════════════════════════════════════════════════════
// 1. ★★★★★ HTML 转义：只有一份实现
// ══════════════════════════════════════════════════════════════

section('1. ★★★★★ HTML 转义只有一份实现')

{
  // ★ 唯一真相源自己
  check('★★★ 唯一真相源存在', typeof escapeHtml === 'function')
  check('★★★ esc 是同一个函数（别名不是副本）', esc === escapeHtml)
  check('★★★ 统一转义单引号', escapeHtml("a'b") === 'a&#39;b', escapeHtml("a'b"))
  check('★★★ 转义双引号', escapeHtml('a"b') === 'a&quot;b', escapeHtml('a"b'))
  check('★★★ 转义尖括号', escapeHtml('<b>') === '&lt;b&gt;', escapeHtml('<b>'))
  check('★★★ 转义 &', escapeHtml('a&b') === 'a&amp;b', escapeHtml('a&b'))
  check('★★★ null → 空串', escapeHtml(null) === '')
  check('★★★ undefined → 空串', escapeHtml(undefined) === '')

  // ★★★ 全仓库**只允许** html.ts 里有一份实现
  const files = allTsFiles(APP_SRC)
  const offenders: string[] = []
  for (const f of files) {
    if (f.endsWith('orchestrator/html.ts')) continue
    const src = readFileSync(f, 'utf8')
    // 找「函数 esc(」或「函数 escapeHtml(」的定义（不是调用、不是 import）
    if (/^\s*(export\s+)?function\s+(esc|escapeHtml)\s*\(/m.test(src)) {
      offenders.push(f.replace(ROOT + '/', ''))
    }
  }
  check('★★★ 全仓库没有第二份转义实现', offenders.length === 0,
    offenders.join(', '))

  // ★ 每个用到转义的地方都**应该**从真相源 import
  const users = files.filter((f) => {
    if (f.endsWith('orchestrator/html.ts')) return false
    const src = readFileSync(f, 'utf8')
    return /\besc\(|\bescapeHtml\(/.test(src)
  })
  const notImported = users.filter((f) => {
    const src = readFileSync(f, 'utf8')
    return !/from '[^']*html\.ts'/.test(src)
  })
  check('★★★ 用到转义的文件都从真相源 import', notImported.length === 0,
    notImported.map((f) => f.replace(ROOT + '/', '')).join(', '))
}

// ══════════════════════════════════════════════════════════════
// 2. ★★★★★ 预览类型：单一来源
// ══════════════════════════════════════════════════════════════

section('2. ★★★★★ 预览类型单一来源')

/**
 * ★★★★ 这个 kind 在界面上**真的**有渲染分支吗 ★★★★
 *
 * ★★★ 判据（第四十五轮教训的机械化）：
 *   第四十五轮实测：`translate` 场景声明了 `preview: translate`，
 *   而**渲染器里没有这个分支** →
 *   → 落进默认渲染器 → **预览空白且没有任何报错**。
 *   → 用户看到「成功」但预览区什么都没有。
 *
 * ★★ 判据的形态：
 *   `main.ts` 的预览分发里**显式出现**这个 kind 的比较
 *   （如 `kind === 'translate'`）→ 有实现。
 *   → 靠**默认分支兜底**的不算（那正是那个缺陷本身）。
 *
 * ★★ 为什么不能用「数取值个数」代替：
 *   数量是**实现细节**（会随合法能力扩充而变），
 *   而「每个声明的 kind 都得能被渲染」才是**意图**。
 */
function hasPreviewRenderer(kind: string): boolean {
  const mainSrc = readFileSync(join(APP_SRC, 'main.ts'), 'utf8')

  // ★★★★ 判据要验「**渲染调用**存在」，不是「字符串出现过」★★★★★��
  //
  //   ★★★ 为什么（实测踩到）：第一版判据是
  //     「main.ts 里出现过 `kind === 'text'`」→
  //     结果**误判为有实现**——
  //     因为 main.ts 里有一处 `preview.preview === 'text'`，
  //     那只是**映射**（把 text 转成 text），**不是渲染分支**。
  //   → 删掉真正的渲染分支后，守卫**依然是绿的** = 假守卫。
  //   ★★★ 这就是「文本存在」与「路径可达」的同族问题：
  //     扫描器查「文本存在」，产品需要的是「**这条路径会走到它**」。
  //
  //   ★★ 正确判据：
  //     找到「比较这个 kind」的那一行，
  //     再看**它的分支体里有没有真正的渲染函数调用**。
  const lines = mainSrc.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    const re = new RegExp(`kind\\s*===\\s*['"]${kind}['"]`)
    if (!re.test(line)) continue
    // ★ 看接下来的 6 行（分支体）里有没有渲染调用
    const body = lines.slice(i, i + 6).join('\n')
    if (/render[A-Z]\w*Preview\(|renderOutputPreview\(/.test(body)) return true
  }

  // ★ `changes` 是**命名过的默认渲染器**（`renderOutputPreview`）——
  //   它**不需要**显式分支：
  //     `renderOutputPreview` 本身就是一个完整的、有名字的渲染器。
  //   ★★ 与第四十五轮缺陷的区别（别混淆）：
  //     那个缺陷是「落进**不匹配**的渲染器」——
  //       `preview: translate` 落进 `changes` → 结构不同 → 空白。
  //     而 `changes` 落进 `changes` → **本来就匹配** → 正常。
  if (kind === 'changes') {
    return /renderOutputPreview\(/.test(mainSrc)
  }

  // ★★★★ 「映射后有渲染」也算有实现（第五十轮实测踩到）★★★
  //   `generic` 在 main.ts 里被**映射**成 `text`
  //   （`preview.preview === 'generic' || preview.preview === 'text' ? 'text' : ...`）
  //   → 它**没有自己的渲染分支**，但走的是 `text` 的分支 → 有效。
  //   → 判据：找到「这个 kind 被映射成谁」，再看那个 kind 有没有渲染。
  const mapRe = new RegExp(
    `preview\\.preview\\s*===\\s*['"]${kind}['"][^?]*\\?\\s*['"](\\w+)['"]`,
  )
  const mapped = mapRe.exec(mainSrc)
  if (mapped) {
    const target = mapped[1]!
    if (target !== kind) return hasPreviewRenderer(target)
  }
  return false
}

{
  // ★★★★ 第五十轮修正：断言「**每个取值都有渲染器**」，不硬编码数量 ★★★★
  //
  //   ★★★ 为什么改（这是「断言实现细节」的典型形态）：
  //     原来写死 `length === 4` —— 那是把「**当时的取值个数**」
  //     当成了「目标」。
  //     → 第五十轮给纯文本场景加了 `text` 渲染器（合法能力扩充），
  //       这个断言就红了 —— 但**产品没有任何问题**。
  //     → 守卫把「实现方式」当成了「目标」→ 架构进步被判失败。
  //
  //   ★★ 真正的意图是：
  //     「取值表里的每一个kind，界面都**真的能渲染**它」
  //     —— 第四十五轮 `translate` 缺陷的教训：
  //       声明了 `preview: translate` 但**渲染器没这个分支**
  //       → 落进默认渲染器 → 预览空白且**没有任何报错**。
  //   → 所以断言要验「每个取值都有实现」，而不是「有几个取值」。
  check(
    '★★★ 每个预览取值都有渲染器实现（不是数个数）',
    PREVIEW_KIND_VALUES.every((k) => hasPreviewRenderer(k)),
    PREVIEW_KIND_VALUES.filter((k) => !hasPreviewRenderer(k)).join(', ') ||
      PREVIEW_KIND_VALUES.join(', '),
  )
  check('★★★ translate 在取值表里', PREVIEW_KIND_VALUES.includes('translate'))
  check('★★★ text 在取值表里（纯文本场景的通用渲染器）',
    PREVIEW_KIND_VALUES.includes('text'))
  check('★★★ 产出角色是 primary / extra',
    OUTPUT_ROLES.length === 2 && OUTPUT_ROLES[0] === 'primary',
    OUTPUT_ROLES.join(', '))

  // ★ 全仓库不应再手写这个联合类型
  const files = allTsFiles(APP_SRC)
  const offenders: string[] = []
  for (const f of files) {
    const src = readFileSync(f, 'utf8')
    // 手写的联合类型字面量（而不是从 preview-kinds 导入）
    if (/preview\?:\s*'changes'\s*\|/.test(src)) {
      offenders.push(f.replace(ROOT + '/', ''))
    }
  }
  check('★★★ 没有地方再手写预览联合类型', offenders.length === 0,
    offenders.join(', '))
}

// ══════════════════════════════════════════════════════════════
// 3. ★★★★★ 字节格式化：只有一份 + 口径一致
// ══════════════════════════════════════════════════════════════

section('3. ★★★★★ 字节格式化只有一份')

{
  check('★★★ 512 → "512 B"', formatBytes(512) === '512 B', formatBytes(512))
  check('★★★ 2.74 GB', formatBytes(2_740_937_888) === '2.74 GB', formatBytes(2_740_937_888))
  check('★★★ 533 MB', formatBytes(532_517_120) === '533 MB', formatBytes(532_517_120))
  check('★★★ 负数 → 空串', formatBytes(-1) === '')
  check('★★★ NaN → 空串', formatBytes(NaN) === '')

  // ★ 全仓库不应有第二份实现
  const files = allTsFiles(APP_SRC)
  const offenders: string[] = []
  for (const f of files) {
    if (f.endsWith('orchestrator/format.ts')) continue
    const src = readFileSync(f, 'utf8')
    if (/function\s+(fmtSize|humanSize|formatDownloadSize|formatBytes)\s*\(/.test(src)) {
      offenders.push(f.replace(ROOT + '/', ''))
    }
  }
  check('★★★ 全仓库没有第二份字节格式化实现', offenders.length === 0,
    offenders.join(', '))
}

// ══════════════════════════════════════════════════════════════
// 4. ★★★★★ 扩展名判断：只有一份
// ══════════════════════════════════════════════════════════════

section('4. ★★★★★ 扩展名判断只有一份')

{
  check('★★★ 普通扩展名', extname('/a/b.txt') === '.txt')
  check('★★★ 大写被归一', extname('/a/B.TXT') === '.txt')
  check('★★★ 无扩展名', extname('/a/b') === '')
  check('★★★ 前导点不算扩展名', extname('/a/.gitignore') === '')

  // ★ 全仓库不应再手写 endsWith('.xxx') 判扩展名
  const files = allTsFiles(APP_SRC)
  const offenders: string[] = []
  for (const f of files) {
    const src = readFileSync(f, 'utf8')
    if (/toLowerCase\(\)\.endsWith\('\.[a-z0-9]+'\)/i.test(src)) {
      offenders.push(f.replace(ROOT + '/', ''))
    }
  }
  check('★★★ 没有地方再手写 endsWith 判扩展名', offenders.length === 0,
    offenders.join(', '))
}

// ══════════════════════════════════════════════════════════════
// 5. ★★★★★ 产出角色：不再靠数组下标
// ══════════════════════════════════════════════════════════════

section('5. ★★★★★ 产出角色靠声明不靠下标')

{
  // ★ 显式声明 primary
  const explicit = resolveOutputRoles([
    { name: 'a', role: 'extra' },
    { name: 'b', role: 'primary' },
  ])
  check('★★★ 显式声明的 primary 生效', explicit.primary?.name === 'b',
    explicit.primary?.name)
  check('★★★ 其余是 extra', explicit.extras.map((e) => e.name).join(',') === 'a')

  // ★ 没有声明 → 按顺序兜底（老场景包行为不变）
  const fallback = resolveOutputRoles([{ name: 'a' }, { name: 'b' }])
  check('★★★ 没声明时第一个是 primary', fallback.primary?.name === 'a',
    fallback.primary?.name)
  check('★★★ 没声明时其余是 extra', fallback.extras.length === 1)

  // ★★★ 关键：顺序颠倒但声明了 role → 结果不变
  const shuffled = resolveOutputRoles([
    { name: 'b', role: 'primary' },
    { name: 'a', role: 'extra' },
  ])
  check('★★★ 顺序颠倒时 primary 仍取对（这正是加 role 的意义）',
    shuffled.primary?.name === 'b', shuffled.primary?.name)

  // ★ 输出路径按名字建，不再靠角色名约定
  const paths = buildOutputPaths(
    [
      { name: 'main', file: '结果.txt' },
      { name: 'report', file: '报告.txt' },
    ],
    '/out',
  )
  check('★★★ 输出路径按产出名建', paths['main'] === '/out/结果.txt', paths['main'])
  check('★★★ 第二个产出也有自己的键', paths['report'] === '/out/报告.txt')

  // ★ main.ts 不该再用 outputs[数字]
  //   ★★★ 断言前要**剥掉注释** ——
  //     注释里提到「原来靠 outputs[0]」是**必要的解释**，
  //     连注释一起断言 = 逼人删掉解释性注释 = 损害可读性。
  const mainSrc = readFileSync(join(APP_SRC, 'main.ts'), 'utf8')
  const mainCode = mainSrc
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '')
  check('★★★ main.ts 的**代码**里不再用 outputs[数字] 识别角色',
    !/outputs\[\d\]/.test(mainCode),
    (mainCode.match(/outputs\[\d\]/g) ?? []).join(', '))
}

// ══════════════════════════════════════════════════════════════
// 6. ★★★★★ 步骤中文名由场景包声明
// ══════════════════════════════════════════════════════════════

section('6. ★★★★★ 步骤中文名由场景包声明')

{
  const { loadScenario } = await import('../app/src/orchestrator/manifest-loader.ts')
  const { nodeScenarioSource } = await import('./test_host.ts')
  const source = nodeScenarioSource(resolve(ROOT, 'app/scenarios'))

  for (const id of ['resume-rewrite', 'paper-polish', 'contract-review', 'translate']) {
    const s = await loadScenario(id, { source, scenariosRoot: resolve(ROOT, 'app/scenarios') })
    const collect = (steps: unknown[]): Array<{ id: string; label?: string }> => {
      const out: Array<{ id: string; label?: string }> = []
      for (const st of steps as Array<{ id: string; label?: string; body?: unknown[] }>) {
        out.push({ id: st.id, label: st.label })
        if (Array.isArray(st.body)) out.push(...collect(st.body))
      }
      return out
    }
    const all = collect(s.steps as unknown[])
    const missing = all.filter((x) => !x.label)
    check(`★★★ 「${id}」的每个步骤都声明了中文名`, missing.length === 0,
      missing.map((x) => x.id).join(', '))
  }

  // ★ 引擎的兜底表里不应再有「只有引擎知道」的场景步骤
  const bridgeSrc = readFileSync(join(APP_SRC, 'orchestrator/scenario-bridge.ts'), 'utf8')
  check('★★★ 引擎兜底表仍存在（老场景零行为变化）',
    bridgeSrc.includes('STEP_LABELS'))
  check('★★★ 查找顺序是「场景包声明优先」',
    /declaredMap\?\.get\(stepId\)/.test(bridgeSrc) ||
      /declaredMap\?\.get/.test(bridgeSrc))
}

// ══════════════════════════════════════════════════════════════
// 7. ★ 无循环依赖
// ══════════════════════════════════════════════════════════════

section('7. ★ 无运行时循环依赖')

{
  // ★ 只看**值** import（type-only 不构成运行时循环）
  const dirs = [join(APP_SRC, 'ui'), join(APP_SRC, 'orchestrator')]
  const cycles: string[] = []
  for (const dir of dirs) {
    for (const f of readdirSync(dir).filter((x) => x.endsWith('.ts'))) {
      const src = readFileSync(join(dir, f), 'utf8')
      const re = /^(?:import|export)\s+(?!type\b)(?!\{[^}]*\}\s+from\s+'\.\/)[^'\n]*from\s+'\.\/([^']+)'/gm
      let m: RegExpExecArray | null
      while ((m = re.exec(src)) !== null) {
        const t = m[1]!.endsWith('.ts') ? m[1]! : m[1]! + '.ts'
        const tp = join(dir, t)
        if (!readdirSync(dir).includes(t)) continue
        const tgt = readFileSync(tp, 'utf8')
        if (tgt.includes(f)) cycles.push(`${dir.split('/').pop()}/${f} ⟷ ${t}`)
      }
    }
  }
  check('★★★ ui/ 与 orchestrator/ 内没有运行时循环', cycles.length === 0,
    cycles.join(', '))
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
