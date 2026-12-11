/**
 * ★★★★★ 守卫：隐私卡片国际化 + 按钮式披露（2026-12-11）★★★★★
 *
 * 【要守什么】
 *   1. ★ 边界表每一行都有 i18n 键，且**中文必须与原文逐字一致**（否则中文界面会变）
 *   2. 联网标签三档都有键；承诺文案与 buildPrivacyPromise() 一致
 *   3. ★ 页面不许再用 `<details>`（真机实测辅助技术展不开）→ 按钮 + aria-expanded + hidden
 *   4. 切语言时隐私卡片要重绘
 */
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createAsserter } from './test_assert.ts'
import { buildOfflineBoundary, buildPrivacyPromise } from '../app/src/orchestrator/offline.ts'
import { t, setLocale, hasKey } from '../app/src/ui/i18n.ts'

const ROOT = resolve(import.meta.dirname, '..')
const asserter = createAsserter()
const check = asserter.check

/**
 * ★ 判据必须**剥掉注释**再匹配（本仓库踩过四次「注释干扰判据」）：
 *   页面里解释「为什么不用 <details>」的注释本身就会命中 `<details`。
 */
const stripHtmlComments = (s: string): string =>
  s.replace(/<!--[\s\S]*?-->/g, '').replace(/\/\*[\s\S]*?\*\//g, '')

console.log('\n§1 边界表：每行都有键，中文逐字一致')
{
  setLocale('zh')
  for (const hasDownload of [true, false]) {
    const rows = buildOfflineBoundary(hasDownload)
    check(`hasModelDownload=${hasDownload} 时行数不变`, rows.length === 6)
    for (const r of rows) {
      check(`★ ${r.itemKey} 在字典里`, hasKey(r.itemKey))
      check(`★ ${r.detailKey} 在字典里`, hasKey(r.detailKey))
      check(`★ 中文与原文逐字一致（item）：${r.item}`, t(r.itemKey) === r.item, t(r.itemKey))
      check(`★ 中文与原文逐字一致（detail）`, t(r.detailKey) === r.detail, t(r.detailKey))
    }
  }
  check('承诺文案与 buildPrivacyPromise() 一致', t('privacy.promise') === buildPrivacyPromise())
  check('三档联网标签都有键',
    hasKey('privacy.net.never') && hasKey('privacy.net.local-only') && hasKey('privacy.net.yes'))
}

console.log('\n§2 英文确实不同（不是把中文复制一遍）')
{
  setLocale('en')
  const row = buildOfflineBoundary(true)[0]
  check('英文 item 与中文不同', t(row.itemKey) !== row.item)
  check('英文 detail 与中文不同', t(row.detailKey) !== row.detail)
  check('英文承诺与中文不同', t('privacy.promise') !== buildPrivacyPromise())
  setLocale('zh')
}

console.log('\n§3 ★ 按钮式披露（不再用 <details>）')
{
  for (const f of ['app/src/index.html', 'app/src/preview.html']) {
    const html = stripHtmlComments(readFileSync(join(ROOT, f), 'utf8'))
    check(`${f} ★ 没有 <details>`, !/<details/.test(html))
    check(`${f} 隐私标题可 i18n`, html.includes('id="privacy-title"'))
    check(`${f} 披露按钮带 aria-expanded 与 aria-controls`,
      /id="privacy-toggle"[\s\S]{0,200}aria-expanded="false"[\s\S]{0,120}aria-controls="privacy-boundary"/.test(html))
    check(`${f} 边界区默认隐藏`, html.includes('id="privacy-boundary" hidden'))
  }
  const main = readFileSync(join(ROOT, 'app/src/main.ts'), 'utf8')
  check('★ 渲染走 t()', main.includes('esc(t(r.itemKey))') && main.includes('esc(t(r.detailKey))'))
  check('★ 联网标签走 t()', main.includes('privacy.net.'))
  check('★ 两个披露开关都绑了事件',
    main.includes("'#privacy-toggle'") && main.includes("'#picker-summary'"))
  check('★ 切语言时重绘隐私卡片', main.includes('renderPrivacyBoundary()'))
}

console.log(`\n${'─'.repeat(60)}`)
console.log(asserter.summary())
console.log('─'.repeat(60))
if (asserter.counts.failed > 0) process.exit(1)
