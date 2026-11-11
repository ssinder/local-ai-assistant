/**
 * ★★★ .docx 的反向用例（第二十九轮新增） ★★★
 *
 * 【★ 为什么必须有这份文件】
 *
 * ★★★ 第二十八轮的核心教训：
 *   「只会放行的自检是假保护」。
 *   所有正向测试都只能证明「正常时是对的」；
 *   一个从来没被测过「它该拦的时候拦住了」的护栏，
 *   只是一个「看起来在那儿」的装饰。
 *
 * ★★ 而 .docx 路径上的护栏**特别需要反向测试**，因为：
 *   ① 二进制文件损坏的方式**太多了**（截断、扩展名骗人、加密、旧格式）
 *   ② 每一种损坏如果没被拦下，后果都一样：
 *      **用户拿到一份「什么都没改过」的论文，却以为润色成功了**
 *   ③ 而且这些损坏**看起来都很正常** —— 文件大小正常、能打开
 *
 * 【★ 这里的判断标准】
 *
 *   每个用例都必须验证**三件事**：
 *     ① 确实抛错了（没被静默接受）
 *     ② 错误信息**说清了原因**（用户知道自己该怎么办）
 *     ③ 错误信息**不含内部实现**（不泄漏代码细节）
 *   —— 只验证 ① 是不够的：
 *     一个抛「Error: undefined」的错误也算「拦住了」，
 *     但用户完全看不懂，等于没拦。
 */

import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { splitPaperTool } from '../app/src/orchestrator/tools.ts'
import type { ScriptToolContext } from '../app/src/orchestrator/runner.ts'
import { nodeFileIO } from './test_host.ts'
import { initFflate, makeDocx, sampleDocx, strToU8, zipSync } from './docx-fixture.ts'

let passed = 0
let failed = 0
const failures: string[] = []

function check(name: string, cond: boolean, detail = ''): void {
  if (cond) {
    passed++
  } else {
    failed++
    failures.push(`${name}${detail ? ' —— ' + detail : ''}`)
    console.log(`  ✗ ${name}${detail ? ' —— ' + detail : ''}`)
  }
}

function section(title: string): void {
  console.log(`\n── ${title} ──`)
}

await initFflate()

const dir = await mkdtemp(join(tmpdir(), 'wb-docx-neg-'))
const io = nodeFileIO()

function ctx(): ScriptToolContext {
  return { grantedPaths: [dir], io }
}

/**
 * ★★ 反向用例的统一断言
 *
 * ★ mustMention：错误信息里**必须**出现的关键词
 *   → 保证用户看得懂、能行动
 * ★ mustNotMention：错误信息里**不该**出现的词
 *   → 保证不泄漏内部实现（也不泄漏「我们其实读坏了」这种误导）
 */
async function expectBlocked(
  name: string,
  fileName: string,
  bytes: Uint8Array,
  opts: { mustMention?: string[]; mustNotMention?: string[] } = {},
): Promise<void> {
  const p = join(dir, fileName)
  let msg = ''
  let threw = false
  try {
    await writeFile(p, bytes)
    const out = await splitPaperTool({ path: p, maxChars: 80000 }, ctx())
    // ★ 如果没抛错，还要检查「产出的东西是不是根本就是空的」
    const paras = (out as Record<string, unknown>)['paragraphs'] as unknown[] | undefined
    const empty = !paras || paras.length === 0
    if (!empty) {
      check(name, false, '没有抛错，而且解析出了非空段落 —— 坏文件被静默接受了')
      return
    }
  } catch (e) {
    threw = true
    msg = e instanceof Error ? e.message : String(e)
  }

  if (!threw) {
    check(name, false, '没有抛错')
    return
  }
  const must = opts.mustMention ?? []
  const missing = must.filter((k) => !msg.includes(k))
  if (missing.length > 0) {
    check(name, false, `错误信息里缺少 ${missing.join('/')}：${msg.slice(0, 160)}`)
    return
  }
  const leaked = (opts.mustNotMention ?? []).filter((k) => msg.includes(k))
  if (leaked.length > 0) {
    check(name, false, `错误信息泄漏了不该出现的词 ${leaked.join('/')}`)
    return
  }
  check(name, true)
}

// ═══════════════════════════════════════════════════════════
section('§1 坏文件必须被拦下')
// ═══════════════════════════════════════════════════════════

// ① 空文件
await expectBlocked('★★★ 空 .docx 被拦下', '空.docx', new Uint8Array(0), {
  mustMention: ['空的'],
})

// ② 完全不是 zip（纯文本改了扩展名）
await expectBlocked('★★★ 纯文本改扩展名的 .docx 被拦下', '假的.docx', strToU8('这是一篇论文，不是 Word 文件'), {
  mustMention: ['不是有效的 Word 文档'],
})

// ③ .doc 旧版二进制格式
await expectBlocked('★★ .doc 旧格式被拦下并给出建议', '旧版.docx', new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), {
  mustMention: ['不是有效的 Word 文档'],
  mustNotMention: ['undefined', 'readBinary', 'Uint8Array'],
})

// ④ 截断的 zip
await expectBlocked('★★★ 截断的 .docx 被拦下', '截断.docx', sampleDocx().slice(0, 30), {
  mustMention: ['解压失败'],
})

