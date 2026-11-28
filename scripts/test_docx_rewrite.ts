/**
 * docx 定点回写测试（第三十九轮）。
 *
 * 【验什么】
 *   1. ★★ 回写后重新解析，文本是新的（核心功能）
 *   2. ★ 未列出的段落字节完全不变
 *   3. ★ 非正文成员（styles.xml / 图片）字节完全不变
 *   4. ★ 样式标签（pStyle / rPr）保留 —— 这是"保留格式"的实质
 *   5. 跨 run 文本正确（只写第一个 w:t，其余清空）
 *   6. 特殊字符 XML 转义 / 换行转 w:br
 *   7. 段落 index 越界 → 拒绝，不静默生成损坏文件
 */
import assert from 'node:assert/strict'
import { makeDocx, initFflate } from './docx-fixture.ts'
import { getFflate } from '../app/src/orchestrator/docx-tools.ts'
import {
  rewriteDocxParagraphs, replaceParagraphText, parseDocx,
} from '../app/src/orchestrator/docx-tools.ts'
import { bytesToBase64, base64ToBytes } from '../app/src/orchestrator/host.ts'

let pass = 0
let fail = 0
/** ★ 异步安全的 check —— 支持 async fn，不会让 reject 逃逸成假绿 */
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
const original = makeDocx([
  { text: '第一段原文', style: 'Heading1' },
  { text: '第二段原文很长需要切分成两个run来测试跨run', style: 'BodyText' },
  { text: '第三段原文', style: 'BodyText' },
])

console.log('\n=== 1. ★★ 回写核心功能 ===')
{
  const out = rewriteDocxParagraphs(original, { 2: '第二段润色后' }, deps)
  const paras = parseDocx(out, deps.unzipSync)
  await check('第 2 段文本已更新', () => assert.equal(paras[1]!.body, '第二段润色后'))
  await check('段落数不变', () => assert.equal(paras.length, 3))
  await check('产物仍是合法 docx（可重新解析）', () => assert.ok(paras.length > 0))
}

console.log('\n=== 2. ★ 未列出的段落与成员完全不变 ===')
{
  const out = rewriteDocxParagraphs(original, { 2: '改了' }, deps)
  const before = deps.unzipSync(original)
  const after = deps.unzipSync(out)
  // ★ 用 parseDocx 验证段落文本，而不是查 XML 连续字符串 ——
  //   makeDocx 故意把每段拆成两个 run，"第一段原文"在 XML 里不是连续的
  await check('第 1 段原文没被改', () => {
    const p = parseDocx(out, deps.unzipSync)
    assert.equal(p[0]!.body, '第一段原文')
  })
  await check('第 3 段原文没被改', () => {
    const p = parseDocx(out, deps.unzipSync)
    assert.equal(p[2]!.body, '第三段原文')
  })
  await check('styles.xml 字节完全不变', () => {
    assert.deepEqual(after['word/styles.xml'], before['word/styles.xml'])
  })
  await check('[Content_Types].xml 字节完全不变', () => {
    assert.deepEqual(after['[Content_Types].xml'], before['[Content_Types].xml'])
  })
  await check('document.xml.rels 字节完全不变', () => {
    assert.deepEqual(after['word/_rels/document.xml.rels'], before['word/_rels/document.xml.rels'])
  })
}

console.log('\n=== 3. ★ 样式保留（"保留格式"的实质）===')
{
  const out = rewriteDocxParagraphs(original, { 2: '润色后' }, deps)
  const x = new TextDecoder().decode(deps.unzipSync(out)['word/document.xml']!)
  await check('pStyle 标签保留', () => assert.ok(x.includes('w:pStyle w:val="BodyText"')))
  await check('xml:space 属性保留', () => assert.ok(x.includes('xml:space="preserve"')))
  await check('第一个 Heading1 样式未受影响', () => assert.ok(x.includes('w:pStyle w:val="Heading1"')))
  await check('w:r run 结构保留', () => assert.ok(x.includes('<w:r>')))
}

