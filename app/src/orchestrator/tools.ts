/**
 * 脚本工具层 —— 确定性能力的标准实现
 *
 * 【为什么脚本工具必须存在，而不是让模型自己搞定】
 *
 * 第一性原理：模型擅长「从文字里挑出信息」，不擅长「精确地读写文件」。
 * 读文件时的编码、路径转义、权限检查 —— 交给模型就是让概率系统做确定性工作，
 * 迟早会出事。
 *
 * 所以架构是：**模型只负责它擅长的那一步，其余全部走脚本**。
 *
 * 【安全边界 —— 第十九轮修正】
 *
 * ⚠️ 早期版本的文件头写着：
 *   「TS 侧这份实现是给测试和 Web 预览用的，不能当成安全边界。」
 *
 * ★★★ 这句话在第十九轮**不再成立**了 —— 因为文件 IO 已经被抽到宿主接口
 *   （`host.ts`），而宿主有两个实现：
 *
 *   Node 版（测试用）    → 真正读写磁盘
 *                       → 只用于测试与 Node 脚本，不是安全边界
 *
 *   Tauri 版（产品运行时）→ 走 invoke，**每一次读写都在 Rust 的
 *                       permission.rs 授权检查之内**
 *                       → ★ 这才是产品运行时的安全边界
 *
 * ★★★ 关键设计：`ScriptToolContext.io` 是**必填**的。
 *
 *   为什么不做成可选、缺省退回 node:fs：
 *     那会留下一条「产品运行时不小心用了 node:fs」的路径 ——
 *     而 node:fs 在 WebView 里根本不存在，会在**运行时**炸，
 *     而不是构建时炸。
 *     → 必填 = 编译期强制每个调用方表态，没有「默认行为」可依赖。
 *
 * ★★★ 授权检查分两层，且产品路径一定有 Rust 那层：
 *
 *   第 1 层（TS，`assertReadable`）—— 绝对路径 / 路径穿越 / 授权目录。
 *     它在两个宿主里都跑。Tauri 版里它是**冗余但无害**的第二道闸。
 *
 *   第 2 层（Rust，`permission.rs`）—— 产品路径必经。
 *     Tauri 版的 IO 调用会被 Rust 再检查一次。
 */

import { readAfterWrite } from './guard.ts'
import {
  acceptArtifact,
  preflightInput,
  type AcceptanceOptions,
} from './preflight.ts'
import { extractProducedText, type ScriptTool, type ScriptToolContext } from './runner.ts'
import { extname } from './paths.ts'
import { isAbsolute, isWithin, resolve } from './paths.ts'
import { splitContract, scanContractRules } from './contract-tools.ts'
// ★ 论文润色（第二十八轮新增）
//
// ★★★ 宿主封装在**本文件**里（不是独立的 adapters 文件）——
//   因为它要复用同文件的 readFileTool，
//   放独立文件必然形成循环依赖（tools.ts ↔ adapters.ts）。
//   → 领域纯函数在 paper-tools.ts，宿主封装在这里，与合同工具同构。
import {
  assemblePaper,
  computePaperStats,
  splitPaper,
  type PaperParagraph,
} from './paper-tools.ts'
import { describePaperStats } from './paper-tool-adapters.ts'
// ★ .docx 支持（第二十九轮新增）
//
// ★★★ 为什么 docx 解析器是**独立文件**：
//   docx-tools.ts 是**纯函数层**（字节 → 段落），不做任何 IO；
//   而这里的宿主封装要做 IO（读二进制）→ 两者职责不同。
//   → 与「领域纯函数 / 宿主封装」的既有分层一致。
import {
  ensureDocxParser, parseDocx, rewriteDocxParagraphs, getFflate,
} from './docx-tools.ts'
// ★ .csv 支持（第五十轮新增）
//
// ★★★ 为什么 csv 解析器是**独立文件**：
//   与 docx 同构 —— 纯函数层（字节 → 表格），不做任何 IO；
//   宿主封装（tools.ts）做 IO（读二进制 + 预检）。
//   → 分层一致，且纯函数层可脱离文件系统测试。
import { decodeCsvBytes, parseCsv } from './csv-tools.ts'
// ★ .pdf 支持（第五十轮新增）
//
// ★★★ 为什么 PDF 也要走**专用路径**：
//   PDF 是**二进制**（当纯文本读全是乱码），
//   且需要解压流 + 字体编码映射 —— 与 .docx 同族的「静默损坏」问题。
//   ★★ 而且 PDF 有**三种形态**（有文本层/扫描件/矢量图），
//     后两种提取必为空 → 必须**明确拒绝**，不能静默产出空白。
import { extractPdfText } from './pdf-tools.ts'
// ★ 第三十八轮：删掉重复的 `type PaperParagraph` 导入
//   （上面第 60-65 行已经从同一个模块导入过了）
//   → TS 报 TS2300「Duplicate identifier」；运行时被擦除所以一直没事
import { buildChangeRecords, renderChangeReport } from './paper-tools.ts'

/**
 * 路径是否在授权目录内。
 *
 * ★ 用 `isWithin()`（归一化 + 分隔符前缀比较），不用 startsWith 直接比字符串 ——
 *   '/Users/foo/bar2'.startsWith('/Users/foo/bar') 是 true，
 *   但 '/Users/foo/bar2' 并不在 '/Users/foo/bar' 目录内。
 *
 * ★★★ 第十九轮：换成 `paths.ts::isWithin` 而不是自己拼前缀 ——
 *   因为归一化（消解 `.` / `..`）必须在比较**之前**发生，
 *   否则 `/授权/../授权/子目录` 会被误拒。
 *
 *   这是安全边界的一部分，规则必须**保守且一致**：
 *   与 Rust 侧 `permission.rs` 的 `is_granted` 走同一套语义。
 */
export function isPathGranted(
  target: string,
  grantedPaths: string[],
): boolean {
  if (grantedPaths.length === 0) return false
  const abs = resolve(target)
  return grantedPaths.some((g) => isWithin(abs, resolve(g)))
}

/**
 * ★★★ 符号链接逃逸 —— TS 侧**无法**完全防住（第四十八轮实机实测）★★★
 *
 * ## 症状
 *
 * 授权 `/tmp/granted`，里面放一个指向别处的**符号链接** `link -> /tmp/real`
 * → 读 `/tmp/granted/link/secret.txt`
 * → `resolve()` 只做**词法**归一化，**不解析符号链接**
 * → 判定「在授权目录内」→ **放行** → 读到授权范围外的文件。
 *
 * ## ★★ 为什么 TS 侧修不了
 *
 * ★ 这个模块（`paths.ts` / `tools.ts`）**必须能在浏览器里跑**
 *   （Web 预览模式、`mock-preview.ts`、前端测试都用它）
 *   → 而浏览器**没有 `realpath`** → 拿不到真实路径。
 * ★ 而 Tauri 的 WebView 里 `node:fs` 也不可用。
 *
 * ## ★★★ 所以真正的防线在哪
 *
 * ★★★ **在 Rust 侧**：`permission.rs::is_granted` 现在会把路径
 *   **解析成真实路径**（`canonicalize`）再判定 ——
 *   符号链接指向哪里，就按**哪里**判授权。
 *   ★ 而产品路径的每次读写**必然**经过它：
 *   `createTauriFileIO.read` → `invoke('read_authorized_file')` → `perms.check()`
 *
 * → 所以 **TS 侧只是纵深防御的第二道**，不是唯一防线。
 *   Node 宿主（测试/预览）不构成安全边界 —— 它跑在开发机上，
 *   真正的边界是 Rust 侧（见 `permission.rs` 的文件头注释）。
 */
