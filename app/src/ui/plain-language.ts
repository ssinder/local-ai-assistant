/**
 * ★★★★★ 把技术信息翻译成人话（第四十九轮新增）★★★★★
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【这个模块解决什么问题】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★ 产品自己的设计原则写着：
 *   「不用『模型』『后端』『档位』这类术语：
 *     说『快 / 更好』，说『电脑配置』，说『引擎』」
 *
 * ★★ 但第四十九轮实机截图发现：**界面根本没做到**：
 *   - 模型列表显示 `qwen3.5-4b-q4km.gguf` + 「运行约需 4.5 GB 内存」+「流畅」
 *   - 硬件卡片显示「内存 / 当前可用 / **推荐档位** / **计算方式** / 磁盘剩余」
 *   - 文件卡片显示「纯文本 · 12.40 KB」
 *   - 用量统计显示「平均 2.5 万 **token**」「**撞预算** 2 次」
 *
 * ★★ 普通用户看到这些的反应是：「所以呢？我该点什么？」
 *   → **这不是「复杂」，是「不相关」** ——
 *     用户的问题是「帮我审这份合同」，
 *     而界面在讲「内存够不够」「token 花了多少」。
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【本模块的判据】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★ 一条信息该不该出现在界面上，问三个问题：
 *   ① **用户能据此做决定吗？**（不能 → 不该显示）
 *   ② **用户能理解吗？**（不能 → 要么翻译，要么删）
 *   ③ **它服务于用户当前要做的事吗？**（不服务 → 收进「详情」）
 *
 * ★★ 全部否定的信息 → **删掉**，不是「折叠起来」。
 *   折叠仍然是认知负担（用户知道那里有东西，就会好奇）。
 */

/**
 * ★ 电脑配置 → 一句话结论
 *
 * ★★★ 为什么不是把 5 行硬件信息都留着：
 *   用户只想知道一件事：**「我这电脑跑得动吗？」**
 *   → 一句话回答它，细节收进「详情」。
 */
export interface Verdict {
  /** 一句话结论（面向小白） */
  text: string
  /** 详细说明（收进折叠区，用户想看再看） */
  detail?: string
  /** 结论的好坏：ok = 没问题，warn = 能跑但有代价 */
  level: 'ok' | 'warn'
}

/**
 * ★★★★★ 把硬件检测结果变成一句话结论 ★★★★★
 *
 * @param totalMemoryGb   总内存
 * @param availableMemoryGb 当前可用
 * @param backendLabel    计算方式的友好名（「苹果芯片」「纯 CPU」）
 */
export function buildVerdict(
  totalMemoryGb: number,
  availableMemoryGb: number,
  backendLabel: string,
): Verdict {
  const detail = `内存 ${totalMemoryGb} GB（当前可用 ${availableMemoryGb} GB）· ${backendLabel}`

  if (availableMemoryGb >= 8) {
    return { text: '这台电脑跑得动，处理速度正常。', detail, level: 'ok' }
  }
  if (availableMemoryGb >= 4) {
    return {
      text: '这台电脑能跑，但处理大文件会慢一些。',
      detail,
      level: 'warn',
    }
  }
  return {
    text: '这台电脑内存比较紧张，能用但会比较慢。',
    detail,
    level: 'warn',
  }
}

/**
 * ★★★★★ 文件类型 → 用户能理解的格式名 ★★★★★
 *
 * ★★ 为什么「纯文本」对用户没意义：
 *   用户关心的是「我的 Word 文件能不能用」，不是「这是不是纯文本」。
 *   → 说的是**用户熟悉的东西**（Word / PDF / 图片 / 一个文本文件）。
 */
export function plainFormatLabel(ext: string): string {
  const e = ext.toLowerCase().replace(/^\./, '')
  switch (e) {
    case 'docx':
      return 'Word 文件'
    case 'doc':
      return 'Word 文件（旧版）'
    case 'pdf':
      return 'PDF 文件'
    case 'txt':
      return '文本文件'
    case 'md':
      return '文本文件'
    case 'json':
      return '数据文件'
    case 'png':
    case 'jpg':
    case 'jpeg':
    case 'gif':
    case 'webp':
      return '图片'
    case '':
      return '文件'
    default:
      return '文件'
  }
}

/**
 * ★★★★★ 模型体积 → 用户能理解的一句话 ★★★★★
 *
 * ★★ 为什么要藏掉「运行约需 4.5 GB 内存」：
 *   自动配置**已经替用户选好了**能跑的模型 ——
 *   用户不需要自己做这个判断，展示它只是增加认知负担。
 *   → 但如果用户**自己**要换模型（点「换一个模型？」），
 *     这个信息就变得**必要**了 → 那时再显示。
 *
 * @param sizeBytes 模型文件大小
 * @param sizeLabel 已格式化的大小
 */
export function plainModelSize(sizeLabel: string): string {
  return `占 ${sizeLabel}`
}

/**
 * ★★★★★ 把「token 数」翻译成用户能懂的话 ★★★★★
 *
 * ★★★ 为什么普通用户不该看 token：
 *   token 是**计费单位**，不是**信息**。
 *   用户想知道的是「还能用多久」「够不够快」。
 *   → 界面改成「消耗了多少」，把具体数字收进详情。
 *
 * @param tokens token 数
 */
export function plainTokenUsage(tokens: number): string {
  if (tokens >= 10_000) return `${(tokens / 10_000).toFixed(1)} 万字`
  if (tokens >= 1000) return `${(tokens / 1000).toFixed(1)} 千字`
  return `${tokens} 字`
}

/**
 * ★★★★★ 「撞预算」→ 人话 ★★★★★
 *
 * ★★ 「撞预算」是**内部机制**（token 用超了）——
 *   用户需要知道的是「这次慢/被限制了」，而不是「预算被撞了」。
 */
export function plainBudgetHit(count: number): string {
  if (count === 0) return ''
  if (count === 1) return '有 1 次处理量太大，被自动缩短了'
  return `有 ${count} 次处理量太大，被自动缩短了`
}
