/**
 * ★★★ .docx 支持的契约测试（第二十九轮新增） ★★★
 *
 * 【为什么这份测试单独成文件】
 *
 * ★★★ 因为 .docx 有**两个独立的正确性来源**：
 *   ① 解析层 —— 从 ZIP + XML 里把段落正确取出来
 *   ② 接线层 —— 从「用户选的文件」一路走到「润色后的产出」
 *
 *   只测 ① 会漏掉「选了 .docx 但引擎当纯文本读」这类接线错误；
 *   只测 ② 会漏掉「段落分类错了但流程照样跑通」。
 *   → 两层都要测，而且要**分别测**。
 *
 * 【★ 与反向用例的分工】
 *
 *   本文件（正向）：证明「正常 .docx 能被正确解析」
 *   `e2e_docx_negative.ts`（反向）：证明「坏 .docx 会被拦下」
 *
 *   ★★★ 为什么要分开：
 *     正向测试只能证明「正常时是对的」。
 *     一个从来没被测过「它该拦的时候拦住了」的护栏，
 *     只是一个「看起来在那儿」的装饰。
 */

import {
  classifyDocxParagraph,
  decodeXmlEntities,
  ensureDocxParser,
  extractParagraphText,
  extractStyleId,
  isHeadingStyle,
  isInTable,
  parseDocx,
  splitDocxParagraphs,
  type DocxParagraph,
} from '../app/src/orchestrator/docx-tools.ts'
import {
  initFflate,
  makeDocx,
  sampleDocx,
  samplePaperParas,
  strToU8,
  zipSync,
  type ParaSpec,
} from './docx-fixture.ts'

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

// ═══════════════════════════════════════════════════════════
section('§1 XML 基础')
// ═══════════════════════════════════════════════════════════

check('★ XML 实体被还原', decodeXmlEntities('A &lt; B &amp; C &gt; D') === 'A < B & C > D')
check('★ &amp; 最后还原（不二次解码）', decodeXmlEntities('&amp;lt;') === '&lt;', decodeXmlEntities('&amp;lt;'))
check('★ 纯文本段落被完整取出',
  extractParagraphText('<w:p><w:r><w:t>你好世界</w:t></w:r></w:p>') === '你好世界')
check('★★ 跨 run 的文本被拼接（Word 的常见形态）',
  extractParagraphText('<w:p><w:r><w:t>前半</w:t></w:r><w:r><w:t>后半</w:t></w:r></w:p>') === '前半后半')
check('★★ 制表符被保留', extractParagraphText('<w:p><w:t>A</w:t><w:tab/><w:t>B</w:t></w:p>') === 'A\tB')
check('★★ 换行符被保留', extractParagraphText('<w:p><w:t>A</w:t><w:br/><w:t>B</w:t></w:p>') === 'A\nB')
check('★★★ 域代码被跳过（交叉引用不泄漏成乱码）',
  extractParagraphText('<w:p><w:instrText>PAGEREF _Ref123 \\h</w:instrText><w:t>见图 3.1</w:t></w:p>') === '见图 3.1',
  extractParagraphText('<w:p><w:instrText>PAGEREF _Ref123 \\h</w:instrText><w:t>见图 3.1</w:t></w:p>'))

check('★ 样式 id 被取出',
  extractStyleId('<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr></w:p>') === 'Heading1')
check('★ 无样式时返回 undefined',
  extractStyleId('<w:p><w:r><w:t>x</w:t></w:r></w:p>') === undefined)
check('★ 含制表符的段落被识别为表格段落',
  isInTable('<w:p><w:r><w:tab/></w:r></w:p>') === true)
check('★ 普通段落不是表格段落',
  isInTable('<w:p><w:r><w:t>x</w:t></w:r></w:p>') === false)

// ═══════════════════════════════════════════════════════════
section('§2 标题样式识别')
// ═══════════════════════════════════════════════════════════

check('★ 英文 Heading1 是标题', isHeadingStyle('Heading1') === true)
check('★ 英文 heading 3 是标题', isHeadingStyle('heading 3') === true)
check('★ 中文「标题 1」是标题', isHeadingStyle('标题 1') === true)
check('★ 中文「标题1」是标题', isHeadingStyle('标题1') === true)
check('★ Title 是标题', isHeadingStyle('Title') === true)
check('★★ 普通样式不是标题', isHeadingStyle('Normal') === false)
check('★★ BodyText 不是标题', isHeadingStyle('BodyText') === false)
check('★ undefined 不是标题', isHeadingStyle(undefined) === false)
check('★ 空串不是标题', isHeadingStyle('') === false)

