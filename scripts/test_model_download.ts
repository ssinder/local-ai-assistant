/**
 * model-download.ts 测试（第三十六轮；2026-12-09 改为多模型目录 + 镜像）。
 *
 * 【验什么】
 *   1. ★ 共享模型目录：真实仓库、钉死的 SHA-256、落盘名与知识库一致（跨语言）
 *   2. ★ 跨语言字段形状：TS 的 DownloadProgressShape 必须与 Rust 的 DownloadProgress 字段一致
 *      （否则 serde camelCase 过来的字段前端读不到 → 进度永远 0，不说报错）
 *   3. 进度数学（0/分母为0/越界/正常）
 *   4. 按钮与进度条 HTML（含 id 锚点、XSS 转义、形状不对降级）
 *   5. ★ 隐私：按钮文案如实说明「下载时联网、之后可离线」
 *   6. ★ 镜像必须同时出现在目录与 Rust 白名单里（否则国内用户下不到）
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  recommendedModel, catalogModels, modelById, downloadMirrors, downloadPageUrl,
  renderDownloadButton, downloadPercent, downloadProgressText, renderDownloadProgress,
} from '../app/src/orchestrator/model-download.ts'

const ROOT = resolve(import.meta.dirname, '..')

let pass = 0
let fail = 0
function check(name: string, fn: () => void) {
  try {
    fn()
    pass++
    console.log(`  ✓ ${name}`)
  } catch (e) {
    fail++
    console.log(`  ✗ ${name}  ${(e as Error).message}`)
  }
}

/** 与 Rust autopilot.rs::normalize_model_name 同算法 */
const normalize = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '')

console.log('\n=== 1. ★ 共享模型目录（真实仓库 + 钉死 SHA-256）===')
{
  const models = catalogModels()
  const autopilot = readFileSync(resolve(ROOT, 'app/src-tauri/src/autopilot.rs'), 'utf8')
  const known = [...autopilot.matchAll(/file_name:\s*"([^"]+)",[\s\S]{0,160}?size_bytes:\s*([\d_]+)/g)]
    .map((m) => ({ name: m[1], size: Number(m[2].replace(/_/g, '')) }))

  check('至少三档模型', () => assert.ok(models.length >= 3))
  check('id 唯一', () => assert.equal(new Set(models.map((m) => m.id)).size, models.length))
  check('知识库可解析（跨语言守卫的前提）', () => assert.ok(known.length >= 3, `只解析到 ${known.length} 条`))

  for (const m of models) {
    check(`${m.id} 的 sha256 是 64 位十六进制`, () => assert.match(m.sha256, /^[0-9a-f]{64}$/))
    check(`${m.id} 的落盘名是 .gguf 且不含路径`, () =>
      assert.ok(m.localName.endsWith('.gguf') && !m.localName.includes('/') && !m.localName.includes('\\')))
    check(`${m.id} 的源坐标格式合法`, () => assert.match(m.repo, /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/))
    // ★★★ 跨语言：落盘名必须能在知识库里查到，且体积一致 ★★★
    //   否则用户下到的模型会被当成「未实测模型」（准确率显示占位值 60）
    check(`${m.id} 的落盘名在知识库里且体积一致`, () => {
      const hit = known.find((k) => normalize(k.name) === normalize(m.localName))
      assert.ok(hit, `知识库里没有 ${m.localName}（归一化后）`)
      assert.equal(hit!.size, m.sizeBytes, `${m.localName} 体积与知识库不一致`)
    })
  }

  const rec = recommendedModel()
  check('推荐模型在目录里', () => assert.ok(models.some((m) => m.id === rec.id)))
  check('未知 id 返回 undefined（调用方必须拒绝）', () => assert.equal(modelById('不存在的模型'), undefined))
  check('下载页指向目录里的真实仓库', () =>
    assert.equal(downloadPageUrl(), `https://huggingface.co/${rec.repo}/tree/main`))
  check('下载页随模型变化', () =>
    assert.equal(downloadPageUrl(models[0]), `https://huggingface.co/${models[0].repo}/tree/main`))
}

console.log('\n=== 1b. ★ 镜像必须同时在目录与 Rust 白名单里 ===')
{
  const mirrors = downloadMirrors()
  const rust = readFileSync(resolve(ROOT, 'app/src-tauri/src/downloader.rs'), 'utf8')
  check('主源排第一', () => assert.equal(mirrors[0], 'https://huggingface.co'))
  check('含国内镜像', () => assert.ok(mirrors.includes('https://hf-mirror.com')))
  for (const base of mirrors) {
    const host = new URL(base).host
    check(`镜像 ${host} 在 Rust 白名单里`, () => assert.ok(rust.includes(`"${host}"`), `downloader.rs 的 ALLOWED_HOSTS 里没有 ${host}`))
  }
}

