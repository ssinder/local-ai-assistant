/**
 * ★★★★★ .docx 解析器（第二十九轮新增） ★★★★★
 *
 * 【为什么需要它】
 *
 * ★★★ 这是论文润色场景最大的**实用性缺口**：
 *   论文最常见的格式是 Word（.docx），而当前只支持 .txt / .md。
 *   → 一个真实用户拿自己的论文过来，发现「选不了文件」，
 *     第一印象就是「这软件不支持我的文件」。
 *
 * 【.docx 是什么】
 *
 *   .docx = **ZIP 容器**，里面装的是 XML：
 *     word/document.xml      ← 正文（真正要的东西）
 *     word/styles.xml        ← 样式定义（用来识别标题）
 *     word/_rels/...          ← 关系
 *     [Content_Types].xml     ← 内容类型
 *
 * ★ 所以解析流程是：
 *   ① 解 ZIP → ② 取 word/document.xml → ③ 按 `<w:p>` 切段落
 *   → ④ 段落内拼接 `<w:t>` 文本 → ⑤ 按样式/特征判类型
 *
 * 【★ 为什么自己写而不引第三方 docx 库】
 *
 *   ① **体积** —— 我们的产品要给「电脑小白」用，装包越轻越好。
 *      成熟的 docx 库动辄几百 KB，而实际只需要「解压 + 扫 XML」。
 *      这里只依赖 `fflate`（约 8KB，压缩算法）。
 *
 *   ② **可控性** —— 我们不需要完整的 OOXML 语义（样式继承、
 *      编号、域、脚注…）。论文润色只需要「段落 + 文本 + 是不是标题」。
 *
 *   ③ **纯函数** —— 本文件**不做任何 IO**：
 *      输入字节数组，输出段落数组。IO 在 tools.ts 里。
 *      → 于是可以在没有文件系统的环境里测试。
 *
 * 【★ 关键设计：段落边界从「样式」来，而不是猜】
 *
 *   .docx 里段落边界是**确定性的**（每个 `<w:p>` 就是一个段落），
 *   这比纯文本的「空行切分」可靠得多。
 *
 *   ★★★ 而「哪段是标题」必须优先看**样式**：
 *     Word 标题的样式 id 是 `Heading1` / `2` / `1`（或中文版的「标题 1」）。
 *     这比「短句无句末标点」这种启发式可靠一个数量级。
 *     → 标题 = 结构性保证（模型碰不到），不是猜出来的。
 *
 * 【★ 与纯文本路径的关系】
 *
 *   ★★★ 两条路径**产出同一种结构**（PaperParagraph[]）：
 *     txt/md → splitPaper(text)
 *     docx   → parseDocx(bytes)
 *   → 下游（foreach 逐段润色、脚本聚合）**零改动**。
 *   这是本轮最重要的架构要求：
 *   加一种输入格式不该让整条链路变形。
 */

/** ★ 段落类型 —— 与 paper-tools.ts 保持一致 */
export type DocxParagraphKind =
  | 'heading'
  | 'body'
  | 'reference'
  | 'caption'
  | 'blank'

/** ★ 从 .docx 里解析出的一个段落 */
export interface DocxParagraph {
  /** 段落序号（从 1 开始） */
  index: number
  /** 段落类型 */
  kind: DocxParagraphKind
  /** 段落文本 */
  body: string
  /** 原始样式 id（若能识别） */
  styleId?: string
  /** 字符数 */
  chars: number
}

// ─────────────────────────────────────────────────────────────
// XML 基础：转义还原 + 标签扫描
// ─────────────────────────────────────────────────────────────

/**
 * ★★★ XML 实体还原
 *
 * ★ Word 把 `<`、`&`、引号等写成实体。
 *   不还原的话，用户的论文里会出现「A &lt; B」这种鬼东西 ——
 *   而模型会**照着改**，把实体当成正文的一部分。
 */
export function decodeXmlEntities(s: string): string {
  if (!s) return ''
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    // ★ &amp; 必须**最后**替换 —— 否则 `&amp;lt;` 会被二次还原成 `<`
    .replace(/&amp;/g, '&')
}

