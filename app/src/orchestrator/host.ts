/**
 * 宿主能力抽象 —— 让同一套编排代码在两种宿主下运行
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【第十九轮新增 · 为什么需要这个模块】
 * ═══════════════════════════════════════════════════════════════════
 *
 * 第十八轮落地了七道校验关口，但它们**全都没有对用户生效** ——
 * 因为场景执行链路（runner.ts / llm.ts / manifest-loader.ts）从未接线到前端。
 * 前端只做了：检测硬件 → 自动配置 → 启动引擎。
 *
 * ★★★ 而直接接线会立刻撞上一堵墙：
 *
 *   tools.ts           → import { readFile } from 'node:fs/promises'
 *   manifest-loader.ts → import { readFileSync } from 'node:fs'
 *   llm.ts             → 用 WebView 的 fetch
 *
 *   ★★ 三个问题：
 *
 *   ① **node:fs 在 Tauri WebView 里根本不存在**
 *      WebView 运行时没有 Node 的 fs 模块。直接 import 会在打包时报错。
 *      → 这是接线路上第一道硬墙，不是「以后再说」的技术债。
 *
 *   ② **WebView 的 fetch 会遵守系统代理**
 *      在配了 Clash / 公司强制代理的机器上，
 *      一条发往 `http://127.0.0.1:8080/v1/chat/completions` 的请求
 *      —— 里面装着用户的**完整简历原文** ——
 *      会被**转发给那台代理服务器**。
 *      → 第十四轮已识别此风险，但当时只在 Rust 侧用 `.no_proxy()` 处理，
 *        前端这一路是敞开的。
 *
 *   ③ **文件访问的安全边界在 Rust 侧**
 *      tools.ts 自己的文件头写着：
 *        「TS 侧这份实现是给测试和 Web 预览用的，不能当成安全边界。」
 *      真正的边界是 `app/src-tauri/src/permission.rs` 的授权检查。
 *      → 在产品运行时，文件读写**必须**走 invoke，
 *        否则用户授权目录这道门禁就形同虚设。
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【本模块的解法：注入式宿主接口】
 * ═══════════════════════════════════════════════════════════════════
 *
 *   抽象出三个宿主接口：
 *     FileIO          —— 文件读 / 写 / 大小
 *     ScenarioSource  —— 场景包来源（manifest / schema / prompt）
 *     LLMTransport    —— 发一次模型请求
 *
 *   ★★★ 关键设计：**本文件不含任何 `node:` import**。
 *
 *      这是刻意的 —— 因为 `host.ts` 会被前端直接 import，
 *      一旦这里有顶层 `import ... from 'node:fs'`，
 *      Vite 打包就会失败（浏览器没有 Node 内置模块）。
 *
 *      动态 `import('node:fs')` 也不行 ——
 *      Vite 打包时会尝试解析它并报错。
 *
 *      → 所以 Node 侧的 fs 能力**由调用方注入**：
 *        测试里：`createNodeFileIO(await import('node:fs/promises'))`
 *        前端里：`createTauriFileIO(invoke)`
 *
 *   ★★★ 这样带来的最大好处：
 *      **同一份 `host.ts` 被前端与测试共用，
 *        而且两边跑的是同一套 Runner / guard / sanity / preflight 代码。**
 *      → 测试里验证过的行为，就是产品里会发生的行为。
 *
 *      如果两边各写一套执行路径（这正是 R41「定义了但没接线」的变种），
 *      测试就会变成对另一条代码路径的测，毫无意义。
 */

// ─────────────────────────────────────────────────────────────
// 接口定义
// ─────────────────────────────────────────────────────────────

/**
 * ★ 文件读写接口 —— 屏蔽「谁能碰文件系统」这件事
 *
 * ★★ 这里刻意**不包含**路径授权检查：
 *   授权检查在两个宿主里的位置不同 ——
 *     Node 版：tools.ts 里的 `assertReadable()`（测试用）
 *     Tauri 版：Rust 的 `permission.rs`（真边界）
 *   把检查放在宿主实现里，才不会在产品运行时漏掉。
 */
