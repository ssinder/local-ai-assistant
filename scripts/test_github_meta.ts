/**
 * ★★★★★ 守卫：`.github/` 下**所有** YAML 的可解析性（第五十二轮新增）★★★★★
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【要守什么】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★★ 实测踩到的真缺陷（**就在这次改造里抓到的**）：
 *
 *   `.github/ISSUE_TEMPLATE/windows_acceptance.yml` 第 53 行：
 *
 *       label: `--list-devices` 的输出
 *                 ^ 反引号开头 → YAML 的「保留字符」
 *
 *   → `yaml.safe_load` 直接报错：
 *       Plain value cannot start with reserved character ` at line 53
 *   → Node 的 yaml 包同样报错
 *
 *   ★★★ 为什么这个缺陷特别严重：
 *     ① 它是**专门用来招募 Windows 验收者**的模板 ——
 *        而 Windows 验收是本项目当前**最大的空白**（核心主张只有公式外推）
 *     ② 模板渲染不出来 → **没人能通过它提 Windows 验收 issue**
 *        → 整个「靠社区补实测」的计划被一个反引号卡住
 *     ③ **没有任何守卫会抓它** —— 见下
 *
 * ★★★★ 为什么既有守卫没抓到（**这是重点**）：
 *
 *   `test_workflow_yaml.ts` 只扫 `.github/workflows/`：
 *
 *       const WF_DIR = join(ROOT, '.github', 'workflows')   // ← 只有这一个目录
 *       const files = readdirSync(WF_DIR).filter(...)
 *
 *   → `.github/ISSUE_TEMPLATE/`、`dependabot.yml`、`FUNDING.yml`
 *     **全部在守卫的视野之外**
 *   → 而这些文件里，**恰好就是最容易写出 YAML 语法错的地方**
 *     （issue 模板的 label/description 是自由文本 → 随手写反引号、冒号、换行）
 *
 *   ★ 这是一个典型的「**守卫的名字 ≠ 守卫做的事**」：
 *     它叫「workflow YAML 守卫」，就只管 workflow。
 *     → 解法不是改名，是**扩大扫描面**。
 *
 * ★★ 判据设计（对应记忆里的铁律）：
 *   「本地能解析」≠「GitHub 能接受」——所以这里**只断言解析**，
 *   结构语义（如 issue 模板的 body 字段）交给 GitHub 自己验。
 *   但**解析失败必须当场红** —— 因为 GitHub 对无效 YAML 的处理是
 *   **静默不渲染**，用户看到的是「没有这个模板」，而不是任何报错。
 *
 * ★★ 为什么用 Node 的 yaml 而不是 Python：
 *   macOS runner 没装 PyYAML（实测），Python 路径在 CI 上会挂。
 *   `yaml` 是 app/package.json 的正式依赖 → 零外部依赖。
 */

import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { createAsserter } from './test_assert.ts'
// ★★★ 用 Node 的 yaml 包解析，**不依赖 Python** ★★★
//
// ★★★★ 实测踩到（CI 的 macOS runner 上失败）：
//   `ModuleNotFoundError: No module named 'yaml'`
//   → macOS runner 的 Python **没装 PyYAML**（ubuntu 有）
//   → 同一份代码在两个 runner 上行为不同 → 又一个「环境差异」盲区。
//
// ★★ 改用 Node 的解法（更好）：
//   · `yaml` 是 app/package.json 的**正式依赖**（^2.9.1）
//   · 守卫跑在 app/ 下 → 直接 import，**零外部依赖**
//   → 不再受「某个 runner 缺某个 Python 模块」影响
import { parse as parseYamlText, parseDocument } from '../app/node_modules/yaml/dist/index.js'

/**
 * ★ 解析成 **CST**（保留标量类型）而不是直接取值。
 *
 * ★ 为什么需要 CST：
 *   解析后的值**丢掉了「这个字符串当时是什么写法」** ——
 *   `label: "x"` 与 `label: \`x\`` 解析后都是字符串 `'x'`，
 *   但前者合法、后者是语法错。
 *   → 只有 CST 里的 `type` 字段（PLAIN / QUOTE_DOUBLE / BLOCK_LITERAL…）
 *     才能区分它们。
 */
