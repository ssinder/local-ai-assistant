/**
 * ★★★ 共享错误码白名单（第二十七轮新增）
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【为什么必须是「一份表，两边读」】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★ 三条理由，缺一不可：
 *
 *   ① **漂移**：白名单写在 TS 与 Rust 两处，必然有「改了一边忘了另一边」的一天。
 *      而这种漂移**不会让任何功能测试变红** ——
 *      只会让 usage 统计悄悄丢信息（新错误码被归一成 OTHER）。
 *
 *   ② **隐私红线**：usage 落盘只允许存「封闭集合里的分类码」。
 *      要做这个校验，必须有一份**权威清单**。
 *
 *   ③ **撞预算口径**：TS 侧 `isBudgetErrorCode` 决定「能否降级交付」，
 *      Rust 侧 `summarize` 决定「算不算撞预算」——
 *      两者必须指向同一批码，否则同一个错误在两处被区别对待。
 *
 * ★ 与 Rust 侧读的是**同一份字节**：`src/orchestrator/error-codes.json`。
 *   Rust 用 `include_str!` 在编译期嵌入 → 打包后依然有效。
 *
 * ★★★ 铁律：新增错误码必须同时加到 JSON 里 + TS 侧产出该码的位置。
 *   否则 usage 落盘会把它归一成 OTHER（安全，但丢信息）。
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【★★ 为什么用 JSON import 而不是 fs 读文件】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★ 第一版我用 `readFileSync` 读表 —— 结果被
 *   `test_offline.ts` 的「orchestrator 目录无顶层 node: import」断言拦下。
 *
 * ★★★ 那条断言是对的，而且理由很硬：
 *   `orchestrator/` 下的代码会被 **Vite 打包进浏览器**（Tauri 的 WebView），
 *   顶层 `node:fs` import 会让打包直接失败 ——
 *   表现为「开发时正常，打包后白屏」。
 *
 * ★ 与 `loopback-table.ts` 用的是**同一种范式**（第二十轮已验证）：
 *   `import raw from './x.json' with { type: 'json' }`
 *   → Vite 与 Node 22 都支持，且是**静态**依赖（打包器能正确处理）。
 */

import rawTable from './error-codes.json' with { type: 'json' }

interface SharedErrorCodes {
  codes: string[]
  budgetCodes: string[]
}

/**
 * ★ 共享表内容
 *
 * ★ 解析失败时**直接抛错** ——
 *   表坏了却静默用空集合，会让所有错误码都变成 OTHER，
 *   统计全废而且**没有任何信号**。
 *   → 宁可启动失败，也不要静默降级。
 */
function parseShared(raw: unknown): SharedErrorCodes {
  const obj = raw as Partial<SharedErrorCodes>
  if (!Array.isArray(obj.codes) || obj.codes.length === 0) {
    throw new Error('共享错误码表缺 codes 数组')
  }
  if (!Array.isArray(obj.budgetCodes) || obj.budgetCodes.length === 0) {
    throw new Error('共享错误码表缺 budgetCodes 数组')
  }
  return { codes: obj.codes, budgetCodes: obj.budgetCodes }
}

const SHARED = parseShared(rawTable)

/** ★ 全部合法的错误码 */
export const ERROR_CODES: readonly string[] = SHARED.codes

/** ★ 撞预算的错误码（可降级交付的那一批） */
export const BUDGET_ERROR_CODES: readonly string[] = SHARED.budgetCodes

/** ★ 错误码集合 */
const CODE_SET = new Set(SHARED.codes.map((c) => c.toUpperCase()))

/**
 * ★★★ 把错误码归一化到白名单内
 *
 * ★ 不在白名单里的码统一变成 `OTHER` ——
 *   保留「出错了」这个事实，但丢掉具体内容。
 *
 * ★★ 这是隐私红线的**兜底**：即使前端有 bug 把错误消息塞进来，
 *   也只会存下一个 `OTHER`。
 */
export function normalizeErrorCode(code: string | undefined | null): string {
  if (!code) return ''
  const upper = String(code).trim().toUpperCase()
  if (CODE_SET.has(upper)) return upper
  return 'OTHER'
}

/**
 * ★ 判定错误码是否属于「撞预算」
 *
 * ★★★ 用**显式白名单**而不是 `startsWith('BUDGET_')`：
 *   前缀判定会把「配置错误」也算成撞预算，
 *   统计口径会虚高 —— 而这种偏差**不会让任何测试变红**。
 */
export function isBudgetErrorCode(code: string | undefined | null): boolean {
  if (!code) return false
  const upper = String(code).trim().toUpperCase()
  return SHARED.budgetCodes.includes(upper)
}
