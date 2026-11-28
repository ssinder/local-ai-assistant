/**
 * ★★★★★ 文件选择的状态机（第四十四轮新增）★★★★★
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【为什么需要它】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★★ 第四十三轮调研（对照 LobeChat `UploadStatus.tsx`、
 *   Open WebUI `FileItem.svelte`）发现：
 *
 *   原来的 `.file-pick` 是一个 **readonly input + 按钮**，
 *   把三种完全不同的状态压在**同一个输入框**里：
 *     ① 还没选文件        → 框里是 placeholder
 *     ② 路径太长          → 框里是一串截断的路径（用户看不出是哪）
 *     ③ 格式不支持        → 框里是路径，**没有任何提示**
 *     ④ 授权失败          → 框里是路径，**完全看不出**
 *
 *   → 三种状态都**表达不了**，而用户最需要知道的恰恰是 ③④。
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【设计参考】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★ LobeChat `UploadStatus.tsx` 的 6 态模型：
 *   pending / uploading / processing / success / error / cancelled
 *   ★ 关键细节：错误文本用 `ellipsis={{tooltip: error}}` ——
 *     错误信息短到能一行放下，长错误进 tooltip。
 *     ★★ 这对中文界面特别重要：中文错误信息通常更长，
 *       直接撑破布局很丑。
 *
 * ★ Open WebUI `FileItem.svelte` 的卡片结构：
 *   **图标块 + 两行文字（名称 / 类型·大小）**，而不是「一个输入框显示路径」
 *   → 路径太长会撑破布局
 *   → 移除按钮绝对定位在右上角，hover 才显现
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【本产品的 6 态】
 * ═══════════════════════════════════════════════════════════════════
 *
 * | 态 | 界面 | 用户能知道什么 |
 * |---|---|---|
 * | `empty` | 空卡片 + 「选择文件」按钮 | 还没选 |
 * | `ready` | 文件名 + 类型 + 大小 | 选对了 |
 * | `unsupported` | 文件名 + 红色「不支持 .pdf」 | **格式不对**（可改） |
 * | `missing` | 文件名 + 红色「文件不存在」 | 文件被删/移动了 |
 * | `granting` | 文件名 + 转圈「正在授权…」 | 正在等系统授权 |
 * | `denied` | 文件名 + 红色「没有读取权限」 | **授权失败**（要用户处理） |
 */

import { basename, extname } from '../orchestrator/paths.ts'

/** 文件选择的 6 种状态 */
export type FileState =
  | 'empty'
  | 'ready'
  | 'unsupported'
  | 'missing'
  | 'granting'
  | 'denied'

/** 文件卡片的视图模型 */
export interface FileCardView {
  /** 状态 */
  state: FileState
  /** 文件名（不含目录） */
  fileName: string
  /** 类型标签（如「TXT 文档」） */
  typeLabel: string
  /** 大小（人类可读，如「12.4 KB」）；拿不到时为空 */
  sizeLabel?: string
  /** 状态说明（错误时最重要） */
  message?: string
  /** 是否显示「重新选择」按钮 */
  canPick: boolean
}

/** 扩展名 → 中文类型标签 */
/**
 * ★ 扩展名 → 用户熟悉的名字
 *
 * ★★★★ 第四十九轮：术语 → 用户熟悉的东西 ★★★★
 *   - 「纯文本」「Markdown」「JSON」是**格式名**，普通用户不一定认得
 *   - → 改成「文本文件」「Word 文件」「数据文件」「表格」
 *   - ★ 用户关心的是「我的文件能不能用」，不是「它是什么格式」
 */
const TYPE_LABELS: Record<string, string> = {
  '.txt': '文本文件',
  '.md': '文本文件',
  '.text': '文本文件',
  '.docx': 'Word 文件',
  '.doc': 'Word 文件',
  '.pdf': 'PDF 文件',
  '.json': '数据文件',
  '.csv': '表格',
  '.xlsx': '表格',
}

/** 未知类型时按扩展名显示 */
function typeLabelOf(path: string): string {
  const ext = extname(path).toLowerCase()
  if (TYPE_LABELS[ext]) return TYPE_LABELS[ext]!
  if (!ext) return '文件'
  return `${ext.replace('.', '').toUpperCase()} 文件`
}