export const SYMLINK_ESCAPE_NOTE =
  '符号链接逃逸由 Rust 侧 permission.rs 兜住（canonicalize 后判定）'

/** 路径穿越检测 —— 即使 resolve 之后仍在授权目录内，也要挡 ../ 写法 */
function hasTraversal(p: string): boolean {
  return p.split(/[\\/]/).includes('..')
}

function assertReadable(target: string, ctx: ScriptToolContext): string {
  if (!isAbsolute(target)) {
    throw new Error(`路径必须是绝对路径: ${target}`)
  }
  if (hasTraversal(target)) {
    throw new Error(`路径包含穿越字符，已拒绝: ${target}`)
  }
  if (!isPathGranted(target, ctx.grantedPaths)) {
    throw new Error(
      `路径不在已授权的目录内: ${target}\n` +
      `  已授权: ${ctx.grantedPaths.join('、') || '（无）'}\n` +
      `  → 请在应用里授权该目录后再试。`,
    )
  }
  return target
}

/**
 * ★★ 读文件 —— 返回文本内容
 *
 * ★ 限制最大读取长度：简历/合同这类文档可能很大，
 *   整份塞进 prompt 会挤爆 ctx 且让小模型表现下降。
 *
 * ★★ 第十八轮：读完后做**内容完整性预检**。
 *   这是内容检查的**正确拦截点** ——
 *   「文件是空的 / 被截断了 / 是乱码」这件事，
 *   只有在真的读出来之后才知道。
 *
 *   ★ 为什么这一步至关重要：
 *     坏文件读进来后，**每一步的输出单独看都是合法的**，
 *     流程会正常走完，最后给用户一份垃圾结果，
 *     而且**没有任何一层会报错**。
 *     → 必须在内容进入流程的第一刻就拦下来。
 */
export const readFileTool: ScriptTool = async (args, ctx) => {
  const path = String(args['path'] ?? '')
  const maxChars = Number(args['maxChars'] ?? 20000)
  const abs = assertReadable(path, ctx)

  // ★★ 文件 IO 走宿主接口 —— Node 与 Tauri 两套实现，
  //   上层逻辑完全一致（第十九轮的核心诉求）。
  const io = ctx.io

  // ★★ 0 字节文件 —— 明确拦下，不让它进流程
  //   ★ 先查大小再读：空文件读出来是空串，
  //   而「空串」与「文件不存在」在下游的表现完全不同，
  //   必须给出**不同的**错误提示。
  const bytes = await io.size(abs)
  if (bytes === 0) {
    throw new Error(
      `文件是空的: ${abs}\n` +
      `  → 空文件会让后面每一步都「合法地」处理空内容，` +
      `最后得到一份格式完美但什么都没有的结果。请换一个非空文件。`,
    )
  }

  // ★★★ 第三十八轮：按扩展名分流取原始文本 ——
  //   .docx 是 ZIP 二进制，用 io.read（utf8）会把非法字节替换成 U+FFFD，
  //   文件被**静默损坏**，随后解析必然失败，而错误看着像「文件坏了」。
  //   按扩展名分流是确定的；两条路径拿到的都是纯文本，后面所有预检完全共用。
  // ★ 第四十五轮：.docx 路径也传 maxChars —— 原来 .docx **完全忽略**截断上限
  // ★ 第五十轮：新增 .csv 分支 —— 引号内逗号会破坏结构 + GBK 编码会乱码
  // ★ 用 `extname` 统一判定（第四十七轮）——
  //   手写 endsWith 与 `paths.ts::extname` 是**两条判据**，必然漂移
  const fileExt = extname(path)
  const raw =
    fileExt === '.docx'
      ? await readDocxAsText(path, ctx, maxChars)
      : fileExt === '.csv'
        ? await readCsvAsText(path, ctx, maxChars)
        : fileExt === '.pdf'
          ? await readPdfAsText(path, ctx, maxChars)
          : await io.read(abs)

  // ★ 截断本身是对的（不然撑爆 ctx），但**截断后继续跑**就会让模型
  //   只看到半份简历，然后认真编出后半段 —— 这正是「凭空编造」的成因。
  if (raw.length > maxChars) {
    ctx.onProgress?.(
      `文件较长，已截断到 ${maxChars} 字`,
      `原始 ${raw.length} 字`,
    )
    const truncated = raw.slice(0, maxChars)

    // ★★★ 第三十二轮修正：静默截断（原实现有个致命漏洞）★★★
    //
    // ★★★ 原实现：把**已经截断过的文本**交给 preflightInput 去「检测截断」——
    //   而 preflight 的截断检测是**内容启发式**：
    //     ① 结尾有省略号/「已截断」标记
    //     ② 结尾停在逗号处
    //     ③ 引号没配平
    //
    //   ★ 但**代码自己造的截断点不需要长得像截断** ——
    //     一份 48000 字的合同切到 40000 字，切点恰好在句号，
    //     三条启发式**一条都不命中** → 预检返回 ok=true →
    //     → 模型只看到前 40000 字，流程**正常成功**，
    //       用户拿到一份基于半份原文的审查结果，**没有任何一层报错**。
    //
    //   实测复现（第三十二轮）：
    //     原文 48000 字 / maxChars 40000 → 预检 ok=true，issues=[]
    //
    // ★★ 修法：**显式标记截断**，让事实不依赖内容猜测。
    //   代码已经确切知道 `raw.length > maxChars`（这就是截断的事实本身），
    //   把这个事实写进文本末尾 → preflight 的标记检测**必定命中**。
    //   → 无论切点长什么样，都不会再静默放行。
    const truncatedMarked = `${truncated}\n……（内容截断：文件共 ${raw.length} 字，此处只包含前 ${maxChars} 字）`

    const verdict = preflightInput(
      { text: truncatedMarked, source: `文件 ${abs}` },
      { ...(ctx.preflight ?? {}), allowTruncation: false },
    )
    const truncIssue = verdict.issues.find((i) => i.message.includes('截断'))
    if (truncIssue) {
      throw new Error(
        `文件内容过长被截断，且不允许在不完整内容上继续: ${abs}\n` +
        `  → 原始 ${raw.length} 字，已截到 ${maxChars} 字。\n` +
        `  → 模型只看到前半部分，很可能编造后半部分。\n` +
        `  → 请拆分文件，或在场景里调大 maxChars。`,
      )
    }
    return truncatedMarked
  }

  // ★ 内容完整性预检
  const verdict = preflightInput(
    { text: raw, source: `文件 ${abs}`, fileName: abs },
    ctx.preflight ?? {},
  )
  if (!verdict.ok) {
    throw new Error(
      `输入内容检查未通过: ${abs}\n` +
      verdict.issues.map((i) => `  - ${i.message}`).join('\n') +
      `\n  → 已中止，未把有问题的内容交给模型。`,
    )
  }

  // ★★★★★ 第四十五轮：把**预检警告**上报给用户（原来被丢弃）★★★★★
  //
  //   ★★★ 为什么这是必须修的：
  //     `preflightInput` 会产出两类 issue：
  //       - `level: 'error'`  → 内容不合格 → 中止（这条一直生效）
  //       - `level: 'warning'` → 「可能选错文件」→ **原来被完全丢弃**
  //     → 场景作者配了 `expectKeywords`（如「工作」「教育」「项目」），
  //       以为有检查，实际**零效果**。
  //     → 用户把 README 喂给简历改写，界面**一声不吭**，
  //       流程照跑，产出一份基于错误文件的「简历改写结果」。
  //
  //   ★★ 注意：警告**不阻断** —— 它是「提示」，不是「拒绝」。
  //     关键词没命中不代表一定是错文件（用户可能有正当理由）。
  //   → 通过 `ctx.onProgress` 上报 → 用户在进度列表里能看见。
  const warnings = verdict.issues.filter((i) => i.level !== 'error')
  if (warnings.length > 0 && ctx.onProgress) {
    ctx.onProgress(
      `文件可能选错了：${warnings.map((i) => i.message).join('；')}`,
      '内容预检给了警告（不影响继续处理，但请确认文件是不是选对了）',
    )
  }

  return raw
}

