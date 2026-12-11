/**
 * ★★★★★ 守卫：场景包索引（registry）（2026-12-09 第三刀）★★★★★
 *
 * 【要守什么】
 *   1. ★ 坏条目只丢自己，不拖垮整个索引；坏掉的原因要带回去（不静默丢）
 *   2. ★ 解析失败不抛（界面据此提示，而不是白屏）
 *   3. 没有 sha256 / 非 https 的条目必须被拒（Rust 侧也会拒，但界面不该列出来）
 *   4. ★ 安装顺序：下载到暂存 → 闸门 → 通过才提交；不通过必须丢弃暂存
 *   5. ★ 隐私边界表必须如实标注「第三方功能」需要联网
 */
import { readFileSync, existsSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join, resolve } from 'node:path'
import { createAsserter } from './test_assert.ts'
import { parseRegistryIndex, REGISTRY_INDEX_URL } from '../app/src/orchestrator/registry.ts'
import { buildOfflineBoundary } from '../app/src/orchestrator/offline.ts'

const ROOT = resolve(import.meta.dirname, '..')
const asserter = createAsserter()
const check = asserter.check

const good = {
  id: 'my-pack',
  name: '我的功能',
  description: '一句话',
  version: '1.0.0',
  url: 'https://raw.githubusercontent.com/a/b/main/my-pack.json',
  sha256: 'a'.repeat(64),
}
const idx = (packages: unknown[]) => JSON.stringify({ version: 1, packages })

console.log('\n§1 解析')
{
  const r = parseRegistryIndex(idx([good]))
  check('合法条目被解析出来', r.entries.length === 1 && r.entries[0].id === 'my-pack')
  check('没有拒绝', r.rejected.length === 0)
  check('缺 description/version 有兜底',
    parseRegistryIndex(idx([{ ...good, description: undefined, version: undefined }])).entries[0].version === '0.0.0')
  check('★ sha256 大小写都收（Rust 侧会转小写）',
    parseRegistryIndex(idx([{ ...good, sha256: 'A'.repeat(64) }])).entries.length === 1)
}

console.log('\n§2 ★ 坏条目只丢自己')
{
  const r = parseRegistryIndex(idx([
    good,
    { ...good, id: 'Bad Id' },
    { ...good, id: 'no-https', url: 'http://github.com/x.json' },
    { ...good, id: 'no-sha', sha256: 'zz' },
    { ...good, id: 'my-pack' },
    { ...good, id: 'no-name', name: '  ' },
  ]))
  check('★ 合法的那条还在（没被坏条目拖垮）', r.entries.length === 1 && r.entries[0].id === 'my-pack')
  check('★ 坏条目全部被拒且带原因', r.rejected.length === 5, `实际 ${r.rejected.length}`)
  check('id 不合法有原因', r.rejected.some((x) => x.id === 'Bad Id' && x.reason.includes('id')))
  check('非 https 有原因', r.rejected.some((x) => x.id === 'no-https' && x.reason.includes('https')))
  check('缺 sha256 有原因', r.rejected.some((x) => x.id === 'no-sha' && x.reason.includes('sha256')))
  check('重复 id 有原因', r.rejected.some((x) => x.reason.includes('重复')))
}

console.log('\n§3 ★ 解析失败不抛')
{
  const a = parseRegistryIndex('not json')
  check('非法 JSON → 空列表 + 一条「整个索引」的拒绝', a.entries.length === 0 && a.rejected[0].id === '(整个索引)')
  const b = parseRegistryIndex('[1,2,3]')
  check('顶层不是对象 → 同上', b.entries.length === 0 && b.rejected.length === 1)
  const c = parseRegistryIndex('{"version":1}')
  check('缺 packages → 同上', c.entries.length === 0 && c.rejected[0].reason.includes('packages'))
  const d = parseRegistryIndex(idx([]))
  check('空 packages → 空列表且无拒绝', d.entries.length === 0 && d.rejected.length === 0)
  check('条目不是对象 → 拒绝', parseRegistryIndex(idx([42])).rejected.length === 1)
}

