/**
 * 应用内模型下载（纯展示函数，第三十六轮）。
 *
 * ★ 为什么单独成模块：
 *   进度文案、按钮 HTML、共享模型目录的读取都是纯计算 ——
 *   放进 main.ts 就测不了，而本项目已经反复证明「展示逻辑必须可测」。
 *
 * ★ 隐私边界：下载只取模型权重（官方 HF 仓库），不碰任何用户文档内容。
 *   这一步是唯一联网步骤，必须在隐私边界表里如实标注（buildOfflineBoundary(true)）。
 *
 * ★ 跨语言纪律：repo/file 从 model-catalog.json 读，与 Rust 侧读同一份字节 ——
 *   前端显示的文件名，就是 Rust 真正下载的文件名，不会漂移。
 */
import { esc } from './html.ts'
import catalog from './model-catalog.json' with { type: 'json' }

/**
 * Rust downloader::DownloadProgress 的 TS 镜像。
 * ★ 字段由 Rust 侧 serde(rename_all="camelCase") 决定，改名必须两边同步 ——
 *   test_model_download.ts 会断言这份形状与 Rust 源码里的字段一致。
 */
export interface DownloadProgressShape {
  phase: string
  downloaded: number
  total: number
  message: string
}

export interface RecommendedModel {
  repo: string
  file: string
  sizeGB: number
  label: string
}

/** 推荐模型（唯一真相源） */
export function recommendedModel(): RecommendedModel {
  return catalog.recommended as RecommendedModel
}

/** 官方下载页（外链兜底；应用内下载走 Tauri 命令，不用 WebView fetch） */
export function downloadPageUrl(): string {
  return `https://huggingface.co/${recommendedModel().repo}/tree/main`
}

/**
 * 空态里的「一键下载」按钮 HTML。
 * ★ 按钮 id 固定为 btn-download-model，main.ts 据此绑定事件。
 */
export function renderDownloadButton(): string {
  const m = recommendedModel()
  return `
    <div class="download-cta">
      <button id="btn-download-model" class="primary big">一键下载推荐模型</button>
      <div class="download-cta-note">
        将下载 <code>${esc(m.file)}</code>（约 ${esc(String(m.sizeGB))} GB）到上面这个文件夹。
        下载时会联网，下载完成后可永久离线使用。
      </div>
      <div id="download-progress"></div>
    </div>`
}

/** 进度百分比（0-100），形状不对降级为 0 */
export function downloadPercent(downloaded: number, total: number): number {
  if (!Number.isFinite(downloaded) || !Number.isFinite(total) || total <= 0) return 0
  return Math.max(0, Math.min(100, Math.round((downloaded / total) * 100)))
}

/** 人类可读的下载进度文案 */
export function downloadProgressText(downloaded: number, total: number, phase: string): string {
  if (phase === 'preparing') return '正在连接模型服务器…'
  if (phase === 'verifying') return '下载完成，正在校验文件完整性…'
  if (phase === 'done') return '下载完成并通过完整性校验'
  if (phase === 'failed') return '下载失败'
  if (total <= 0) return '正在准备下载…'
  const mb = (n: number) => (n / 1_000_000).toFixed(0)
  return `已下载 ${mb(downloaded)} / ${mb(total)} MB（${downloadPercent(downloaded, total)}%）`
}

/** 进度条 HTML（含 aria，进度可见 + 可访问） */
export function renderDownloadProgress(downloaded: number, total: number, phase: string): string {
  const pct = downloadPercent(downloaded, total)
  const text = downloadProgressText(downloaded, total, phase)
  const cls = phase === 'failed' ? 'dl-failed' : phase === 'done' ? 'dl-done' : ''
  return `
    <div class="dl-progress ${cls}" role="status" aria-live="polite">
      <div class="dl-bar"><div class="dl-bar-fill" style="width:${pct}%"></div></div>
      <div class="dl-text">${esc(text)}</div>
    </div>`
}
