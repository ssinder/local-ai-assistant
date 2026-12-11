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

// ★★★★★ 第四十二轮：场景引用沙箱（相对 import，**不是** node: import）
//
//   ★★★ 为什么可以在这里 import：
//     本文件禁止的是 **`node:` 内置模块**（`node:fs` 等）——
//     因为它会被前端（WebView）直接 import，而 WebView 里没有 node:fs。
//     而 `./scenario-refs.ts` 是**项目内的纯 TS 模块**（零 node 依赖），
//     WebView 与 Node 都能跑 → 不违反本文件的约束。
//
//   ★★★ 为什么放在这个模块而不是各自实现里：
//     Node 版与 Tauri 版必须用**同一个判据** ——
//     「同一件事两处实现，其中一处是错的」是本项目反复踩的坑（R19）。
import {
  resolveScenarioRef,
  hasUnsafeRefShape,
  isSharedRef,
  SHARED_DIR_NAME,
} from './scenario-refs.ts'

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

  /**
   * ★★★ 二进制写入（第三十九轮）—— .docx 回写专用。
   *
   * ★ 与 readBinary 对称：Tauri 端走 base64 IPC（Uint8Array 直传会
   *   被序列化成几十万字符的数字数组）；授权检查在 Rust 侧。
   * ★ 可选：只处理文本的场景不必实现，调用前显式检查。
   */
  writeBinary?(path: string, data: Uint8Array): Promise<number>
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
  /**
   * ★★★★★ 加载场景包里的**代码模块**（第四十二轮新增）★★★★*
   *
   * ★★★ 为什么场景包需要能带代码：
   *   `BUILTIN_TOOLS` 里 9 个工具有 **7 个是领域专用**
   *   （合同规则库 / 论文解析 / Word 回写…）——
   *   全部硬编码在引擎里 → **每加一个场景特有能力都要改引擎源码**。
   *   → 12 个场景 = 12 次改引擎 = 12 次「改一处忘一处」的机会。
   *
   * ★★ 为什么是「**可选**」方法：
   *   Tauri 版场景包是**构建时打进 bundle 的**（`import.meta.glob`），
   *   而 `?raw` 只能读文本、不能加载代码 ——
   *   代码模块必须用**另一种 glob 模式**（不带 `?raw`）才能被打包成模块。
   *   → 两个 glob 并存，实现分两处，但**契约是同一个**。
   *
   * ★ 契约：
   *   返回的模块对象里，场景作者导出的是一个**工具工厂**或**工具函数**。
   */
  loadModule?(scenarioId: string, relPath: string): Promise<unknown>

  /**
   * ★★★ 2026-12-11：是否允许**运行时编译**业务规则（new Function）★★★
   *
   * ★ 产品宿主（Tauri / 已安装包）**不设**这个字段 → 只用预编译表，
   *   查不到就明确报错 → CSP 不需要 unsafe-eval。
   * ★ 测试宿主（Node）**显式**设 true → 测试里临时造的规则才能编译。
   */
  allowRuntimeRuleCompile?: boolean

  /**
   * ★★★★★ 读场景包的**契约文件**（第五十轮新增）★★★★*
   *
   * ## 这个方法解决什么问题
   *
   * ★★★★ 场景包的 `contract.yaml` 声明了「我期望什么」——
   *   而产品**自己**就能验这些期望是否成立：
   *     - 步骤数对不对
   *     - 产出物的类型 / 预览 / 文件名对不对
   *     - 输入的类型 / 必填性对不对
   *     - 护栏模式对不对
   *
   * ★★★ 为什么这必须发生在**产品路径**而不是只在测试里：
   *   第四十六轮的教训 —— 测试验的是「工具能用」，
   *   产品验的是「声明对不对」，**两者可以一个绿一个崩**。
   *   → 契约的价值在于**每次产品启动/加载场景时都生效**。
   *
   * ★★ 为什么是**可选**方法：
   *   没有契约文件是合法的（契约是渐进增强），
   *   而宿主实现要保持向后兼容。
   *   → 缺省 = 没有契约 = 只跑通用检查。
   *
   * @returns 契约文件的文本；没有契约文件时返回 null
   */
  readContract?(scenarioId: string): Promise<string | null>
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
  /**
   * ★★ 流式发一次模型请求（第四十轮新增）
   *
   * ## 为什么是**可选**方法而不是必选
   *
   * - Node 宿主（测试/e2e）：不实现流式 → 自动走非流式
   * - Tauri 宿主：实现流式 → 用户能看到逐字生成
   *
   * ★ 关键约束：**流式失败必须能回退到非流式**。
   *   流式多一层 SSE 解析，出错面更大 ——
   *   绝不能因为「流式挂了」就让功能整个不可用。
   *
   * @param body 请求体（OpenAI 兼容格式）
   * @param onDelta 每收到一块增量文本就回调一次
   * @returns 与非流式**同构**的完整响应体
   */
  postStream?(
    body: Record<string, unknown>,
    onDelta: (delta: string) => void,
  ): Promise<Record<string, unknown>>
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
  /**
   * ★★★★ 二进制写入的重载（第三十八轮补）★★★★
   *
   * ★★ 为什么必须补（而不是在调用点加 `'utf8'`）：
   *   Node 的 `fs.writeFile(path, data)` **两参数形式**支持 Uint8Array，
   *   而上面的签名只声明了「字符串 + utf8」→ 调用点合法但类型不匹配
   *   → tsc 报 TS2554「Expected 3 arguments, but got 2」
   *
   * ★★★ 为什么**绝不能**在调用点加 `'utf8'`：
   *   `writeFile(p, data, 'utf8')` 会把 Uint8Array **按 utf8 编码**再写
   *   → .docx 是 ZIP 二进制 → **静默损坏**（文件能打开但内容全乱）
   *   → 而这类损坏**极难察觉**（直到用户发现文档打不开）
   *
   * ★★ 判据：**类型不匹配时，先问「改类型还是改调用点？」**
   *   → 改调用点可能改变**运行时语义**（本例：损坏二进制）
   *   → 改类型只是让类型追上真实 API → **永远优先改类型**
   */
  writeFile(path: string, data: Uint8Array): Promise<void>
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
    /**
     * ★ 二进制写入（第三十九轮）—— Node 版直接写字节。
     * ★ Node 端是测试/预览用的宿主，不是安全边界（见文件头注释）；
     *   授权边界在 Tauri 版的 Rust 侧。
     */
    async writeBinary(p: string, data: Uint8Array): Promise<number> {
      await fs.writeFile(p, data)
      // read-after-write（与 Rust 侧同一纪律）
      const back = await fs.readFile(p)
      if (back.length !== data.length || !back.equals(Buffer.from(data))) {
        throw new Error(`写入后回读校验不匹配: ${p}`)
      }
      return data.length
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
  path: {
    resolve(...p: string[]): string
    /**
     * 绝对路径 → file:// URL（动态 import 需要）
     *
     * ★ 为什么是**注入**而不是直接 `import { pathToFileURL } from 'node:url'`：
     *   本文件禁止任何 `node:` 内置模块 import（WebView 里不存在）。
     *   → 与 `fs` / `path` 一样由调用方注入。
     */
    toFileUrl?(absPath: string): string
  },
  scenariosRoot: string,
): ScenarioSource {
  return {
    async readText(scenarioId: string, relPath: string): Promise<string> {
      // ★★★★★ 第四十二轮：**路径沙箱**（安全洞修复）★★★★★
      //
      //   ★★★ 原实现：
      //   ```ts
      //   return fs.readFile(path.resolve(scenariosRoot, scenarioId, relPath), 'utf8')
      //   ```
      //   → `path.resolve` 遇到**绝对路径会丢弃前面的部分**，
      //     遇到 `..` 会正常上跳 —— **零校验**。
      //
      //   实测：能读出 `/etc/passwd`（9196 字节）、`../../package.json`。
      //   → 场景包能读场景目录外的**任意文件**。
      //
      //   → 统一交给 `scenario-refs.ts::resolveScenarioRef` 判定：
      //     只允许「场景自己的目录」+「共享目录 `_shared/`」两个根。
      const abs = resolveScenarioRef(relPath, { scenariosRoot, scenarioId })
      return fs.readFile(abs, 'utf8')
    },
    // ★ 测试宿主：**显式**允许运行时编译（产品宿主不允许 —— 见接口注释）
    allowRuntimeRuleCompile: true,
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
    /**
     * ★★★★★ 加载场景包里的代码模块（第四十二轮新增）★★★★*
     *
     * ★ Node 版用**动态 import** ——
     *   场景工具是 `.ts` 文件，Node 22 在 `--experimental-strip-types` 下能直接加载。
     *
     * ★★ 安全约束与 `readText` 一样：
     *   路径必须过沙箱（`resolveScenarioRef`）——
     *   否则场景包能 `import` 场景目录外的任意模块。
     */
    async loadModule(scenarioId: string, relPath: string): Promise<unknown> {
      const abs = resolveScenarioRef(relPath, { scenariosRoot, scenarioId })
      // ★ 动态 import 的路径必须是 file:// URL（绝对路径在 ESM 下不行）
      if (!path.toFileUrl) {
        throw new Error(
          `当前宿主不支持加载场景包的代码模块（缺少 pathToFileURL 注入）。\n` +
          `  → 场景「${scenarioId}」引用了代码模块 ${relPath}，但这个宿主不支持。`,
        )
      }
      return import(path.toFileUrl(abs))
    },
    /**
     * ★ 读契约文件（第五十轮新增）
     *
     * ★ 没有契约文件是**合法**的 → 返回 null 而不是抛错。
     */
    async readContract(scenarioId: string): Promise<string | null> {
      try {
        const abs = resolveScenarioRef('contract.yaml', { scenariosRoot, scenarioId })
        return await fs.readFile(abs, 'utf8')
      } catch {
        return null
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
    /**
     * ★ 二进制写入（第三十九轮）—— Tauri 端走 base64 IPC，
     *   真正的授权检查 + read-after-write 在 Rust 侧 commands.rs。
     */
    async writeBinary(path: string, data: Uint8Array): Promise<number> {
      return invoke<number>('write_authorized_binary', {
        path,
        data: bytesToBase64(data),
      })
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
  // ★★★ 第三十九轮修正：原实现用 floor(len*3/4) 算长度，**没处理 padding** ——
  //   1 字节的 "IA==" 会被解成 3 字节，多出的 2 字节是 0xFF（因为 '=' 的 index 是 -1）。
  //   ★ 这在 .docx 读路径上一直存在：非 3 倍数长度的文件尾部会多出垃圾字节。
  //   → 按末尾 '=' 的个数精确扣除：1 个 '=' → 少 1 字节，2 个 '=' → 少 2 字节。
  const pad = len >= 2 && clean[len - 1] === '=' ? (clean[len - 2] === '=' ? 2 : 1) : 0
  const byteLen = Math.max(0, Math.floor((len * 3) / 4) - pad)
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
 * ★ 字节数组 → base64（第三十九轮）—— bytesToBase64 的逆运算。
 * ★ 与 base64ToBytes 同样「不依赖 Buffer / atob」，两端行为一致。
 */
export function bytesToBase64(bytes: Uint8Array): string {
  const out: string[] = []
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i] ?? 0
    const b1 = bytes[i + 1]
    const b2 = bytes[i + 2]
    const n = (b0 << 16) | ((b1 ?? 0) << 8) | (b2 ?? 0)
    out.push(B64_CHARS[(n >> 18) & 63]!)
    out.push(B64_CHARS[(n >> 12) & 63]!)
    out.push(b1 === undefined ? '=' : B64_CHARS[(n >> 6) & 63]!)
    out.push(b2 === undefined ? '=' : B64_CHARS[n & 63]!)
  }
  return out.join('')
}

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
  /**
   * ★★★★★ 场景包的**代码模块**表（第四十二轮新增）★★★★*
   *
   * ★★★ 为什么必须与文本模块表**分开**：
   *   文本模块用 `import.meta.glob('...', { query: '?raw' })` ——
   *   拿到的是**文件内容的字符串**；
   *   而代码模块要用**另一种 glob**（不带 `?raw`）——
   *   拿到的才是**可执行的模块**。
   *   → 同一个 glob 不可能同时满足两种用途。
   *
   * ★ 缺省 = `undefined` → `loadModule` 报「当前宿主不支持加载代码模块」
   *   → 平台工具完全不受影响（向后兼容）。
   */
  bundledCode?: BundledScenarioModules,
): ScenarioSource {
  return {
    async readText(scenarioId: string, relPath: string): Promise<string> {
      // ★★★★★ 第四十二轮：**路径沙箱**（与 Node 版同一判据）★★★★★
      //
      //   ★★★ 为什么 Tauri 版也要校验：
      //     Tauri 版走的是「构建时打进 bundle 的模块表」，
      //     天然比 Node 版受限（读不到 bundle 外的文件）——
      //     **但**它用的是 `endsWith` **宽松匹配**，
      //     而 bundle 键的前缀形态取决于 Vite 的 root 配置。
      //     → 一旦某天把 glob 范围放宽，或键形态变化，
      //       就可能匹配到**别的场景**的文件。
      //     → 与 Node 版用**同一个判据**（`hasUnsafeRefShape`），
      //       杜绝「同一件事两处实现，其中一处是错的」（R19 的形态）。
      const shapeErr = hasUnsafeRefShape(relPath)
      if (shapeErr) {
        throw new Error(
          `场景「${scenarioId}」的引用路径非法：${shapeErr}\n` +
          `  → 场景包只能引用自己目录下的文件，或共享目录「${SHARED_DIR_NAME}/」里的文件。`,
        )
      }

      // ★ 键的形态：'../../scenarios/<场景id>/<相对路径>'
      //   用「后缀匹配」而不是「前缀拼接」——
      //   因为 Vite 返回的键前缀取决于 root 配置，形态会变。
      //
      // ★★★★ 第四十二轮：匹配前**先把引用归一化** ★★★★
      //   原来的 `endsWith(want)` 里 `want` 直接拼了原始 `relPath` ——
      //   若 `relPath` 里带了 `./` 或重复分隔符，就会**匹配不上**
      //   （不是安全问题，是「合法引用被误拒」）。
      //   → 归一化后再匹配，两边形态一致。
      // ★ 共享引用（`_shared/...`）指向**平级**的共享目录，不是场景目录下的子目录
      const rel = normalizeRelPath(relPath)
      const want = isSharedRef(rel)
        ? `scenarios/${SHARED_DIR_NAME}/${rel.replace(/^_shared\//, '')}`
        : `scenarios/${scenarioId}/${rel}`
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
    /**
     * ★★★★★ 加载场景包的代码模块（第四十二轮新增）★★★★*
     *
     * ★ 与 Node 版用**同一个路径沙箱判据**（`hasUnsafeRefShape`）。
     */
    async loadModule(scenarioId: string, relPath: string): Promise<unknown> {
      const shapeErr = hasUnsafeRefShape(relPath)
      if (shapeErr) {
        throw new Error(
          `场景「${scenarioId}」的代码模块路径非法：${shapeErr}\n` +
          `  → 场景包只能加载自己目录下的模块，或共享目录「${SHARED_DIR_NAME}/」里的模块。`,
        )
      }
      if (!bundledCode) {
        throw new Error(
          `当前构建不支持场景自带代码模块（场景「${scenarioId}」引用了 ${relPath}）。\n` +
          `  → 这是打包配置问题，不是场景配置问题。`,
        )
      }
      const rel = normalizeRelPath(relPath)
      const want = isSharedRef(rel)
        ? `scenarios/${SHARED_DIR_NAME}/${rel.replace(/^_shared\//, '')}`
        : `scenarios/${scenarioId}/${rel}`
      let key: string | null = null
      for (const k of Object.keys(bundledCode)) {
        if (k.endsWith(want)) {
          key = k
          break
        }
      }
      if (!key) {
        throw new Error(
          `场景包代码模块不存在: ${scenarioId}/${relPath}\n` +
            `  → 打包产物里没有这个模块（键形态：${Object.keys(bundledCode).slice(0, 3).join(' | ')}…）`,
        )
      }
      // ★★★ 2026-12-10：动态 import 失败时**必须带上底层原因** ★★★
      //   真机实测「只加载 1/10」时，失败原因只写进了 console.warn，用户与验证人都看不到。
      //   → 这里把底层错误原样带出来，界面上的失败面板才能给出可定位的信息。
      try {
        return await bundledCode[key]!()
      } catch (e) {
        throw new Error(
          `场景「${scenarioId}」的代码模块加载失败：${relPath}\n` +
            `  → 底层错误：${(e as Error)?.message ?? String(e)}`,
        )
      }
    },
    /**
     * ★ 读契约文件（第五十轮新增）
     *
     * ★★★ 产品运行时**永远返回 null** —— 这是**故意的**：
     *   契约文件（`contract.yaml`）是**测试资产**，
     *   前端的 `import.meta.glob` 已显式把它排除出 bundle。
     *   → 产品里根本没有这个文件可读。
     *   → 而产品路径**照样**跑 product 类校验
     *     （那些检查只需要 manifest 本身，不需要契约文件）。
     */
    async readContract(): Promise<string | null> {
      return null
    },
    // ★ 产品宿主：**不允许**运行时编译（只用预编译表）
    allowRuntimeRuleCompile: false,
    async listScenarioIds(): Promise<string[]> {
      const ids = new Set<string>()
      for (const p of Object.keys(bundled)) {
        const m = p.match(/scenarios\/([^/]+)\//)
        // ★★★★ 第四十二轮：与 Node 版**保持一致** ——
        //   原来 Node 版过滤 `_` 前缀（`_templates` / `_shared` 不是场景），
        //   而 Tauri 版**不过滤** → 同一个接口的两个实现语义不一致
        //   → 界面上会出现「_templates」这个假场景。
        if (m?.[1] && !m[1].startsWith('_')) ids.add(m[1])
      }
      return [...ids].sort()
    },
  }
}

/**
 * 归一化场景包内的相对路径（去 `./`、统一分隔符、去重复斜杠）
 *
 * ★ 只做**形态**上的归一化，不解析 `..`（那部分由 `hasUnsafeRefShape` 拒绝）。
 */
function normalizeRelPath(relPath: string): string {
  return (relPath ?? '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/\/{2,}/g, '/')
    .replace(/^\.\//, '')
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
/**
 * ★★ Tauri `Channel` 的最小契约（第四十轮新增）
 *
 * ## 为什么要自己定义契约，而不是直接用 `Channel` 类型
 *
 * `host.ts` 是**前端与 Node 测试共用**的模块（见文件头说明）。
 * 若直接 `import { Channel } from '@tauri-apps/api/core'`：
 * - Node 环境下 `new Channel()` 会炸（`window is not defined`）
 *   → **流式路径在测试里完全无法覆盖**
 * - 而「流式到底通没通」正是最需要测的东西
 *
 * → 改为**依赖注入**：调用方提供「怎么造一个 Channel」。
 *   - 前端：传真的 Tauri Channel 工厂
 *   - 测试：传一个纯 JS 的假 Channel
 *
 * ★ 这与项目已有的 `createNodeFileIO` / `createTauriFileIO` 是**同一个套路** ——
 *   「让可测成为模块划分的约束」。
 */
export interface TauriChannelLike<T> {
  onmessage: ((message: T) => void) | null
}

/**
 * ★ Channel 工厂 —— 由调用方注入
 *
 * @param onMessage 注册消息接收回调，返回一个可传给 invoke 的通道对象
 */
export type ChannelFactory<T> = (
  onMessage: (message: T) => void,
) => TauriChannelLike<T>

/**
 * ★★ 流式增量事件的形状（与 Rust 侧 `StreamDelta` 对齐）
 */
export interface StreamDeltaShape {
  content: string
  done: boolean
  error?: string
}

/**
 * ★★ 创建 Tauri 传输层
 *
 * @param invoke 调用 Rust 命令
 * @param channelFactory （可选）造 Channel 的工厂 ——
 *   不传则**没有流式能力**（自动降级到非流式，功能不受影响）
 */
export function createTauriTransport(
  invoke: TauriInvoke,
  channelFactory?: ChannelFactory<StreamDeltaShape>,
): LLMTransport {
  return {
    async post(body: Record<string, unknown>): Promise<Record<string, unknown>> {
      return invoke<Record<string, unknown>>('llm_chat', { body })
    },
    /**
     * ★★ 流式（第四十轮新增）
     *
     * 用注入的 Channel 工厂把 Rust 侧的增量文本推到前端。
     * ★ 没有工厂（Node 测试 / 未注入）→ 不实现 postStream
     *   → 上层自动走非流式，功能不受影响。
     */
    ...(channelFactory
      ? {
          async postStream(
            body: Record<string, unknown>,
            onDelta: (delta: string) => void,
          ): Promise<Record<string, unknown>> {
            const channel = channelFactory((p) => {
              if (p?.content) onDelta(p.content)
            })
            return invoke<Record<string, unknown>>('llm_chat_stream', {
              body,
              onDelta: channel,
            })
          },
        }
      : {}),
    // ★ 与 Rust 侧 reqwest 的 180s **保持一致** ——
    //   前端判超时比后端早 → 用户看到「超时」但引擎还在跑，
    //   两边状态会打架。
    timeoutMs: 180_000,
  }
}

/**
 * ★★ 默认的 Tauri Channel 工厂 —— 在真实前端里用
 *
 * ★ 单独抽出来而不是内联在 `createTauriTransport` 里：
 *   `host.ts` 顶层不能 `import` Tauri API（Node 环境会炸），
 *   所以必须**动态 import**，而动态 import 只能在函数体内做。
 *
 * ## 非 Tauri 环境（Node 测试 / Web 预览）
 *
 * ★ 返回 `null` —— 调用方据此**不实现** `postStream`，
 *   上层自动走非流式路径，功能完全不受影响。
 * ★ 比「抛异常再被 catch」好：不会在每次调用时产生噪音日志，
 *   也不会让「流式失败回退」这条路径在测试里被误触发。
 */
export async function createDefaultChannelFactory(): Promise<
  ChannelFactory<StreamDeltaShape> | null
> {
  // ★ 先判环境 —— Tauri 的 Channel 依赖 window.__TAURI_INTERNALS__
  if (typeof window === 'undefined') {
    return null
  }
  try {
    const { Channel } = await import('@tauri-apps/api/core')
    return (onMessage) => {
      const ch = new Channel<StreamDeltaShape>()
      ch.onmessage = onMessage
      return ch as unknown as TauriChannelLike<StreamDeltaShape>
    }
  } catch {
    // ★ 拿不到 Tauri API → 没有流式能力，但非流式照常
    return null
  }
}