function parseYamlDocument(text: string): unknown {
  return parseYamlDocumentImpl(text)
}

// ★ 直接透传，避免在上面的函数里再包一层导致类型丢失
function parseYamlDocumentImpl(text: string): unknown {
  return parseDocument(text).contents
}

const ROOT = resolve(import.meta.dirname, '..')
const GH_DIR = join(ROOT, '.github')

const asserter = createAsserter()
const check = asserter.check

/**
 * ★ 递归收集 `.github/` 下所有 YAML 文件。
 *
 * ★ 为什么要递归而不是只列一层：
 *   `.github/ISSUE_TEMPLATE/` 是**子目录** —— 正是它藏了那个破模板。
 *   只扫一层 = 守卫的视野里根本没有 issue 模板。
 */
function collectYaml(dir: string): string[] {
  const out: string[] = []
  let entries: string[]
  try {
    entries = readdirSync(dir)
  } catch {
    return out
  }
  for (const name of entries) {
    const p = join(dir, name)
    let isDir = false
    try {
      isDir = statSync(p).isDirectory()
    } catch {
      continue
    }
    if (isDir) {
      out.push(...collectYaml(p))
    } else if (name.endsWith('.yml') || name.endsWith('.yaml')) {
      out.push(p)
    }
  }
  return out
}

// ─────────────────────────────────────────────────────────────
// §1 扫描面：`.github/` 下所有 YAML 都能被解析
// ─────────────────────────────────────────────────────────────

console.log('\n§1 .github/ 下所有 YAML 都能被解析')

const yamlFiles = collectYaml(GH_DIR).sort()

check(
  '扫描到了 .github 下的 YAML 文件',
  yamlFiles.length > 0,
  `实际扫到 ${yamlFiles.length} 个`,
)

// ★★★ 判据必须**锁到扫描结果**，不能只断言「解析成功」——
//   如果扫描逻辑坏了（路径写错、递归写错），会导致「扫到 0 个 → 全部通过」
//   → **假绿**。所以先断言「扫到了关键的几类文件」。
check(
  '扫描面覆盖了 workflows 目录',
  yamlFiles.some((f) => f.includes(join('.github', 'workflows'))),
  `扫到 ${yamlFiles.length} 个文件`,
)
check(
  '扫描面覆盖了 ISSUE_TEMPLATE 目录',
  yamlFiles.some((f) => f.includes(join('.github', 'ISSUE_TEMPLATE'))),
  '★ 这一条就是原守卫的盲区 —— 它只扫 workflows',
)

let failed = 0
// ★ 记住哪些文件解析失败 → §2 要**跳过**它们（否则会二次抛异常导致守卫崩溃）
const parseFailed = new Set<string>()
for (const f of yamlFiles) {
  const rel = relative(ROOT, f)
  try {
    parseYamlText(readFileSync(f, 'utf8'))
    check(`${rel} 能被 YAML 解析`, true)
  } catch (e) {
    failed++
    parseFailed.add(f)
    check(
      `${rel} 能被 YAML 解析`,
      false,
      // ★ 报错信息要给出**行号与列号**，否则作者得自己二分找
      (e as Error).message.slice(0, 300),
    )
  }
}

check('没有 YAML 解析失败', failed === 0, `${failed} 个文件解析失败`)

// ─────────────────────────────────────────────────────────────
// §2 issue 模板的关键结构（GitHub 侧的隐性契约）
// ─────────────────────────────────────────────────────────────

console.log('\n§2 issue 模板的关键结构')

// ★ GitHub 的 issue 表单模板**必须**有 name + body；
//   缺 name → 模板不出现在选择列表；缺 body → 表单是空的。
//   这类问题**解析器抓不到**（YAML 完全合法），但 GitHub 会静默不工作。
const ISSUE_TPL_DIR = join(GH_DIR, 'ISSUE_TEMPLATE')
const tplFiles = yamlFiles.filter((f) => f.startsWith(ISSUE_TPL_DIR))