/**
 * ★ 去掉 XML 标签 —— 保留标签之间的文本
 *
 * ★ 只用于**样式名**这类短片段，不用于正文。
 *   正文必须走下面的 `extractParagraphText`（要处理 w:tab / w:br）。
 */
export function stripTags(xml: string): string {
  if (!xml) return ''
  return decodeXmlEntities(xml.replace(/<[^>]*>/g, ''))
}

/**
 * ★★★ 从一个 `<w:p>...</w:p>` 块里抽出纯文本
 *
 * ★★ 关键：不能简单地「去标签」，因为 Word 里有几个**会丢内容**的元素：
 *
 *   `<w:t>文字</w:t>`     —— 普通文本（取内容）
 *   `<w:tab/>`            —— 制表符（**要保留**，否则表格/缩进信息丢了）
 *   `<w:br/>`             —— 换行（**要保留**）
 *   `<w:noBreakHyphen/>`  —— 不换行连字符
 *   `<w:sym w:char="…"/>` —— 符号（如希腊字母）
 *   `<w:instrText>`       —— 域代码（如交叉引用的编号）→ **必须跳过**
 *
 *   ★★★ 为什么 `<w:instrText>` 必须跳过：
 *     交叉引用在 Word 里存成域：「见图 3.1」里的「3.1」是域代码，
 *     正文里其实是 `<w:instrText>PAGEREF _Ref123 \h</w:instrText>`。
 *     不跳过的话，用户的论文里会凭空冒出「PAGEREF _Ref123」这种乱码 ——
 *     而模型会把它当正文去润色。
 */
export function extractParagraphText(pXml: string): string {
  if (!pXml) return ''
  const out: string[] = []
  // 逐个扫描标签与文本
  const re = /<w:instrText\b[^>]*>([\s\S]*?)<\/w:instrText>|<w:t\b[^>]*>([\s\S]*?)<\/w:t>|<w:tab\s*\/>|<w:br\s*\/>|<w:cr\s*\/>|<w:noBreakHyphen\s*\/>|<w:softHyphen\s*\/>|<[^>]*>/g
  let m: RegExpExecArray | null
  while ((m = re.exec(pXml)) !== null) {
    if (m[1] !== undefined) {
      // 域代码 → 跳过
      continue
    }
    if (m[2] !== undefined) {
      out.push(decodeXmlEntities(m[2]))
      continue
    }
    if (m[0].startsWith('<w:tab')) {
      out.push('\t')
      continue
    }
    if (m[0].startsWith('<w:br') || m[0].startsWith('<w:cr')) {
      out.push('\n')
      continue
    }
    if (m[0].startsWith('<w:noBreakHyphen')) {
      out.push('-')
      continue
    }
    if (m[0].startsWith('<w:softHyphen')) {
      // 软连字符：不占位（它只是个「可选连字符」标记）
      continue
    }
  }
  return out.join('')
}

/**
 * ★ 取出 `<w:pPr>` 里的样式 id
 *
 * ★ Word 的段落样式写在 `<w:pPr><w:pStyle w:val="Heading1"/></w:pPr>`。
 *   属性名是 `w:val`。
 */
export function extractStyleId(pXml: string): string | undefined {
  const m = /<w:pStyle\b[^>]*\bw:val\s*=\s*"([^"]*)"/.exec(pXml)
  return m?.[1]
}

/**
 * ★ 段落是否在表格里
 *
 * ★★ 为什么要在意：
 *   论文里的表格通常用**制表符或空格**排版，
 *   逐字润色会把表格内容搅乱。
 *   → 表格段落**不参与润色**（当作结构保留）。
 */
export function isInTable(pXml: string): boolean {
  // 表格里的段落没有 <w:tc> 包裹时难判断 ——
  // 但 Word 一定会给表格单元格里的段落保留 <w:tbl> 上下文。
  // 这里采用更稳的判据：段落里出现 <w:tab/> 且长度短 —— 那是表格排版。
  // → 保守起见：**含制表符的段落一律不当正文**。
  return /<w:tab\s*\/>/.test(pXml)
}

// ─────────────────────────────────────────────────────────────
// 标题识别
// ─────────────────────────────────────────────────────────────

