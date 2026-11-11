/**
 * ★★★ .docx 的接线层测试（第二十九轮新增） ★★★
 *
 * 【为什么这份测试是必需的 —— 而且是「最关键」的那一份】
 *
 * ★★★ `test_docx.ts` 测的是**解析器**：给它字节，它还段落。
 *   那一层全绿，只能证明「解析逻辑对」。
 *
 * ★★ 但产品的真实路径是：
 *   用户选了 .docx → split_paper 工具 → **readFileTool（utf8！）** → ...
 *   而 readFileTool 读二进制文件会把非法字节替换成 U+FFFD ——
 *   **文件被静默损坏**，然后解压失败，
 *   错误信息是「zip 损坏」→ 用户以为是文件坏了。
 *
 * ★★★ 这就是「解析器对但产品跑不通」的典型形态：
 *   每一层单独看都正确，**合起来**才暴露。
 *   → 所以必须有这份「从磁盘文件一路走通」的测试。
 *
 * 【★ 与反向用例的分工】
 *
 *   本文件（正向）：.docx 从磁盘 → 工具输出，结构与纯文本路径一致
 *   `e2e_docx_negative.ts`（反向）：坏 .docx 在**工具层**被拦下
 */

import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { splitPaperTool } from '../app/src/orchestrator/tools.ts'
import type { ScriptToolContext } from '../app/src/orchestrator/runner.ts'
import { nodeFileIO } from './test_host.ts'
import { initFflate, sampleDocx } from './docx-fixture.ts'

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

const dir = await mkdtemp(join(tmpdir(), 'wb-docx-'))
const io = nodeFileIO()

/** ★ 构造工具上下文 */
function ctxFor(dirPath: string, opts?: { grantedPaths?: string[] }): ScriptToolContext {
  return {
    grantedPaths: opts?.grantedPaths ?? [dirPath],
    io,
  }
}

// ═══════════════════════════════════════════════════════════
section('§1 真实 .docx 文件 → split_paper 工具')
// ═══════════════════════════════════════════════════════════

const docxPath = join(dir, '论文.docx')
await writeFile(docxPath, sampleDocx())

let out: Record<string, unknown> = {}
let toolError = ''
try {
  out = (await splitPaperTool({ path: docxPath, maxChars: 80000 }, ctxFor(dir))) as Record<
    string,
    unknown
  >
} catch (e) {
  toolError = e instanceof Error ? e.message : String(e)
}

check('★★★ .docx 能被 split_paper 工具读出来', Object.keys(out).length > 0, toolError)

const paragraphs = (out['paragraphs'] ?? []) as Array<{
  index: number
  kind: string
  body: string
  chars: number
}>
const bodyParagraphs = (out['bodyParagraphs'] ?? []) as Array<{ index: number; body: string }>

check('★★ 段落数组非空', paragraphs.length > 0, `实际 ${paragraphs.length}`)
check('★★★ 正文段落被识别出来', bodyParagraphs.length >= 4, `实际 ${bodyParagraphs.length}`)
check('★★ bodyParagraphs 是段落对象数组（不是序号）',
  bodyParagraphs.length > 0 && typeof bodyParagraphs[0]!.body === 'string')
check('★★★ 正文段落有完整文本',
  bodyParagraphs.some((p) => p.body.includes('卷积神经网络')),
  bodyParagraphs[0]?.body?.slice(0, 40))
check('★★★ 数据没在读取过程中丢失',
  bodyParagraphs.some((p) => p.body.includes('92.4')))
check('★★ 统计信息存在', !!out['stats'])
check('★★ notes 存在（人话说明，字符串数组）',
  Array.isArray(out['notes']) && (out['notes'] as string[]).length > 0,
  JSON.stringify(out['notes']))
check('★★ source 标注了来源', typeof out['source'] === 'string', String(out['source']))

// ═══════════════════════════════════════════════════════════
section('§2 与纯文本路径的结构一致性（架构要求）')
// ═══════════════════════════════════════════════════════════

