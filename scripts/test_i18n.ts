/**
 * ★★★★★ 守卫：i18n（2026-12-09）★★★★★
 *
 * 【要守什么】
 *   1. ★ 两种语言的 key 集合必须一致 —— 英文缺 key = 英文界面漏字
 *   2. ★ 英文文案里不能混进中文（除「中文」这个语言名本身）
 *   3. 占位符必须两语言一致（否则英文会显示 `{n}` 这种鬼东西）
 *   4. t() 的回落与插值行为（未知 key / 缺参数）
 *   5. ★ 迁移过的模块必须真的走 t()（不是建了没人用）
 *   6. ★ 切语言必须真的改变输出（判据不能恒成立）
 *   7. 覆盖度（信息性，不阻断）：静态中文还剩多少
 */
import { readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createAsserter } from './test_assert.ts'
import {
  t, setLocale, getLocale, keys, hasKey, detectLocale, availableLocales, DEFAULT_LOCALE,
} from '../app/src/ui/i18n.ts'

const ROOT = resolve(import.meta.dirname, '..')
const asserter = createAsserter()
const check = asserter.check

const CJK = /[\u4e00-\u9fff]/
const placeholders = (s: string) => (s.match(/\{(\w+)\}/g) ?? []).sort().join(',')

console.log('\n§1 结构')
check('默认语言是中文', DEFAULT_LOCALE === 'zh')
check('支持中英两种', availableLocales().length === 2 && availableLocales().includes('zh') && availableLocales().includes('en'))
check('key 数量合理（不是空壳）', keys().length >= 40, `只有 ${keys().length} 个 key`)

console.log('\n§2 ★ 两种语言的 key 必须齐全')
{
  const zhKeys = keys()
  setLocale('en')
  const missing = zhKeys.filter((k) => t(k) === k)
  check('★ 英文没有缺 key', missing.length === 0, `英文缺：${missing.join(', ')}`)
  check('★ 英文文案里不混中文（除语言名本身）', (() => {
    const bad = zhKeys.filter((k) => k !== 'lang.zh' && CJK.test(t(k)))
    return bad.length === 0
  })(), '英文里出现了中文')
  setLocale('zh')
  const same = zhKeys.filter((k) => t(k) === k)
  check('中文没有缺 key', same.length === 0, `中文缺：${same.join(', ')}`)
}

console.log('\n§3 占位符两语言一致')
{
  setLocale('en')
  const en = new Map(keys().map((k) => [k, t(k)]))
  setLocale('zh')
  const bad = keys().filter((k) => placeholders(t(k)) !== placeholders(en.get(k) ?? ''))
  check('★ 占位符集合一致', bad.length === 0, `不一致：${bad.join(', ')}`)
}

console.log('\n§4 t() 行为')
{
  setLocale('zh')
  check('未知 key 返回 key 本身（不显示 undefined）', t('不存在的key') === '不存在的key')
  check('hasKey 正确', hasKey('wiz.progress') && !hasKey('nope'))
  check('插值生效', t('wiz.progress', { n: 2 }) === '第 2 步 / 共 3 步')
  check('★ 缺参数时占位符原样保留（不静默吞掉）', t('wiz.progress') === '第 {n} 步 / 共 3 步')
  check('detectLocale 认英文', detectLocale('en-US') === 'en' && detectLocale('en') === 'en')
  check('detectLocale 其余回落中文', detectLocale('zh-CN') === 'zh' && detectLocale('ja') === 'zh' && detectLocale(null) === 'zh')
  check('setLocale / getLocale 往返', (() => {
    setLocale('en')
    const ok = getLocale() === 'en'
    setLocale('zh')
    return ok && getLocale() === 'zh'
  })())
}

console.log('\n§5 ★ 切语言必须真的改变输出（判据不恒成立）')
{
  setLocale('zh')
  const zh = t('wiz.step1.title')
  setLocale('en')
  const en = t('wiz.step1.title')
  setLocale('zh')
  check('同一条文案两种语言不同', zh !== en, `zh=${zh} en=${en}`)
  check('英文确实是不含中文的', !CJK.test(en))
}

console.log('\n§6 ★ 迁移过的模块必须真的走 t()')
{
  const migrated = [
    'app/src/ui/wizard.ts',
    'app/src/ui/drop-entry.ts',
    'app/src/ui/intent-entry.ts',
    'app/src/orchestrator/model-guide.ts',
    'app/src/orchestrator/model-download.ts',
  ]
  for (const f of migrated) {
    const src = readFileSync(join(ROOT, f), 'utf8')
    check(`${f} 引入了 t()`, /from '.*i18n\.ts'/.test(src) && /\bt\(/.test(src))
  }
  const main = readFileSync(join(ROOT, 'app/src/main.ts'), 'utf8')
  check('main.ts 启动时初始化语言', main.includes('initLocale()'))
  check('main.ts 有语言开关渲染与切换', main.includes('renderLangSwitch()') && main.includes('setLocale('))
  check('★ 切换语言不 reload（会丢状态）', !/location\.reload\(\)/.test(main))
  const html = readFileSync(join(ROOT, 'app/src/index.html'), 'utf8')
  check('页面有语言开关容器', html.includes('id="lang-switch"'))

  // ★ 源码里所有 t('...') 字面量必须在字典里
  const used = new Set<string>()
  const scan = (dir: string) => {
    for (const name of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, name.name)
      if (name.isDirectory()) {
        if (name.name === 'node_modules') continue
        scan(p)
      } else if (name.name.endsWith('.ts')) {
        const src = readFileSync(p, 'utf8')
        for (const m of src.matchAll(/\bt\('([a-zA-Z0-9_.]+)'/g)) used.add(m[1])
      }
    }
  }
  scan(join(ROOT, 'app/src'))
  const unknown = [...used].filter((k) => !hasKey(k))
  check('★ 源码里用到的 key 都在字典里', unknown.length === 0, `字典缺：${unknown.join(', ')}`)
}

console.log('\n§7 覆盖度（信息性，不阻断）')
{
  const count = (f: string) => (readFileSync(join(ROOT, f), 'utf8').match(/[\u4e00-\u9fff]/g) ?? []).length
  const html = count('app/src/index.html')
  const main = count('app/src/main.ts')
  console.log(`  · 静态中文剩余：index.html ${html} 字 / main.ts ${main} 字（英文界面这部分仍是中文）`)
  check('覆盖度统计可运行', html >= 0 && main >= 0)
}

console.log(`\n${'─'.repeat(60)}`)
console.log(asserter.summary())
console.log('─'.repeat(60))
if (asserter.counts.failed > 0) process.exit(1)