/**
 * ★★★ 判断一个样式 id 是否代表「标题」
 *
 * ★ 覆盖中英文两种命名：
 *   - 英文：`Heading1` / `heading 3` / `Title` / `Subtitle`
 *   - 中文：`标题 1` / `标题1` / `1`（Word 中文版有时把样式 id 存成数字）
 *
 * ★★★ 注意：**不要把「副标题/Subtitle」当成章节标题** ——
 *   它属于封面的一部分，不该被润色，但也不该参与正文的段落编号。
 *   → 两者都归为 heading（不润色），语义上等价。
 */
export function isHeadingStyle(styleId: string | undefined): boolean {
  if (!styleId) return false
  const s = styleId.trim().toLowerCase()
  if (!s) return false
  if (/^heading\s*\d*$/.test(s)) return true
  if (/^标题\s*\d*$/.test(s)) return true
  if (s === 'title' || s === 'subtitle' || s === '标题') return true
  // Word 中文版偶尔把样式 id 存成纯数字（对应内置的「标题 N」）
  if (/^\d$/.test(s)) return true
  return false
}

/**
 * ★ 参考文献条目的识别
 *
 * ★ 与 paper-tools.ts 保持同一套判据：
 *   `[1]` / `(1)` / `①` / `1.` / `1)` / `1、`
 */
const REFERENCE_RE = /^\s*(\[\d+\]|\(\d+\)|[①②③④⑤⑥⑦⑧⑨⑩]|\d+\s*[.)、])/

/**
 * ★ 图表标题的识别
 */
const CAPTION_RE = /^\s*(图|表|Figure|Fig\.|Table)\s*[\d一二三四五六七八九十.．-]+/

/**
 * ★★★ 判定 docx 段落的类型
 *
 * ★★ 判定顺序与 paper-tools.ts 完全一致（caption → heading → reference → body），
 *   理由也一样：**顺序本身是正确性的一部分**。
 *
 * ★ 唯一的区别：**样式优先于启发式**。
 *   Word 里样式是权威的，启发式只是兜底。
 */
export function classifyDocxParagraph(
  text: string,
  styleId: string | undefined,
  inTable: boolean,
): DocxParagraphKind {
  const t = (text ?? '').trim()
  if (!t) return 'blank'

  // ★ 样式是权威信号 —— 先用它
  if (isHeadingStyle(styleId)) return 'heading'

  // ★ 表格段落 → 不当正文（会被原样保留）
  if (inTable) return 'caption'

  if (CAPTION_RE.test(t)) return 'caption'
  if (REFERENCE_RE.test(t)) return 'reference'
  // 短句无句末标点 → 疑似标题（与纯文本路径同判据）
  if (t.length <= 40 && !/[。！？；，,.!?;]$/.test(t) && !t.includes('：')) {
    return 'heading'
  }
  return 'body'
}

// ─────────────────────────────────────────────────────────────
// 主入口
// ─────────────────────────────────────────────────────────────

/**
 * ★★★ .docx 解压 —— 只取需要的几个成员
 *
 * ★ 为什么不全量解压：
 *   一份论文的 docx 里可能有嵌入图片、字体、图表 ——
 *   全量解压会吃掉几十 MB 内存，而这些内容我们**一个都不需要**。
 *   → 只解压 `word/document.xml`。
 *
 * @param unzip  由 fflate 提供的解压器（注入是为了可测）
 */
export interface DocxUnzipper {
  (data: Uint8Array): Record<string, Uint8Array>
}

/**
 * ★★★ 解析 .docx 字节 → 段落数组
 *
 * @param bytes   .docx 文件的原始字节
 * @param unzip   解压器（默认用 fflate 的 unzipSync）
 * @returns 段落数组；解析失败时抛**面向用户**的错误
 */