/**
 * ★ 文件大小的人类可读格式
 *
 * ★ 为什么不用 `Intl.NumberFormat` 的紧凑格式：
 *   「1.2 MB」比「1,234,567 字节」好懂得多。
 */
/**
 * ★ 文件大小的人类可读格式
 *
 * ★★★ 第四十七轮：改为**共享实现**（`orchestrator/format.ts`）——
 *   原来是 **1024 进制**，而 `main.ts::fmtSize` 是 **1000 进制** →
 *   同一个文件在模型卡片显示「1.2 GB」、在文件卡片显示「1.1 GB」
 *   → 用户会以为算错了。
 *   → 现在统一到 **1000 进制**（与下载体积、厂商标称容量一致）。
 */
// ★ 同时建立**本地绑定** —— `export { x as y }` 只导出、不引入本地名，
//   而本文件内部也在用 `humanSize` → 必须是 import + 再导出。
import { formatBytes as humanSize } from '../orchestrator/format.ts'
export { humanSize }

/**
 * ★★★★★ 判断一个文件路径是否可接受 ★★★★★
 *
 * @param path    文件路径
 * @param accept  接受的扩展名（如 ['.txt', '.md']）；空 = 不限
 * @returns null = 可以用；否则是**给用户看的原因**
 */
export function checkAccepted(path: string, accept: string[] | undefined): string | null {
  if (!accept || accept.length === 0) return null
  const ext = extname(path).toLowerCase()
  if (!ext) {
    return '这个文件没有扩展名，不确定能不能处理'
  }
  if (!accept.includes(ext)) {
    const list = accept.join('、')
    return `不支持 ${ext} 格式，请选 ${list} 的文件`
  }
  return null
}

/**
 * ★★★★★ 文件卡片视图模型 ★★★★★
 *
 * @param path      当前路径（空 = 还没选）
 * @param accept    接受的扩展名
 * @param extra     额外状态（授权中 / 授权失败 / 文件不存在）
 */
export function buildFileCardView(
  path: string,
  accept?: string[],
  extra?: { state?: FileState; message?: string; sizeBytes?: number },
): FileCardView {
  // ── 还没选 ──
  if (!path) {
    return {
      state: 'empty',
      fileName: '',
      typeLabel: '',
      message: undefined,
      canPick: true,
    }
  }

  const fileName = basename(path)
  const typeLabel = typeLabelOf(path)

  // ── 授权相关的状态优先（用户最需要知道）──
  if (extra?.state === 'granting') {
    return {
      state: 'granting',
      fileName,
      typeLabel,
      message: extra.message ?? '正在授权这个文件夹…',
      canPick: true,
    }
  }
  if (extra?.state === 'denied') {
    return {
      state: 'denied',
      fileName,
      typeLabel,
      message: extra.message ?? '没有读取权限 —— 应用只能读你授权过的位置',
      canPick: true,
    }
  }

  // ── 格式不符 ──
  const rejected = checkAccepted(path, accept)
  if (rejected) {
    return {
      state: 'unsupported',
      fileName,
      typeLabel,
      message: rejected,
      canPick: true,
    }
  }

  // ── 文件不存在 ──
  if (extra?.state === 'missing') {
    return {
      state: 'missing',
      fileName,
      typeLabel,
      message: extra.message ?? '文件不存在了 —— 可能是被移动或删除了',
      canPick: true,
    }
  }

  // ── 正常 ──
  return {
    state: 'ready',
    fileName,
    typeLabel,
    sizeLabel: extra?.sizeBytes !== undefined ? humanSize(extra.sizeBytes) : undefined,
    message: undefined,
    canPick: true,
  }
}

/**
 * ★ 这个状态能不能跑
 *
 * ★★ 为什么把「能不能跑」也放在状态机里：
 *   状态不只是**给人看的**，还要**驱动按钮的可用性** ——
 *   否则界面显示「不支持 .pdf」，但按钮照样能点，
 *   用户点了才看到引擎报错（「看起来能用但其实不对」的老问题）。
 */
export function fileStateBlocksRun(state: FileState): boolean {
  return state === 'unsupported' || state === 'missing' || state === 'denied'
}