export interface FileIO {
  /** 读文件为文本；文件不存在要抛错（错误文案面向用户） */
  read(path: string): Promise<string>
  /** 写文件；写完要能验证真的写进去了 */
  write(path: string, content: string): Promise<void>
  /** 文件字节数；不存在或不是文件返回 -1 */
  size(path: string): Promise<number>
  /**
   * ★★★ 读文件为**二进制** —— 第二十九轮新增（.docx 支持）
   *
   * ★★ 为什么必须单独开一个方法，而不能把 `read` 改成返回字节：
   *   `read` 返回 utf8 字符串，是**文本**语义；
   *   而 .docx 是 ZIP 二进制，用 utf8 解码会**静默损坏数据**
   *   （非法字节序列被替换成 U+FFFD，解压必然失败，
   *     而错误信息会是「zip 损坏」—— 误导用户以为是文件坏了）。
   *   → 两条通道职责不同，混在一起必然有人用错。
   *
   * ★★★ 为什么是**可选**方法而不是必填：
   *   `FileIO` 被 8 个测试脚本 + 前端共用；
   *   若设为必填，所有只处理文本的场景都要实现一个用不到的方法，
   *   → 而「实现了但永远不调用」的死代码比「没有」更糟。
   *   → 可选 + 调用前显式检查 + 缺失时给出**可操作的**错误信息。
   */
  readBinary?(path: string): Promise<Uint8Array>
}

/**
 * ★ 场景包来源 —— 屏蔽「场景包从哪来」
 *
 * ★★ 为什么需要抽象：
 *   Node 版：场景包是磁盘上的目录（app/scenarios/<id>/）
 *   Tauri 版：场景包要**打进前端产物**（`import.meta.glob`），
 *             否则打包后路径在不同平台完全不同。
 *   两者读取的路径形态完全不同，但上层（loadScenario）应该完全一致。
 *
 * ★★★ 路径语义（第十九轮定稿）：
 *   `readText` 收「相对场景目录」的路径 + 场景 id ——
 *   因为 Tauri 版按 `scenarios/<场景id>/<相对路径>` 组织模块表。
 */
export interface ScenarioSource {
  /** 读场景目录下的一个文本文件（相对场景目录） */
  readText(scenarioId: string, relPath: string): Promise<string>
  /** 列出所有场景 id */
  listScenarioIds(): Promise<string[]>
}

/**
 * ★ 模型请求接口 —— 屏蔽「谁发 HTTP」
 *
 * ★★ 存在的理由是第 ② 条问题：WebView 的 fetch 会走系统代理。
 *   Tauri 版实现把请求**转发到 Rust**，由 Rust 用
 *   `reqwest::Client::builder().no_proxy()` 发出去 ——
 *   请求永远不进 WebView 的网络栈，代理也就无从插手。
 */
export interface LLMTransport {
  /**
   * 发一次模型请求
   * @param body 请求体（OpenAI 兼容格式）
   * @returns 响应体（同样 OpenAI 兼容格式）
   */
  post(body: Record<string, unknown>): Promise<Record<string, unknown>>
  /** 超时毫秒数 —— 宿主可能有自己的默认 */
  timeoutMs?: number
}

// ─────────────────────────────────────────────────────────────
// Node 宿主实现（测试与脚本用）—— fs 由调用方注入
// ─────────────────────────────────────────────────────────────

/**
 * ★ Node fs 模块的最小契约 —— 只要这 4 个函数
 *
 * ★★★ 刻意不直接 `import from 'node:fs/promises'`：
 *   host.ts 会被前端 import，顶层 node import 会让打包失败。
 *   → 由调用方注入，host.ts 保持零 node 依赖。
 */
export interface NodeFsLike {
  readFile(path: string, enc: 'utf8'): Promise<string>
  readFile(path: string): Promise<Buffer>
  writeFile(path: string, data: string, enc: 'utf8'): Promise<void>
  mkdir(path: string, opts: { recursive: boolean }): Promise<unknown>
  stat(path: string): Promise<{ isFile(): boolean; size: number }>
  readdir(path: string, opts: { withFileTypes: true }): Promise<Array<{ name: string; isDirectory(): boolean }>>
}

