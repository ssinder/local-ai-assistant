/**
 * 跨平台路径工具 —— 不依赖 node:path
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【第十九轮新增 · 为什么需要这个模块】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★ 问题：`tools.ts` 与 `manifest-loader.ts` 原本 `import { resolve } from 'node:path'`。
 *
 *   Tauri WebView 里**没有 node:path**。
 *   Vite 打包时如果把 `node:path` 打进 bundle，
 *   要么构建失败，要么在运行时抛 `node:path is not defined`。
 *
 *   ★ 这不是「以后再说」的技术债 ——
 *     它是「场景执行链路接线到前端」这条路上**第一块绊脚石**。
 *
 * ★★ 为什么自己实现而不引第三方库：
 *   - 只需要 5 个函数（resolve / basename / dirname / isAbsolute / sep）
 *   - 引入 path-browserify 之类的库要处理它自身的 node 依赖
 *   - ★★★ 更重要的是：**路径安全判断的正确性由我们负责**，
 *     放在自己的文件里才能看清、能审、能测
 *     —— `isPathGranted` 的前缀比较逻辑是安全边界的一部分
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【跨平台语义 —— 必须显式处理】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★ 用户可能在 Windows 上运行，也可能在 macOS 上。
 *   同一份场景包、同一套路径检查，两边行为必须一致。
 *
 * ★ 三个必须显式处理的点：
 *
 *   ① 分隔符
 *      Windows 接受 `\` 与 `/`，POSIX 只接受 `/`。
 *      → 判定「绝对路径」时两种都要认。
 *
 *   ② 盘符
 *      `C:\Users\...` 与 `C:/Users/...` 都是 Windows 绝对路径。
 *      POSIX 路径 `/Users/...` 在 Windows 上不是绝对路径。
 *
 *   ③ 归一化
 *      `.` 与 `..` 必须在**比较之前**消解，
 *      否则 `/a/b/../c` 与 `/a/c` 会被判成两个不同的目录，
 *      而它们其实是同一个 —— 这正是 Rust 侧 `normalize()` 做的事。
 */

/** 路径分隔符 —— Windows 是 `\`，POSIX 是 `/` */
export const sep = '/'

/** 是否是 Windows 风格的盘符路径（如 `C:\` / `C:/`） */
export function hasDriveLetter(p: string): boolean {
  return /^[a-zA-Z]:[\\/]/.test(p)
}

/**
 * ★ 是不是绝对路径
 *
 * ★ 判定规则（跨平台）：
 *   - POSIX 绝对路径：以 `/` 开头
 *   - Windows 绝对路径：盘符开头（`C:\` / `C:/`）
 *   - UNC 路径（`\\server\share`）：Windows 视为绝对路径
 *
 * ★★ 为什么不能只看「以 / 开头」：
 *   Windows 上的 `C:foo.txt` 是**驱动器相对路径** ——
 *   它相对于当前驱动器目录，工作目录一变语义就变。
 *   → 必须要求 `C:\` 或 `C:/`（盘符后必须有分隔符）。
 */
export function isAbsolute(p: string): boolean {
  if (p.startsWith('/')) return true
  if (hasDriveLetter(p)) return true
  if (p.startsWith('\\\\')) return true
  return false
}

/**
 * ★ 归一化路径 —— 消解 `.` 与 `..`
 *
 * ★★★ 语义与 Rust 侧 `permission::normalize()` **保持一致**：
 *   - `.` → 丢弃
 *   - `..` → 弹掉上一个普通段
 *   - 弹不动时保留 `..`（保持绝对路径语义）
 *   - **不要求路径存在**（写入场景的目标常常还不存在）
 *
 * ★ 为什么不能直接用 `canonicalize`：
 *   canonicalize 要求路径已存在 → 写入前会直接失败。
 */
export function normalize(p: string): string {
  const isWin = hasDriveLetter(p) || p.startsWith('\\\\')
  const unc = p.startsWith('\\\\')

  // 统一分隔符
  let s = p.replace(/\\/g, '/')

  // 拆出盘符 / UNC 前缀
  let prefix = ''
  if (unc) {
    prefix = '//'
    s = s.slice(2)
  } else if (hasDriveLetter(p)) {
    prefix = s.slice(0, 2)
    s = s.slice(2)
  } else if (s.startsWith('/')) {
    prefix = '/'
    s = s.slice(1)
  }

  const parts: string[] = []
  for (const seg of s.split('/')) {
    if (seg === '' || seg === '.') continue
    if (seg === '..') {
      if (parts.length > 0 && parts[parts.length - 1] !== '..') {
        parts.pop()
      } else if (!prefix) {
        // 相对路径里的 `..` 必须保留
        parts.push('..')
      }
      continue
    }
    parts.push(seg)
  }

  const joined = parts.join('/')
  if (unc) return prefix + joined
  if (prefix === '/') return '/' + joined
  if (prefix) {
    // 盘符路径：根是 `C:/`
    return joined ? prefix + '/' + joined : prefix + '/'
  }
  return joined || '.'
}

/**
 * ★ 拼接路径 —— 归一化后返回
 */