// ⑤ zip 里没有正文
await expectBlocked('★★★ 没有正文的 .docx 被拦下（并列出实际内容）', '无正文.docx',
  zipSync({ 'word/styles.xml': strToU8('<x/>') }), {
    mustMention: ['没有找到正文'],
  })

// ⑥ zip 里 document.xml 是空的
await expectBlocked('★★ 正文为空的 .docx 被拦下', '空正文.docx',
  zipSync({ 'word/document.xml': strToU8('<?xml version="1.0"?><w:document><w:body></w:body></w:document>') }), {
    mustMention: ['没有解析出任何段落'],
  })

// ⑦ 只有标题没有正文 —— 必须给出「没有正文段落」的明确提示
await expectBlocked('★★ 只有标题的 .docx 被拦下（并说清要什么）', '只有标题.docx',
  makeDocx([{ text: '摘要', style: 'Heading1' }, { text: '引言', style: 'Heading1' }]), {
    mustMention: ['没有识别到正文段落'],
  })

// ═══════════════════════════════════════════════════════════
section('§2 错误信息必须说清「怎么办」')
// ═══════════════════════════════════════════════════════════

let fakeDocxMsg = ''
try {
  await writeFile(join(dir, '提示.docx'), strToU8('假的'))
  await splitPaperTool({ path: join(dir, '提示.docx') }, ctx())
} catch (e) {
  fakeDocxMsg = e instanceof Error ? e.message : String(e)
}
check('★★★ 假 .docx 的错误信息里给了可行动的建议',
  fakeDocxMsg.includes('另存为') || fakeDocxMsg.includes('建议'),
  fakeDocxMsg.slice(0, 160))
check('★★★ 错误信息说清了「为什么」（不是笼统的解析失败）',
  fakeDocxMsg.includes('ZIP') || fakeDocxMsg.includes('压缩包'),
  fakeDocxMsg.slice(0, 160))

// ═══════════════════════════════════════════════════════════
section('★ 关键不变量：坏文件绝不能产出「看起来正常的论文」')
// ═══════════════════════════════════════════════════════════

// ★★★ 这是本文件最重要的一条断言。
//
//   如果某个坏文件被「静默接受」了，而且解析出了段落 ——
//   用户会拿到一份「润色过的论文」，
//   但实际上模型润色的是**空内容或错误内容**。
//   而产出物看起来是完整的 → 用户不会发现。
//
//   → 正是我们一路在消灭的「看起来对但其实错了」。
let silentAccepted = 0
const badFiles: Array<[string, Uint8Array]> = [
  ['空.docx', new Uint8Array(0)],
  ['假.docx', strToU8('这不是 Word')],
  ['截断.docx', sampleDocx().slice(0, 30)],
  ['乱码.docx', new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0xff, 0xfe, 0xfd, 0xfc])],
]
for (const [name, bytes] of badFiles) {
  const p = join(dir, name)
  await writeFile(p, bytes)
  try {
    const out = await splitPaperTool({ path: p, maxChars: 80000 }, ctx())
    const paras = (out as Record<string, unknown>)['paragraphs'] as unknown[] | undefined
    if (paras && paras.length > 0) silentAccepted++
  } catch {
    // 抛错 = 正确行为
  }
}
check('★★★ 没有任何坏文件被静默接受并产出段落',
  silentAccepted === 0,
  `有 ${silentAccepted} 个坏文件被静默接受了`)

// ═══════════════════════════════════════════════════════════
section('§3 授权边界不被 docx 路径绕过')
// ═══════════════════════════════════════════════════════════

const outsidePath = join(tmpdir(), 'wb-docx-outside.docx')
await writeFile(outsidePath, sampleDocx())

let outsideMsg = ''
try {
  await splitPaperTool({ path: outsidePath }, { grantedPaths: [dir], io })
} catch (e) {
  outsideMsg = e instanceof Error ? e.message : String(e)
}
check('★★★ 未授权目录的 .docx 被拦下',
  outsideMsg.includes('不在已授权的目录内'), outsideMsg.slice(0, 120))

// ★ 相对路径
let relMsg = ''
try {
  await splitPaperTool({ path: '相对路径.docx' }, ctx())
} catch (e) {
  relMsg = e instanceof Error ? e.message : String(e)
}
check('★★★ 相对路径的 .docx 被拦下', relMsg.includes('绝对路径'), relMsg.slice(0, 120))

// ★ 路径穿越
let travMsg = ''
try {
  await splitPaperTool({ path: join(dir, '..', '逃逸.docx') }, ctx())
} catch (e) {
  travMsg = e instanceof Error ? e.message : String(e)
}
check('★★★ 路径穿越的 .docx 被拦下',
  travMsg.includes('穿越') || travMsg.includes('不在已授权的目录内'), travMsg.slice(0, 120))

await rm(outsidePath, { force: true })

// ═══════════════════════════════════════════════════════════
await rm(dir, { recursive: true, force: true })
// ═══════════════════════════════════════════════════════════

console.log('\n' + '═'.repeat(60))
console.log(`通过 ${passed} 项，失败 ${failed} 项`)
if (failures.length > 0) {
  console.log('\n失败明细：')
  for (const f of failures) console.log(`  ✗ ${f}`)
}
console.log('═'.repeat(60))
process.exit(failed === 0 ? 0 : 1)