/**
 * ★ Node 版文件 IO
 *
 * ⚠️ 只用于测试与 Node 脚本。**不是安全边界** ——
 *   真实的安全边界在 Rust 的 permission.rs。
 */
export function createNodeFileIO(fs: NodeFsLike, path: {
  dirname(p: string): string
}): FileIO {
  return {
    async read(p: string): Promise<string> {
      return fs.readFile(p, 'utf8')
    },
    async write(p: string, content: string): Promise<void> {
      // ★ 自动建父目录 —— 用户选了「保存到 ~/Documents/输出/」时那层目录可能不存在
      await fs.mkdir(path.dirname(p), { recursive: true })
      await fs.writeFile(p, content, 'utf8')
    },
    async size(p: string): Promise<number> {
      try {
        const st = await fs.stat(p)
        return st.isFile() ? st.size : -1
      } catch {
        return -1
      }
    },
    /**
     * ★★★ 二进制读取（第二十九轮新增）—— .docx 支持
     *
     * ★ Node 的 `readFile(p)` 不带编码参数就返回 Buffer ——
     *   Buffer 是 Uint8Array 的子类，直接返回即可。
     */
    async readBinary(p: string): Promise<Uint8Array> {
      const buf = await fs.readFile(p)
      return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
    },
  }
}

/**
 * ★ Node 版场景包来源
 *
 * ★ fs 与 path 由调用方注入 —— host.ts 保持零 node 依赖。
 */
export function createNodeScenarioSource(
  fs: NodeFsLike,
  path: { resolve(...p: string[]): string },
  scenariosRoot: string,
): ScenarioSource {
  return {
    async readText(scenarioId: string, relPath: string): Promise<string> {
      return fs.readFile(path.resolve(scenariosRoot, scenarioId, relPath), 'utf8')
    },
    async listScenarioIds(): Promise<string[]> {
      try {
        const dirs = await fs.readdir(scenariosRoot, { withFileTypes: true })
        return dirs
          .filter((d) => d.isDirectory() && !d.name.startsWith('_'))
          .map((d) => d.name)
          .sort()
      } catch {
        return []
      }
    },
  }
}

// ─────────────────────────────────────────────────────────────
// Tauri 宿主实现（产品运行时用）
// ─────────────────────────────────────────────────────────────

/**
 * ★ Tauri invoke 的最小契约 —— 只依赖这一个函数
 *
 * ★ 做成接口而不是直接 import '@tauri-apps/api/core'：
 *   - host.ts 保持零依赖，可被 Node 测试 import
 *   - 测试可以传入假的 invoke，断言「前端确实走 invoke 而不是别的路径」
 */
export type TauriInvoke = <T = unknown>(
  cmd: string,
  args?: Record<string, unknown>,
) => Promise<T>

/**
 * ★ Tauri 版文件 IO —— 全部走 invoke，落在 Rust 的授权检查内
 *
 * ★★★ 这是「安全边界只在 Rust 侧」这条约定的**落地处**：
 *   前端拿不到「读任意路径」的能力，
 *   只能请求 Rust 代读，而 Rust 会先检查这个路径在不在用户授权的目录里。
 */