/**
 * 写文件 —— 带 read-after-write 校验 + 产出物验收
 *
 * ★ 为什么必须回读校验：磁盘满、权限不足、杀毒软件拦截都会让写失败，
 *   而 Node 的 writeFile 在部分情况下**不报错**（数据进了 page cache）。
 *   不回读就会出现「界面说保存成功，文件其实没写进去」。
 *
 * ★★ 第十八轮：用 `readAfterWrite()` 这个**公共函数**，
 *   而不是在这里再手写一份内联逻辑。
 *   之前 `guard.ts` 里定义了 `readAfterWrite` 却从没被调用过 ——
 *   而 `tools.ts` 里另写了一份几乎一样的内联版本。
 *   → 同一件事两处实现，其中一处还是死代码。
 *   → 现在统一到 `readAfterWrite`，消除这个分叉。
 *
 * ★★ 新增：产出物验收（第 ③ 层半 + 产出物环节）
 *   read-after-write 只证明「字节写进去了」，
 *   产出物验收证明「内容做对了」——
 *   一个只写了 3 行空壳的文件，字节比对完全通过。
 */
export const writeFileTool: ScriptTool = async (args, ctx) => {
  const path = String(args['path'] ?? '')
  // ★★★ 第二十一轮：content 可能是**对象**（结构化产出物），要序列化成 JSON
  //
  //   背景：模板渲染现在会保留占位符的**原始类型**
  //   （`{{steps.rewrite.value}}` → 对象，而不是 JSON 字符串）。
  //   → 如果这里直接 `String(obj)`，会写出 `"[object Object]"` ——
  //     文件写成功了、字节校验也过了，但**内容全是垃圾**。
  //
  //   ★★ 这正是第十八轮「产出物验收」存在的意义：
  //     read-after-write 只证明「字节写进去了」，
  //     产出物验收（minChars）才抓住了这个 15 字符的垃圾。
  //   → 如果没有那道验收，这个 bug 会一路静默到用户手里。
  const rawContent = args['content']
  const content =
    typeof rawContent === 'string'
      ? rawContent
      : rawContent === undefined || rawContent === null
        ? ''
        : JSON.stringify(rawContent, null, 2)
  const abs = assertReadable(path, ctx)

  const io = ctx.io

  // ★ 第 ④ 层：read-after-write（统一走公共函数）
  // ★ 「自动建父目录」由各宿主的 write 实现负责 ——
  //   Node 版：mkdir(dirname) 再 writeFile
  //   Tauri 版：Rust 的 permission::write_file 里已有 create_dir_all
  const raw = await readAfterWrite(
    () => io.write(abs, content),
    async () => {
      try {
        const back = await io.read(abs)
        return {
          ok: true,
          matches: back === content,
          detail: `期望 ${content.length} 字，实际读回 ${back.length} 字`,
        }
      } catch (e) {
        return { ok: false, matches: false, detail: (e as Error).message }
      }
    },
  )
  if (!raw.ok) {
    throw new Error(
      `${raw.error ?? '写入失败'}: ${abs}\n` +
      `  → 可能是磁盘空间不足或被安全软件拦截。`,
    )
  }

  // ★ 产出物验收 —— 「写成功」不等于「做对了」
  //
  // ★ 只有在**有验收要求**时才做 —— 没配置就不检查，
  //   避免对「写个日志」这类场景误报。
  const accept = args['accept'] as AcceptanceOptions | undefined
  if (accept && typeof accept === 'object') {
    const verdict = acceptArtifact({ path: abs, content }, accept)
    if (!verdict.ok) {
      throw new Error(
        `产出物验收未通过: ${abs}\n` +
        verdict.issues.map((i) => `  - ${i.message}`).join('\n') +
        `\n  → 文件已写入，但内容不符合要求，请重试或调整场景配置。`,
      )
    }
  }

  return { path: abs, bytes: content.length }
}

/**
 * ★★★★ 合同分条 —— 读文件 + 按「第X条」切开（第二十一轮新增）
 *
 * ★ 为什么这一步必须是脚本而不是模型：
 *   切点是**确定性的字符串位置**，模型切会飘移 ——
 *   同一个合同切两次，条款边界不一样，后面每一步的判断都跟着错。
 *
 * ★ 为什么它自己读文件而不是复用 read_file 工具：
 *   场景 manifest 的 script 步骤只能调一个工具，
 *   而这里需要「读文件 → 切条」两个动作合成一个输出。
 *   → 在工具内部调 readFileTool（**复用**，不是复制），
 *     这样输入预检（空文件/乱码/截断）这条防线自动生效。
 */
/**
 * ★★★ 读取 .docx 为纯文本（第三十八轮）—— 合同/简历复用。
 *
 * ★ 与 splitPaperTool 的 docx 路径同一套原语、同一套错误文案：
 *   授权检查（assertReadable）→ 可选能力检查 → 空文件检查 → 二进制解析 → 段落拼文本。
 *   ★ 按扩展名分流是确定的 —— 绝不「读进来再猜是不是二进制」，猜错就是静默损坏。
 */
