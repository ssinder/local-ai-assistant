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
  // ★★★★★ 第五十轮新增：'NFKC'（Unicode 规范化形式名）★★★★★
  //
  //   ★★ 为什么它会进来：
  //     扫描器扫的是「所有大写字符串字面量」（宁可多扫也不漏扫），
  //     而 `pdf-tools.ts` 里有 `ch.normalize('NFKC')` ——
  //     'NFKC' 是 Unicode 规范化形式名，**不是错误码**。
  //   → 它被误判成「错误码产出点」→ 守卫变红。
  //
  //   ★★ 为什么加进排除表而不是改代码：
  //     「多扫的代价」就是这个 —— 排除表正是为它准备的。
  //     （把代码改成 `'NF' + 'KC'` 只会让代码更丑，
  //       而且下一个 Unicode 规范化名又会撞上。）
  //
  //   ★★ 更一般的教训：
  //     「大写字符串字面量 ≈ 错误码」是**启发式**，
  //     任何新的大写常量都会撞上 → 排除表要**持续维护**。
  'NFKC',
  // ★ Unicode 的其它规范化形式名（同一类，防未来撞上）
  'NFC', 'NFD', 'NFKD',
])

// ★★★★ 第五十轮新增：把「技术术语黑名单」接进排除表 ★★★★
//
// ★★★ 为什么（实测踩到）：
//   `scenario-contract.ts` 的技术术语黑名单里有
//   `TOKEN` / `Q4_K_M` / `GGUF` —— 它们是**全大写字符串字面量**，
//   于是被这个扫描器捞出来当成「疑似错误码」→ 守卫变红。
//   → 而它们根本不是错误码，是**要禁止出现在界面上的词**。
//
// ★★ 修法的关键：**从唯一真相源读**，而不是在这里再抄一份 ——
//   抄一份 = 又一处会漂移的地方（改了术语黑名单，忘了这里 → 假警回来）。
//   → 动态 import 那个列表。
//
// ★★★ 更一般的教训：**同一个字符串在不同语义下不是同一件事** ——
//   「TOKEN」在错误码语境是码，在术语语境是词。
//   → 两边都要知道对方的存在。
{
  const { BANNED_TERMS } = await import(
    '../app/src/orchestrator/scenario-contract.ts'
  )
  for (const t of BANNED_TERMS) NOT_ERROR_CODES.add(t)
}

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
//
// ★★★★ 第四十轮：**从「只报告」改成「硬失败」** ★★★★
//
// ★★★ 为什么这一条必须硬失败（这是审计报告 B9/D6 项）：
//   原来的实现只 `console.log` 僵尸码数量，**不判定失败** ——
//   → 于是「白名单里有 6 个永远不会被产出的码」这件事
//     在 CI 里是**绿的**，连续好几轮都没人发现。
//   → 后果：诊断面板备好的「工具执行失败」「模型调用出错」「超时了」
//     中文文案**永远不会出现** —— 用户看到的失败原因被归一成
//     `STEP_EXCEPTION`（「某一步执行出错」），
//     而「能自诊断」变成了「不能自诊断」。
//
// ★★★ 为什么僵尸码是**真问题**而不是「白名单允许多留」：
//   白名单的语义是「**这批码会被真实产出**」。
//   一个僵尸码意味着：
//     ① 它在白名单里占位 → usage 统计里永远不会有这一类
//     ② 诊断面板为它准备了文案 → 但永远不会被用到
//     ③ 更糟：某个**本该**产出它的代码路径没产出它
//        （比如工具抛错被压成 STEP_EXCEPTION）——
//        这才是真正要修的东西，僵尸码只是它的**症状**。
//
// ★★ 所以这里的判定是：**僵尸码必须为 0**。
//   新增一个码却忘了接线 → 立刻红。
//   这比「写一份基线数字」强 —— 基线需要人来记得更新，
//   而「新增即红」不需要任何人记得任何事。
const allProduced = new Set(produced.keys())
const zombies = ERROR_CODES.filter(
  (c) => c !== '' && c !== 'OTHER' && !allProduced.has(c),
)

console.log(`  僵尸码（白名单里有但没有产出点）：${zombies.length} 个`)
if (zombies.length > 0) {
  console.log(`    ${zombies.join(', ')}`)
}
console.log('  ★ 僵尸码必须为 0 —— 白名单的语义是「这批码会被真实产出」。')
console.log('  ★ 僵尸码的存在通常意味着某个该产出它的代码路径没产出它。')

check(
  '白名单里没有僵尸码（每个码都有真实产出点）',
  zombies.length === 0,
  zombies.length > 0
    ? `以下码在白名单里但没有任何产出点：\n      - ${zombies.join('\n      - ')}\n` +
      `      → 要么把产出点接上（推荐），要么从 error-codes.json 里删掉。\n` +
      `      → 注意：diagnostic-view.ts 里为它们准备的中文文案也会变成死代码。`
    : '',
)

// ─────────────────────────────────────────────────────────────
console.log('')
console.log('── §3.5 反向检查：诊断文案不能有孤儿 ──')

// ★★★★ 第四十轮新增：diagnostic-view.ts 的 ERROR_LABELS 与白名单必须**双向覆盖** ★★★★
//
// ★★★ 为什么这是**另一个**方向的漂移：
//   §3 查的是「白名单里的码有没有产出点」；
//   这里查的是「诊断文案里的码有没有在白名单里」。
//   两边各自漏一个方向，就会出现：
//     - 白名单有码、文案没有 → 用户看到裸英文码（小白看不懂）
//     - 文案有码、白名单没有 → 归一成 OTHER，但面板显示中文 → 口径不一致
//
// ★★★ 为什么这个方向此前**完全没人查**：
//   因为「文案表」与「白名单」是两份独立维护的清单，
//   而项目铁律说「白名单是一份表，两边读同一份字节」——
//   但**诊断文案**从来没有被纳入那份表的约束。
const diagSrc = readFileSync(
  resolve(ORCHESTRATOR_DIR, 'diagnostic-view.ts'),
  'utf8',
)
// 提取 ERROR_LABELS 块里的键
const labelsBlock = diagSrc.match(/const ERROR_LABELS[^=]*=\s*\{([\s\S]*?)\n\}/)
const labelCodes = new Set<string>()
if (labelsBlock?.[1]) {
  for (const m of labelsBlock[1].matchAll(/^\s*([A-Z][A-Z0-9_]{2,})\s*:/gm)) {
    labelCodes.add(m[1]!)
  }
}

const labelNotInWhitelist = [...labelCodes].filter((c) => !whitelist.has(c))
check(
  `诊断文案里的码都在白名单内（${labelCodes.size} 条文案）`,
  labelNotInWhitelist.length === 0,
  labelNotInWhitelist.length > 0
    ? `以下文案对应的码不在白名单里：${labelNotInWhitelist.join('、')}\n` +
      `      → 归一化时它们会被压成 OTHER，但面板显示的是具体中文 —— 口径不一致。`
    : '',
)

const whitelistNoLabel = ERROR_CODES.filter(
  (c) => c !== '' && c !== 'OTHER' && !labelCodes.has(c),
)
check(
  '白名单里的码都有中文文案（小白不能看到裸英文码）',
  whitelistNoLabel.length === 0,
  whitelistNoLabel.length > 0
    ? `以下码没有中文文案：${whitelistNoLabel.join('、')}\n` +
      `      → 用户会看到裸英文错误码。`
    : '',
)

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
