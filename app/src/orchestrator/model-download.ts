/**
 * 应用内模型下载（纯展示函数，第三十六轮；2026-12-09 改为多模型目录 + 镜像）。
 *
 * ★ 为什么单独成模块：
 *   进度文案、按钮 HTML、共享模型目录的读取都是纯计算 ——
 *   放进 main.ts 就测不了，而本项目已经反复证明「展示逻辑必须可测」。
 *
 * ★ 隐私边界：下载只取模型权重（公开仓库），不碰任何用户文档内容。
 *   这一步是唯一联网步骤，必须在隐私边界表里如实标注（buildOfflineBoundary(true)）。
 *
 * ★ 跨语言纪律：repo/file/sha256 从 model-catalog.json 读，与 Rust 侧读同一份字节 ——
 *   前端显示的文件名，就是 Rust 真正下载的文件名，不会漂移。
 */
import { esc } from './html.ts'
import { t, getLocale } from '../ui/i18n.ts'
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

/** 目录里的一个模型（与 Rust 的 CatalogModel 同构） */
export interface CatalogModel {
  id: string
  /** 下载源仓库（必须真实存在） */
  repo: string
  /** 下载源里的真实文件名 */
  file: string
  /** 落盘文件名 —— 必须能在 autopilot.rs 的知识库里查到 */
  localName: string
  /** 官方 SHA-256（钉死；空串表示需要运行时查 API） */
  sha256: string
  sizeBytes: number
  sizeGB: number
  label: string
  /** ★ 英文标签（缺省时回落到中文） */
  labelEn?: string
}

/** ★ 模型标签按当前语言取 */
export function modelLabel(m: CatalogModel): string {
  return getLocale() === 'en' && m.labelEn ? m.labelEn : m.label
}

/** 目录里的全部模型 */
export function catalogModels(): CatalogModel[] {
  return catalog.models as CatalogModel[]
}

/** 按 id 取模型；未知 id 返回 undefined（调用方必须拒绝，不能瞎猜） */
export function modelById(id: string): CatalogModel | undefined {
  return catalogModels().find((m) => m.id === id)
}

/** 推荐模型（唯一真相源：catalog.recommendedId） */
export function recommendedModel(): CatalogModel {
  const m = modelById(catalog.recommendedId)
  if (!m) throw new Error(`model-catalog.json 的 recommendedId 指向不存在的模型：${catalog.recommendedId}`)
  return m
}

/** 下载源列表（主源在前） */
export function downloadMirrors(): string[] {
  return catalog.mirrors
}

/**
 * 官方下载页（外链兜底；应用内下载走 Tauri 命令，不用 WebView fetch）。
 * ★ 用主源域名 —— 镜像域名给用户点开不一定能访问。
 */
export function downloadPageUrl(m: CatalogModel = recommendedModel()): string {
  return `${downloadMirrors()[0]}/${m.repo}/tree/main`
}

/**
 * 一个模型档位的下载按钮 HTML。
 *
 * ★ class 固定为 btn-download-model —— main.ts 用事件委托按 class 绑定，
 *   这样页面上可以同时有多个档位的按钮。
 * ★ 推荐档额外带 id="btn-download-model"（兼容既有锚点与守卫）。
 * ★ data-model-id 让前端把「下哪个」交给 Rust 侧校验（Rust 只认目录里的 id）。
 * ★ 进度容器**不在这里** —— 多个档位共用一个 #download-progress（由 model-guide 渲染）。
 */
export function renderDownloadButton(
  m: CatalogModel = recommendedModel(),
  opts: { isRecommended?: boolean } = {},
): string {
  const isRec = opts.isRecommended ?? m.id === recommendedModel().id
  const idAttr = isRec ? ' id="btn-download-model"' : ''
  const label = t('dl.button')
  return `
    <div class="model-choice">
      <button class="btn-download-model primary"${idAttr}
              data-model-id="${esc(m.id)}"
              data-label="${esc(label)}">${esc(label)}</button>
      <div class="download-cta-note">
        ${t('dl.note', { label: esc(modelLabel(m)), file: esc(m.file), size: m.sizeGB })}
      </div>
    </div>`
}

/** 进度百分比（0-100），形状不对降级为 0 */
export function downloadPercent(downloaded: number, total: number): number {
  if (!Number.isFinite(downloaded) || !Number.isFinite(total) || total <= 0) return 0
  return Math.max(0, Math.min(100, Math.round((downloaded / total) * 100)))
}

/** 人类可读的下载进度文案 */
export function downloadProgressText(downloaded: number, total: number, phase: string): string {
  if (phase === 'preparing') return t('dl.progress.preparing')
  if (phase === 'verifying') return t('dl.progress.verifying')
  if (phase === 'done') return t('dl.progress.done')
  if (phase === 'failed') return t('dl.progress.failed')
  if (total <= 0) return t('dl.progress.starting')
  const mb = (n: number) => (n / 1_000_000).toFixed(0)
  return t('dl.progress.running', {
    done: mb(downloaded),
    total: mb(total),
    pct: downloadPercent(downloaded, total),
  })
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