export async function readDocxAsText(
  path: string,
  ctx: ScriptToolContext,
  maxChars?: number,
): Promise<string> {
  const abs = assertReadable(path, ctx)

  if (!ctx.io.readBinary) {
    throw new Error(
      `当前环境不支持读取 Word 文件: ${abs}\n` +
      `  → 这个功能需要应用的完整版本（命令行预览版不支持二进制文件）。\n` +
      `  → 你可以：① 在 Word 里「另存为 → 纯文本（.txt）」后再试；\n` +
      `     ② 重新安装完整版本。`,
    )
  }

  const bytes = await ctx.io.size(abs)
  if (bytes === 0) {
    throw new Error(
      `Word 文件是空的: ${abs}\n` +
      `  → 空文件会让后面每一步都「合法地」处理空内容，` +
      `最后得到一份格式完美但什么都没有的结果。请换一个非空文件。`,
    )
  }

  await ensureDocxParser()
  const docxParas = parseDocx(await ctx.io.readBinary(abs))
  if (docxParas.length === 0) {
    throw new Error(
      `Word 文件里没有可解析的段落: ${abs}\n` +
      `  → 请确认这是真正的 Word 文档（.docx），不是改了扩展名的其他文件。`,
    )
  }
  // ★ 段间用空行分隔，保持与 .txt 路径一致的语义（splitContract 靠换行识别条款）
  const text = docxParas.map((p) => p.body).filter(Boolean).join('\n\n')

  // ★★★★★ 第四十五轮：.docx 路径**也要做内容预检** ★★★★★
  //
  //   ★★★ 原来这里**整段预检被绕过**：
  //     `readFileTool`（.txt 路径）会调 `preflightInput`，
  //     而 .docx 走的是 `readDocxAsText` —— **从不调用**。
  //     → 于是对 .docx 输入，`preflight` 里配的一切**全部失效**：
  //       minChars（内容太短）不查、expectKeywords（选错文件）不查、
  //       乱码/截断不查。
  //     → 而 .docx 是**用户最常用的输入**（论文、简历、合同都是 Word）。
  //     → 这是「一条路径有检查、另一条没有」的经典漏洞。
  //
  //   ★★ 为什么不能直接复用 `readFileTool` 的逻辑：
  //     它的输入是「读到的文本」，而这里拿到的是「解析出的段落」——
  //     两者语义相同（都是正文），所以**应当走同一道检查**。
  const verdict = preflightInput(
    { text, source: `Word 文件 ${abs}`, fileName: abs },
    ctx.preflight ?? {},
  )
  if (!verdict.ok) {
    throw new Error(
      `输入内容检查未通过: ${abs}\n` +
      verdict.issues.map((i) => `  - ${i.message}`).join('\n') +
      `\n  → 已中止，未把有问题的内容交给模型。`,
    )
  }
  const warnings = verdict.issues.filter((i) => i.level !== 'error')
  if (warnings.length > 0 && ctx.onProgress) {
    ctx.onProgress(
      `Word 文件可能选错了：${warnings.map((i) => i.message).join('；')}`,
      '内容预检给了警告（不影响继续处理，但请确认文件是不是选对了）',
    )
  }

  // ★★★ maxChars 现在**对 .docx 也生效** ★★★
  //   原来 .docx 路径**完全忽略** maxChars →
  //   一份 50 万字的 .docx 会**整个塞进内存**并逐段调用模型。
  const limit = typeof maxChars === 'number' && maxChars > 0 ? maxChars : undefined
  if (limit !== undefined && text.length > limit) {
    return text.slice(0, limit)
  }
  return text
}

/**
 * ★★★★★ 读取 .csv 为**扁平文本**（第五十轮新增）★★★★★
 *
 * ★★★ 与 `readDocxAsText` **完全同构** —— 同样的三件事：
 *   ① 授权检查（`assertReadable`）
 *   ② **内容预检**（`preflightInput`）—— 这一条是第四十五轮的血泪教训：
 *      「一条路径有检查、另一条没有 = 漏洞」→
 *      `.docx` 整段预检曾被绕过（`readDocxAsText` 从不调 `preflightInput`）。
 *      → **CSV 路径必须一开始就带上预检**，不重复那个错误。
 *   ③ maxChars 截断
 *
 * ★★ 为什么 CSV 要专门一条路径（不能当纯文本读）：
 *   ① 引号内的逗号会破坏结构（`"北京,朝阳"` 是一个字段）
 *   ② Excel 中文 Windows 导出的 CSV 是 **GBK** → 按 UTF-8 读是乱码
 *   → 这与 `.docx`「ZIP 当文本读会静默损坏」是**同一族**问题。
 *
 * ★★ 输出的是**扁平文本**（`列名：值，列名：值`）——
 *   而不是原始 CSV —— 因为下游（模型、护栏、预检）都按「正文」处理，
 *   原始 CSV 的逗号分隔对模型没有意义。
 */
export async function readCsvAsText(
  path: string,
  ctx: ScriptToolContext,
  maxChars?: number,
): Promise<string> {
  const abs = assertReadable(path, ctx)

  if (!ctx.io.readBinary) {
    throw new Error(
      `当前环境不支持读取 CSV 文件: ${abs}\n` +
      `  → 这个功能需要应用的完整版本（命令行预览版不支持二进制文件）。\n` +
      `  → 你可以：在 Excel 里「另存为 → CSV UTF-8（逗号分隔）」后再试。`,
    )
  }

  const bytes = await ctx.io.size(abs)
  if (bytes === 0) {
    throw new Error(
      `CSV 文件是空的: ${abs}\n` +
      `  → 空文件会让后面每一步都「合法地」处理空内容，` +
      `最后得到一份格式完美但什么都没有的结果。请换一个非空文件。`,
    )
  }

  // ★ 编码探测（GBK / UTF-8 / UTF-8 BOM）
  const { text: decoded, encoding } = decodeCsvBytes(
    await ctx.io.readBinary(abs),
  )
  const table = parseCsv(decoded)

  if (table.rows.length === 0) {
    throw new Error(
      `CSV 文件里没有可用的数据行: ${abs}\n` +
      `  → 请确认这是真正的表格文件（.csv），不是改了扩展名的其他文件。\n` +
      `  → 如果是 Excel 另存的，请选「CSV UTF-8（逗号分隔）」而不是「CSV（逗号分隔）」。`,
    )
  }

  // ★★ 结构问题要**如实报告**，不静默丢数据
  if (table.warnings.length > 0 && ctx.onProgress) {
    ctx.onProgress(
      `表格有些地方对不齐：${table.warnings.join('；')}`,
      '已按表头对齐处理，多的值也保留着',
    )
  }

  // ★★ 编码提示（GBK 是「能读但用户可能预期 UTF-8」的情况）
  if (encoding === 'gbk' && ctx.onProgress) {
    ctx.onProgress(
      `这个 CSV 用的是老式中文编码（GBK），已经正确读出来了`,
      '如果内容看起来不对，在 Excel 里另存为「CSV UTF-8」会更好',
    )
  }

  // ★★★★★ 内容预检（**不能被绕过** —— 第四十五轮的教训）★★★★★
  const verdict = preflightInput(
    { text: table.text, source: `CSV 文件 ${abs}`, fileName: abs },
    ctx.preflight ?? {},
  )
  if (!verdict.ok) {
    throw new Error(
      `输入内容检查未通过: ${abs}\n` +
      verdict.issues.map((i) => `  - ${i.message}`).join('\n') +
      `\n  → 已中止，未把有问题的内容交给模型。`,
    )
  }
  const warnings = verdict.issues.filter((i) => i.level !== 'error')
  if (warnings.length > 0 && ctx.onProgress) {
    ctx.onProgress(
      `CSV 文件可能选错了：${warnings.map((i) => i.message).join('；')}`,
      '内容预检给了警告（不影响继续处理，但请确认文件是不是选对了）',
    )
  }

  // ★ maxChars 对 CSV 也生效（与 .docx 一致）
  const limit = typeof maxChars === 'number' && maxChars > 0 ? maxChars : undefined
  if (limit !== undefined && table.text.length > limit) {
    return table.text.slice(0, limit)
  }
  return table.text
}

