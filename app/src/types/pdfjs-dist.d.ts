/**
 * ★ pdfjs-dist 的模块声明（第三十八轮新增）
 *
 * ★ 为什么自己写而不是装 @types/pdfjs-dist：
 *   → 那个包**不存在**（tsc 的提示 "Try npm i --save-dev @types/pdfjs-dist" 是误导）
 *   → pdfjs-dist 自带类型，但深路径 `legacy/build/pdf.min.mjs` 不在它的导出映射里
 *
 * ★ 真实用法在 `orchestrator/pdf-tools.ts:192`：
 *   那里已经用 `as unknown as PdfJsModule` 手动断言了类型
 *   → 这个声明只是让 tsc 别把「无声明文件」当成错误
 *
 * ★★ 注意：这里**故意不写具体类型**（只 declare module）
 *   → 因为 pdf-tools.ts 自己维护 `PdfJsModule` 接口（单一真相源）
 *   → 若这里也写一份 → 两份类型定义必然漂移
 */
declare module 'pdfjs-dist/legacy/build/pdf.min.mjs'