export function parseDocx(
  bytes: Uint8Array,
  unzip?: DocxUnzipper,
): DocxParagraph[] {
  // ── 1. 基本校验 ──────────────────────────────
  if (!bytes || bytes.length === 0) {
    throw new Error('Word 文件是空的（0 字节）')
  }
  // ★ ZIP 文件头必须是 "PK\x03\x04"
  //   早期版本（ZIP64 / 空归档）也可能是 "PK\x05\x06"
  const isZip =
    bytes[0] === 0x50 && bytes[1] === 0x4b &&
    (bytes[2] === 0x03 || bytes[2] === 0x05 || bytes[2] === 0x07)
  if (!isZip) {
    throw new Error(
      '这个文件不是有效的 Word 文档（.docx）\n' +
      '  → .docx 实际上是一个压缩包，内部结构应是 ZIP 格式。\n' +
      '  → 常见原因：① 文件其实是 .doc（旧版 Word 二进制格式，本软件暂不支持）；\n' +
      '     ② 文件是 PDF 或图片被改了扩展名；\n' +
      '     ③ 文件在传输中被截断。\n' +
      '  → 建议：在 Word 里另存为「.docx」或「.txt」后再试。',
    )
  }

  // ── 2. 解压 ──────────────────────────────────
  let files: Record<string, Uint8Array>
  try {
    const fn = unzip ?? defaultUnzip
    files = fn(bytes)
  } catch (e) {
    throw new Error(
      `Word 文档解压失败：${e instanceof Error ? e.message : String(e)}\n` +
      '  → 文件可能已损坏，或被截断。\n' +
      '  → 建议：在 Word 里另存为一份新的 .docx 后重试。',
    )
  }

  // ── 3. 找正文 ────────────────────────────────
  const doc = files['word/document.xml']
  if (!doc) {
    // ★★★ 给出**可操作**的诊断，而不是笼统的「解析失败」
    const keys = Object.keys(files).slice(0, 8)
    throw new Error(
      '这个 Word 文件里没有找到正文（word/document.xml）\n' +
      `  → 文件里实际包含：${keys.length > 0 ? keys.join('、') : '（空）'}\n` +
      '  → 常见原因：① 文件是 Word 模板（.dotx）或宏文档（.docm）；\n' +
      '     ② 文件被另存成了不含正文的空文档。\n' +
      '  → 建议：在 Word 里「另存为 → Word 文档（.docx）」后重试。',
    )
  }

  const xml = new TextDecoder('utf-8').decode(doc)

  // ── 4. 按段落切分 ────────────────────────────
  const paras = splitDocxParagraphs(xml)

  if (paras.length === 0) {
    throw new Error(
      'Word 文档里没有解析出任何段落\n' +
      '  → 文档可能是空的，或者内容都在图片/表格里。\n' +
      '  → 建议：确认文档里确实有文字内容。',
    )
  }

  return paras
}

/**
 * ★★ 按 `<w:p>` 切段
 *
 * ★ 注意 `<w:p ` 后面可能带属性（`w:rsidR` 等），所以正则是 `<w:p(?:\s[^>]*)?>`。
 * ★ 而 `</w:p>` 是固定字符串。
 */
export function splitDocxParagraphs(xml: string): DocxParagraph[] {
  const out: DocxParagraph[] = []
  if (!xml) return out

  // ★ 用非贪婪匹配找每个段落块
  const re = /<w:p(?:\s[^>]*)?>([\s\S]*?)<\/w:p>/g
  let m: RegExpExecArray | null
  while ((m = re.exec(xml)) !== null) {
    const inner = m[1] ?? ''
    const text = extractParagraphText(inner).trim()
    const styleId = extractStyleId(inner)
    const inTable = isInTable(inner)
    out.push({
      index: out.length + 1,
      kind: classifyDocxParagraph(text, styleId, inTable),
      body: text,
      styleId,
      chars: text.length,
    })
  }
  return out
}

/**
 * ★ 默认解压器 —— fflate 的 unzipSync
 *
 * ★ 延迟 import 的理由：
 *   fflate 是纯 JS 无依赖，但仍然不该让**所有**用到编排器的场景
 *   都为它付打包体积 —— 只在真的要读 .docx 时才加载。
 *   → 动态 import 让 Vite 把它切成分离的 chunk。
 */
let fflateModule: { unzipSync: (d: Uint8Array) => Record<string, Uint8Array> } | null = null

async function loadFflate(): Promise<{
  unzipSync: (d: Uint8Array) => Record<string, Uint8Array>
}> {
  if (!fflateModule) {
    const mod = await import('fflate')
    fflateModule = mod as unknown as typeof fflateModule
  }
  return fflateModule!
}

