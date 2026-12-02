/**
 * ★★★★★ 守卫：GitHub Actions workflow 的 YAML 合法性（第五十一轮新增）★★★★★
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【要守什么】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★ 实测踩到的真缺陷（**推上去才知道**）：
 *
 *   GitHub 显示：`This run likely failed because of a workflow file issue.`
 *   本地 `yaml.safe_load` 也报错：
 *     `expected <block end>, but found '-' (line 128)`
 *
 *   根因：我把 `targets` 的**列表**直接挂在 `with:` 下面，
 *   但 `dtolnay/rust-toolchain` 的 `targets` 是 `with:` 下的**一个键**，
 *   它的值才是列表 → YAML 结构错误。
 *
 * ★★★ 为什么值得单独守：
 *   ① 这类错误**只在 GitHub 上暴露**（0 秒就挂，但错误信息完全不提 YAML）
 *   ② 本地 `yaml.safe_load` 能抓到，但**没有任何机制保证有人在推之前跑它**
 *   ③ 两个 workflow 都要验，且**必须验解析后的结构**（不只是「能解析」）
 *
 * ★★ 与项目既有纪律同源：「**过期文档比没有文档更危险**」
 *   → 这里的版本是：「**坏的 workflow 比没有 workflow 更危险**」
 *   → 因为它会让**整个发布链路**静默失效。
 */

import { execFileSync } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createAsserter } from './test_assert.ts'

const ROOT = resolve(import.meta.dirname, '..')
const WF_DIR = join(ROOT, '.github', 'workflows')

const asserter = createAsserter()
const check = asserter.check

/** ★ 用 Python 的 yaml 解析（Node 侧没有内置 YAML 解析器） */
function parseYaml(file: string): { ok: boolean; error?: string; doc?: Record<string, unknown> } {
  try {
    const out = execFileSync(
      'python3',
      [
        '-c',
        `import yaml,json,sys
d=yaml.safe_load(open(sys.argv[1]))
print(json.dumps(d, ensure_ascii=False))`,
        file,
      ],
      { encoding: 'utf8', timeout: 30000 },
    )
    return { ok: true, doc: JSON.parse(out) as Record<string, unknown> }
  } catch (e) {
    const err = e as { stderr?: string }
    return { ok: false, error: (err.stderr ?? String(e)).slice(0, 400) }
  }
}

console.log('\n§1 所有 workflow 都能被 YAML 解析')

const files = readdirSync(WF_DIR).filter((f) => f.endsWith('.yml') || f.endsWith('.yaml'))
check('找到了 workflow 文件', files.length > 0)

const parsed = new Map<string, Record<string, unknown>>()

for (const f of files) {
  const full = join(WF_DIR, f)
  const r = parseYaml(full)
  check(`★ ${f} YAML 合法`, r.ok, r.error)
  if (r.ok && r.doc) parsed.set(f, r.doc)
}

console.log('\n§2 关键结构正确')

for (const [f, doc] of parsed) {
  // ── on 段 ──
  const on = doc['on'] ?? doc[true]
  check(`★ ${f} 有 on 段（触发条件）`, on !== undefined)

  // ★★★ 注意：YAML 1.1 会把 `on` 解析成布尔 true ★★★
  //   → 所以要同时检查 doc['on'] 和 doc[true]
  const triggers = on as Record<string, unknown> | undefined
  if (triggers) {
    check(
      `★ ${f} 有 workflow_dispatch 触发（可手动重跑）`,
      'workflow_dispatch' in triggers,
      `现有触发：${Object.keys(triggers).join(', ')}`,
    )
  }

  // ── jobs ──
  const jobs = doc['jobs'] as Record<string, { steps?: unknown[] }> | undefined
  check(`★ ${f} 有 jobs 段`, jobs !== undefined && Object.keys(jobs).length > 0)

  if (!jobs) continue

  for (const [jobName, job] of Object.entries(jobs)) {
    const steps = job.steps
    check(`★ ${f} 的 job「${jobName}」有 steps`, Array.isArray(steps) && steps.length > 0)
    if (!Array.isArray(steps)) continue

    for (const step of steps) {
      const s = step as { uses?: string; with?: Record<string, unknown> }
      // ★★★ 关键断言：`dtolnay/rust-toolchain` 的 with 里，
      //   targets 必须是**逗号分隔的字符串**（action.yml 明确写
      //   「Comma-separated list of target triples」）
      //   → 写成 YAML 列表时 GitHub 报「A sequence was not expected」
      //   → 而本地 yaml.safe_load **能解析** → 本地绿 ≠ GitHub 接受
      if (s.uses === 'dtolnay/rust-toolchain@stable') {
        const w = s.with ?? {}
        check(
          `★ ${f}/${jobName}：rust-toolchain 的 with 有 toolchain 键`,
          typeof w['toolchain'] === 'string',
          `实际 ${JSON.stringify(Object.keys(w))}`,
        )
        if ('targets' in w) {
          check(
            `★ ${f}/${jobName}：targets 是逗号分隔的字符串（不是 YAML 列表）`,
            typeof w['targets'] === 'string' && w['targets'].includes(','),
            `实际类型 ${Array.isArray(w['targets']) ? 'list' : typeof w['targets']}`,
          )
          check(
            `★ ${f}/${jobName}：targets 里有 x86_64-apple-darwin（交叉编译需要）`,
            String(w['targets']).includes('x86_64-apple-darwin'),
            `实际 ${String(w['targets'])}`,
          )
        }
      }
    }
  }
}

console.log(`\n${asserter.summary()}`)
if (asserter.counts.failed > 0) process.exit(1)
