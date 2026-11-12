/**
 * ★★★ 错误码白名单**防漂移**测试（第三十二轮新增）
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【为什么需要这个测试】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★ 原来的漏洞：
 *   `error_codes_match_shared_table` 只校验 **TS 侧白名单 ↔ Rust 侧白名单**一致，
 *   但**完全不校验「实际产生的错误码是否在白名单里」**。
 *
 *   → 后果：runner 里写了 `code: 'FOREACH_ITEM_FAILED'`，
 *     但没人把它加进白名单 → `normalizeErrorCode()` 把它归一成 `OTHER`
 *     → usage 落盘里只看到「未知错误」，
 *       而真实原因「第 2 段润色失败」**彻底消失**。
 *
 *   ★★★ 最坏的一点：**没有任何测试会变红**。
 *     两边白名单确实一致，功能测试也确实全绿 ——
 *     诊断信息就是在这种「一切正常」中丢掉的。
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【怎么做到不漏】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★ 靠**扫描源码**找出所有 `code: 'XXX'` 字面量 —— 而不是靠人记得加。
 *   人工维护「产出点 ↔ 白名单」两份清单，必然漂移；
 *   从产出点**自动提取**才能根治。
 *
 * ★ 断言的是**意图**：「凡是能作为错误码产出的字面量，必须在白名单内」
 *   —— 而不是「白名单里有几个码」。
 */

import { readdirSync, readFileSync, statSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { ERROR_CODES } from '../app/src/orchestrator/error-codes.ts'

let passed = 0
let failed = 0

function check(label: string, ok: boolean, detail = ''): void {
  if (ok) {
    passed++
    console.log(`  ✓ ${label}`)
  } else {
    failed++
    console.log(`  ✗ ${label}${detail ? `\n      ${detail}` : ''}`)
  }
}

const ORCHESTRATOR_DIR = resolve(import.meta.dirname, '../app/src/orchestrator')

/**
 * ★ 递归收集编排层所有 .ts 源文件
 *
 * ★ 为什么递归：编排层已经分了十几个模块，
 *   只扫顶层目录会漏掉子目录里的产出点。
 */
function collectTsFiles(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) {
      out.push(...collectTsFiles(full))
    } else if (entry.endsWith('.ts')) {
      out.push(full)
    }
  }
  return out
}

console.log('── §1 扫描编排层源码，找出错码产出点 ──')

const files = collectTsFiles(ORCHESTRATOR_DIR)

/**
 * ★ 扫出编排层里所有**大写码字面量**
 *
 * ★★★ 必须覆盖**全部产出形态**（第三十二轮修正）★★★
 *
 *   真实代码里的错误码有三种写法，全都要扫到：
 *     ① 直接赋值：`code: 'FOREACH_ITEM_FAILED'`
 *     ② 条件表达式：`code: isConfigFailure ? 'CONFIG_FAILED' : 'VALIDATION_FAILED'`
 *     ③ 多行数组传参：`fail(\n  'PREFLIGHT_FAILED',\n  ...)`
 *
 *   ★★ 前两版正则都只认「`code:` 紧跟引号」/「只认单行」——
 *   → 形态 ③ 一个都扫不到 → 报告显示 13 个「僵尸码」→ **虚假安全感**：
 *     测试声称「这些码没被产出」，其实只是正则没看见。
 *
 *   ★ 教训（也是本项目的通用铁律）：
 *     **校验器本身会被校验对象骗过。**
 *     所以这里改成「扫全部大写码字面量」，宁可多扫也不漏扫。
 *     多扫的代价是偶尔把非错误码的大写常量算进来（会在 §3 报告，不判失败）。
 */
const BARE_CODE = /'([A-Z][A-Z0-9_]{2,})'/g

/**
 * ★ 明确**不是错误码**的大写字面量（排除表）
 *
 * ★ 为什么需要排除表：
 *   全量扫描大写字面量会顺带捞到 HTTP 方法名、枚举值等东西
 *   （如 `llm.ts` 的 `method: 'POST'`）。
 *   → 不排除就会每次报假警，而**假警多了，测试就废了**。
 *
 * ★ 这里只列「确实不是错误码」且「确实会以大写字面量出现」的。
 *   判断标准：它是否会被当作 `error.code` 传给 normalizeErrorCode。
 */
const NOT_ERROR_CODES = new Set([
  'POST', 'GET', 'PUT', 'DELETE', 'PATCH', 'HEAD', 'OPTIONS',
])

/** 产出点 → 该码出现在哪些文件 */
const produced = new Map<string, Set<string>>()

/**
 * ★★ 剥掉注释 —— 注释里的「错误码」不是产出点 ★★
 *
 * ★ 为什么要剥：
 *   `error-codes.ts` 的注释里写着 `startsWith('BUDGET_')`，
 *   `llm.ts` 里写着 `method: 'POST'` ——
 *   这些是**说明文字**，不是错误码产出点。
 *   不剥的话每次都会报假警，久了就没人看这个测试了（狼来了）。
 *
 * ★ 剥离方式：逐行去掉行注释，以及成对的块注释起止符。
 *   （不做字符串字面量里的注释处理 —— 那些场景在错误码语境下不会出现。）
 */
