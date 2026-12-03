/**
 * ★★★★★ 守卫：文档站的**内部链接**与**结构**（第五十二轮新增）★★★★★
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【要守什么】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★ 为什么文档站需要自己的守卫：
 *
 *   VitePress **不会**因为死链而构建失败 ——
 *   一个指向不存在页面的链接，**构建照样通过**，只是渲染成一段普通文本。
 *   → 用户点进去发现是空的 → 「这文档质量不行」的印象就留下了。
 *
 *   ★ 而这正是本项目记忆里那条铁律的另一个变体：
 *     「**过期的 ❌ 比没有 ❌ 更危险**」
 *     → 这里的版本：「**死链比没写链接更危险**」
 *     → 因为它让人以为「点这里能看到」，点进去什么都没有。
 *
 * ★★ 什么类型的链接会死：
 *   ① 站内路由写错（`/guide/foo` 但文件叫 `foo.md` 在别的目录）
 *   ② 文件改名后没同步导航/侧栏
 *   ③ 从 `docs/` 复制到 `docs-site/` 后**相对路径失效**
 *      → ★★★ 这是本次迁移的真实风险点：
 *        `docs/xxx.md` 里的 `](../research/foo.md)` 在站内是死的
 *   ④ 侧栏/导航指向的页面不存在
 *
 * ★★ 判据设计：
 *   ① **站内链接**必须能在站点里找到对应页面（按 VitePress 的路由规则推导）
 *   ② **导航与侧栏**里的每个条目都必须有对应页面
 *   ③ **不扫外链**（网络不可靠，且外链失效不是我们能控制的）
 *   ④ **不扫锚点**（锚点由 VitePress 生成，容易误报）
 *
 * ★★★ 关键：判据必须**锁定到真实的路由推导**，不能靠"文件存在"近似 ——
 *   VitePress 的路由规则是：
 *     `foo/bar.md`  →  `/foo/bar`
 *     `foo.md`      →  `/foo`
 *     `index.md`    →  `/`
 *   → 用同一套规则**推导**，再用它**校验链接** → 判据与实现同源，不会假绿。
 */

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { createAsserter } from './test_assert.ts'

const ROOT = resolve(import.meta.dirname, '..')
const SITE = join(ROOT, 'docs-site')

const asserter = createAsserter()
const check = asserter.check

// ─────────────────────────────────────────────────────────────
// §1 站点目录存在
// ─────────────────────────────────────────────────────────────

console.log('\n§1 文档站结构')

check('docs-site 目录存在', existsSync(SITE))
if (!existsSync(SITE)) {
  console.log(`\n${asserter.summary()}`)
  process.exit(1)
}

/** 递归收集所有 .md 文件（不含 node_modules） */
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
      isDir = statSync(p).isDirectory()
    } catch {
      continue
    }
    if (isDir) out.push(...collectMd(p))
    else if (name.endsWith('.md')) out.push(p)
  }
  return out
}

const mdFiles = collectMd(SITE).sort()
check('文档站有 markdown 页面', mdFiles.length > 0, `扫到 ${mdFiles.length} 个`)

/**
 * ★★★ VitePress 路由推导（判据的真相源）★★★
 *
 * `docs-site/foo/bar.md` → `/foo/bar`
 * `docs-site/foo.md`     → `/foo`
 * `docs-site/index.md`   → `/`
 */
function routeOf(mdPath: string): string {
  const rel = relative(SITE, mdPath).replace(/\\/g, '/')
  const noExt = rel.replace(/\.md$/, '')
  if (noExt === 'index') return '/'
  if (noExt.endsWith('/index')) return '/' + noExt.slice(0, -'/index'.length)
  return '/' + noExt
}

const routes = new Set(mdFiles.map(routeOf))
check('推导出了路由', routes.size > 0, `共 ${routes.size} 条`)

// ★★ 关键：首页必须在（否则 `/` 404）
check('首页路由 / 存在', routes.has('/'))

/**
 * ★★★ 页面内引用的**其它 md 文件**（跨页链接）→ 站内路由
 *
 * VitePress 支持 `[文字](./other.md)` 与 `[文字](../x/y.md)` 两种写法，
 * 都会转成站内路由。
 */
function resolveMdLink(fromFile: string, href: string): string | null {
  // 只处理以 .md 结尾的链接
  if (!href.endsWith('.md')) return null
  // 去掉锚点与查询串
  const clean = href.split('#')[0].split('?')[0]
  const target = resolve(dirname(fromFile), clean)
  if (!existsSync(target)) return 'MISSING_FILE'
  return routeOf(target)
}

// ─────────────────────────────────────────────────────────────
// §2 页面内的站内链接
// ─────────────────────────────────────────────────────────────

console.log('\n§2 页面内的站内链接')

const DEAD: Array<{ file: string; href: string; why: string }> = []
let linkCount = 0