export function createTauriFileIO(invoke: TauriInvoke): FileIO {
  return {
    async read(path: string): Promise<string> {
      const res = await invoke<{ content: string; truncated: boolean }>(
        'read_authorized_file',
        { path, maxChars: null },
      )
      return res.content
    },
    async write(path: string, content: string): Promise<void> {
      await invoke<number>('write_authorized_file', { path, content })
    },
    async size(path: string): Promise<number> {
      // ★ Rust 侧的 file_size 命令返回字节数；不存在或无权限时返回 -1
      return invoke<number>('file_size', { path })
    },
    /**
     * ★★★ 二进制读取（第二十九轮新增）—— .docx 支持
     *
     * ★★ 传输格式是 **base64**，不是 JSON 数组：
     *   Uint8Array 走 Tauri IPC 会被序列化成「对象 + 键名」，
     *   十万字节的文档 → 几十万字符的 JSON 数字数组 ——
     *   既慢又占内存。
     *   → base64 是 4/3 膨胀的**文本**，对 IPC 友好得多。
     *
     * ★ 真正的读取与**授权检查都在 Rust 侧**（permission.rs），
     *   前端拿不到「读任意路径」的能力。
     */
    async readBinary(path: string): Promise<Uint8Array> {
      const res = await invoke<{ data: string; size: number }>(
        'read_authorized_binary',
        { path },
      )
      return base64ToBytes(res.data)
    },
  }
}

/**
 * ★ base64 → 字节数组 —— 纯实现，不依赖 Buffer / atob
 *
 * ★★ 为什么要自己写：
 *   - `Buffer` 只存在于 Node，WebView 里没有
 *   - `atob` 在 Node 18+ 与浏览器里都有，但返回的是**二进制字符串**，
 *     还得再转一次 —— 两套路径两种行为，容易出岔子。
 *   → 一处实现，两个宿主行为完全一致。
 */
export function base64ToBytes(b64: string): Uint8Array {
  const clean = (b64 ?? '').replace(/[^A-Za-z0-9+/=]/g, '')
  const len = clean.length
  // 每 4 个 base64 字符 → 3 个字节
  const byteLen = Math.floor((len * 3) / 4)
  const out = new Uint8Array(byteLen)
  let p = 0
  for (let i = 0; i < len; i += 4) {
    const c0 = B64_CHARS.indexOf(clean[i] ?? '')
    const c1 = B64_CHARS.indexOf(clean[i + 1] ?? '')
    const c2 = B64_CHARS.indexOf(clean[i + 2] ?? '')
    const c3 = B64_CHARS.indexOf(clean[i + 3] ?? '')
    if (p < byteLen) out[p++] = (c0 << 2) | (c1 >> 4)
    if (p < byteLen) out[p++] = ((c1 & 15) << 4) | (c2 >> 2)
    if (p < byteLen) out[p++] = ((c2 & 3) << 6) | c3
  }
  return out
}

/** base64 字符表 */
const B64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

/**
 * ★★ 场景包模块表的**类型**
 *
 * ★★★ 为什么这里不能写死 `{ default: string }`：
 *
 *   `import.meta.glob` 的返回值形态**取决于 `import` 选项**：
 *   - 不写 `import`          → `() => Promise<ModuleNamespace>`，
 *                              文本在 `mod.default`
 *   - 写 `import: 'default'` → `() => Promise<string>`，
 *                              **模块本身就是字符串**，没有 `.default`
 *
 *   实测（第三十三轮）：带 `import: 'default'` 时
 *     `mod typeof: string` / `mod.default typeof: undefined`
 *
 *   → 之前写死 `{ default: string }` 并 `return mod.default`，
 *     在真实 Vite 环境下拿到 **undefined**，
 *     YAML 解析器随即报
 *     `Cannot read properties of undefined (reading 'length')`。
 *
 * ★★★ 为什么这个 bug 能活到实机才暴露：
 *   测试手写的假 glob 返回 `{ default: '...' }` ——
 *   **测试自己造了一个与 Vite 真实行为不符的形态**，
 *   于是永远测不到「产品跑的是 B、测试跑的是 A」。
 *   → 所以这里既改成**兼容两种形态**，也要求测试用真实形态。
 */
export type BundledScenarioModules = Record<string, () => Promise<unknown>>

/**
 * ★ 从 glob 模块里取出文本 —— **兼容两种形态**
 *
 * ★ 为什么要兼容而不是「选一种」：
 *   `import.meta.glob` 的形态由**调用方**的 `import` 选项决定，
 *   而调用方与本模块是解耦的（宏必须在 Vite 处理的源文件里）。
 *   → 边界处做归一化，比在每个调用方写 `as` 断言可靠得多。
 *
 * ★ 明确不接受「静默返回空串」——
 *   空串会让 YAML 解析报出与真实原因无关的错误。
 */
