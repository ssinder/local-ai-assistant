/**
 * ★★★★★ 守卫：环境诊断脚本的隐私与可用性（第五十一轮新增）★★★★★
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【要守什么】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★ `scripts/diagnose.py` 的输出是**要贴进公开 issue** 的 →
 *   它是本项目**唯一**主动收集用户环境信息的工具 →
 *   → 一旦它泄露隐私，本项目的「数据不出本机」承诺就有了裂缝。
 *
 * ★★★ 三条必须守住的不变量：
 *   ① **不出现文件路径**（模型文件名、用户目录名）
 *   ② **不出现文档内容**（任何用户数据）
 *   ③ **能真的跑通**（产出可粘贴的 Markdown）
 *
 * ★★★ 第 ① 条是最容易被违反的 —— 第一版就报了模型**文件名**
 *   （可能含「张三-简历.gguf」这类身份信息）。
 *   → 本守卫把那条修法**钉死**，防止以后有人「顺手加个文件名」又漏回去。
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【判定方式】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★ 不靠「读源码看有没有」→ 那是**假守卫**（源码里写对了，运行时行为可能不同）。
 * → 本守卫**真的执行**脚本，**真的检查它的输出**。
 *
 * ★★ 反向验证：故意把脚本改回「报文件名」→ 本守卫必红。
 *   （已在开发时手工验证过：改前绿、改后红）
 */

import { execFileSync } from 'node:child_process'
import { join, resolve } from 'node:path'
import { createAsserter } from './test_assert.ts'

const ROOT = resolve(import.meta.dirname, '..')
const SCRIPT = join(ROOT, 'scripts', 'diagnose.py')

const asserter = createAsserter()
const check = asserter.check

/** ★ 跑诊断脚本的 markdown 模式 */
function runDiagnose(): { out: string; code: number } {
  try {
    const out = execFileSync('python3', [SCRIPT, '--markdown'], {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 120000,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    return { out, code: 0 }
  } catch (e) {
    const err = e as { stdout?: string; stderr?: string; status?: number }
    return {
      out: `${err.stdout ?? ''}${err.stderr ?? ''}`,
      code: err.status ?? 1,
    }
  }
}

function main(): void {
  const { out, code } = runDiagnose()

  check('诊断脚本能跑通（退出码 0）', code === 0, `退出码 ${code}，输出：${out.slice(0, 300)}`)

  check('产出是 Markdown 表格', out.includes('| 项 | 值 |'))

  check('包含关键字段：系统', out.includes('| 系统 |'))
  check('包含关键字段：总内存', out.includes('| 总内存 |'))
  check('包含关键字段：实际后端', out.includes('| 实际后端 |'))
  check('包含关键字段：结论', out.includes('| **结论** |'))

  // ── ① 隐私：不得出现任何绝对路径 ──
  //   ★ 用户家目录（/Users/xxx、C:\Users\xxx）是**身份信息**。
  //   ★ 一旦贴进公开 issue，就等于在公开 issue 里暴露了用户的用户名。
  const homePatterns = [
    /\/Users\/[^\s|]+/g,
    /[A-Za-z]:\\Users\\[^\s|]+/g,
    /\/home\/[^\s|]+/g,
  ]
  for (const re of homePatterns) {
    const hits = out.match(re)
    check(
      `输出里没有用户家目录路径（${re.source}）`,
      !hits,
      hits ? `发现：${hits.slice(0, 3).join(', ')}` : '',
    )
  }

  // ── ② 隐私：不得出现模型文件名 ──
  //   ★ 第一版会输出 `qwen3.5-2b-q4km.gguf` 这类文件名。
  //   ★ 文件名可能含用户信息（有人会把自己的名字写进模型文件名）。
  //   → 本守卫按**扩展名 + 命名规律**判定，而不是硬编码某个具体文件名
  //     （硬编码会在换了文件名后失效）。
  const ggufNames = out.match(/[\w一-龥.\-]+\.gguf/gi)
  check(
    '输出里没有模型文件名（只应报档位与体积）',
    !ggufNames,
    ggufNames ? `发现：${ggufNames.slice(0, 3).join(', ')}` : '',
  )

  // ── ③ 隐私：不得出现项目仓库的绝对路径 ──
  const repoPath = out.includes(ROOT)
  check('输出里没有项目仓库的绝对路径', !repoPath, `包含 ${ROOT}`)

  // ── ④ 可用性：诊断结论必须给出「能不能跑」的判断 ──
  check('给出了明确的结论（能跑 / 有问题）', /✅ 可以跑|⚠️ 有问题/.test(out))

  // ── ⑤ 可用性：必须包含复现命令（否则别人没法自己跑） ──
  check('包含复现命令', out.includes('diagnose.py --markdown'))

  console.log(`\n${asserter.summary()}`)
  if (asserter.counts.failed > 0) process.exit(1)
}

main()