function stripComments(src: string): string {
  let out = ''
  let inBlock = false
  for (const rawLine of src.split('\n')) {
    let line = rawLine
    if (inBlock) {
      const end = line.indexOf('*/')
      if (end === -1) continue
      line = line.slice(end + 2)
      inBlock = false
    }
    // 去掉块注释的起始段
    const blockStart = line.indexOf('/*')
    if (blockStart !== -1) {
      const end = line.indexOf('*/', blockStart + 2)
      if (end === -1) {
        line = line.slice(0, blockStart)
        inBlock = true
      } else {
        line = line.slice(0, blockStart) + line.slice(end + 2)
      }
    }
    // 去掉行注释
    const lineComment = line.indexOf('//')
    if (lineComment !== -1) {
      line = line.slice(0, lineComment)
    }
    out += line + '\n'
  }
  return out
}

for (const file of files) {
  const text = stripComments(readFileSync(file, 'utf8'))
  for (const cm of text.matchAll(BARE_CODE)) {
    const code = cm[1]!
    if (NOT_ERROR_CODES.has(code)) continue
    if (!produced.has(code)) produced.set(code, new Set())
    produced.get(code)!.add(file.replace(ORCHESTRATOR_DIR + '/', ''))
  }
}

console.log(`  扫描 ${files.length} 个源文件，发现 ${produced.size} 个错误码产出点`)

const whitelist = new Set(ERROR_CODES.map((c) => c.toUpperCase()))

// 允许不进入 usage 白名单的码（它们不是「错误分类」，不落盘统计）
const ALLOWED_NON_USAGE = new Set(['OK', 'SUCCESS'])

const missing: string[] = []
for (const [code, where] of produced) {
  if (ALLOWED_NON_USAGE.has(code)) continue
  if (!whitelist.has(code)) {
    missing.push(`${code}（出现于 ${[...where].join('、')}）`)
  }
}

console.log('')
console.log('── §2 每个产出点都必须在白名单内 ──')

check(
  `所有产出点都在白名单内（发现 ${produced.size} 个）`,
  missing.length === 0,
  missing.length > 0
    ? `以下错误码不在 error-codes.json 里，会被归一成 OTHER，诊断信息丢失：\n      - ${missing.join('\n      - ')}`
    : '',
)

if (missing.length > 0) {
  console.log('')
  console.log('  ★ 修法：把缺失的码加到 app/src/orchestrator/error-codes.json 的 codes 里，')
  console.log('    同时加到 app/src-tauri/src/commands.rs 的 USAGE_ERROR_CODE_WHITELIST。')
}

// ─────────────────────────────────────────────────────────────
console.log('')
console.log('── §3 反向检查：白名单里的码不能是「僵尸码」 ──')

// 白名单里的码如果没有任何产出点，说明它要么是历史残留，要么写错了名字。
// 僵尸码不会造成功能故障，但会让「白名单 = 实际产出集合」这个不变式失效，
// 让人误以为白名单就是完整的错误目录。
const allProduced = new Set(produced.keys())
const zombies = ERROR_CODES.filter(
  (c) => c !== '' && c !== 'OTHER' && !allProduced.has(c),
)

console.log(`  僵尸码（白名单里有但没有产出点）：${zombies.length} 个`)
if (zombies.length > 0) {
  console.log(`    ${zombies.join(', ')}`)
}
console.log('  ℹ 僵尸码本身不致故障（白名单允许多留），此处只报告不判定失败。')

// ─────────────────────────────────────────────────────────────
console.log('')
console.log('── §4 白名单归一化行为 ──')

const { normalizeErrorCode } = await import('../app/src/orchestrator/error-codes.ts')

check(
  '白名单内的码原样保留',
  normalizeErrorCode('FOREACH_ITEM_FAILED') === 'FOREACH_ITEM_FAILED',
)
check(
  '白名单外的码归一成 OTHER',
  normalizeErrorCode('TOTALLY_MADE_UP') === 'OTHER',
)
check(
  '空码保持为空（不是 OTHER）',
  normalizeErrorCode('') === '',
)
check(
  '小写码能归一化到大写',
  normalizeErrorCode('foreach_item_failed') === 'FOREACH_ITEM_FAILED',
)

console.log('')
console.log('══════════════════════════════════════════════════════════════')
console.log(`通过 ${passed} · 失败 ${failed}`)
console.log('══════════════════════════════════════════════════════════════')

if (failed > 0) {
  console.log('')
  console.log('✗ 有错误码产出点不在白名单内 —— usage 统计会丢诊断信息')
  process.exit(1)
}
console.log('✓ 全部通过')
