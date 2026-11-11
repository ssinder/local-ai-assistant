/**
 * ★★★ .docx 测试样本生成器（第二十九轮新增） ★★★
 *
 * 【为什么不直接用真的 .docx 文件当 fixture】
 *
 * ★★ 原因有三：
 *   ① 仓库里放二进制文件不好 review（diff 看不出改了什么）
 *   ② 「真的 Word 文件」在不同的 Word 版本里结构有细微差异，
 *      我们要测的其实是**我们自己的解析逻辑**，
 *      用「结构可控的最小样本」能精确定位问题
 *   ③ 反向用例需要**各种坏文件**（截断的、非 zip 的、空的），
 *      这些更不可能用真的文件
 *
 * ★★★ 但样本必须**结构真实**：
 *   真的 .docx 就是一个 ZIP，里面有：
 *     [Content_Types].xml
 *     word/document.xml
 *     word/_rels/document.xml.rels
 *     word/styles.xml
 *   → 本模块用 fflate 的 zipSync 造出**同样的结构**，
 *     保证测的是真实解压路径，而不是「假的 mock」。
 */

import { getFflate } from '../app/src/orchestrator/docx-tools.ts'

/**
 * ★ fflate 的加载入口收敛在 docx-tools.ts
 *
 * ★★★ 为什么不在这里直接 `import { zipSync } from 'fflate'`：
 *   本文件在 `scripts/` 目录，不在 `app/` 内 ——
 *   Node 的裸导入解析会从 `scripts/` 往上找 node_modules，
 *   **找不到** `app/node_modules`，于是 `import 'fflate'` 直接失败。
 *   （产品代码 `app/src/**` 的裸导入是好的 —— 差异只在「脚本所在目录」。）
 *
 * ★ 而让 fflate 只有一个加载入口，正是我们想要的：
 *   两份 import = 两个模块实例 = 将来 fflate 若有内部状态，
 *   会出现「测试通过但产品行为不同」这种最难查的 bug。
 */
let ff: {
  zipSync: (f: Record<string, Uint8Array>) => Uint8Array
  strToU8: (s: string) => Uint8Array
} | null = null

/** ★ 载入 fflate（测试启动时调用一次） */
export async function initFflate(): Promise<void> {
  if (ff) return
  ff = await getFflate()
}

/** ★ base64 编码的字符串 → 字节 */
export function strToU8(s: string): Uint8Array {
  if (!ff) throw new Error('fflate 尚未初始化 —— 请先 await initFflate()')
  return ff.strToU8(s)
}

/** ★ 打包成 zip */
export function zipSync(files: Record<string, Uint8Array>): Uint8Array {
  if (!ff) throw new Error('fflate 尚未初始化 —— 请先 await initFflate()')
  return ff.zipSync(files)
}

/** ★ 最小可用的 [Content_Types].xml */
const CONTENT_TYPES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`

/** ★ 最小可用的 document.xml.rels */
const DOC_RELS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`