console.log('\n§4 仓库里的索引文件')
{
  const p = join(ROOT, 'registry/index.json')
  check('registry/index.json 存在', existsSync(p))
  if (existsSync(p)) {
    const raw = readFileSync(p, 'utf8')
    const doc = JSON.parse(raw) as { version?: number; packages?: unknown[] }
    check('索引带 version', doc.version === 1)
    check('索引的 packages 是数组', Array.isArray(doc.packages))
    const parsed = parseRegistryIndex(raw)
    check('★ 仓库索引能被我方解析器解析', parsed.rejected.length === 0)
  }
  const readme = join(ROOT, 'registry/README.md')
  check('registry/README.md 存在', existsSync(readme))
  if (existsSync(readme)) {
    const s = readFileSync(readme, 'utf8')
    check('README 说清了要 sha256', s.includes('sha256'))
    check('README 说清了不能带代码', s.includes('check') && s.includes('tools'))
  }
  check('索引地址是 https', REGISTRY_INDEX_URL.startsWith('https://'))

  // ★★★ 2026-12-11：必须**已被 git 跟踪**（防「本地有、仓库里没有」）★★★
  //   真实教训：.gitignore 里「根目录 8 字符小写目录」规则正好匹配 registry，
  //   索引目录被静默吞掉 → 本地全绿、CI 的 README 链接守卫红。
  for (const f of ['registry/index.json', 'registry/README.md']) {
    let tracked = false
    try {
      execFileSync('git', ['ls-files', '--error-unmatch', f], { cwd: ROOT, stdio: 'ignore' })
      tracked = true
    } catch {
      tracked = false
    }
    check(`★ ${f} 已被 git 跟踪`, tracked, '未跟踪 → CI 里不存在，链接与守卫都会红')
  }
}

console.log('\n§5 ★ 安装顺序与接线')
{
  const main = readFileSync(join(ROOT, 'app/src/main.ts'), 'utf8')
  const mainRs = readFileSync(join(ROOT, 'app/src-tauri/src/main.rs'), 'utf8')
  const fn = main.slice(
    main.indexOf('async function installFromRegistry'),
    main.indexOf('/** ★ 已安装的包（id → 显示名）'),
  )
  check('main.ts 引入索引解析', main.includes('parseRegistryIndex') && main.includes('REGISTRY_INDEX_URL'))
  check('★ 先下载到暂存区', fn.indexOf("'download_scenario_package'") > 0)
  check('★ 闸门在提交之前',
    fn.indexOf('verifyPackage(staged)') > 0 && fn.indexOf('verifyPackage(staged)') < fn.indexOf("'commit_staged_package'"))
  check('★ 闸门不通过必须丢弃暂存',
    fn.includes("'discard_staged_package'") && fn.indexOf("'discard_staged_package'") < fn.indexOf("'commit_staged_package'"))
  check('★ 已装过同名也要丢弃暂存（不留垃圾）', fn.split("'discard_staged_package'").length >= 3)
  check('Rust 四个命令都已注册',
    mainRs.includes('fetch_package_registry') && mainRs.includes('download_scenario_package') &&
    mainRs.includes('commit_staged_package') && mainRs.includes('discard_staged_package'))
  const html = readFileSync(join(ROOT, 'app/src/index.html'), 'utf8')
  check('页面有浏览入口与列表容器', html.includes('id="btn-browse-registry"') && html.includes('id="registry-list"'))
  check('预览页如实说明（不联网、不假装）',
    readFileSync(join(ROOT, 'app/src/dev/mock-preview.ts'), 'utf8').includes("getElementById('btn-browse-registry')"))
}

console.log('\n§6 ★ 隐私边界必须如实')
{
  const rows = buildOfflineBoundary(true)
  const pkg = rows.find((r) => r.item.includes('第三方功能'))
  check('边界表里有「第三方功能」这一行', Boolean(pkg))
  check('★ 它必须标为需要联网（不能是 never）', pkg?.network === 'yes', JSON.stringify(pkg))
  check('说明里讲清了「只有你点的时候才联网」', (pkg?.detail ?? '').includes('才会联网'))
}

console.log(`\n${'─'.repeat(60)}`)
console.log(asserter.summary())
console.log('─'.repeat(60))
if (asserter.counts.failed > 0) process.exit(1)
