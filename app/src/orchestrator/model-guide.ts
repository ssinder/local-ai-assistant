/**
 * 没有模型时的引导文案（纯函数，可独立测试）。
 *
 * ★★ 为什么单独成模块（第三十五轮）：
 *   审计发现首次体验的硬卡点 —— 用户装好产品，点「检测并自动配置」，
 *   弹窗让他选放模型的目录，但他手上根本没有模型文件。
 *   界面只说「放到模型文件夹」，没说去哪下、下哪个、放进哪个文件夹。
 *   对电脑小白来说，第一步就卡死。
 *
 * ★ 展示层纪律：路径来自用户选择，必须转义；形状不对降级为空串。
 */

// ★ 第三十六轮：推荐模型改为读共享目录（与 Rust 下载命令同一份字节），
//   不再本地硬编码 —— 否则前端显示 A、Rust 下 B，用户下载完选不中。
import { esc } from './html.ts'
import { t } from '../ui/i18n.ts'
import {
  recommendedModel, catalogModels, downloadPageUrl, renderDownloadButton,
} from './model-download.ts'

const _rec = recommendedModel()
/** 推荐模型（保持原有导出形状，兼容已有测试与调用方） */
export const RECOMMENDED_MODEL = {
  id: _rec.id,
  /** 下载源里的真实文件名（用户手动下载时看到的就是它） */
  file: _rec.file,
  /** 落盘文件名（应用内下载会存成这个名字） */
  localName: _rec.localName,
  size: `约 ${_rec.sizeGB} GB`,
  repo: _rec.repo,
}

/** 下载页链接（Hugging Face 仓库，用户可手动下载，不必会用命令行） */
export function modelDownloadUrl(): string {
  return downloadPageUrl()
}

/**
 * 生成「没有模型」时的引导 HTML。
 *
 * @param modelDir 用户当前选中的模型目录（可能为空）
 */
export function renderModelEmptyHint(modelDir: string | undefined): string {
  const dir = typeof modelDir === 'string' ? modelDir.trim() : ''
  const dirLine = dir ? t('guide.dirWith', { dir: esc(dir) }) : t('guide.dirWithout')

  // ★ 多档可选（2026-12-09 新增）：小白的第一件事不该是「等 1.28GB 下完」，
  //   而是「先装一个能跑的，几十秒看到第一个结果」—— 之后随时可以换更大的。
  const models = catalogModels()
  const rec = recommendedModel()
  const smallest = models.reduce((a, b) => (a.sizeBytes <= b.sizeBytes ? a : b))

  const choices = models
    .map((m) => {
      const badge =
        m.id === rec.id
          ? `<span class="model-badge">${esc(t('guide.badge.recommended'))}</span>`
          : m.id === smallest.id
            ? `<span class="model-badge">${esc(t('guide.badge.fastest'))}</span>`
            : ''
      return `
      <div class="model-choice-row">
        ${badge}
        ${renderDownloadButton(m, { isRecommended: m.id === rec.id })}
      </div>`
    })
    .join('')

  return `
    <div class="empty model-empty">
      <div class="model-empty-title">${esc(t('guide.title'))}</div>
      <p class="empty-sub">${dirLine}</p>
      <p class="empty-sub">${esc(t('guide.intro'))}</p>
      <div class="model-choices">${choices}</div>
      <div id="download-progress"></div>
      <p class="empty-sub">
        <a class="model-download-link" href="${esc(modelDownloadUrl())}" target="_blank" rel="noopener noreferrer">
          ${esc(t('guide.link'))}
        </a>
        <span class="model-hint-note">${esc(t('guide.linkNote'))}</span>
      </p>
      <p class="empty-sub model-url">${esc(t('guide.urlFallback'))}<br /><code>${esc(modelDownloadUrl())}</code></p>
    </div>`
}