// ═══════════════════════════════════════════════════════════
section('§3 段落分类')
// ═══════════════════════════════════════════════════════════

check('★ 样式标题 → heading', classifyDocxParagraph('引言', 'Heading1', false) === 'heading')
check('★ 无样式但像标题 → heading',
  classifyDocxParagraph('3 实验结果', undefined, false) === 'heading')
check('★ 参考文献 → reference',
  classifyDocxParagraph('[1] He K, et al. Deep residual learning.', undefined, false) === 'reference')
check('★ 图表标题 → caption',
  classifyDocxParagraph('图 1：整体网络结构', undefined, false) === 'caption')
check('★ 正文 → body',
  classifyDocxParagraph('这是一段有句号的正文内容，应该被判为正文段落。', undefined, false) === 'body')
check('★ 空段落 → blank', classifyDocxParagraph('   ', undefined, false) === 'blank')
check('★★ 表格段落不当正文（不参与润色）',
  classifyDocxParagraph('实验设置\t准确率', undefined, true) === 'caption')

// ═══════════════════════════════════════════════════════════
section('§4 真实 docx 解析')
// ═══════════════════════════════════════════════════════════

await ensureDocxParser()
await initFflate()

let paras: DocxParagraph[] = []
let parseError = ''
try {
  paras = parseDocx(sampleDocx())
} catch (e) {
  parseError = e instanceof Error ? e.message : String(e)
}

check('★★★ 标准论文 docx 能被解析', paras.length > 0, parseError)
check('★★ 段落数与样本一致', paras.length === samplePaperParas().length,
  `期望 ${samplePaperParas().length}，实际 ${paras.length}`)

if (paras.length > 0) {
  const title = paras[0]!
  check('★★ 第一个段落是标题（样式识别生效）', title.kind === 'heading', `实际 ${title.kind}`)
  check('★★ 标题文本完整', title.body.includes('多模态特征融合'), title.body)

  const abstractHeading = paras.find((p) => p.body === '摘要')
  check('★★ 「摘要」被识别为标题', abstractHeading?.kind === 'heading', abstractHeading?.kind)

  const bodyParas = paras.filter((p) => p.kind === 'body')
  check('★★★ 有正文段落被识别出来', bodyParas.length >= 4, `实际 ${bodyParas.length}`)
  check('★★★ 正文里没有被误判的标题',
    !bodyParas.some((p) => p.body.includes('引言') || p.body.includes('实验结果')),
    bodyParas.map((p) => p.body.slice(0, 10)).join(' | '))

  const refs = paras.filter((p) => p.kind === 'reference')
  check('★★ 参考文献被识别为 reference（不润色）', refs.length === 2, `实际 ${refs.length}`)

  const captions = paras.filter((p) => p.kind === 'caption')
  check('★★ 图表标题被识别为 caption（不润色）', captions.length >= 1, `实际 ${captions.length}`)

  const dataPara = bodyParas.find((p) => p.body.includes('92.4'))
  check('★★★ 带数据的段落被保留为正文', !!dataPara)
  check('★★★ 数据本身没在解析中丢失', dataPara?.body.includes('92.4') === true)

  // ★★ 段落序号连续
  check('★★ 段落序号从 1 开始且连续',
    paras.every((p, i) => p.index === i + 1))

  // ★★ 全文拼接不丢内容
  const joined = paras.map((p) => p.body).join('')
  check('★★ 所有非空段落都有内容',
    paras.filter((p) => p.body.length > 0).every((p) => p.body.trim().length > 0))
  check('★★ 字符数统计正确',
    paras.every((p) => p.chars === p.body.length))
}

// ═══════════════════════════════════════════════════════════
section('§5 反向：坏文件必须被拦下')
// ═══════════════════════════════════════════════════════════

function expectThrow(name: string, fn: () => unknown, mustMention: string[] = []): void {
  try {
    fn()
    check(name, false, '没有抛错 —— 坏文件被静默接受了')
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    const ok = mustMention.every((k) => msg.includes(k))
    check(name, ok, ok ? '' : `错误信息里缺少 ${mustMention.join('/')}：${msg.slice(0, 120)}`)
  }
}

