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
 * 【安全边界】
 *
 * 所有涉及文件系统的工具都必须：
 *   1. 检查路径是否落在 grantedPaths 内（授权目录）
 *   2. 拒绝路径穿越（../）
 *   3. 写操作走 read-after-write 校验
 *
 * ⚠️ Rust 侧（app/src-tauri/src/commands.rs）必须实现**等价**的检查 ——
 *   TS 侧这份实现是给测试和 Web 预览用的，不能当成安全边界。
 *
 * 【为什么放在 TS 而不是只放 Rust】
 *
 * 编排层的测试要能跑在没有 Rust 工具链的环境里。
 * 本机 Rust 工具链未安装，sidecar.rs 至今无法编译验证 ——
 * 把工具契约先用 TS 落地并测透，Rust 侧照着移植即可。
 */

import { readFile, writeFile, mkdir, stat } from 'node:fs/promises'
import { dirname, isAbsolute, resolve, sep } from 'node:path'

import type { ScriptTool, ScriptToolContext } from './runner.ts'

/**
 * 路径是否在授权目录内。
 *
 * ★ 用 resolve + 前缀比较，不用 startsWith 直接比字符串 ——
 *   '/Users/foo/bar2'.startsWith('/Users/foo/bar') 是 true，
 *   但 '/Users/foo/bar2' 并不在 '/Users/foo/bar' 目录内。
 */
export function isPathGranted(
  target: string,
  grantedPaths: string[],
): boolean {
  if (grantedPaths.length === 0) return false
  const abs = resolve(target)
  for (const g of grantedPaths) {
    const root = resolve(g)
    if (abs === root) return true
    if (abs.startsWith(root.endsWith(sep) ? root : root + sep)) return true
  }
  return false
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
 * 读文件 —— 返回文本内容
 *
 * ★ 限制最大读取长度：简历/合同这类文档可能很大，
 *   整份塞进 prompt 会挤爆 ctx 且让小模型表现下降。
 */
export const readFileTool: ScriptTool = async (args, ctx) => {
  const path = String(args['path'] ?? '')
  const maxChars = Number(args['maxChars'] ?? 20000)
  const abs = assertReadable(path, ctx)

  let st
  try {
    st = await stat(abs)
  } catch {
    throw new Error(`文件不存在: ${abs}`)
  }
  if (!st.isFile()) throw new Error(`不是一个文件: ${abs}`)

  const raw = await readFile(abs, 'utf8')
  if (raw.length > maxChars) {
    ctx.onProgress?.(
      `文件较长，已截断到 ${maxChars} 字`,
      `原始 ${raw.length} 字`,
    )
    return raw.slice(0, maxChars)
  }
  return raw
}

/**
 * 写文件 —— 带 read-after-write 校验
 *
 * ★ 为什么必须回读校验：磁盘满、权限不足、杀毒软件拦截都会让写失败，
 *   而 Node 的 writeFile 在部分情况下**不报错**（数据进了 page cache）。
 *   不回读就会出现「界面说保存成功，文件其实没写进去」。
 */
export const writeFileTool: ScriptTool = async (args, ctx) => {
  const path = String(args['path'] ?? '')
  const content = String(args['content'] ?? '')
  const abs = assertReadable(path, ctx)

  // 自动建目录 —— 用户选了「保存到 ~/Documents/输出/」时那层目录可能不存在
  await mkdir(dirname(abs), { recursive: true })

  await writeFile(abs, content, 'utf8')

  // read-after-write
  const back = await readFile(abs, 'utf8')
  if (back !== content) {
    throw new Error(
      `写入后回读校验不匹配: ${abs}\n` +
      `  期望 ${content.length} 字，实际读回 ${back.length} 字。\n` +
      `  → 可能是磁盘空间不足或被安全软件拦截。`,
    )
  }

  return { path: abs, bytes: Buffer.byteLength(content, 'utf8') }
}

/** 标准工具注册表 —— manifest 里的 tool 名对应这里的键 */
export const BUILTIN_TOOLS: Record<string, ScriptTool> = {
  read_file: readFileTool,
  write_file: writeFileTool,
}