/**
 * ★★★★★ 读取 .pdf 为**正文**（第五十轮新增）★★★★★
 *
 * ★★★ 与 `readDocxAsText` / `readCsvAsText` **完全同构**：
 *   ① 授权检查（`assertReadable`）
 *   ② **内容预检**（`preflightInput`）—— 不能重复 `.docx` 那个「整段绕过」的漏洞
 *   ③ maxChars 截断
 *
 * ★★ 失败形态**分类**（第四十九轮的纪律）：
 *   「不是 PDF」/「有密码」/「损坏」/「没有文字层」——
 *   给用户的建议完全不同 → 用 `PdfExtractionError.kind` 区分。
 *
 * ★★ 为什么 PDF 必须走专用路径：
 *   PDF 是**二进制**（当纯文本读全是乱码），
 *   且需要解压流 + 字体编码映射 —— 与 `.docx` 同族。
 */
export async function readPdfAsText(
  path: string,
  ctx: ScriptToolContext,
  maxChars?: number,
): Promise<string> {
  const abs = assertReadable(path, ctx)

  if (!ctx.io.readBinary) {
    throw new Error(
      `当前环境不支持读取 PDF 文件: ${abs}\n` +
      `  → 这个功能需要应用的完整版本（命令行预览版不支持二进制文件）。\n` +
      `  → 你可以：在别的软件里把 PDF 另存为 .docx 或 .txt 后再试。`,
    )
  }

  const bytes = await ctx.io.size(abs)
  if (bytes === 0) {
    throw new Error(
      `PDF 文件是空的: ${abs}\n` +
      `  → 空文件会让后面每一步都「合法地」处理空内容，` +
      `最后得到一份格式完美但什么都没有的结果。请换一个非空文件。`,
    )
  }

  // ★ pdfjs 的加载是**惰性**的 —— 只用文本文件时完全不会加载它
  const doc = await extractPdfText(await ctx.io.readBinary(abs))

  // ★ 数据问题如实报告（不静默）
  if (doc.warnings.length > 0 && ctx.onProgress) {
    ctx.onProgress(
      `这个 PDF 有些地方要注意：${doc.warnings.join('；')}`,
      '已按能读到的内容继续处理',
    )
  }

  // ★★★★★ 内容预检（**不能被绕过** —— 第四十五轮的教训）★★★★★
  const verdict = preflightInput(
    { text: doc.text, source: `PDF 文件 ${abs}`, fileName: abs },
    ctx.preflight ?? {},
  )
  if (!verdict.ok) {
    throw new Error(
      `输入内容检查未通过: ${abs}\n` +
      verdict.issues.map((i) => `  - ${i.message}`).join('\n') +
      `\n  → 已中止，未把有问题的内容交给模型。`,
    )
  }
  const warnings = verdict.issues.filter((i) => i.level !== 'error')
  if (warnings.length > 0 && ctx.onProgress) {
    ctx.onProgress(
      `PDF 文件可能选错了：${warnings.map((i) => i.message).join('；')}`,
      '内容预检给了警告（不影响继续处理，但请确认文件是不是选对了）',
    )
  }

  // ★ maxChars 对 PDF 也生效（与 .docx / .csv 一致）
  const limit = typeof maxChars === 'number' && maxChars > 0 ? maxChars : undefined
  if (limit !== undefined && doc.text.length > limit) {
    return doc.text.slice(0, limit)
  }
  return doc.text
}

export const splitContractTool: ScriptTool = async (args, ctx) => {
  const path = String(args['path'] ?? '')
  const maxChars = Number(args['maxChars'] ?? 40000)

  // ★★★ 按扩展名分流（第三十八轮）—— .txt/.md 走文本路径，.docx 走二进制解析
  //   两条路径产出同一种东西（纯文本），下游 splitContract 零改动。
  // ★ 第五十轮：新增 .csv 分支（引号/编码不能当纯文本读）
  const splitExt = extname(path)
  const text =
    splitExt === '.docx'
      ? await readDocxAsText(path, ctx, maxChars)
      : splitExt === '.csv'
        ? await readCsvAsText(path, ctx, maxChars)
        : splitExt === '.pdf'
          ? await readPdfAsText(path, ctx, maxChars)
          : await readFileTool({ path, maxChars }, ctx)
  if (typeof text !== 'string') {
    throw new Error(`读取合同文件失败：${path}`)
  }

  const clauses = splitContract(text)
  if (clauses.length === 0) {
    throw new Error(
      `合同文件里没有可识别的条款: ${path}\n` +
      `  → 请确认文件是纯文本合同（带「第X条」这类条款编号），` +
      `     而不是扫描件图片或 PDF。`,
    )
  }

  ctx.onProgress?.(`已切分出 ${clauses.length} 条条款`)
  return clauses
}

/**
 * ★★★★ 合同规则扫描 —— 纯计算，0 模型参与（第二十一轮新增）
 *
 * ★ 这个工具的输出是**确定性的**：同样的条款永远得到同样的命中项。
 *   它是整条链路里「确定性问题 0 模型参与」这条主张的落点。
 *
 * ★ 它不碰文件 —— 输入是上一步（split_contract）的输出。
 *   这也让它可以被单元测试直接测，不需要文件系统。
 */
export const scanContractRulesTool: ScriptTool = async (args) => {
  const clauses = args['clauses']
  if (!Array.isArray(clauses)) {
    throw new Error(
      `scan_contract_rules 需要 clauses 参数（上一环节的分条结果），但收到的是 ${
        typeof clauses
      }`,
    )
  }
  const hits = scanContractRules(clauses as never)
  return {
    hits,
    scannedClauses: clauses.length,
    hitCount: hits.length,
    highCount: hits.filter((h) => h.level === 'high').length,
  }
}

/**
 * ★★★★ 整理待判定清单 —— 把规则命中的条款取回完整正文（第二十一轮新增）
 *
 * ★ 为什么需要这一步：
 *   规则命中项里带的「原文证据」是**截断的片段**（前 60 字），
 *   直接丢给模型 → 模型基于半句话下判断 → 结论不可靠。
 *   → 这里把命中条款的**完整正文**取回来。
 *
 * ★ 为什么用脚本而不是让模型自己去原文里找：
 *   「找到第 4 条的完整正文」是**确定性定位**，不是理解任务。
 *   让模型定位 = 它可能找到别的条款 = 风险张冠李戴。
 *
 * ★ 输出两样东西：
 *   flagged —— 结构化数组（给上游 businessRules 用）
 *   text   —— 拼好的清单文本（给 LLM 步骤的 prompt 用）
 *
 * ★ 同一条款被多条规则命中时，只出现一次（去重）——
 *   否则模型会对着同一条款判好几次，产出重复的风险点。
 */
