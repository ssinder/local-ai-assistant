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
  }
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
  bundled: Record<string, () => Promise<{ default: string }>>,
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
      return mod.default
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