expectThrow('★★★ 空文件被拦下', () => parseDocx(new Uint8Array(0)), ['空的'])
expectThrow('★★★ 非 zip 文件被拦下（且说清原因）',
  () => parseDocx(new TextEncoder().encode('这不是一个 Word 文件')),
  ['不是有效的 Word 文档'])
expectThrow('★★ .doc 旧格式被识别并给出建议',
  () => parseDocx(new TextEncoder().encode('\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1')),
  ['doc'])
expectThrow('★★ 截断的 zip 被拦下',
  () => parseDocx(sampleDocx().slice(0, 40)),
  ['解压失败'])

// ★★ 缺 document.xml 的 zip —— 只含别的成员
const noDocZip = zipSync({ 'word/other.xml': strToU8('<x/>') })
expectThrow('★★★ 缺正文的 docx 被拦下（并列出实际内容）',
  () => parseDocx(noDocZip),
  ['没有找到正文'])

// ═══════════════════════════════════════════════════════════
section('§6 与纯文本路径的结构一致性')
// ═══════════════════════════════════════════════════════════

check('★★★ docx 段落结构与 paper-tools 的 PaperParagraph 对齐',
  paras.length > 0 && paras.every((p) =>
    typeof p.index === 'number' &&
    typeof p.kind === 'string' &&
    typeof p.body === 'string' &&
    typeof p.chars === 'number'),
  '字段名/类型与 PaperParagraph 不一致')

check('★★★ docx 的 kind 取值与纯文本路径同一套',
  paras.every((p) => ['heading', 'body', 'reference', 'caption', 'blank'].includes(p.kind)))

// ═══════════════════════════════════════════════════════════
section('§7 段落切分的边界情况')
// ═══════════════════════════════════════════════════════════

const edgeXml =
  '<w:document><w:body>' +
  '<w:p w:rsidR="00A1"><w:r><w:t>带属性的段落</w:t></w:r></w:p>' +
  '<w:p><w:pPr><w:pStyle w:val="Heading2"/></w:pPr><w:r><w:t>带样式与属性</w:t></w:r></w:p>' +
  '</w:body></w:document>'
const edgeParas = splitDocxParagraphs(edgeXml)
check('★★ 带 w:rsidR 属性的段落能被切出来', edgeParas.length === 2, `实际 ${edgeParas.length}`)
check('★★ 属性段落的内容正确', edgeParas[0]?.body === '带属性的段落')
check('★★ 带样式的段落被分类为 heading', edgeParas[1]?.kind === 'heading')

check('★ 空 XML 返回空数组', splitDocxParagraphs('').length === 0)
check('★ 无段落返回空数组', splitDocxParagraphs('<w:body></w:body>').length === 0)

// ═══════════════════════════════════════════════════════════
section('§8 多 run / 多 w:t 的完整拼接')
// ═══════════════════════════════════════════════════════════

const multiRun = makeDocx([
  { text: '本文提出了一种融合局部纹理与全局语义的多模态特征融合方法，并通过消融实验验证了有效性。' },
])
const multiParas = parseDocx(multiRun)
check('★★★ 长段落跨 run 后文本完整',
  multiParas[0]?.body.includes('消融实验验证了有效性') === true,
  multiParas[0]?.body)

// ═══════════════════════════════════════════════════════════
section('§9 表格段落不参与润色')
// ═══════════════════════════════════════════════════════════

const tableDoc = makeDocx([
  { text: '表 1 模型性能对比', tab: true },
  { text: '这是一段正常正文，应该参与润色流程。', },
])
const tableParas = parseDocx(tableDoc)
check('★★ 含制表符的段落不当正文',
  tableParas[0]?.kind !== 'body', `实际 ${tableParas[0]?.kind}`)
check('★★ 正常正文仍被识别为 body',
  tableParas[1]?.kind === 'body', `实际 ${tableParas[1]?.kind}`)

// ═══════════════════════════════════════════════════════════
console.log('\n' + '═'.repeat(60))
console.log(`通过 ${passed} 项，失败 ${failed} 项`)
if (failures.length > 0) {
  console.log('\n失败明细：')
  for (const f of failures) console.log(`  ✗ ${f}`)
}
console.log('═'.repeat(60))
process.exit(failed === 0 ? 0 : 1)