export function resolve(...parts: string[]): string {
  let joined: string
  if (parts.length === 0) return '.'
  const first = parts[0]!
  if (isAbsolute(first)) {
    joined = parts.join('/')
  } else {
    joined = parts.join('/')
  }
  return normalize(joined)
}

/**
 * ★ 取最后一段（目录名）
 */
export function basename(p: string): string {
  const s = p.replace(/\\/g, '/').replace(/\/+$/, '')
  const i = s.lastIndexOf('/')
  return i < 0 ? s : s.slice(i + 1)
}

/**
 * ★ 取父目录
 */
export function dirname(p: string): string {
  const s = p.replace(/\\/g, '/').replace(/\/+$/, '')
  const i = s.lastIndexOf('/')
  if (i < 0) return '.'
  if (i === 0) return '/'
  return s.slice(0, i)
}

/**
 * ★★★★★ 取扩展名（第四十四轮新增）★★★★★
 *
 * @returns 含点的扩展名（'.txt'）；没有扩展名返回 ''
 *
 * ★ 为什么放在 `paths.ts`：
 *   路径语义必须**只有一份** ——
 *   场景包读文件的扩展名判定（`preflight.ts` 的 `expectExtensions`）
 *   与界面上的「这个格式支持吗」要**用同一个判据**。
 *   → 判据漂移 = 引擎说支持、界面说不支持（或反之）。
 *
 * ★ 边界：
 *   - `.gitignore` → 扩展名是 `''`（前导点不算扩展名）
 *   - `报告.v2.txt` → `.txt`
 *   - `archive.tar.gz` → `.gz`
 */
export function extname(p: string): string {
  const name = basename(p)
  const i = name.lastIndexOf('.')
  // i <= 0 → 没有扩展名，或是前导点（`.gitignore` 这类）
  if (i <= 0) return ''
  return name.slice(i).toLowerCase()
}

/**
 * ★ 路径是否在授权目录内
 *
 * ★★★ 这是**安全边界的一部分**，所以规则必须保守：
 *   - 两边都归一化后再比（消解 `.` / `..`）
 *   - 前缀比较必须以分隔符结尾
 *     （`/Users/foo/bar2` **不在** `/Users/foo/bar` 内）
 *   - 大小写：Windows 不区分，POSIX 区分
 *     → 在 Windows 上转小写后比较
 */
export function isWithin(target: string, root: string): boolean {
  const t = normalize(target)
  const r = normalize(root)
  const cmp = (x: string): string =>
    hasDriveLetter(x) || x.startsWith('//') ? x.toLowerCase() : x
  const ct = cmp(t)
  const cr = cmp(r)
  if (ct === cr) return true
  const prefix = cr.endsWith('/') ? cr : cr + '/'
  return ct.startsWith(prefix)
}

/**
 * ★★★★★ 这个字符串「看起来像文件路径」吗（第四十一轮新增）★★★★★
 *
 * ## ★★★ 为什么要判断这个
 *
 * 有一类代码需要区分「**正文**」与「**文件路径**」——
 * 比如「模型输出的内容是否在原文里出现过」这类检查。
 *
 * ★★★ 而在真实场景里，`input` 里**只有文件路径**：
 * ```
 * { file: '/Users/张三/Desktop/我的毕业论文.docx', target_role: '后端开发工程师' }
 * ```
 * → 不做这个判断，就会拿**路径**当「原文」去比对：
 *   - 论文里本来就有的「必然」被当成「模型凭空加的断言」→ **误伤**
 *   - 产出规模检查拿路径当基准 → **这条检查从未真正生效过**
 *
 * ## ★★★ 为什么用「形态判定」而不是「字段名黑名单」
 *
 * 黑名单（`input.file` / `input.path` …）会漏 ——
 * 场景作者可能叫它 `doc` / `source` / `filename`。
 *
 * → 而路径的**形态**是可判定的：
 *   ① 是绝对路径（`/...` 或 `C:\...`）
 *   ② 含路径分隔符（`/` 或 `\`）
 *   ③ 有常见的文档扩展名
 *
 * ★ 正文**不会**长这样 —— 一段中文正文不会是 `/Users/...`，
 *   也不会带 `.docx` 后缀。
 *
 * ## ★★★ 判定的严格程度
 *
 * 宁可**多判成路径**（少做一次内容检查），
 * 也不要**把路径当正文**（做出一个误导性的检查结论）。
 * → 方向不对称的后果差 10 倍：前者只是少查一次，后者是给出错误的安全感。
 */
export function looksLikeFilePath(s: string): boolean {
  const t = (s ?? '').trim()
  if (!t) return false

  // ① 绝对路径（POSIX / Windows）
  if (isAbsolute(t)) return true

  // ② 含路径分隔符（相对路径也算）
  if (t.includes('/') || t.includes('\\')) return true

  // ③ 带常见文档扩展名（且没有空格分隔的多句迹象）
  if (/\.(txt|md|docx?|pdf|csv|json|yaml|yml|rtf|odt|pptx?|xlsx?)$/i.test(t)) {
    // ★ 有空格的更可能是「一句话里提到了文件名」→ 不算路径
    //   （例：「请看看 report.docx 这个文件」）
    if (!/\s/.test(t)) return true
  }

  return false
}