console.log('\n=== 2. ★ 跨语言字段形状一致 ===')
{
  // Rust 侧 DownloadProgress 用 serde(rename_all=camelCase)，
  // 这里断言 TS 镜像的字段名确实出现在 Rust 结构体里（防漂移）
  const rust = readFileSync(resolve(ROOT, 'app/src-tauri/src/downloader.rs'), 'utf8')
  const struct = rust.match(/pub struct DownloadProgress \{([^}]*)\}/)?.[1] ?? ''
  check('Rust 结构体存在', () => assert.ok(struct.length > 0))
  for (const field of ['phase', 'downloaded', 'total', 'message']) {
    check(`Rust 有字段 ${field}`, () => assert.ok(struct.includes(`pub ${field}:`)))
  }
  check('Rust 用 camelCase 序列化', () => {
    assert.ok(rust.includes('#[serde(rename_all = "camelCase")]'))
  })
}

console.log('\n=== 3. 进度数学 ===')
{
  check('正常 50%', () => assert.equal(downloadPercent(500, 1000), 50))
  check('分母 0 → 0（不 NaN）', () => assert.equal(downloadPercent(500, 0), 0))
  check('NaN → 0', () => assert.equal(downloadPercent(NaN, 1000), 0))
  check('越界封顶 100', () => assert.equal(downloadPercent(2000, 1000), 100))
  check('负数不下溢', () => assert.equal(downloadPercent(-100, 1000), 0))
  check('阶段文案-preparing', () => assert.ok(downloadProgressText(0, 0, 'preparing').includes('连接')))
  check('阶段文案-verifying', () => assert.ok(downloadProgressText(1, 1, 'verifying').includes('校验')))
  check('阶段文案-下载中带百分比', () => assert.ok(downloadProgressText(500, 1000, 'downloading').includes('50%')))
}

console.log('\n=== 4. 按钮与进度条 HTML ===')
{
  const m = recommendedModel()
  const html = renderDownloadButton()
  check('推荐档带 id 锚点', () => assert.ok(html.includes('id="btn-download-model"')))
  check('按钮带 class（事件委托按 class 绑定）', () => assert.ok(html.includes('class="btn-download-model primary"')))
  check('按钮带模型 id（交给 Rust 校验）', () => assert.ok(html.includes(`data-model-id="${m.id}"`)))
  check('写明下载源里的真实文件名', () => assert.ok(html.includes(m.file)))
  check('如实说明下载时联网', () => assert.ok(html.includes('下载时会联网')))
  check('说明之后可离线', () => assert.ok(html.includes('永久离线使用')))
  check('按钮文案可恢复（data-label）', () => assert.ok(html.includes('data-label=')))
  check('★ 进度容器不在按钮里（多档共用一个）', () => assert.ok(!html.includes('id="download-progress"')))

  const other = catalogModels().find((x) => x.id !== m.id)!
  const html2 = renderDownloadButton(other)
  check('指定模型时按钮带它的 id 与文件名', () =>
    assert.ok(html2.includes(`data-model-id="${other.id}"`) && html2.includes(other.file)))
  check('★ 非推荐档不带 id 锚点（避免重复 id）', () => assert.ok(!html2.includes('id="btn-download-model"')))
  check('非推荐档仍带 class 与 data-model-id', () =>
    assert.ok(html2.includes('btn-download-model') && html2.includes(`data-model-id="${other.id}"`)))

  const bar = renderDownloadProgress(500, 1000, 'downloading')
  check('进度条宽度正确', () => assert.ok(bar.includes('width:50%')))
  check('有可访问属性', () => assert.ok(bar.includes('aria-live="polite"')))
  check('失败阶段有标记', () => assert.ok(renderDownloadProgress(0, 0, 'failed').includes('dl-failed')))
}

console.log('\n=== 5. 隐私承诺翻转静态检查 ===')
{
  const main = readFileSync(resolve(ROOT, 'app/src/main.ts'), 'utf8')
  check('隐私边界开关已翻转为 true', () => assert.ok(main.includes('buildOfflineBoundary(true)')))
  check('不再有 false 的旧调用', () => assert.ok(!main.includes('buildOfflineBoundary(false)')))
  check('前端只传模型 id（不传 repo/file/URL）', () => {
    assert.ok(main.includes('modelId: btn.dataset.modelId'))
    assert.ok(!/invoke<ModelFile>\('download_model'[\s\S]{0,200}repo:/.test(main), 'download_model 不应接受前端传入的 repo')
  })
  check('下载按钮按 class 委托（多档模型）', () => {
    assert.ok(main.includes("closest<HTMLButtonElement>('.btn-download-model')"))
  })
  check('下载失败/成功后按钮文案可恢复', () => {
    assert.ok(main.includes('btn.dataset.label'))
  })
}

console.log(`\n${'='.repeat(50)}\n通过 ${pass} / 失败 ${fail}\n${'='.repeat(50)}`)
if (fail > 0) process.exit(1)
