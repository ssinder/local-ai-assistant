/**
 * ★★★★★ 产出角色的解析（第四十七轮新增）★★★★★
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【为什么要有这个模块】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★★ 第四十七轮架构审计发现的**最高危**问题：
 *
 *   「哪个是主产出、哪个是附加产出」这个语义，
 *   之前**只存在于前端的数组下标里**：
 *     `main.ts`: `outputs[0]?.label` / `outputs[1]?.file` / `outputs[1]?.label`
 *
 *   ★ 而同一份 manifest 里，`{{output.path}}` / `{{output.reportPath}}` /
 *     `{{output.docxPath}}` 又是**另一套角色名** ——
 *     两套命名**毫无关系**，靠「碰巧对得上」工作。
 *
 *   ★ 后果（已经真实发生过两次）：
 *     ① `paper-polish` 缺 `kind: docx` → 反推出空串 → Word 回写链路 100% 不可达
 *     ② `translate` 的附加产出文案显示成「改动报告：…/翻译对照表.json」
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【本模块的职责】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★ 唯一回答「哪个是主产出 / 哪些是附加产出」的地方。
 *
 * ★ 规则（渐进式，老场景包零改动）：
 *   ① 显式声明了 `role: primary` 的 → 就是主产出
 *   ② 否则 → **第一个**声明的是主产出（保持既有行为）
 *   ③ 其余都是附加产出
 *
 * ★★★ 为什么不能只靠「显式声明」：
 *   老场景包（4 个）都没有 `role` → 若强制要求，
 *   它们全部加载失败 → 改动太大。
 *   → 用「显式优先 + 顺序兜底」，老场景**行为完全不变**。
 */

/** 一个产出声明的最小形状（不依赖 manifest 的完整类型） */
export interface OutputLike {
  name: string
  role?: 'primary' | 'extra'
}

/** 角色解析的结果 */
export interface OutputRoles {
  /** 主产出（没有则 undefined —— 场景可能只有附加产出） */
  primary?: OutputLike
  /** 附加产出（按声明顺序） */
  extras: OutputLike[]
}

/**
 * ★★★★★ 解析产出角色 ★★★★★
 *
 * @param outputs 场景声明的产出列表
 */
export function resolveOutputRoles(outputs: OutputLike[]): OutputRoles {
  const list = Array.isArray(outputs) ? outputs.filter((o) => o && typeof o.name === 'string') : []

  // ① 显式声明的 primary
  const explicit = list.find((o) => o.role === 'primary')
  // ② 顺序兜底：第一个没标 role 的产出
  const fallback = list.find((o) => o.role !== 'primary' && o.role !== 'extra')

  const primary = explicit ?? fallback
  const extras = list.filter((o) => o !== primary)

  return { primary, extras }
}

/**
 * ★★★★★ 按角色给每个产出分配**输出路径键** ★★★★★
 *
 * ★★★ 为什么要这个：
 *   场景包用 `{{output.<键>}}` 引用路径，
 *   而前端要按**角色**决定把哪个文件写到哪个键。
 *   → 之前靠 `outputs[1]` 与硬编码的 `reportPath` 对应 → 位置耦合。
 *   → 现在：**键名直接来自产出名**，场景包引用什么就对应什么。
 *
 * @param outputs   场景声明的产出列表
 * @param outDir    输出目录
 * @returns 键 → 绝对路径的映射
 */
export function buildOutputPaths(
  outputs: OutputLike[],
  outDir: string,
): Record<string, string> {
  const paths: Record<string, string> = {}
  for (const o of outputs) {
    if (!o || typeof o.name !== 'string') continue
    const file = (o as { file?: string }).file
    if (!file) continue
    paths[o.name] = `${outDir}/${file}`
  }
  return paths
}
