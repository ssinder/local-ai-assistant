/// <reference types="vite/client" />

/**
 * ★ Vite 专属类型引用（第三十八轮新增）
 *
 * ★★★ 为什么需要（不是「为了让 tsc 闭嘴」）★★★
 *   `import.meta.glob` 是 **产品运行时的真实依赖**，不是测试代码里的写法：
 *     → `main.ts:157` / `main.ts:190` 用它在**构建时静态展开场景包**
 *     → 场景包是产品的核心（界面从 manifest 渲染）
 *   ★★ 而 Vite 构建**不做作用域检查** → `import.meta.glob` 拼错、签名变了，
 *     构建**照样成功**，要到运行时才炸。
 *   → 有了这个声明，`tsc` 就能在 CI 上守住它。
 *
 * ★★ 判据：**「构建能过」不等于「构建产物对」** ——
 *   类型声明文件是把「构建期不检查」的那部分变成「检查期会拦」。
 */

/**
 * ★ `process.type`（Electron 检测用）不在 @types/node 的 Process 里
 *
 * ★ 背景：pdf-tools.ts 判断「是不是 Electron 宿主」→
 *   Electron 里 process.type === 'renderer'，浏览器里 process 未定义。
 * ★ 那行代码的前置条件已经保证了 `typeof process === 'object'`，
 *   所以补上这个可选字段是安全的（不改变任何运行时行为）。
 */
declare global {
  namespace NodeJS {
    interface Process {
      /** Electron 的进程类型（'renderer' / 'browser'）；普通 Node 为 undefined */
      type?: string
    }
  }
}

export {}
