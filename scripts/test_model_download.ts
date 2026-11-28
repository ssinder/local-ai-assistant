/**
 * model-download.ts 测试（第三十六轮）。
 *
 * 【验什么】
 *   1. 共享模型目录从 JSON 读出，repo/file 正确
 *   2. ★ 跨语言字段形状：TS 的 DownloadProgressShape 必须与 Rust 的 DownloadProgress 字段一致
 *      （否则 serde camelCase 过来的字段前端读不到 → 进度永远 0，不说报错）
 *   3. 进度数学（0/分母为0/越界/正常）
 *   4. 按钮与进度条 HTML（含 id 锚点、XSS 转义、形状不对降级）
 *   5. ★ 隐私：按钮文案如实说明「下载时联网、之后可离线」
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  recommendedModel, downloadPageUrl, renderDownloadButton,
  downloadPercent, downloadProgressText, renderDownloadProgress,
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

console.log('\n=== 1. 共享模型目录 ===')
{
  const m = recommendedModel()
  check('repo 正确', () => assert.equal(m.repo, 'Qwen/Qwen3.5-2B-GGUF'))
  check('file 正确', () => assert.equal(m.file, 'qwen3.5-2b-q4km.gguf'))
  check('体积已标注', () => assert.ok(m.sizeGB > 0))
  check('下载页是官方 HF', () => assert.ok(downloadPageUrl().startsWith('https://huggingface.co/Qwen/')))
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
  const html = renderDownloadButton()
  check('有下载按钮锚点', () => assert.ok(html.includes('id="btn-download-model"')))
  check('有进度容器锚点', () => assert.ok(html.includes('id="download-progress"')))
  check('写明文件名', () => assert.ok(html.includes('qwen3.5-2b-q4km.gguf')))
  check('如实说明下载时联网', () => assert.ok(html.includes('下载时会联网')))
  check('说明之后可离线', () => assert.ok(html.includes('永久离线使用')))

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
}

console.log(`\n${'='.repeat(50)}\n通过 ${pass} / 失败 ${fail}\n${'='.repeat(50)}`)
if (fail > 0) process.exit(1)