for (const f of mdFiles) {
  const rel = relative(SITE, f)
  const text = readFileSync(f, 'utf8')
  // 去掉代码块（``` 围栏），避免把示例里的路径当成真链接
  const stripped = text.replace(/```[\s\S]*?```/g, '')

  const mdLinkRe = /\[[^\]]*\]\(([^)\s]+)\)/g
  let m: RegExpExecArray | null
  while ((m = mdLinkRe.exec(stripped)) !== null) {
    const href = m[1] ?? ''
    linkCount++

    // 外链 / 锚点 / 邮件 → 跳过
    if (/^(https?:|mailto:|#)/.test(href)) continue

    // ★ 指向仓库根目录的相对链接（../xxx）→ 站内无法访问
    //   这类是**迁移遗留**，必须改成 GitHub 绝对地址或站内路由
    if (href.startsWith('../')) {
      DEAD.push({
        file: rel,
        href,
        why: '指向仓库根/子目录 —— 站内无法访问，应改为站内路由或 GitHub 绝对地址',
      })
      continue
    }

    // 指向 .md 的 → 推导路由并校验
    const resolved = resolveMdLink(f, href)
    if (resolved === 'MISSING_FILE') {
      DEAD.push({ file: rel, href, why: '目标 .md 文件不存在' })
    } else if (resolved && !routes.has(resolved)) {
      DEAD.push({ file: rel, href, why: `推导出的路由 ${resolved} 不在站点里` })
    }
  }
}

check('扫到了一些站内链接', linkCount > 0, `共 ${linkCount} 条链接`)
check(
  '没有指向仓库根的相对链接（迁移遗留）',
  DEAD.filter((d) => d.why.includes('仓库根')).length === 0,
  DEAD.filter((d) => d.why.includes('仓库根'))
    .slice(0, 5)
    .map((d) => `${d.file} → ${d.href}`)
    .join('\n      '),
)
check(
  '没有死链',
  DEAD.length === 0,
  DEAD.slice(0, 10).map((d) => `${d.file} → ${d.href}（${d.why}）`).join('\n      '),
)

// ─────────────────────────────────────────────────────────────
// §3 绝对站内路由链接（/guide/xxx 这种）
// ─────────────────────────────────────────────────────────────

console.log('\n§3 绝对路由链接')

const badAbs: string[] = []
for (const f of mdFiles) {
  const rel = relative(SITE, f)
  const text = readFileSync(f, 'utf8').replace(/```[\s\S]*?```/g, '')
  const absRe = /\[[^\]]*\]\((\/[^)\s#]*)\)/g
  let m: RegExpExecArray | null
  while ((m = absRe.exec(text)) !== null) {
    const href = m[1] ?? ''
    // ★ VitePress 的 cleanUrls：路由不带 .html
    const route = href.replace(/\/$/, '') || '/'
    if (!routes.has(route)) {
      badAbs.push(`${rel} → ${href}`)
    }
  }
}
check('没有指向不存在页面的绝对路由', badAbs.length === 0, badAbs.slice(0, 10).join('\n      '))

// ─────────────────────────────────────────────────────────────
// §4 导航与侧栏的条目必须都有对应页面
// ─────────────────────────────────────────────────────────────

console.log('\n§4 导航与侧栏')

const cfgPath = join(SITE, '.vitepress', 'config.ts')
check('配置文件存在', existsSync(cfgPath))

if (existsSync(cfgPath)) {
  const cfg = readFileSync(cfgPath, 'utf8')
  // ★ 从 config.ts 里抽出所有 link: '/xxx'
  const linkRe = /link:\s*'(\/[^']*)'/g
  let m: RegExpExecArray | null
  const cfgLinks: string[] = []
  while ((m = linkRe.exec(cfg)) !== null) {
    const href = m[1] ?? ''
    if (href.startsWith('http')) continue
    cfgLinks.push(href)
  }
  check('配置里抽到了导航/侧栏链接', cfgLinks.length > 0, `共 ${cfgLinks.length} 条`)

  const missing = cfgLinks.filter((l) => {
    const route = l.replace(/\/$/, '') || '/'
    return !routes.has(route)
  })
  check(
    '导航/侧栏的每个条目都有对应页面',
    missing.length === 0,
    missing.length > 0 ? `缺页面：${missing.join(', ')}` : undefined,
  )
}

// ─────────────────────────────────────────────────────────────
// §5 每页都要有 frontmatter title
// ─────────────────────────────────────────────────────────────

console.log('\n§5 页面元信息')

const noTitle: string[] = []
for (const f of mdFiles) {
  const rel = relative(SITE, f)
  const text = readFileSync(f, 'utf8')
  // ★ 首页用 layout: home，不需要 title（VitePress 从 config 取）
  if (/layout:\s*home/.test(text)) continue
  if (!/^---\n[\s\S]*?\btitle:/.test(text)) {
    noTitle.push(rel)
  }
}
check(
  '每个页面都有 frontmatter title',
  noTitle.length === 0,
  noTitle.length > 0 ? `缺 title：${noTitle.join(', ')}` : undefined,
)

console.log(`\n${asserter.summary()}`)
if (asserter.counts.failed > 0) process.exit(1)