/**
 * ★ 同步解压器（用于 parseDocx 的默认路径）
 *
 * ★★ 这里有个**真实的约束**：fflate 的 unzipSync 是同步的，
 *   而动态 import 是异步的 —— 两者无法直接拼在一起。
 *
 * ★★★ 解法：`parseDocx` 的调用方**先 await ensureDocxParser()**，
 *   把 fflate 载入模块级缓存，之后 `defaultUnzip` 就能同步用了。
 *   → 这也是为什么 `parseDocx` 的签名里 `unzip` 是可选的：
 *   调用方（tools.ts）负责保证已加载。
 */
let unzipReady = false

/**
 * ★ 确保 fflate 已载入 —— 调用方在读 .docx 前 await 这个
 */
export async function ensureDocxParser(): Promise<void> {
  if (unzipReady) return
  await loadFflate()
  unzipReady = true
}

/**
 * ★★★ 取 fflate 模块 —— 供测试脚本造样本用
 *
 * ★★★ 为什么暴露这个入口：
 *   测试脚本在 `scripts/` 目录（不在 `app/` 内），
 *   Node 的裸导入解析会从 `scripts/` 往上找 node_modules ——
 *   **找不到** `app/node_modules`，于是 `import 'fflate'` 直接失败。
 *
 *   ★ 而产品代码（`app/src/**`）的裸导入是好的。
 *   → 差异只在「脚本所在目录」。
 *
 * ★★★ 解法（不引 symlink、不加 workspace 配置）：
 *   **让 fflate 只有一个加载入口**（本文件），
 *   测试脚本从这里取 —— 于是「谁能解析 fflate」这个问题只存在一处。
 *
 * ★ 这也顺带避免了一个隐患：
 *   如果测试脚本自己 import 一份 fflate、产品代码 import 另一份，
 *   两者是**不同的模块实例** —— 将来若 fflate 有内部状态，会出现
 *   「测试通过但产品行为不同」这种最难查的 bug。
 */
export async function getFflate(): Promise<{
  unzipSync: (d: Uint8Array) => Record<string, Uint8Array>
  zipSync: (f: Record<string, Uint8Array>) => Uint8Array
  strToU8: (s: string) => Uint8Array
}> {
  await ensureDocxParser()
  return fflateModule as unknown as {
    unzipSync: (d: Uint8Array) => Record<string, Uint8Array>
    zipSync: (f: Record<string, Uint8Array>) => Uint8Array
    strToU8: (s: string) => Uint8Array
  }
}

/**
 * ★ 同步解压（要求 ensureDocxParser 已调用）
 */
function defaultUnzip(data: Uint8Array): Record<string, Uint8Array> {
  if (!fflateModule) {
    throw new Error(
      'Word 解析器尚未初始化（内部错误）\n' +
      '  → 请重新运行；若持续出现，这是程序缺陷。',
    )
  }
  return fflateModule.unzipSync(data)
}

// ─────────────────────────────────────────────────────────────
// ★★★★ 定点回写（第三十九轮）—— 保留原 .docx 的全部格式
// ─────────────────────────────────────────────────────────────

/** 回写所需的 zip 能力（由 getFflate() 提供，便于测试注入） */
export interface DocxZipDeps {
  unzipSync: (d: Uint8Array) => Record<string, Uint8Array>
  zipSync: (f: Record<string, Uint8Array>) => Uint8Array
  strToU8: (s: string) => Uint8Array
}

/** 段落 index → 润色后文本（只回写列出的段落，其余原样） */
export type DocxReplacements = Record<number, string>