/** ★ 最小可用的 styles.xml（声明标题样式） */
const STYLES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/></w:style>
<w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/></w:style>
</w:styles>`

/** ★ 一个段落的 XML */
export interface ParaSpec {
  /** 段落文本 */
  text: string
  /** 段落样式 id（不给则无样式） */
  style?: string
  /** 是否含制表符（模拟表格排版） */
  tab?: boolean
  /** 是否含域代码（模拟交叉引用） */
  instrText?: string
  /** 是否含换行 */
  br?: boolean
}

/** ★ 把一个段落 spec 变成 XML */
function paraXml(p: ParaSpec): string {
  const pPr = p.style ? `<w:pPr><w:pStyle w:val="${p.style}"/></w:pPr>` : ''
  const inner: string[] = []
  if (p.instrText) {
    inner.push(`<w:r><w:instrText>${p.instrText}</w:instrText></w:r>`)
  }
  // ★ 文本拆成两个 run，模拟 Word 里常见的「跨 run 文本」
  //   —— 这能测出「只取第一个 w:t」的常见 bug
  const half = Math.max(1, Math.floor(p.text.length / 2))
  inner.push(`<w:r><w:t xml:space="preserve">${esc(p.text.slice(0, half))}</w:t></w:r>`)
  if (p.tab) inner.push(`<w:r><w:tab/></w:r>`)
  if (p.br) inner.push(`<w:r><w:br/></w:r>`)
  if (p.text.length > half) {
    inner.push(`<w:r><w:t xml:space="preserve">${esc(p.text.slice(half))}</w:t></w:r>`)
  }
  return `<w:p>${pPr}${inner.join('')}</w:p>`
}

/** ★ XML 转义 */
function esc(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

/**
 * ★★★ 造一个 .docx 文件（返回字节）
 *
 * @param paras 段落列表
 * @param extra 额外要塞进 zip 的成员（如模拟损坏/多余文件）
 */
export function makeDocx(paras: ParaSpec[], extra?: Record<string, Uint8Array>): Uint8Array {
  const body = paras.map(paraXml).join('')
  const documentXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n` +
    `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">` +
    `<w:body>${body}</w:body></w:document>`

  const files: Record<string, Uint8Array> = {
    '[Content_Types].xml': strToU8(CONTENT_TYPES),
    'word/document.xml': strToU8(documentXml),
    'word/_rels/document.xml.rels': strToU8(DOC_RELS),
    'word/styles.xml': strToU8(STYLES),
    ...(extra ?? {}),
  }
  return zipSync(files)
}

/**
 * ★★★ 标准论文样本 —— 覆盖各种段落类型
 *
 * ★ 结构刻意模仿真实论文：
 *   标题（样式）→ 正文 → 数据段落 → 图表标题 → 参考文献
 */
export function samplePaperParas(): ParaSpec[] {
  return [
    { text: '基于多模态特征融合的图像分类方法研究', style: 'Title' },
    { text: '摘要', style: 'Heading1' },
    {
      text:
        '近年来，卷积神经网络在图像分类任务上取得了显著进展。' +
        '然而，单一模态的特征表达能力仍然存在明显局限。' +
        '本文提出了一种融合局部纹理与全局语义的多模态特征融合方法，' +
        '并通过消融实验验证了各个模块的有效性。',
    },
    { text: '1 引言', style: 'Heading1' },
    {
      text:
        '图像分类是计算机视觉领域的基础任务之一。' +
        '传统的卷积神经网络主要依赖局部感受野提取空间特征，' +
        '难以充分刻画图像中的长程依赖关系。' +
        '因此，引入全局上下文信息成为提升分类性能的关键。',
    },
    { text: '2.1 模型结构', style: 'Heading2' },
    {
      text:
        '本文设计的融合模块由纹理分支与语义分支组成。' +
        '在公开数据集上的实验中，模型的准确率达到了 92.4%，' +
        '相比基线方法提升了 3.7 个百分点。' +
        '参数量为 12.6M，推理时间为 45 毫秒。',
    },
    { text: '图 1：整体网络结构示意图', tab: false },
    { text: '表 1 模型性能对比', tab: true },
    { text: '3 实验结果', style: 'Heading1' },
    {
      text:
        '消融实验的结果表明，去除纹理分支后准确率下降了 2.1 个百分点，' +
        '而去除语义分支后下降幅度更大，达到 4.3 个百分点。' +
        '这说明两个分支提供了互补的信息。',
    },
    { text: '参考文献', style: 'Heading1' },
    { text: '[1] He K, Zhang X, Ren S, et al. Deep residual learning for image recognition. CVPR, 2016.' },
    { text: '[2] Vaswani A, Shazeer N, Parmar N, et al. Attention is all you need. NeurIPS, 2017.' },
  ]
}

/** ★ 造一个「标准论文」的 .docx */
export function sampleDocx(): Uint8Array {
  return makeDocx(samplePaperParas())
}
