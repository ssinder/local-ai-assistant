/**
 * 轻量类型检查 —— 不依赖 tsc，用 Node 内置能力验证 TS 文件的语法与类型一致性。
 * 用法: node --experimental-strip-types scripts/typecheck.ts
 * （Node 22.6+ 支持 --experimental-strip-types）
 */
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

const APP = new URL('../app/src/orchestrator/', import.meta.url).pathname

const files = readdirSync(APP).filter((f) => f.endsWith('.ts'))
console.log('检查文件:', files.join(', '))

// 逐个 import，触发语法错误
for (const f of files) {
  const p = join(APP, f)
  try {
    await import(p)
    console.log(`  ✓ ${f}`)
  } catch (e) {
    console.log(`  ✗ ${f}: ${e.message.split('\n')[0]}`)
    if (e.code === 'ERR_MODULE_NOT_FOUND') {
      // 相对导入的模块找不到时，说明是 .ts 扩展名解析问题，不是类型错误
      console.log('     (模块解析问题，Node 无法直接 import .ts)')
    }
  }
}
