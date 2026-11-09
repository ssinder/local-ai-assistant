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
import type { ScriptTool, ScriptToolContext } from './runner.ts'
import { isAbsolute, isWithin, resolve } from './paths.ts'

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

  const raw = await io.read(abs)

  // ★ 截断本身是对的（不然撑爆 ctx），但**截断后继续跑**就会让模型
  //   只看到半份简历，然后认真编出后半段 —— 这正是「凭空编造」的成因。
  if (raw.length > maxChars) {
    ctx.onProgress?.(
      `文件较长，已截断到 ${maxChars} 字`,
      `原始 ${raw.length} 字`,
    )
    const truncated = raw.slice(0, maxChars)
    // ★ 截断后必须**告知并拦截**，而不是静默继续
    const verdict = preflightInput(
      { text: truncated, source: `文件 ${abs}` },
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
    return truncated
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
  const content = String(args['content'] ?? '')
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
}
