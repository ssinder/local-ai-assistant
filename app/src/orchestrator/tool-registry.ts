/**
 * ★★★★★ 工具注册表 —— 平台层与场景层的分界线（第四十二轮新增）★★★★★
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【这个文件解决什么问题】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★★ 第四十二轮审计发现的根本问题：
 *
 *   `tools.ts` 的 `BUILTIN_TOOLS` 是**硬编码**的工具表，
 *   9 个工具里 **7 个是领域专用**：
 *     合同：split_contract / scan_contract_rules / collect_flagged_clauses
 *     论文：split_paper / assemble_paper / build_change_report / export_docx
 *     通用：read_file / write_file
 *
 *   → **场景包无法自带工具** → 每加一个场景特有能力，
 *     都要改**引擎源码**（tools.ts + 离线白名单表 + 桥接层）。
 *   → 12 个场景铺开后 = 12 次改引擎 = 12 次「改一处忘一处」的机会。
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【分层原则】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ```
 *   ┌─────────────────────────────────────────────────────────┐
 *   │ 平台层（platform）                                        │
 *   │   read_file / write_file —— 通用 IO，无领域知识             │
 *   │   ★ 场景**不能**覆盖平台工具（防场景劫持 read_file）       │
 *   └─────────────────────────────────────────────────────────┘
 *                            ▲
 *                            │ mergeTools()
 *   ┌─────────────────────────────────────────────────────────┐
 *   │ 场景层（scenario）                                       │
 *   │   场景自带的领域工具 —— 合同规则库 / 论文解析 / 票据识别…   │
 *   │   ★ 只能通过 ctx.io 触达文件 → 权限自动落在 Rust 授权之内   │
 *   └─────────────────────────────────────────────────────────┘
 * ```
 *
 * ★★★ 为什么场景工具「自动」受 Rust 授权约束：
 *   场景工具拿到的 `ctx.io` 在产品运行时就是 Tauri 版，
 *   每次 read/write 都会 `invoke` 到 Rust 的 `perms.check()`。
 *   → 场景工具**无法**绕过授权（除非它不用 ctx.io 去碰文件系统 ——
 *     而那在 WebView 里也做不到）。
 *   → **Rust 侧零改动**。
 *
 * ★★★ 场景工具的网络能力必须**显式声明**：
 *   沿用 `offline.ts` 的白名单语义 —— 「未登记 = 视为 network = 最危险」。
 *   → 场景工具忘了声明网络能力 → 被当成 network → local-only 场景加载失败。
 *   → 这正是白名单该有的行为。
 */

import type { ScriptTool } from './runner.ts'
import { toolNetworkScope, type ToolNetworkScope } from './offline.ts'

/**
 * ★★★★★ 工具注册表 —— 两级合并的唯一入口 ★★★★★
 */
export class ToolRegistry {
  private readonly platform = new Map<string, ScriptTool>()
  private readonly scenario = new Map<string, ScriptTool>()
  private readonly scopeOverrides = new Map<string, ToolNetworkScope>()

  /**
   * 注册**平台工具**
   *
   * @param name  工具名（manifest 里 `tool:` 字段引用的名字）
   * @param tool  实现
   */
  registerPlatform(name: string, tool: ScriptTool): this {
    if (this.platform.has(name)) {
      throw new Error(`平台工具「${name}」被重复注册`)
    }
    this.platform.set(name, tool)
    return this
  }

  /**
   * ★★★★★ 注册**场景工具**（第四十二轮新增）★★★★*
   *
   * @param name         工具名
   * @param tool         实现
   * @param networkScope 网络能力声明 —— **不声明 = 视为 network = 会被离线校验拦住**
   *
   * ★★ 为什么场景工具不能覆盖平台工具：
   *   场景作者可以起名叫 `read_file` 的工具，实现完全不同的东西。
   *   → 离线校验按**工具名**判定网络能力 → 场景可以「冒充」一个安全工具名。
   *   → 所以：名字撞了直接拒绝，不给覆盖的机会。
   */
  registerScenario(
    name: string,
    tool: ScriptTool,
    networkScope: ToolNetworkScope = 'network',
  ): this {
    if (this.platform.has(name)) {
      throw new Error(
        `场景工具「${name}」与平台工具重名 —— 场景不能覆盖平台工具。\n` +
        `  → 平台工具：${[...this.platform.keys()].join('、')}\n` +
        `  → 请给场景工具换一个名字。`,
      )
    }
    if (this.scenario.has(name)) {
      throw new Error(`场景工具「${name}」被重复注册`)
    }
    this.scenario.set(name, tool)
    this.scopeOverrides.set(name, networkScope)
    return this
  }

  /**
   * 查一个工具的实现（场景工具优先 —— 因为它们不会与平台工具重名）
   */
  get(name: string): ScriptTool | undefined {
    return this.scenario.get(name) ?? this.platform.get(name)
  }

  /** 这个工具是平台工具还是场景工具 */
  originOf(name: string): 'platform' | 'scenario' | undefined {
    if (this.platform.has(name)) return 'platform'
    if (this.scenario.has(name)) return 'scenario'
    return undefined
  }

  /**
   * ★ 工具的网络能力
   *
   * ★ 场景工具用**它自己声明的**能力；
   *   平台工具用 `offline.ts` 的全局白名单。
   *   → 未登记的工具一律视为 `network`（最危险）。
   */
  networkScopeOf(name: string): ToolNetworkScope {
    const override = this.scopeOverrides.get(name)
    if (override) return override
    return toolNetworkScope(name)
  }

  /** 合并成 Runner 需要的形状 */
  toToolMap(): Record<string, ScriptTool> {
    return { ...Object.fromEntries(this.platform), ...Object.fromEntries(this.scenario) }
  }

  /** 供诊断用的清单 */
  describe(): { platform: string[]; scenario: string[] } {
    return {
      platform: [...this.platform.keys()].sort(),
      scenario: [...this.scenario.keys()].sort(),
    }
  }
}

/**
 * ★★★★★ 合并平台工具与场景工具（第四十二轮新增）★★★★*
 *
 * ★ 为什么是「函数」而不是只留 `ToolRegistry` 类：
 *   场景工具是**按场景加载**的（每个场景包带自己的工具），
 *   而平台工具是**全局**的 →
 *   最自然的形态是：全局一个 registry，每次跑场景时叠加该场景的工具。
 *
 * @param platformTools 平台工具表
 * @param scenarioTools 场景自带工具表（可为空）
 * @param scopeFor      场景工具的网络能力声明（按名字查）
 */
export function mergeTools(
  platformTools: Record<string, ScriptTool>,
  scenarioTools: Record<string, ScriptTool> = {},
  scopeFor: (name: string) => ToolNetworkScope = () => 'network',
): Record<string, ScriptTool> {
  const registry = new ToolRegistry()
  for (const [name, tool] of Object.entries(platformTools)) {
    registry.registerPlatform(name, tool)
  }
  for (const [name, tool] of Object.entries(scenarioTools)) {
    registry.registerScenario(name, tool, scopeFor(name))
  }
  return registry.toToolMap()
}
