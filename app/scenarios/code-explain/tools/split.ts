/**
 * ★ 代码解释场景自带的工具 —— 把代码切成**可解释的块**
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【为什么按代码结构切，而不是按空行】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★ 翻译场景按空行切（段落是翻译的语义单元）；
 *   而**代码的空行是随意的** ——
 *   作者可能为了好看空两行，也可能整个文件一个空行都没有。
 *   → 按空行切会切出「一个函数体」这种没法解释的碎片。
 *
 * ★★★ 代码真正的语义单元是**顶层定义**：
 *   函数 / 类 / 常量声明 / 顶层语句块。
 *   → 按它们切，每一块都是「一个完整的可解释单元」。
 *
 * ★★ 怎么判断「顶层」：
 *   用**缩进**判断（Python 靠缩进，JS/TS 靠大括号）。
 *   → 缩进为 0 的行 = 顶层。
 *   → 简单、确定、跨语言够用。
 *
 * ★★ 为什么要「场景自带」而不是进平台工具表：
 *   「按什么粒度切代码」是**代码解释特有的语义** ——
 *   平台工具表里大半是领域专用，硬编码在引擎里
 *   → 每加一个场景特有能力都要改引擎源码。
 */

import type { ScriptToolContext } from '../../../src/orchestrator/runner.ts'

/** 切出来的一块代码 */
export interface CodeChunk {
  /** 从 1 开始的序号 */
  index: number
  /** 这一块的代码文本 */
  text: string
  /** 原始字符数 */
  chars: number
  /** 第一行（界面上给用户看的「这是哪一块」） */
  head: string
}

/**
 * ★ 这一行是不是「代码」（不是空白、不是注释）
 *
 * ★★ 判据要覆盖各语言的注释语法：
 *   - `#` —— Python / Shell / Ruby / PHP
 *   - 双斜杠 —— JS / TS / Java / Go / Rust / C
 *   - 块注释起止 —— C 系块注释（这里只看行首）
 *   - 星号 —— 块注释的续行
 *
 * ★★★ 为什么必须判断注释：
 *   一个只有注释的文件，模型「解释」它 = 生成一堆废话，
 *   而用户以为自己得到了「这个文件的说明」。
 */
function isCodeLine(line: string): boolean {
  const t = (line ?? '').trim()
  if (t.length === 0) return false
  if (t.startsWith('#')) return false
  if (t.startsWith('//')) return false
  if (t.startsWith('/*')) return false
  if (t.startsWith('*')) return false
  if (t.startsWith('<!--')) return false
  return true
}

/**
 * ★ 按顶层定义切分代码
 *
 * @param text      代码全文
 * @param maxChars  单块最大字符数（超了就按行再切）
 */
export function splitCode(text: string, maxChars = 1500): CodeChunk[] {
  const lines = String(text ?? '').split(/\r?\n/)

  // ── 找出顶层块的边界 ──────────────────────────────
  const blocks: string[][] = []
  let current: string[] = []

  for (const line of lines) {
    // 顶层 = 缩进为 0，且不是空行、不是纯注释
    const isTopLevel =
      line.trim().length > 0 &&
      !/^\s/.test(line) &&
      !/^\s*[#/*]/.test(line)

    if (isTopLevel && current.length > 0) {
      blocks.push(current)
      current = [line]
    } else {
      current.push(line)
    }
  }
  if (current.length > 0) blocks.push(current)

  // ★ 过滤掉「没有可解释代码」的块
  //
  // ★★★ 为什么不能只过滤空白块（实测踩到）：
  //   纯注释的文件（`# just a comment`）会被切成 1 块 ——
  //   而**纯注释没有代码可解释**，
  //   让模型去「解释一段注释」= 生成一堆废话。
  //   → 判据：块里必须至少有一行**不是注释、也不是空白**的**代码**。
  const nonEmpty = blocks.filter((b) => b.some(isCodeLine))

  // ── 超长块按行再切 ────────────────────────────────
  const chunks: CodeChunk[] = []
  let index = 1

  for (const block of nonEmpty) {
    const text = block.join('\n')
    if (text.length <= maxChars) {
      chunks.push({
        index: index++,
        text,
        chars: text.length,
        head: (block.find((l) => l.trim().length > 0) ?? '').trim().slice(0, 60),
      })
      continue
    }
    // 超长 → 按行累加，直到超过上限
    let buf: string[] = []
    let bufLen = 0
    for (const line of block) {
      if (bufLen + line.length > maxChars && buf.length > 0) {
        const t = buf.join('\n')
        chunks.push({
          index: index++,
          text: t,
          chars: t.length,
          head: (buf.find((l) => l.trim().length > 0) ?? '').trim().slice(0, 60),
        })
        buf = []
        bufLen = 0
      }
      buf.push(line)
      bufLen += line.length
    }
    if (buf.length > 0) {
      const t = buf.join('\n')
      chunks.push({
        index: index++,
        text: t,
        chars: t.length,
        head: (buf.find((l) => l.trim().length > 0) ?? '').trim().slice(0, 60),
      })
    }
  }

  return chunks
}

/**
 * ★ 把切分结果拼回完整文本
 *
 * ★★ 为什么要「拼回去」而不是只输出分块：
 *   用户要的是**一份完整的解释**，
 *   而不是一个分块列表 —— 界面读起来会像碎片。
 *   → 拼接是**确定性**的（顺序不变、内容不变），
 *     不依赖模型「记住顺序」。
 */
export function assembleExplanations(items: unknown[]): string {
  const parts: string[] = []
  for (const it of items) {
    const o = (it ?? {}) as Record<string, unknown>
    const exp = typeof o['解释'] === 'string' ? o['解释'] : ''
    const points = Array.isArray(o['关键点']) ? (o['关键点'] as unknown[]) : []
    if (!exp && points.length === 0) continue
    const bullet = points
      .map((p) => String(p ?? '').trim())
      .filter((s) => s.length > 0)
      .map((s) => `  · ${s}`)
      .join('\n')
    parts.push(bullet ? `${exp}\n${bullet}` : exp)
  }
  return parts.join('\n\n')
}

/** ★ 工具形态 —— 与平台的 ScriptTool 契约一致 */
export const splitCodeTool = async (
  args: Record<string, unknown>,
): Promise<unknown> => {
  const text = String(args['text'] ?? '')
  const chunks = splitCode(
    text,
    typeof args['maxChars'] === 'number' ? args['maxChars'] : undefined,
  )
  return {
    chunks,
    count: chunks.length,
    totalChars: chunks.reduce((n, c) => n + c.chars, 0),
  }
}

/** ★ 工具形态 —— 拼回完整解释 */
export const assembleExplanationsTool = async (
  args: Record<string, unknown>,
): Promise<unknown> => {
  const items = Array.isArray(args['items']) ? (args['items'] as unknown[]) : []
  return assembleExplanations(items)
}

/** ★ 场景工具的上下文类型（避免未使用参数的告警） */
export type _Ctx = ScriptToolContext