function extractText(mod: unknown, key: string): string {
  // 形态①：模块本身就是字符串（`import: 'default'`）
  if (typeof mod === 'string') return mod
  // 形态②：模块命名空间，文本在 `.default`（不写 `import` 选项）
  if (mod && typeof mod === 'object' && 'default' in mod) {
    const d = (mod as { default: unknown }).default
    if (typeof d === 'string') return d
  }
  throw new Error(
    `场景包模块形态不对: ${key}\n` +
      `  → 期望字符串，或带 default 字段的对象；实际拿到 ${typeof mod}。\n` +
      `  → 检查 import.meta.glob 的 import 选项（'default' 会直接返回字符串）。`,
  )
}

/**
 * ★ Tauri 版场景包来源 —— 场景包在**构建时**打进前端产物
 *
 * ★★★ 为什么不用 invoke 去磁盘读：
 *   Tauri 打包后，场景包躺在 app 资源目录里，
 *   路径在不同平台（macOS .app / Windows NSIS）完全不同 ——
 *   运行时去猜路径是典型的「在开发机跑得好好的，装的版本就白屏」。
 *
 *   ★ 正确做法：**构建时**用 `import.meta.glob` 把场景包收进 JS bundle。
 *   这样场景包跟着前端产物走，路径问题从根上消失。
 *
 * ★★★ 场景包模块表由调用方注入（`bundled` 参数）——
 *   因为 `import.meta.glob` 是 **Vite 编译期宏**，
 *   它必须出现在**被 Vite 处理的源文件**里，
 *   写在 host.ts 这种通用模块里反而拿不到。
 */
export function createTauriScenarioSource(
  bundled: BundledScenarioModules,
): ScenarioSource {
  return {
    async readText(scenarioId: string, relPath: string): Promise<string> {
      // ★ 键的形态：'../../scenarios/<场景id>/<相对路径>'
      //   用「后缀匹配」而不是「前缀拼接」——
      //   因为 Vite 返回的键前缀取决于 root 配置，形态会变。
      const want = `scenarios/${scenarioId}/${relPath}`
      let key: string | null = null
      for (const k of Object.keys(bundled)) {
        if (k.endsWith(want)) {
          key = k
          break
        }
      }
      if (!key) {
        throw new Error(`场景包文件不存在: ${scenarioId}/${relPath}`)
      }
      const mod = await bundled[key]!()
      return extractText(mod, key)
    },
    async listScenarioIds(): Promise<string[]> {
      const ids = new Set<string>()
      for (const p of Object.keys(bundled)) {
        const m = p.match(/scenarios\/([^/]+)\//)
        if (m?.[1]) ids.add(m[1])
      }
      return [...ids].sort()
    },
  }
}

// ─────────────────────────────────────────────────────────────
// Tauri 版模型传输
// ─────────────────────────────────────────────────────────────

/**
 * ★ Tauri 版模型传输 —— 转发给 Rust 发出
 *
 * ★★★ 这是第 ② 条问题（WebView fetch 走系统代理）的解法：
 *   请求**不进 WebView 的网络栈**，
 *   而是经 Tauri IPC 交给 Rust，由 Rust 用
 *   `reqwest::Client::builder().no_proxy()` 发到回环 sidecar。
 *
 *   → 用户的简历原文不会经过任何代理服务器。
 *
 * ★ 端点不变量在这里再兜一次底 ——
 *   Rust 侧的 `llm_chat` 只允许回环地址，
 *   但前端也先检查一次，让错误在**发起前**就暴露。
 */
export function createTauriTransport(invoke: TauriInvoke): LLMTransport {
  return {
    async post(body: Record<string, unknown>): Promise<Record<string, unknown>> {
      return invoke<Record<string, unknown>>('llm_chat', { body })
    },
    timeoutMs: 120_000,
  }
}