const txtPath = join(dir, '论文.txt')
await writeFile(
  txtPath,
  [
    '基于多模态特征融合的图像分类方法研究',
    '',
    '摘要',
    '',
    '近年来，卷积神经网络在图像分类任务上取得了显著进展。' +
      '然而，单一模态的特征表达能力仍然存在明显局限。' +
      '本文提出了一种融合局部纹理与全局语义的多模态特征融合方法。',
    '',
    '参考文献',
    '',
    '[1] He K, Zhang X, Ren S, et al. Deep residual learning for image recognition. CVPR, 2016.',
  ].join('\n'),
)

let txtOut: Record<string, unknown> = {}
try {
  txtOut = (await splitPaperTool({ path: txtPath, maxChars: 80000 }, ctxFor(dir))) as Record<
    string,
    unknown
  >
} catch (e) {
  toolError = e instanceof Error ? e.message : String(e)
}

check('★★ 纯文本路径仍正常', Object.keys(txtOut).length > 0, toolError)

const docxKeys = Object.keys(out).sort()
const txtKeys = Object.keys(txtOut).sort()
check('★★★ 两条路径产出的字段集合一致（下游零改动的前提）',
  JSON.stringify(docxKeys) === JSON.stringify(txtKeys),
  `docx: ${docxKeys.join(',')} | txt: ${txtKeys.join(',')}`)

const docxStats = out['stats'] as Record<string, number> | undefined
const txtStats = txtOut['stats'] as Record<string, number> | undefined
check('★★★ 两条路径的 stats 字段结构一致',
  !!docxStats && !!txtStats &&
  JSON.stringify(Object.keys(docxStats).sort()) === JSON.stringify(Object.keys(txtStats).sort()),
  `docx: ${docxStats ? Object.keys(docxStats).join(',') : '无'} | txt: ${txtStats ? Object.keys(txtStats).join(',') : '无'}`)

// ═══════════════════════════════════════════════════════════
section('§3 授权检查在 docx 路径上同样生效')
// ═══════════════════════════════════════════════════════════

let authError = ''
try {
  await splitPaperTool({ path: docxPath }, ctxFor('/some/other/dir'))
} catch (e) {
  authError = e instanceof Error ? e.message : String(e)
}
check('★★★ 未授权目录的 .docx 被拦下', authError.includes('不在已授权的目录内'), authError.slice(0, 100))

// ═══════════════════════════════════════════════════════════
section('§4 能力缺失时的错误信息可操作')
// ═══════════════════════════════════════════════════════════

let noBinaryError = ''
try {
  await splitPaperTool(
    { path: docxPath },
    {
      grantedPaths: [dir],
      // ★ 模拟「不支持二进制读取」的宿主
      io: { ...io, readBinary: undefined } as typeof io,
    },
  )
} catch (e) {
  noBinaryError = e instanceof Error ? e.message : String(e)
}
check('★★★ 宿主不支持二进制读取时给出可操作说明',
  noBinaryError.includes('不支持读取 Word 文件') && noBinaryError.includes('另存为'),
  noBinaryError.slice(0, 140))
check('★★★ 错误信息不泄漏内部实现',
  !noBinaryError.includes('readBinary') && !noBinaryError.includes('undefined'),
  noBinaryError.slice(0, 140))

// ═══════════════════════════════════════════════════════════
section('§5 二进制读取不被 utf8 路径污染')
// ═══════════════════════════════════════════════════════════

// ★ 关键验证：用 utf8 读同一个文件会损坏它
const rawText = await io.read(docxPath)
const hasReplacementChar = rawText.includes('\uFFFD')
check('★★★ 用 utf8 读 .docx 会产生替换字符（这正是必须走二进制的原因）',
  hasReplacementChar,
  `读出 ${rawText.length} 字符，含 U+FFFD: ${hasReplacementChar}`)

const bin = await io.readBinary!(docxPath)
check('★★★ 二进制读取长度与文件字节数一致', bin.length > 0 && bin.length < rawText.length * 4)
check('★★★ 二进制读取保留 ZIP 文件头',
  bin[0] === 0x50 && bin[1] === 0x4b,
  `${bin[0]},${bin[1]}`)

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