export const collectFlaggedClausesTool: ScriptTool = async (args) => {
  const clauses = args['clauses']
  const scan = args['scan']

  if (!Array.isArray(clauses)) {
    throw new Error(
      `collect_flagged_clauses 需要 clauses 参数（分条结果），但收到的是 ${typeof clauses}`,
    )
  }
  if (!scan || typeof scan !== 'object') {
    throw new Error(
      `collect_flagged_clauses 需要 scan 参数（规则扫描结果），但收到的是 ${typeof scan}`,
    )
  }

  const hits = Array.isArray((scan as Record<string, unknown>)['hits'])
    ? ((scan as Record<string, unknown>)['hits'] as Array<Record<string, unknown>>)
    : []

  // 去重：按条款序号
  const seen = new Set<number>()
  const flagged: Array<Record<string, unknown>> = []
  for (const h of hits) {
    const idx = Number(h?.['clauseIndex'])
    if (!Number.isFinite(idx)) continue
    if (seen.has(idx)) continue
    seen.add(idx)

    const clause = clauses.find(
      (c) => (c as Record<string, unknown>)['index'] === idx,
    ) as Record<string, unknown> | undefined
    if (!clause) continue

    // ★ 同一个条款可能被多条规则命中 —— 全部记下来，
    //   模型需要知道「这一条有 2 个问题」
    const ruleNames = hits
      .filter((x) => Number(x?.['clauseIndex']) === idx)
      .map((x) => String(x?.['ruleName'] ?? ''))
      .filter(Boolean)

    flagged.push({
      clauseIndex: idx,
      title: String(clause['title'] ?? ''),
      body: String(clause['body'] ?? ''),
      ruleNames,
      levels: hits
        .filter((x) => Number(x?.['clauseIndex']) === idx)
        .map((x) => String(x?.['level'] ?? '')),
    })
  }

  // ★ 拼成给模型看的清单 —— 编号清晰，便于模型逐条对应
  const text = flagged
    .map((f, i) => {
      const names = (f['ruleNames'] as string[]).join('、')
      return `【条款 ${i + 1}】（原文第 ${f['clauseIndex']} 条 · ${f['title']}）\n` +
        `已命中规则：${names}\n` +
        `条款正文：\n${f['body']}`
    })
    .join('\n\n')

  return { flagged, text, count: flagged.length }
}

/**
 * ★★★★ 论文分块 —— 读文件 + 切段 + 统计（第二十八轮新增）
 *
 * ★★★ 为什么这一步必须是脚本而不是模型：
 *   段落边界是**确定性的位置问题** —— 同样的论文切两次必须完全一样。
 *   模型切会飘移，而后面每一步（逐段润色、聚合）都依赖这个边界。
 *   → 一旦边界飘了，润色结果就会张冠李戴。
 *
 * ★★★ 为什么它自己读文件而不是让场景写两步：
 *   场景 manifest 的 script 步骤只能调一个工具，
 *   而这里需要「读文件 → 切段 → 统计」三个动作合成一个输出。
 *   → 在工具内部调 readFileTool（**复用**，不是复制），
 *     这样输入预检（空文件/乱码/截断）这条防线自动生效。
 *
 * ★★★ 关键设计：**只把正文段落交给模型**
 *   返回的 `bodyIndexes` 只含正文段落的序号 ——
 *   标题、参考文献、图表标题**根本不会进入模型视野**。
 *   → 这是结构性保证，不靠 prompt 叮嘱「不要改标题」。
 */
export const splitPaperTool: ScriptTool = async (args, ctx) => {
  const path = String(args['path'] ?? '')
  const maxChars = Number(args['maxChars'] ?? 60000)

  // ★★★ 按扩展名分流（第二十九轮新增）★★★
  //
  // ★★ 为什么必须分流，而不能「一律用 readFileTool」：
  //   .docx 是 **ZIP 二进制**。用 utf8 读会把非法字节序列替换成 U+FFFD ——
  //   文件被**静默损坏**，随后解压必然失败，
  //   而错误信息是「zip 损坏」→ 用户会以为是文件坏了，
  //   实际是我们把它读坏了。
  //
  // ★★ 为什么不用「读进来再猜是不是二进制」：
  //   猜错了就是静默损坏。**按扩展名分流是确定的**。
  const isDocx = extname(path) === '.docx'
  let paragraphs: PaperParagraph[] = []
  let sourceLabel = path

  if (isDocx) {
    // ── .docx 路径 ──────────────────────────────
    // ★ 授权检查与文本路径完全一致（同一套 assertReadable）
    const abs = assertReadable(path, ctx)

    // ★★ 二进制读是**可选能力** —— 缺失时必须给出可操作的说明，
    //   而不是「Cannot read property of undefined」
    if (!ctx.io.readBinary) {
      throw new Error(
        `当前环境不支持读取 Word 文件: ${abs}\n` +
        `  → 这个功能需要应用的完整版本（命令行预览版不支持二进制文件）。\n` +
        `  → 你可以：① 在 Word 里「另存为 → 纯文本（.txt）」后再试；\n` +
        `     ② 重新安装完整版本。`,
      )
    }

    const bytes = await ctx.io.size(abs)
    if (bytes === 0) {
      throw new Error(
        `Word 文件是空的: ${abs}\n` +
        `  → 空文件会让后面每一步都「合法地」处理空内容，` +
        `最后得到一份格式完美但什么都没有的结果。请换一个非空文件。`,
      )
    }

    // ★ 载入解压库（动态 import，首次调用时才付出代价）
    await ensureDocxParser()

    const bin = await ctx.io.readBinary(abs)
    const docxParas = parseDocx(bin)

    // ★★★ 统一成 PaperParagraph 结构 ——
    //   这是本轮最重要的架构要求：
    //   **两条输入路径产出同一种结构**，
    //   下游（foreach 逐段润色、脚本聚合）零改动。
    //   → 加一种输入格式不该让整条链路变形。
    paragraphs = docxParas.map((p) => ({
      index: p.index,
      kind: p.kind as PaperParagraph['kind'],
      body: p.body,
      offset: 0, // ★ docx 路径没有字符偏移的概念
      chars: p.chars,
    }))
    sourceLabel = `${abs}（Word 文档，已解析出 ${paragraphs.length} 段）`
  } else {
    // ── 纯文本路径（.txt / .md）─────────────────
    // ★ 复用 readFileTool —— 输入预检（空/乱码/截断）全部继承
    const text = await readFileTool({ path, maxChars }, ctx)
    if (typeof text !== 'string') {
      throw new Error(`读取论文文件失败：${path}`)
    }
    paragraphs = splitPaper(text)
  }

  if (paragraphs.length === 0) {
    throw new Error(
      `论文文件里没有可识别的段落: ${path}\n` +
      `  → 请确认文件是纯文本论文（.txt / .md）或 Word 文档（.docx），` +
      `     而不是扫描件图片或 PDF。`,
    )
  }

  const bodyParas = paragraphs.filter((p) => p.kind === 'body')
  if (bodyParas.length === 0) {
    throw new Error(
      `论文里没有识别到正文段落: ${path}\n` +
      `  → 论文需要至少一段正文（连续的中文/英文段落）才能润色。\n` +
      `  → 如果文件里只有标题，请检查是不是选错了文件。`,
    )
  }

  const stats = computePaperStats(paragraphs)

  ctx.onProgress?.(
    `已切分出 ${paragraphs.length} 段（其中正文 ${bodyParas.length} 段，共 ${stats.totalChars} 字）`,
  )

  return {
    paragraphs,
    stats,
    // ★★ 只把**正文段落**交给模型 ——
    //   标题、参考文献、图表标题都不该被润色。
    //   → 提前筛掉，模型就碰不到它们（结构性保证，不靠 prompt 叮嘱）。
    //
    // ★★★ 这里给的是**段落对象数组**，不是序号数组 ——
    //   因为 foreach 的 body 要访问 `{{paragraph.body}}`（原文），
    //   光有序号是没法渲染 prompt 的。
    //   → 序号数组另存一份，给「只关心序号」的场景用。
    bodyParagraphs: bodyParas,
    bodyIndexes: bodyParas.map((p) => p.index),
    notes: describePaperStats(stats),
    // ★ 输入来源 —— 让下游与日志知道「这份论文是从哪来的、怎么解析的」
    source: sourceLabel,
  }
}