check('至少有一个 issue 模板', tplFiles.length > 0, `扫到 ${tplFiles.length} 个`)

for (const f of tplFiles) {
  const rel = relative(ROOT, f)
  const base = rel.split('/').pop() ?? rel

  // ★★★★ 实测踩到：§1 已经报过解析失败的文件，§2 再 `parseYamlText` 会
  //   **直接抛异常**（yaml 包在遇到保留字符时是 throw，不是返回 error）→
  //   → 守卫**崩溃**（栈直接打到 stderr）→ 退出码虽然非 0，
  //   → 但**后续所有检查都没跑** → 一次只报一个错，作者得反复提交试。
  //
  //   → 解法：§1 记下哪些文件解析失败，§2 **跳过它们**。
  //   → 判据只对「能解析的文件」生效 —— 这才是「守卫不许越权」。
  if (parseFailed.has(f)) {
    check(`${base} 能被 YAML 解析（§2 前提）`, false, '★ §1 已报解析失败，本节跳过')
    continue
  }

  const doc = parseYamlText(readFileSync(f, 'utf8')) as Record<string, unknown>

  // config.yml 是**配置**文件，结构要求完全不同 → 单独判
  if (base === 'config.yml') {
    check(
      'config.yml 有 blank_issues_enabled 字段',
      typeof doc.blank_issues_enabled === 'boolean',
      '★ 缺了它，GitHub 会用「必须选模板」的默认行为 —— 用户想随便开个 issue 都不行',
    )
    continue
  }

  check(`${base} 有 name 字段`, typeof doc.name === 'string' && doc.name.length > 0)
  check(
    `${base} 有 description 字段`,
    typeof doc.description === 'string' && doc.description.length > 0,
  )
  check(`${base} 有 body 字段`, Array.isArray(doc.body) && doc.body.length > 0)

  // ★ body 的每一项都必须是 {type, ...}，且 type 是 GitHub 认识的那些
  const body = (doc.body ?? []) as Array<Record<string, unknown>>
  const KNOWN = new Set([
    'markdown',
    'input',
    'textarea',
    'dropdown',
    'checkboxes',
    'markdown',
  ])
  const unknownTypes = body
    .map((b) => b.type)
    .filter((t): t is string => typeof t === 'string' && !KNOWN.has(t))
  check(
    `${base} 的 body 没有未知字段类型`,
    unknownTypes.length === 0,
    unknownTypes.length > 0 ? `未知类型：${unknownTypes.join(', ')}` : undefined,
  )

  // ★★★ 关键的一条：**未加引号的自由文本里含反引号 / 冒号 / 井号**
  //   → 这正是 windows_acceptance.yml 的真实病因。
  //   → 这里做**针对性判据**：扫所有字符串值里「以反引号开头」的情况。
  //   → 但正文（description）里出现反引号是**合法的**（只要不是 value 开头）。
  //   → 所以只查「**整个标量以反引号开头**」这种形态 —— 那必然是语法错。
  //
  // ★★★★ 实测踩到的假阳性（**这次就踩了**）：
  //   第一版判据是「扫解析后的字符串值」→ 结果把**块标量**里的反引号也报出来了：
  //
  //     description: |
  //       `--list-devices` 的输出
  //
  //   → 这在 YAML 里**完全合法**（块标量内容原样保留，反引号无特殊含义）
  //   → 但我的判据说「以反引号开头」→ 误报
  //   → **违反「守卫不许越权」**：它会拦下完全无辜的模板。
  //
  // ★ 解法（用 yaml 包的 CST 而不是解析后的值）：
  //   CST 保留了每个节点的**标量类型**：
  //     PLAIN         → 无引号标量（`label: \`x\`` 会被解析器直接拒绝）
  //     QUOTE_DOUBLE  → 双引号（安全）
  //     QUOTE_SINGLE  → 单引号（安全）
  //     BLOCK_LITERAL → `|` 块标量（安全，内容原样保留）
  //   → 只在 **PLAIN** 类型上检查 → **零假阳性**
  //   → 而且 PLAIN 标量以反引号开头本来就**过不了解析器**，所以这条
  //     实际上是一道**第二道防线**（万一有人放宽解析器严格度，它还能兜住）。
  const backtickStarts: string[] = []
  const walkCst = (node: unknown, path: string) => {
    if (!node || typeof node !== 'object') return
    const n = node as {
      type?: string
      value?: unknown
      items?: unknown[]
      pairs?: Array<{ key?: unknown; value?: unknown }>
    }
    // ★ 只看**纯量**节点，且必须是 PLAIN（无引号）
    if (typeof n.value === 'string' && n.type === 'PLAIN') {
      if (n.value.trimStart().startsWith('`')) backtickStarts.push(path)
    }
    if (Array.isArray(n.items)) {
      n.items.forEach((x, i) => walkCst(x, `${path}[${i}]`))
    }
    if (Array.isArray(n.pairs)) {
      n.pairs.forEach((pr, i) => {
        walkCst(pr.key, `${path}[${i}].key`)
        walkCst(pr.value, `${path}[${i}].value`)
      })
    }
  }
  walkCst(parseYamlDocument(readFileSync(f, 'utf8')), base)
  check(
    `${base} 没有「以反引号开头」的无引号标量`,
    backtickStarts.length === 0,
    backtickStarts.length > 0 ? `位置：${backtickStarts.join(', ')}` : undefined,
  )
}

