/**
 * ★★★★★ 守卫：文档站里 Vue 插值与模板语法的**冲突**（第五十二轮新增）★★★★★
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【要守什么】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★★ 本项目最大的"巧合"：
 *   本项目的**模板引擎语法就是 `{{路径}}`**（`{{input.file}}`、
 *   `{{steps.x.value.field}}`）
 *   而 VitePress 是 **Vue 应用** → markdown 渲染结果会塞进 Vue 模板：
 *
 *       `<template><div>${html}</div></template>`
 *
 *   → `{{input.file}}` 被当成 **Vue 插值** → `input.file` 不是合法 JS 表达式
 *   → **构建直接失败**：
 *       [vite:vue] Error parsing JavaScript expression: Unexpected token
 *
 * ★★★ 实测踩到：**VitePress 只对围栏代码块**做了 mustache 转义
 *   （源码里 `removeMustache` 只在 code fence 的 transformer 里被调用）
 *   → **行内代码**（`` `{{xxx}}` ``）**不被处理** → 漏进 Vue 编译器
 *   → 构建失败。
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【走过的两条弯路 —— 都很值得记】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★ 弯路 1：改 `vue.template.compilerOptions.delimiters`，把插值语法
 *   改成 `\u0001`/`\u0002` → 想着「全局关掉插值编译」。
 *   → ★★ **把整个站搞坏了**：VitePress **自己的组件**也用 `{{ }}`
 *     （导航栏 `{{ site.title }}`、搜索框 `{{ translate(...) }}`、
 *     按钮 `{{ text }}`）→ 全部变成**字面量显示在页面上**。
 *   → ★★ 教训：**全局开关的爆炸半径覆盖了框架自身**。
 *
 * ★★ 弯路 2：把 `{{` 换成 HTML 实体 `&#123;&#123;`。
 *   → ★★ **构建过了，但插值被静默吞掉**（页面显示空白）。
 *   → 根因：**Vue 模板编译器的解析顺序是「解码实体 → 解析指令/插值」**
 *     → `&#123;&#123;` 被还原成 `{{` → 又变成活的插值 → 渲染成空。
 *   → ★★ 教训：**HTML 实体不是"防 Vue 插值"的手段**。
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【正解：`v-pre`】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★ `v-pre` 是 Vue 官方的「**跳过编译**」指令：
 *   `<code v-pre>{{xxx}}</code>` → Vue 原样输出 `{{xxx}}`，
 *   **不做插值解析** → 既不报错，也不被吞。
 *   → 实测：三个含模板语法的页面（authoring / development-plan / benchmarks）
 *     渲染后 DOM 里 `{{ }}` 全部原样保留。
 *
 * ★★★ 本守卫守三件事：
 *   ① **源码层**：行内代码里的 `{{ }}` 必须被 `v-pre` 保护
 *      → 判据落在**配置文件的 hook** 上（不是「页面上看起来对」）
 *   ② **产物层**：构建产物里不能出现**裸的**行内 `{{ }}`
 *      （围栏代码块里的**应该**是裸的 —— VitePress 自己处理了）
 *   ③ **框架层**：VitePress 自己的组件插值**必须正常**
 *      → 导航栏的 `{{ site.title }}` 在产物里**不能**以字面量出现
 *      → ★ 这条守住「不走弯路 1」
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { createAsserter } from './test_assert.ts'

const ROOT = resolve(import.meta.dirname, '..')
const SITE = join(ROOT, 'docs-site')

const asserter = createAsserter()
const check = asserter.check

// ─────────────────────────────────────────────────────────────
// §1 文档站存在
// ─────────────────────────────────────────────────────────────

console.log('\n§1 文档站与配置')

check('docs-site 目录存在', existsSync(SITE))

const CFG = join(SITE, '.vitepress', 'config.ts')
check('config.ts 存在', existsSync(CFG))

if (!existsSync(CFG)) {
  console.log(`\n${asserter.summary()}`)
  process.exit(1)
}

const cfg = readFileSync(CFG, 'utf8')

// ─────────────────────────────────────────────────────────────
// §2 配置层：必须有 v-pre 保护，且**不能**用全局 delimiters
// ─────────────────────────────────────────────────────────────

console.log('\n§2 配置的 mustache 处理')

// ★★ 判据 1：必须有 v-pre 保护
check(
  '配置里有 v-pre 保护（行内代码）',
  cfg.includes('v-pre'),
  '★ 没有它 → 文档里一出现 {{ }} 构建就失败',
)

// ★★★ 判据 2：**不许**用全局 delimiters 关插值
//   → 那会把 VitePress 自己的组件插值也关掉（导航栏显示字面量）
check(
  '没有用全局 delimiters 关闭插值',
  !/delimiters\s*[:=]/.test(cfg),
  '★ 全局关插值会连 VitePress 自己的组件一起关掉 → 导航栏会显示字面量 {{ site.title }}',
)

// ★★ 判据 4：钩子名必须是 preConfig（markdownIt 不生效）
check(
  '用的是 preConfig 钩子（不是 markdownIt）',
  cfg.includes('preConfig'),
  '★ VitePress 只认 preConfig；写 markdownIt 会静默失效',
)

// ★★★ 判据 5：**不许**用 HTML 实体方案
//   → Vue 模板编译器「先解码实体 → 再解析插值」→ 实体被还原 → 插值被静默吞掉
//
// ★★ 实测踩到：这个判据第一版**误报了自己** ——
//   配置文件里的**注释**写着「实体方案会被还原」，注释里就有 `&#123;`
//   → 判据扫全文 → 把注释里的反面教材当成了真用法
//   → ★★★ 这正是记忆里那条铁律：
//     「**守卫判据要剥注释** —— 注释里常保留旧写法作反面教材」
//   → 解法：判据只扫**可执行代码**，不扫注释
const cfgCode = cfg
  // 去掉块注释
  .replace(/\/\*[\s\S]*?\*\//g, '')
  // 去掉行注释
  .replace(/^\s*\/\/.*$/gm, '')
check(
  '可执行代码里没有用 HTML 实体方案（&#123;）',
  !/&#123;/.test(cfgCode),
  '★ Vue 模板编译器「先解码实体再解析插值」→ 实体方案会被还原 → 插值被静默吞掉',
)

// ─────────────────────────────────────────────────────────────
// §3 源码层：行内代码里的 {{ }} 数量（作为事实记录）
// ─────────────────────────────────────────────────────────────

console.log('\n§3 源码里的模板语法')

function collectMd(dir: string): string[] {
  const out: string[] = []
  let entries: string[]
  try {
    entries = readdirSync(dir)
  } catch {
    return out
  }
  for (const name of entries) {
    if (name === 'node_modules' || name === '.vitepress' || name === 'dist') continue
    const p = join(dir, name)
    let isDir = false
    try {
      isDir = readFileSync(p, 'utf8').length >= 0 && false
    } catch {
      continue
    }
    out.push(...(isDir ? collectMd(p) : name.endsWith('.md') ? [p] : []))
  }
  return out
}

// ★ 用 statSync 更可靠
import { statSync } from 'node:fs'
function collectMd2(dir: string): string[] {
  const out: string[] = []
  let entries: string[]
  try {
    entries = readdirSync(dir)
  } catch {
    return out
  }
  for (const name of entries) {
    if (name === 'node_modules' || name === '.vitepress' || name === 'dist') continue
    const p = join(dir, name)
    let isDir = false
    try {
      isDir = statSync(p).isDirectory()
    } catch {
      continue
    }
    if (isDir) out.push(...collectMd2(p))
    else if (name.endsWith('.md')) out.push(p)
  }
  return out
}

const mdFiles = collectMd2(SITE).sort()
check('文档站有 markdown 页面', mdFiles.length > 0, `扫到 ${mdFiles.length} 个`)

// 统计**行内代码**里的 {{ }}（不含围栏块）
let inlineMustacheCount = 0
const filesWithInline: string[] = []
for (const f of mdFiles) {
  const rel = relative(SITE, f)
  const lines = readFileSync(f, 'utf8').split('\n')
  let inFence = false
  let n = 0
  for (const l of lines) {
    if (l.trim().startsWith('```')) {
      inFence = !inFence
      continue
    }
    if (inFence) continue
    // 行内代码
    const inlineRe = /`([^`]*\{\{[^`]*`)/g
    let m: RegExpExecArray | null
    while ((m = inlineRe.exec(l)) !== null) n++
  }
  if (n > 0) {
    inlineMustacheCount += n
    filesWithInline.push(`${rel}(${n})`)
  }
}

console.log(
  `  （事实记录）行内代码里的模板语法：${inlineMustacheCount} 处，分布在 ${filesWithInline.length} 个文件`,
)
console.log(`  ${filesWithInline.join('  ')}`)

// ★★★ 判据：如果源码里**有**行内模板语法 → 配置里**必须**有 v-pre 保护
//   （反过来也成立：没有的话 v-pre 是多余的，但无害）
check(
  '有行内模板语法时配置提供了 v-pre 保护',
  inlineMustacheCount === 0 || cfg.includes('v-pre'),
  `源码里有 ${inlineMustacheCount} 处行内模板语法 → 配置必须有 v-pre`,
)

// ─────────────────────────────────────────────────────────────
// §4 产物层：构建后的 HTML/JS
// ─────────────────────────────────────────────────────────────

console.log('\n§4 构建产物')

const DIST = join(SITE, '.vitepress', 'dist')

// ★ 产物可能不存在（没构建过）→ 跳过而不是报错
if (!existsSync(DIST)) {
  console.log('  · [skip] 未构建（.vitepress/dist 不存在）—— 先跑 `npm run build` 再验产物层')
  asserter.skip('未构建，跳过产物层检查')
} else {
  const distFiles: string[] = []
  const walk = (d: string) => {
    let entries: string[]
    try {
      entries = readdirSync(d)
    } catch {
      return
    }
    for (const name of entries) {
      const p = join(d, name)
      let isDir = false
      try {
        isDir = statSync(p).isDirectory()
      } catch {
        continue
      }
      if (isDir) walk(p)
      else if (name.endsWith('.js') || name.endsWith('.html')) distFiles.push(p)
    }
  }
  walk(DIST)
  check('产物里有文件', distFiles.length > 0, `扫到 ${distFiles.length} 个`)

  // ★★ 判据 A：**框架自己的插值**必须正常
  //   → 导航栏的 `{{ site.title }}` 不能以字面量出现在产物里
  let literalSiteTitle = 0
  let literalButtonText = 0
  for (const f of distFiles) {
    const s = readFileSync(f, 'utf8')
    literalSiteTitle += (s.match(/\{\{ site\.title \}\}/g) ?? []).length
    literalButtonText += (s.match(/\{\{ translate\(/g) ?? []).length
  }
  check(
    '产物里没有字面量的 {{ site.title }}（框架插值正常）',
    literalSiteTitle === 0,
    literalSiteTitle > 0
      ? `出现 ${literalSiteTitle} 次 → ★ 说明用了「全局关插值」的错误方案，导航栏会显示字面量`
      : undefined,
  )
  check(
    '产物里没有字面量的 {{ translate( }}（框架插值正常）',
    literalButtonText === 0,
    literalButtonText > 0 ? `出现 ${literalButtonText} 次` : undefined,
  )

  // ★★ 判据 B：**渲染后的 DOM**里，行内代码里的 {{ }} 必须原样保留
  //
  // ★★★★ 实测踩到的「判据层选错」（很重要）：
  //   第一版判据扫**构建产物 JS**，发现行内 `<code>{{xxx}}</code>` 是裸的
  //   → 判红 → 但实际渲染**完全正常**（浏览器 DOM 里 `{{xxx}}` 原样显示）
  //   → ★★ 原因：`v-pre` 在 **Vue 编译器**里被**消费掉了**
  //     → 编译前的模板里有 `v-pre`
  //     → 编译后的产物里**没有** `v-pre`（因为它已经生效，不需要保留）
  //     → 所以扫产物 JS 找 `v-pre` 是**判据层选错**
  //
  //   ★★★ 正确判据层：**markdown 渲染器的输出**（编译前的模板）
  //     → 那里能看到 `v-pre` 是否被加上
  //   → 这才是「机制」而不是「表象」
  //
  // ★★★ 为什么不用「抓真实 DOM」：
  //   那需要起服务器 + 跑 Chrome → 慢、脆、依赖外部进程
  //   → 而 markdown 渲染器的输出**就是**喂给 Vue 编译器的那份输入
  //   → 直接调它 = 零外部依赖，且判的是**机制**
  const vitepressMod = join(SITE, 'node_modules', 'vitepress')
  if (!existsSync(vitepressMod)) {
    console.log('  · [skip] 未安装 vitepress —— 跳过渲染层检查')
    asserter.skip('未安装 vitepress')
  } else {
    // ★★★ 用**真实配置**渲染一段含行内模板语法的 markdown
    //   → 判据与产品走同一条路径（不是自己造一个 renderer）
    const { createMarkdownRenderer, resolveConfig } = await import(
      join(SITE, 'node_modules', 'vitepress', 'dist', 'node', 'index.js')
    )
    const siteConfig = await resolveConfig(SITE, 'build', 'production')
    const md = await createMarkdownRenderer(
      SITE,
      siteConfig.markdown,
      siteConfig.site.base,
      siteConfig.logger,
    )
    const probe = md.render('行内 `{{probe.value}}` 结束\n')
    check(
      '渲染层：行内代码带上了 v-pre',
      /<code[^>]*\bv-pre\b[^>]*>/.test(probe),
      `★ 没有 v-pre → Vue 会把 {{ }} 当插值 → 构建失败或内容被吞\n      实际输出：${probe.trim().slice(0, 160)}`,
    )
    check(
      '渲染层：模板语法在渲染结果里原样保留',
      probe.includes('{{probe.value}}'),
      `实际输出：${probe.trim().slice(0, 160)}`,
    )
  }
}

console.log(`\n${asserter.summary()}`)
if (asserter.counts.failed > 0) process.exit(1)