/**
 * ★★★★ 论文聚合 —— 把逐段润色结果拼回完整论文（第二十八轮新增）
 *
 * ★★★ 这个工具是整个场景可信度的来源：
 *   它保证「标题没被改」「段落顺序没变」「参考文献没被丢」
 *   —— 这三条是**结构性保证**，不是「指望模型听话」。
 *
 * ★★ 如果让模型输出整篇论文，上面三条全都变成「祈祷」。
 *
 * ★★★ 输入是「段落数组」+「润色结果数组」（foreach 的产出）：
 *   foreach 的产出是一个数组，第 i 项对应第 i 段的润色结果。
 *   → 这里必须**按位置**对上，而不是靠模型给的序号 ——
 *     序号是模型给的，可能错；位置是引擎给的，一定对。
 */
export const assemblePaperTool: ScriptTool = async (args, ctx) => {
  const paragraphs = args['paragraphs']
  const polished = args['polished']

  if (!Array.isArray(paragraphs)) {
    throw new Error(
      `assemble_paper 需要 paragraphs 参数（分块结果），但收到的是 ${typeof paragraphs}`,
    )
  }
  if (!Array.isArray(polished)) {
    throw new Error(
      `assemble_paper 需要 polished 参数（逐段润色结果数组），但收到的是 ${typeof polished}`,
    )
  }

  const paras = paragraphs as PaperParagraph[]

  // ★★★ 按**位置**对应，而不是靠模型给的序号 ——
  //
  //   foreach 的产出数组第 i 项就是第 i 个正文段落的润色结果。
  //   而 paras 里混着标题/参考文献/正文 ——
  //   → 先筛出正文段落，再按位置一一对应。
  const bodyParas = paras.filter((p) => p.kind === 'body')
  const map: Record<number, string> = {}
  let dropped = 0
  for (let i = 0; i < bodyParas.length; i++) {
    // ★★★★ 第二十九轮修正：产出**可能是结构化对象** ★★★★
    //
    //   ★★★ 这是一个真机实测抓出来的**真实缺陷**：
    //     原来这里写的是 `if (typeof v !== 'string') continue` ——
    //     而 foreach 的 body 步骤产出的是**结构化对象**
    //     （`{润色后正文, 改动类型, 是否涉及数据或引文}`），
    //     **不是字符串**。
    //     → 每一段都被 `continue` 跳过 → 聚合结果**全是原文**。
    //     → 而流程**正常成功**，产出物看起来是完整的论文。
    //     → 用户以为润色过了，其实一个字都没改。
    //     ★ 这正是「看起来对但其实错了」的最坏形态。
    //
    //   ★★ 修法：用共享的 extractProducedText 取「产出文本」。
    //     与内容守恒护栏共用同一套提取逻辑 → 不会再有分叉。
    const v = extractProducedText(polished[i])
    if (v === null) {
      dropped++
      continue
    }
    const text = v.trim()
    if (!text) {
      dropped++
      continue
    }
    map[bodyParas[i]!.index] = text
  }

  // ★★★ 全部段落都没取到文本 —— 必须报错，不能静默产出原文 ★★★
  //
  //   这是本缺陷最危险的地方：如果只是「丢了几段」，用户还能发现；
  //   如果「全丢了」，产出就是**原文**，看起来完全正常。
  //   → 所以这里显式检查「正文段落数 > 0 但一段都没落上」。
  if (bodyParas.length > 0 && Object.keys(map).length === 0) {
    throw new Error(
      `聚合时没能从任何一段的润色结果里取到正文（正文共 ${bodyParas.length} 段）。\n` +
      `  → 这通常说明润色结果的格式与预期不符。\n` +
      `  → 已中止 —— 不会给你一份「看起来是润色结果、其实是原文」的文件。`,
    )
  }

  const full = assemblePaper(paras, map)

  // ★★★ 落盘前做一次**结构对照** ——
  //   聚合后的文本必须至少包含原文的所有非正文段落。
  //   → 如果某个标题被「吃」了，这里能发现。
  const missing: string[] = []
  for (const p of paras) {
    if (p.kind === 'body') continue
    const head = p.body.slice(0, 12)
    if (head && !full.includes(head)) missing.push(head)
  }
  if (missing.length > 0) {
    throw new Error(
      `聚合后丢失了 ${missing.length} 个非正文段落（可能是标题或参考文献）：\n` +
      missing.slice(0, 5).map((m) => `  - ${m}`).join('\n') +
      `\n  → 这通常意味着润色结果与原文段落对不上，请重试。`,
    )
  }

  // ★ 部分段落没取到文本时，明确说出来（不静默）
  if (dropped > 0) {
    // ★ 注意：这里**不抛错** —— 部分段落失败已经由 foreach 的 onError 语义决定了
    //   （默认 abort，所以正常流程走到这里时 dropped 必然是 0）。
    //   → 但若场景配了 keepGoing，就要让用户看见「有 N 段没润色」。
    //
    // ★★★ 第三十二轮修正：`ctx` 之前**根本没在形参里声明** ——
    //   函数签名是 `async (args) => {...}`，这里却写 `ctx?.onProgress?.()`。
    //   可选链只能防「ctx 为 null/undefined」，**防不住「ctx 未声明」** ——
    //   那会抛 `ReferenceError: ctx is not defined`，
    //   整个论文聚合直接崩掉（keepGoing 场景必崩）。
    //   → 形参补上 ctx；并且回调本身要兜住，
    //     因为进度回调属于「展示层」，不该让它的异常破坏内容聚合。
    try {
      ctx?.onProgress?.(
        `有 ${dropped} 段没有取到润色结果，这些段落保留原文`,
        `共 ${bodyParas.length} 段正文`,
      )
    } catch {
      // 进度回调失败不影响产出 —— 静默忽略
    }
  }

  return full
}

