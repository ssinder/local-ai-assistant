/**
 * export_docx 工具端到端测试（第三十九轮）。
 *
 * 【验什么】
 *   1. ★★ 工具真能回写 Word（不是只有纯函数能）—— 从原 docx + 润色结果 → 新 docx
 *   2. ★ 回写产物能重新解析，且是润色后的文本
 *   3. ★ .txt 输入优雅跳过（不报错、不产生假 Word）
 *   4. ★ 没有有效润色时拒绝（不写空壳）
 *   5. 授权边界：未授权输出路径被拒
 */
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { makeDocx, initFflate } from './docx-fixture.ts'
import { getFflate, parseDocx } from '../app/src/orchestrator/docx-tools.ts'
import { exportDocxTool, splitPaperTool } from '../app/src/orchestrator/tools.ts'
import { nodeFileIO } from './test_host.ts'
import type { ScriptToolContext } from '../app/src/orchestrator/runner.ts'

let pass = 0
let fail = 0
async function check(name: string, fn: () => void | Promise<void>) {
  try {
    await fn()
    pass++
    console.log(`  ✓ ${name}`)
  } catch (e) {
    fail++
    console.log(`  ✗ ${name}  ${(e as Error).message}`)
  }
}

await initFflate()
const deps = await getFflate()
const dir = mkdtempSync(join(tmpdir(), 'export-docx-'))
const ctx = {
  io: nodeFileIO(),
  grantedPaths: [dir],
  input: {},
  output: {},
  onProgress: () => {},
} as unknown as ScriptToolContext

const source = join(dir, '论文.docx')
writeFileSync(source, makeDocx([
  { text: '摘要：本文研究蛋白质结构预测。', style: 'BodyText' },
  { text: '方法：我们使用了多尺度注意力机制。', style: 'BodyText' },
  { text: '结论：该方法显著提升了预测精度。', style: 'BodyText' },
]))

console.log('\n=== 1. ★★ 端到端回写 ===')
// ★ 用真实的 splitPaperTool 拿到 paragraphs（与产品同构）
const split = await splitPaperTool({ path: source }, ctx) as { paragraphs: Array<{ index: number; kind: string; body: string; offset: number; chars: number }> }
const paragraphs = split.paragraphs
// ★ 造"润色结果"：用**真实场景的字段名**「润色后正文」（produced-text.ts 的约定），
//   不能用自造的 polished 字段 —— 那会让测试测到一条产品根本不走的路径
const polished = paragraphs.map((p) => ({
  改动类型: '措辞润色',
  润色后正文: `润色版：${p.body}`,
}))

const outPath = join(dir, '论文_润色.docx')
const result = await exportDocxTool({ source, path: outPath, paragraphs, polished }, ctx) as { path: string; bytes: number; paragraphsRewritten: number }

await check('产物文件存在', () => assert.ok(existsSync(outPath)))
await check('报告回写了 3 段', () => assert.equal(result.paragraphsRewritten, 3))
await check('★ 重新解析出润色文本', () => {
  const bytes = new Uint8Array(readFileSync(outPath))
  const paras = parseDocx(bytes, deps.unzipSync)
  assert.ok(paras.some((p) => p.body.includes('润色版')))
})
await check('★ 原文被替换（不是追加）', () => {
  const bytes = new Uint8Array(readFileSync(outPath))
  const paras = parseDocx(bytes, deps.unzipSync)
  assert.ok(paras.every((p) => p.body.startsWith('润色版') || p.body.length === 0),
    `所有正文段落都应是润色版：${JSON.stringify(paras.map((p) => p.body))}`)
})

console.log('\n=== 2. ★ .txt 输入优雅跳过 ===')
{
  const txt = join(dir, '论文.txt')
  writeFileSync(txt, '摘要：本文研究。', 'utf8')
  const r = await exportDocxTool({ source: txt, path: join(dir, '不该生成.docx'), paragraphs, polished }, ctx) as { skipped: boolean }
  await check('返回 skipped 而非报错', () => assert.equal(r.skipped, true))
  await check('没有生成假 Word', () => assert.ok(!existsSync(join(dir, '不该生成.docx'))))
}

console.log('\n=== 3. ★ 无有效润色时拒绝 ===')
{
  const noChange = paragraphs.map((p) => ({ 改动类型: '无', 润色后正文: p.body }))
  let err = ''
  try {
    await exportDocxTool({ source, path: join(dir, '不该生成2.docx'), paragraphs, polished: noChange }, ctx)
  } catch (e) {
    err = String(e)
  }
  await check('拒绝生成空壳', () => assert.ok(err.includes('没有任何段落产生有效润色')))
  await check('没有留下文件', () => assert.ok(!existsSync(join(dir, '不该生成2.docx'))))
}

console.log('\n=== 4. ★ 授权边界 ===')
{
  const outsideDir = mkdtempSync(join(tmpdir(), 'outside-export-'))
  const outside = join(outsideDir, 'outside.docx')
  let err = ''
  try {
    await exportDocxTool({ source, path: outside, paragraphs, polished }, ctx)
  } catch (e) {
    err = String(e)
  }
  await check('未授权输出路径被拒', () => assert.ok(err.includes('授权'), err))
}

console.log(`\n${'='.repeat(50)}\n通过 ${pass} / 失败 ${fail}\n${'='.repeat(50)}`)
if (fail > 0) process.exit(1)
