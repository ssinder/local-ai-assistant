/**
 * 测试宿主工厂 —— 给 Node 测试提供「文件系统」能力
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【第十九轮新增】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★ 为什么需要这个文件：
 *
 *   第十九轮把编排层的文件 IO 抽成了宿主接口（`host.ts`），
 *   而 `host.ts` **刻意不含任何 `node:` import** ——
 *   因为它会被前端直接 import，顶层 node import 会让 Vite 打包失败。
 *
 *   → Node 侧的 fs 能力必须由调用方注入。
 *   → 注入代码放在这里，**所有测试共用一份**。
 *
 * ★★★ 为什么要共用而不是每个测试文件各写一份：
 *   如果每个测试文件自己 `await import('node:fs/promises')` 再包一层，
 *   就会出现「A 文件的 Node 宿主和 B 文件的不一样」——
 *   而宿主差异会直接改变行为（比如建目录、归一化）。
 *   → **同一份注入实现**，保证测试环境与产品行为一致。
 */
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import {
  createNodeFileIO,
  createNodeScenarioSource,
  type NodeFsLike,
} from '../app/src/orchestrator/host.ts'

/**
 * Node fs 的适配 —— 把 fs/promises 的签名对齐到 NodeFsLike
 *
 * ★★★ 第二十九轮修正 —— readFile 有**两个重载**：
 *   readFile(p, 'utf8') → string
 *   readFile(p)         → Buffer
 *   原实现用 `(p, enc) => readFile(p, enc) as Promise<string>` ——
 *   `enc` 是必填参数，调用 readFile(p) 时 enc 是 undefined，
 *   Node 会**默认按 Buffer 读**，但 TS 的类型断言把它骗成了 string。
 *   → 而 host.ts 的 readBinary 依赖「不带编码参数 = 返回字节」这个语义。
 */
export const nodeFs: NodeFsLike = {
  readFile: ((p: string, enc?: 'utf8') =>
    enc === undefined
      ? (readFile(p) as Promise<Buffer>)
      : (readFile(p, enc) as Promise<string>)) as NodeFsLike['readFile'],
  writeFile: (p, data, enc) => writeFile(p, data, enc),
  mkdir: (p, opts) => mkdir(p, opts),
  stat: (p) => stat(p),
  readdir: (p, opts) => readdir(p, opts) as never,
}

/** ★ Node 版文件 IO（测试用） */
export function nodeFileIO() {
  return createNodeFileIO(nodeFs, { dirname })
}

/**
 * ★ Node 版场景包来源（测试用）
 *
 * ★ `toFileUrl` 是动态 import 场景代码模块所必需的 ——
 *   ESM 的 `import()` 不接受绝对路径，只接受 file:// URL。
 */
export function nodeScenarioSource(scenariosRoot: string) {
  return createNodeScenarioSource(
    nodeFs,
    { resolve, toFileUrl: (abs: string) => pathToFileURL(abs).href },
    scenariosRoot,
  )
}