/**
 * ★★★★ 逐段改动溯源报告（第二十九轮新增）★★★
 *
 * ★★★ 为什么需要这个工具：
 *   学术写作里「**每一处改动都要能解释**」是硬要求 ——
 *   导师/审稿人问「你这里为什么改了」，你必须答得上来。
 *
 * ★★★ 而模型**其实已经产出了**改动信息：
 *   `改动类型`（语言润色/语句精简/…）与 `是否涉及数据或引文`。
 *   → 但聚合时把结构化产出压成了纯文本，**这些信息全丢了**。
 *   → 这就是「模型辛苦产出的信息白产」—— 不是没做，是做了没留住。
 *
 * ★★★ 为什么报告是**独立产出物**，而不是塞进论文正文：
 *   ① 报告**不是论文的一部分** —— 混进去会破坏论文格式
 *   ② 用户要能**逐段核对** —— 需要「第 N 段 / 改了什么 / 原文 → 改后」
 *   ③ 报告可**单独重跑**而不重新调用模型
 *
 * ★★ 注意：报告**不含**标题与参考文献（它们根本没被润色，
 *   出现在报告里只会让人以为「这些也改了」）。
 */
export const buildChangeReportTool: ScriptTool = async (args) => {
  const paragraphs = args['paragraphs']
  const polished = args['polished']
  const source = args['source']

  if (!Array.isArray(paragraphs)) {
    throw new Error(
      `build_change_report 需要 paragraphs 参数（分块结果），但收到的是 ${typeof paragraphs}`,
    )
  }
  if (!Array.isArray(polished)) {
    throw new Error(
      `build_change_report 需要 polished 参数（逐段润色结果数组），但收到的是 ${typeof polished}`,
    )
  }

  const paras = paragraphs as PaperParagraph[]
  // ★★★ 必须与聚合用**同一套**取文本逻辑 ——
  //   否则会出现「报告说改了、论文里没改」这种「看起来对但其实错了」。
  //   → buildChangeRecords 内部调用的是 produced-text.ts 的 extractProducedText，
  //     与 assemblePaperTool 用的是同一个函数。
  const records = buildChangeRecords(paras, polished)

  let originalChars = 0
  let polishedChars = 0
  for (const r of records) {
    originalChars += r.original.length
    polishedChars += r.polished.length
  }

  return renderChangeReport(records, {
    source: typeof source === 'string' ? source : undefined,
    originalChars,
    polishedChars,
  })
}

/**
 * ★★★★ 把润色结果回写到原 .docx（第三十九轮）—— 保留全部格式。
 *
 * ★ 为什么是「定点替换」而不是「生成新 docx」：
 *   用户的论文里有样式、编号、页眉页脚、图片、参考文献域……
 *   生成新 docx 会全部丢失。这里只改 word/document.xml 里正文段落的文字，
 *   其余 ZIP 成员与所有样式标签一个字节都不动。
 *
 * ★ 段落对齐：用 buildChangeRecords 得到的 records（与报告、聚合同一套逻辑），
 *   按 index 定位——不依赖模型自报的序号（那些不可信）。
 *
 * ★ 只回写**正文段落**（records 本来就只含 body）；标题/参考文献/表格段落原样保留。
 */
export const exportDocxTool: ScriptTool = async (args, ctx) => {
  const source = String(args['source'] ?? '')
  const path = String(args['path'] ?? '')
  const paragraphs = args['paragraphs']
  const polished = args['polished']

  if (!Array.isArray(paragraphs) || !Array.isArray(polished)) {
    throw new Error(
      `export_docx 需要 paragraphs 与 polished 参数，收到的是 ${typeof paragraphs} / ${typeof polished}`,
    )
  }
  if (!ctx.io.readBinary || !ctx.io.writeBinary) {
    throw new Error(
      '当前环境不支持读写 Word 文件（需要完整版本）。\n' +
      '  → 你可以：① 用界面里的「润论文」场景，它会生成文本润色稿；\n' +
      '     ② 或把润色稿手动贴回 Word。',
    )
  }

  // ★★ 输入不是 .docx 时优雅跳过（manifest 不支持条件步骤）——
  //   .txt 输入的用户不该看到「回写失败」，也不该凭空多出一个假 Word。
  if (extname(source) !== '.docx') {
    ctx.onProgress?.('输入不是 Word 文件，跳过 .docx 回写（文本润色稿已正常导出）')
    return { skipped: true, reason: 'source is not .docx' }
  }

  // ★ 授权检查（读源文件 + 写目标文件都走 assertReadable 同一套语义）
  const absSource = assertReadable(source, ctx)
  const absTarget = assertReadable(path, ctx)
  const original = await ctx.io.readBinary(absSource)

  // ★ 与报告/聚合完全同一套对齐逻辑（复用，不重写）
  const records = buildChangeRecords(paragraphs as PaperParagraph[], polished)
  const replacements: Record<number, string> = {}
  for (const r of records) {
    // ★ 只回写「确实有变化且非空」的段落 —— 绝不把空结果写进用户文档
    if (r.changed && r.polished.length > 0) replacements[r.index] = r.polished
  }
  if (Object.keys(replacements).length === 0) {
    throw new Error(
      '没有任何段落产生有效润色，拒绝生成 Word 文件。\n' +
      '  → 这可能是模型输出异常或原文为空；此时原样复制一份 Word 没有意义。',
    )
  }

  const deps = await getFflate()
  const out = rewriteDocxParagraphs(original, replacements, deps)
  const written = await ctx.io.writeBinary(absTarget, out)

  ctx.onProgress?.(
    `已回写 ${Object.keys(replacements).length} 段到 Word 文件`,
    `${written} 字节`,
  )
  return {
    path: absTarget,
    bytes: written,
    paragraphsRewritten: Object.keys(replacements).length,
  }
}

/**
 * ★★★ 标准工具注册表 —— manifest 里的 tool 名对应这里的键
 *
 * ★ 第十九轮的关键变化：**工具本身不再绑定任何 IO 实现**。
 *   IO 由 `ScriptToolContext.io` 提供（必填），
 *   → 工具代码在 Node 与 Tauri 下**逐行相同**。
 *
 *   ★ 为什么这样更好：
 *     如果工具注册表是「Node 版的」，产品端就得再造一份 Tauri 版 ——
 *     那就是两条平行执行路径，测试测不到产品那条。
 *     → 现在只有一份工具代码，两种宿主都跑它。
 */
export const BUILTIN_TOOLS: Record<string, ScriptTool> = {
  read_file: readFileTool,
  write_file: writeFileTool,

  // ★★ 合同审查专用（第二十一轮新增）
  //
  // ★ 为什么合同工具要单独放一个文件而不是塞进这里：
  //   这里放的是「通用 IO 工具」，与场景无关；
  //   合同工具带着一整套领域规则库，塞进来会让本文件从
  //   「工具层」退化成「工具层 + 某个场景的实现」。
  //   → 分开放，通用层与领域层各司其职。
  split_contract: splitContractTool,
  scan_contract_rules: scanContractRulesTool,
  collect_flagged_clauses: collectFlaggedClausesTool,

  // ★★ 论文润色专用（第二十八轮新增）
  //
  // ★ 与合同工具同构：领域逻辑在 paper-tools.ts（纯函数），
  //   宿主封装在 paper-tool-adapters.ts。
  //   → 这里只做注册，保持 tools.ts 是「通用工具注册表」。
  split_paper: splitPaperTool,
  assemble_paper: assemblePaperTool,
  build_change_report: buildChangeReportTool,
  // ★★★ 第三十九轮：把润色结果回写原 .docx（保留格式）
  export_docx: exportDocxTool,
}