// ─────────────────────────────────────────────────────────────
// §3 社区基建的存在性（不是「有就行」，是「结构对」）
// ─────────────────────────────────────────────────────────────

console.log('\n§3 社区基建文件')

/**
 * ★ 为什么要守「文件存在」：
 *   这些文件是 GitHub 社区健康度的**公开信号** ——
 *   外部用户判断「这项目会不会长期维护」时，看的就是它们。
 *   缺一个不影响功能，但影响**信任**。
 *
 * ★ 但**只断言存在**是不够的 —— 一个空文件也算「存在」。
 *   → 所以每条都断言「有实际内容」。
 */
const REQUIRED_META: Array<[string, string]> = [
  ['PULL_REQUEST_TEMPLATE.md', '.github'],
  ['CODE_OF_CONDUCT.md', '.github'],
  ['GOVERNANCE.md', '.github'],
  ['ROADMAP.md', '.github'],
  ['CONTRIBUTING.md', ''],
  ['LICENSE', ''],
  ['SECURITY.md', ''],
]

for (const [name, sub] of REQUIRED_META) {
  const p = sub ? join(ROOT, sub, name) : join(ROOT, name)
  let content = ''
  try {
    content = readFileSync(p, 'utf8')
  } catch {
    content = ''
  }
  check(
    `${name} 存在且有实质内容`,
    content.trim().length > 200,
    content.trim().length > 0
      ? `只有 ${content.trim().length} 字符 —— 可能是占位`
      : '文件不存在',
  )
}

// ★★ 路线图里必须**有状态标记** —— 一份没有状态列的路线图
//   等于没写（用户无法判断"这件事排到哪了"）。
const roadmap = readFileSync(join(GH_DIR, 'ROADMAP.md'), 'utf8')
check(
  'ROADMAP.md 含有状态标记',
  /✅|🚧|📋|💭/.test(roadmap),
  '★ 路线图要能回答「这件事排到哪了」',
)

// ★ 行为准则里必须有**执行方式** —— 否则准则不可执行，等于装饰。
const coc = readFileSync(join(GH_DIR, 'CODE_OF_CONDUCT.md'), 'utf8')
check(
  'CODE_OF_CONDUCT.md 说明了怎么报告违规',
  /报告|report|开\s*issue/i.test(coc),
  '★ 准则要能被执行 —— 得告诉人往哪报告',
)

console.log(`\n${asserter.summary()}`)
// ★ 守卫自己必须能「失败退出」—— 否则 CI 里它只是打印一行。
if (asserter.counts.failed > 0) process.exit(1)