/** 文本 → XML 转义（与 decodeXmlEntities 严格互逆） */
function encodeXmlEntities(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

/**
 * ★★ 把一段润色后的纯文本写进 `<w:p>` 块的第一个 `<w:t>`，
 *    其余 `<w:t>` 清空 —— 保留所有 run 的 `<w:rPr>` 样式。
 *
 * ★ 为什么这样而不是「删掉所有 run 重建」：
 *   一个段落常被 Word 切成多个 run（比如「**粗体**正常」是两个 run），
 *   每个 run 有自己的字体/颜色/加粗。重建会全部丢失。
 *   → 只改文字、不动结构，是最保守也最安全的做法。
 *
 * ★ 换行处理：纯文本里的 `\n` 转成 `</w:t><w:br/><w:t>` ——
 *   既表达换行，又保持在同一个 run 的样式作用域内。
 */
export function replaceParagraphText(pXml: string, newText: string): string {
  const escaped = encodeXmlEntities(newText).replace(/\n/g, '</w:t><w:br/><w:t>')
  // ★ 独立检查（不用带 g 的正则 lastIndex，避免状态污染）
  if (!/<w:t\b[^>]*>/.test(pXml)) {
    // 段落里一个 <w:t> 都没有（极端情况）→ 在 </w:p> 前插入一个
    return pXml.replace(/<\/w:p>/, `<w:r><w:t>${escaped}</w:t></w:r></w:p>`)
  }
  let first = true
  return pXml.replace(/(<w:t\b[^>]*>)([\s\S]*?)(<\/w:t>)/g, (_all, open: string, _old: string, close: string) => {
    if (first) {
      first = false
      return `${open}${escaped}${close}`
    }
    // ★ 其余 run 的文本清空，但保留 <w:t> 标签本身与其属性（xml:space 等）
    return `${open}${close}`
  })
}

/**
 * ★★★★ 对原 .docx 定点回写段落文本 —— 保留全部格式。
 *
 * @param bytes  原 .docx 字节
 * @param replacements 段落序号 → 新文本（只回写列出的段落）
 * @param deps   zip 能力（getFflate() 提供）
 * @returns 新的 .docx 字节（其他 ZIP 成员原样打包回去）
 *
 * ★ 不变量（每条都有测试）：
 *   1. 未列出的段落字节**完全不变**
 *   2. 非正文成员（styles.xml / 页眉 / 图片）**完全不变**
 *   3. 被替换段落的样式标签（<w:pPr>/<w:rPr>）**完整保留**
 *   4. 替换文本经过 XML 转义（不会破坏 XML 结构）
 */
export function rewriteDocxParagraphs(
  bytes: Uint8Array,
  replacements: DocxReplacements,
  deps: DocxZipDeps,
): Uint8Array {
  if (!bytes || bytes.length === 0) throw new Error('Word 文件是空的（0 字节）')
  const indices = Object.keys(replacements)
  if (indices.length === 0) return bytes // 没有要改的 → 原样返回（不重建 zip）

  let files: Record<string, Uint8Array>
  try {
    files = deps.unzipSync(bytes)
  } catch (e) {
    throw new Error(`Word 文档解压失败：${e instanceof Error ? e.message : String(e)}`)
  }
  const doc = files['word/document.xml']
  if (!doc) throw new Error('这个 Word 文件里没有正文（word/document.xml）')

  const xml = new TextDecoder('utf-8').decode(doc)
  // ★ 按 <w:p> 切，记录每段的完整块（含标签）—— 与 splitDocxParagraphs 同一正则，
  //   保证「解析时的 index」与「回写时的 index」严格对应。
  const re = /(<w:p(?:\s[^>]*)?>)([\s\S]*?)(<\/w:p>)/g
  let idx = 0
  const newXml = xml.replace(re, (full, open: string, inner: string, close: string) => {
    idx++
    const text = replacements[idx]
    if (text === undefined) return full // 未列出 → 原样，一个字节都不动
    const block = `${open}${inner}${close}`
    return replaceParagraphText(block, text)
  })

  // ★ 校验：请求的每个 index 都真的命中了一个段落（否则是内部对齐 bug，不能静默）
  const requested = indices.map(Number).filter((n) => Number.isInteger(n) && n >= 1)
  if (idx < Math.max(...requested)) {
    throw new Error(
      `Word 文档只有 ${idx} 段，但改动记录引用了第 ${Math.max(...requested)} 段\n` +
      '  → 这是段落对齐错误，已中止回写（不会生成损坏的文件）。',
    )
  }

  // ★ 只替换 document.xml，其他成员原样打包回去
  files['word/document.xml'] = deps.strToU8(newXml)
  return deps.zipSync(files)
}