console.log('\n=== 4. 跨 run 与特殊字符 ===')
{
  await check('跨 run：只写第一个 w:t，其余清空', () => {
    const p = '<w:p><w:pPr><w:pStyle w:val="BodyText"/></w:pPr><w:r><w:t>前半</w:t></w:r><w:r><w:t>后半</w:t></w:r></w:p>'
    const out = replaceParagraphText(p, '全新文本')
    assert.ok(out.includes('<w:t>全新文本</w:t>'))
    assert.ok(!out.includes('前半') && !out.includes('后半'))
    // ★ 两个 w:t 标签都还在，只是第二个**必须为空** ——
    //   否则润色文本会在第二个 run 重复出现（反向验证抓到过这个假绿）
    assert.equal((out.match(/<w:t>/g) ?? []).length, 2)
    assert.ok(out.includes('<w:t></w:t>'), `第二个 w:t 必须为空：${out}`)
    assert.equal((out.match(/全新文本/g) ?? []).length, 1, '新文本只能出现一次')
  })
  await check('特殊字符 XML 转义', () => {
    const out = replaceParagraphText('<w:p><w:r><w:t>旧</w:t></w:r></w:p>', 'A & B < C > D " E')
    assert.ok(out.includes('A &amp; B &lt; C &gt; D &quot; E'))
    assert.ok(!out.includes('< C'))
  })
  await check('换行 → w:br', () => {
    const out = replaceParagraphText('<w:p><w:r><w:t>旧</w:t></w:r></w:p>', '第一行\n第二行')
    assert.ok(out.includes('<w:br/>'))
  })
  await check('没有 w:t 的段落会插入一个', () => {
    const out = replaceParagraphText('<w:p><w:pPr><w:pStyle w:val="X"/></w:pPr></w:p>', '新文本')
    assert.ok(out.includes('<w:t>新文本</w:t>'))
  })
}

console.log('\n=== 5. ★ 安全：越界与空输入 ===')
{
  await check('空 replacements → 原样返回（同一引用）', () => {
    assert.equal(rewriteDocxParagraphs(original, {}, deps), original)
  })
  await check('index 越界 → 拒绝（不静默生成损坏文件）', () => {
    assert.throws(() => rewriteDocxParagraphs(original, { 99: 'x' }, deps), /对齐错误|只有 3 段/)
  })
  await check('空字节 → 拒绝', () => {
    assert.throws(() => rewriteDocxParagraphs(new Uint8Array(0), { 1: 'x' }, deps), /空/)
  })
  await check('回写产物能再回写（幂等链路）', () => {
    const once = rewriteDocxParagraphs(original, { 1: '第一次' }, deps)
    const twice = rewriteDocxParagraphs(once, { 2: '第二次' }, deps)
    const p = parseDocx(twice, deps.unzipSync)
    assert.equal(p[0]!.body, '第一次')
    assert.equal(p[1]!.body, '第二次')
  })
}

console.log('\n=== 6. base64 IPC 互逆（写通道正确性）===')
{
  for (const n of [0, 1, 2, 3, 4, 7, 100, 1024]) {
    const bytes = Uint8Array.from({ length: n }, (_, i) => (i * 37) % 256)
    check(`${n} 字节往返一致`, () => assert.deepEqual(base64ToBytes(bytesToBase64(bytes)), bytes))
  }
  await check('真实 docx 字节往返一致', () => {
    assert.deepEqual(base64ToBytes(bytesToBase64(original)), original)
  })
  await check('writeBinary 存在（Node 版）', async () => {
    const { nodeFileIO } = await import('./test_host.ts')
    assert.equal(typeof nodeFileIO().writeBinary, 'function')
  })
}

console.log(`\n${'='.repeat(50)}\n通过 ${pass} / 失败 ${fail}\n${'='.repeat(50)}`)
if (fail > 0) process.exit(1)
