/**
 * model-guide.ts 测试 —— 没模型时的下载引导（第三十五轮；2026-12-09 改为真实仓库）。
 *
 * 【验什么】
 *   1. 引导回答三个问题：去哪下（链接）、下哪个（推荐文件名+体积）、放哪（当前目录）
 *   2. 路径 XSS 转义（modelDir 来自用户选择）
 *   3. 形状不对不抛错
 *   4. ★ 链接指向目录里的**真实**仓库（曾经指向不存在的 Qwen/Qwen3.5-2B-GGUF）
 */
import assert from 'node:assert/strict'
import {
  renderModelEmptyHint,
  modelDownloadUrl,
  RECOMMENDED_MODEL,
} from '../app/src/orchestrator/model-guide.ts'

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

console.log('\n=== 1. 引导 answering 三 questions ===')
{
  const html = renderModelEmptyHint('/Users/me/models')
  check('说明去哪下（下载页链接）', () => assert.ok(html.includes('huggingface.co')))
  check('说明下哪个（下载源里的真实文件名）', () => assert.ok(html.includes(RECOMMENDED_MODEL.file)))
  check('说明体积', () => assert.ok(html.includes('1.28 GB')))
  check('说明放进哪个文件夹（当前目录）', () => assert.ok(html.includes('/Users/me/models')))
  check('有重新扫描提示', () => assert.ok(html.includes('重新扫描')))
  check('有可复制的网址兜底', () => assert.ok(html.includes('手动复制这个网址')))
}

console.log('\n=== 2. XSS 转义（路径来自用户选择）===')
{
  const html = renderModelEmptyHint('/tmp/<img src=x onerror=alert(1)>')
  check('<img 被转义', () => assert.ok(!html.includes('<img')))
  check('转义后路径仍可见', () => assert.ok(html.includes('&lt;img')))
}

console.log('\n=== 3. ★ 形状不对不抛错 ===')
{
  check('undefined → 不抛', () => {
    const html = renderModelEmptyHint(undefined)
    assert.ok(html.includes('先选一个放模型的文件夹'))
  })
  check('空串 → 不抛', () => {
    const html = renderModelEmptyHint('')
    assert.ok(html.includes('先选一个放模型的文件夹'))
  })
  check('非字符串 → 降级', () => {
    const html = renderModelEmptyHint(123 as unknown as string)
    assert.ok(html.includes('先选一个放模型的文件夹'))
  })
}

console.log('\n=== 4. ★ 链接指向真实仓库（不是编造的地址）===')
{
  check('URL 由目录里的 repo 拼出', () => {
    assert.equal(modelDownloadUrl(), `https://huggingface.co/${RECOMMENDED_MODEL.repo}/tree/main`)
  })
  check('repo 不是那个不存在的 Qwen/Qwen3.5-2B-GGUF', () => {
    assert.notEqual(RECOMMENDED_MODEL.repo, 'Qwen/Qwen3.5-2B-GGUF')
  })
  check('repo 形态合法', () => assert.match(RECOMMENDED_MODEL.repo, /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/))
  check('落盘名与下载源文件名都给出', () => {
    assert.ok(RECOMMENDED_MODEL.localName.endsWith('.gguf'))
    assert.ok(RECOMMENDED_MODEL.file.endsWith('.gguf'))
  })
}

console.log(`\n${'='.repeat(50)}\n通过 ${pass} / 失败 ${fail}\n${'='.repeat(50)}`)
if (fail > 0) process.exit(1)
