import { defineConfig } from 'vite'

// ★★★ Vite 配置：对接 Tauri 2 ★★★
//
// Tauri 需要固定端口（5173）且不能自动开浏览器。
// `strictPort: true` 很重要 —— 端口被占用时直接报错，
// 而不是静默换到 5174 导致 Tauri 连不上（小白用户会看到白屏）。
export default defineConfig({
  // ★ index.html 在 src/ 里（与 main.ts 同级）——
  //   所以 root 指向 src/，而不是项目根。
  //   配错的表现是 "Could not resolve entry module index.html"。
  root: 'src',
  // 前端产物输出到 dist/，对应 tauri.conf.json 的 frontendDist
  build: {
    outDir: '../dist',
    // 目标浏览器：Tauri 内置的是系统 WebView
    target: 'es2021',
    // ★ emptyOutDir: false ——
    //   Vite 清空输出目录会触发批量删除，被沙箱/安全策略拦下
    //   （SAFE_DELETE_BULK_GUARD_ERROR: state lock timeout）。
    //   dist/ 已在 .gitignore 里，不需要每次清空；
    //   真要清空时手动 `rm -rf dist` 即可。
    emptyOutDir: false,
    // ★★★ **只打包真正的产品入口** —— preview.html 是开发用的模拟器，
    //   不该进安装包。
    //   ★ 为什么必须显式排除：
    //     Vite 的 `root: 'src'` 意味着**根目录下的每个 .html 都会被打包**。
    //     不排除的话，安装包里会多一个 preview.html + 一份 mock 数据 ——
    //     用户看到两个入口会困惑，而 mock 里的假统计（38 次运行）也可能
    //     被误当成真实数据。
    rollupOptions: {
      input: 'src/index.html',
    },
  },
  server: {
    port: 5173,
    strictPort: true,
    host: '127.0.0.1',
  },
  // 明确不引入插件 —— 我们的 CSP 很窄，Vite 的 HMR 客户端需要 ws://
  // Tauri dev 模式下会自动放开 CSP
  clearScreen: false,
})
