/**
 * ★★★★★ 回环判定表 —— 跨语言单一事实来源 ★★★★★
 *
 * 【为什么要有这个文件】
 *
 * 第二十轮实测发现：Rust 侧 `is_loopback_url` 与 TS 侧 `classifyEndpoint`
 * **注释写着「语义一致」，实现却并不一致**：
 *
 *   | URL                    | TS 侧（修复前） | Rust 侧（修复前） |
 *   |------------------------|----------------|-------------------|
 *   | `http://[::1]:8080`    | 放行           | **拒绝**（切出 `'['`）|
 *   | `http://::1`           | **拒绝**       | 拒绝              |
 *   | `http://::1:8080`      | 放行           | 拒绝              |
 *   | `http://127.000.0.1`   | 放行           | 拒绝              |
 *
 * ★★ 这类「口径分裂」比单侧出错更危险：
 *   单侧出错 → 一处误杀或一处漏放（都能靠读代码发现）。
 *   两侧不一致 → **前端放行、Rust 拒绝**，用户看到的是「明明地址没问题，
 *   却报了个看不懂的错」—— 而且这种 bug 在两边的测试**都绿**的时候依然存在。
 *
 * ★★★ 根因：两边各写各的判定逻辑，各自的测试也只测自己那套。
 *   → 正确的做法是：**判定表只有一份**，两边各自实现，但都用同一张表验收。
 *
 * 【为什么表放在 JSON 里】
 *
 *   ★ 数据与代码分离，才能被**两种语言**读到同一份字节：
 *     - TS 侧：`import table from './loopback-table.json'`
 *     - Rust 侧：`include_str!("../src/orchestrator/loopback-table.json")` + `serde_json`
 *   如果表写成 TS 数组字面量，Rust 侧就只能**手抄一份** ——
 *   那就回到了「两份实现、两份测试、两个都绿但不一样」的老路。
 *
 * 【判定表的语义】
 *
 *   - `true`  = 允许（回环地址，本机）
 *   - `false` = 拒绝
 *
 * ★ 判定方向的严重性不对称：
 *   把非回环**误判为回环** → 简历原文发到外网（**严重**）
 *   把回环**误判为非回环** → 合法端点被拒，产品跑不起来（**烦人但不致命**）
 *   → 拿不准时，倾向于拒绝。
 */

import rawTable from './loopback-table.json' with { type: 'json' }

/** (url, 是否应当放行) —— 跨语言共享的判定表 */
export const LOOPBACK_VERDICT_TABLE: ReadonlyArray<readonly [string, boolean]> = rawTable as ReadonlyArray<
  readonly [string, boolean]
>

/**
 * ★ 校验一张判定表在某个实现下是否全部通过
 *
 * @param implName 实现名（用于错误信息定位）
 * @param judge    实现：给定 url 返回「是否放行」
 * @returns 不一致的条目（空数组 = 全部一致）
 */
export function checkLoopbackVerdictTable(
  implName: string,
  judge: (url: string) => boolean,
): Array<{ url: string; expected: boolean; actual: boolean }> {
  const mismatches: Array<{ url: string; expected: boolean; actual: boolean }> = []
  for (const [url, expected] of LOOPBACK_VERDICT_TABLE) {
    const actual = judge(url)
    if (actual !== expected) {
      mismatches.push({ url, expected, actual })
    }
  }
  void implName
  return mismatches
}
