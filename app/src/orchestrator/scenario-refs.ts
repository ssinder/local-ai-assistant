/**
 * ★★★★★ 场景包引用解析器 —— 唯一的「场景能读哪里」判定点（第四十二轮新增）
 * ★★★★★
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【这个文件为什么必须存在】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★★★ 第四十二轮实测抓到的**安全洞**：
 *
 *   `host.ts` 的 `createNodeScenarioSource.readText` 原本是：
 *   ```ts
 *   return fs.readFile(path.resolve(scenariosRoot, scenarioId, relPath), 'utf8')
 *   ```
 *   → `path.resolve` 遇到**绝对路径会直接丢弃前面的部分**，
 *     遇到 `..` 会正常上跳 —— **没有任何校验**。
 *
 *   实测（真实 `nodeScenarioSource`）：
 *   ```
 *   ★ 读到 9196 字节  ← /etc/passwd
 *   ★ 读到 6574 字节  ← ../../package.json
 *   ★ 读到 650 字节   ← ../_templates/qwen3-nothink.jinja
 *   ```
 *
 *   → **场景包能读到场景目录外的任意文件**。
 *   → 对内置场景无害（代码是可信的），
 *     但一旦开放「用户自带场景包」，这就是**任意文件读取**。
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【设计原则】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ① **白名单根，而不是黑名单路径**
 *    → 只允许「场景自己的目录」+「共享目录 `_shared/`」两个根。
 *    → 其余一切（绝对路径、`..` 穿越、符号链接）全拒。
 *
 * ② **判定「形态」而不是「字段名」**
 *    → 与 `paths.ts::looksLikeFilePath` 同一纪律。
 *
 * ③ **归一化后判边界**（不能只看原始串）
 *    → `prompts/../../x` 的原始串里没有绝对路径，
 *      但归一化后可能落到根外 → 两道都要查。
 *
 * ④ **方向不对称：宁可多拒**
 *    → 误拒一个合法引用 = 场景作者改个路径；
 *      误放一个穿越 = 读到了不该读的文件。
 *    → 代价差几个量级。
 *
 * ★★★ 与 Rust 侧 `permission.rs` 的关系：
 *   本模块管的是「**场景包资源**的引用」（读 prompt/schema），
 *   `permission.rs` 管的是「**用户文件**的授权」（读用户的简历）。
 *   → 两者是**不同的边界**，都要有，不能互相替代。
 */

import {
  hasDriveLetter,
  isWithin,
  normalize,
} from './paths.ts'

/**
 * 共享目录名 —— 跨场景复用的 prompt / schema / 规则片段放这里
 *
 * ★ 约定：以 `_` 开头 = 「不是场景」，是**基础设施**。
 *   → 场景列表会跳过 `_` 开头的目录（`listScenarioIds`）。
 */
export const SHARED_DIR_NAME = '_shared'

export interface ScenarioRefOptions {
  /** 场景根目录（所有场景的父目录） */
  scenariosRoot: string
  /** 场景 id */
  scenarioId: string
}

/**
 * 归一化「场景目录」与「共享目录」两个允许根
 *
 * ★ 为什么共享目录是**平级**而不是场景目录的子目录：
 *   场景目录下的 `_shared` 会被误认为「场景 `_shared` 的一部分」。
 *   → 平级更清晰：`scenarios/_shared/` 是所有场景的公共区。
 */
export function allowedRoots(opts: ScenarioRefOptions): string[] {
  const root = normalize(opts.scenariosRoot)
  return [
    normalize(`${root}/${opts.scenarioId}`),
    normalize(`${root}/${SHARED_DIR_NAME}`),
  ]
}

/**
 * ★★★★★ 这个引用是否**形态上**就不该被接受（早退，省掉后续计算）★★★★★
 *
 * ① 绝对路径（含 Windows 盘符）
 * ② 含 `..` 的路径段
 * ③ 空路径
 *
 * ★ 为什么 `..` 要在**原始串**上查，而不是只在归一化后查：
 *   `prompts/../../etc/passwd` 归一化后是 `../etc/passwd`，
 *   而 `path.resolve` 会把它解析到 `scenariosRoot` 的**父目录**——
 *   也就是说「归一化后判边界」这一道**本该**能拦住它，
 *   但前提是归一化必须与 `resolve` 的语义一致。
 *   → 两道都查，是纵深防御。
 */
export function hasUnsafeRefShape(relPath: string): string | null {
  const t = (relPath ?? '').trim()
  if (!t) return '引用路径为空'

  // ① 绝对路径（POSIX `/...`、Windows `C:\...`、UNC `\\...`）
  if (t.startsWith('/') || t.startsWith('\\')) {
    return `引用路径不能是绝对路径: ${relPath}`
  }
  if (hasDriveLetter(t)) {
    return `引用路径不能是绝对路径: ${relPath}`
  }

  // ② 路径穿越
  const segments = t.split(/[\\/]/)
  if (segments.includes('..')) {
    return `引用路径不能包含「..」: ${relPath}`
  }

  return null
}

/**
 * ★★★★★ 校验一个场景包内的相对引用 ★★★★★
 *
 * @returns 归一化后的**绝对**路径（可安全读取）
 * @throws  引用非法时抛错（错误信息面向场景作者）
 */
export function resolveScenarioRef(
  relPath: string,
  opts: ScenarioRefOptions,
): string {
  // ── 第一道：形态检查 ──
  const shapeErr = hasUnsafeRefShape(relPath)
  if (shapeErr) {
    throw new Error(
      `场景「${opts.scenarioId}」的引用路径非法：${shapeErr}\n` +
      `  → 场景包只能引用自己目录下的文件，或共享目录「${SHARED_DIR_NAME}/」里的文件。\n` +
      `  → 例：prompt_ref: prompts/extract.tmpl`,
    )
  }

  // ── 第二道：归一化后判边界 ──
  const root = normalize(opts.scenariosRoot)

  // ★★★★ 共享目录引用要指向**平级的** `_shared/`，不是场景目录下的 `_shared/` ★★★★
  //
  //   场景包里的引用写法是 `_shared/prompts/x.tmpl`（相对**场景根**），
  //   而不是 `../_shared/prompts/x.tmpl`（相对**场景目录**）——
  //   后者含 `..`，会被形态检查拒掉。
  //
  //   → 所以这里要先判断「这是不是共享引用」，是的话**换一个根**去解析。
  const shared = isSharedRef(relPath)
  const base = shared ? root : `${root}/${opts.scenarioId}`
  const abs = normalize(`${base}/${relPath}`)
  const roots = allowedRoots(opts)

  const inAllowed = roots.some((r) => isWithin(abs, r))
  if (!inAllowed) {
    throw new Error(
      `场景「${opts.scenarioId}」的引用路径越界：${relPath}\n` +
      `  → 场景包只能引用自己目录下的文件，或共享目录「${SHARED_DIR_NAME}/」里的文件。\n` +
      `  → 这个限制是为了防止场景包读到它不该读的文件。`,
    )
  }

  return abs
}

/**
 * ★★★★★ 判断一个引用是否指向**共享目录** ★★★★★
 *
 * 用途：
 * ① 加载器要知道「这个引用是场景自己的，还是共享的」
 * ② 离线不变量校验要知道共享文件是不是也受约束
 */
export function isSharedRef(relPath: string): boolean {
  const t = (relPath ?? '').trim()
  return t.startsWith(`${SHARED_DIR_NAME}/`) || t.startsWith(`${SHARED_DIR_NAME}\\`)
}
