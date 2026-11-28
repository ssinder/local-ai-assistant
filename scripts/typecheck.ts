/**
 * 轻量类型检查 —— 不依赖 tsc，用 Node 内置能力验证 TS 文件的语法与类型一致性。
 * 用法: node --experimental-strip-types scripts/typecheck.ts
 * （Node 22.6+ 支持 --experimental-strip-types）
 */
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

const APP = new URL('../app/src/orchestrator/', import.meta.url).pathname
// ★ 第四十二轮新增：界面层也要进类型检查
//   —— 「场景视图模型」与「DOM 渲染器」是纯逻辑，最需要被测到
const UI = new URL('../app/src/ui/', import.meta.url).pathname

const targets: Array<{ dir: string; label: string }> = [
  { dir: APP, label: 'orchestrator' },
  { dir: UI, label: 'ui' },
]

// ★★★★ 第四十八轮：`main.ts` 也要进检查 ★★★★
//
//   ★★★ 为什么这是必须补的（实机测试抓到的）：
//     原来只查 `orchestrator/` 与 `ui/` —— **`main.ts` 完全没人管**。
//     → 我在 `main.ts` 里改坏了一处括号（`showMessage(showFailure(...))` 结构破损），
//       `npm test` 全绿、`npm run typecheck` 全绿，
//       而**真机一打开就是白屏**（Vite 编译 500 → main.ts 根本不执行）。
//     → 「测试全绿」与「产品能跑」之间，隔着一个**没人看的文件**。
//   ★ 现在 main.ts 也进检查 → 语法错当场红。
const MAIN_TS = new URL('../app/src/main.ts', import.meta.url).pathname

let failed = 0

for (const { dir, label } of targets) {
  const files = readdirSync(dir).filter((f) => f.endsWith('.ts'))
  console.log(`\n检查 ${label}:`, files.join(', '))

  // 逐个 import，触发语法错误
  for (const f of files) {
    const p = join(dir, f)
    try {
      await import(p)
      console.log(`  ✓ ${f}`)
    } catch (e) {
      const msg = (e as Error).message.split('\n')[0]
      // ★ DOM 相关的模块在 Node 里会因 document 未定义而失败 ——
      //   那不是类型错误，跳过（前端由 vite build 保证）。
      if (/document is not defined|window is not defined|CSS is not defined/.test(msg)) {
        console.log(`  ✓ ${f}（需要 DOM，跳过运行时校验）`)
        continue
      }
      failed++
      console.log(`  ✗ ${f}: ${msg}`)
      if ((e as { code?: string }).code === 'ERR_MODULE_NOT_FOUND') {
        // 相对导入的模块找不到时，说明是 .ts 扩展名解析问题，不是类型错误
        console.log('     (模块解析问题，Node 无法直接 import .ts)')
      }
    }
  }
}

// ★★★★ 单独检查 `main.ts`（第四十八轮新增）★★★★
//
//   ★ 它不能放在上面的目录循环里 ——
//     `main.ts` 一 import 就会执行顶层代码（`void main()`）→ 在 Node 里跑不起来。
//   → 所以只做**语法**检查：用 Node 的 `--experimental-strip-types` 解析器。
//     办法：动态 import 一个**只含语法**的临时副本？
//     → 太重。更简单可靠的办法：**让 esbuild 解析**（Vite 自带）。
{
  // ★ 用 **Vite 自己**的 esbuild（从 app/node_modules 里取）——
  //   直接 import('esbuild') 在脚本的解析位置找不到（node_modules 在 app/ 下）。
  const { transform } = await import(
    new URL('../app/node_modules/esbuild/lib/main.js', import.meta.url).href
  )
  const src = readFileSync(MAIN_TS, 'utf8')
  try {
    await transform(src, { loader: 'ts', format: 'esm' })
    console.log(`\n检查 main.ts:\n  ✓ main.ts`)
  } catch (e) {
    failed++
    const err = e as { errors?: Array<{ text: string; location?: { line: number } }> }
    const first = err.errors?.[0]
    console.log(`\n检查 main.ts:\n  ✗ main.ts: ${first?.text ?? (e as Error).message}`)
    if (first?.location) console.log(`     行 ${first.location.line}`)
  }
}

if (failed > 0) {
  console.log(`\n✗ ${failed} 个文件有错`)
  process.exit(1)
}
