/**
 * ★★★★★ 守卫：GitHub Actions workflow 的 YAML 合法性（第五十一轮新增）★★★★★
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【要守什么】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★ 实测踩到的真缺陷（**推上去才知道**）：
 *
 *   GitHub 显示：This run likely failed because of a workflow file issue.
 *   本地 yaml.safe_load 也报错：
 *     expected <block end>, but found '-' (line 128)
 *
 *   根因：我把 targets 的**列表**直接挂在 with: 下面，
 *   但 dtolnay/rust-toolchain 的 targets 是 with: 下的**一个键**，
 *   它的值才是列表 → YAML 结构错误。
 *
 * ★★★ 为什么值得单独守：
 *   ① 这类错误**只在 GitHub 上暴露**（0 秒就挂，但错误信息完全不提 YAML）
 *   ② 本地 yaml.safe_load 能抓到，但**没有任何机制保证有人在推之前跑它**
 *   ③ 两个 workflow 都要验，且**必须验解析后的结构**（不只是「能解析」）
 *
 * ★★ 与项目既有纪律同源：「**过期文档比没有文档更危险**」
 *   → 这里的版本是：「**坏的 workflow 比没有 workflow 更危险**」
 *   → 因为它会让**整个发布链路**静默失效。
 */

import { execFileSync } from 'node:child_process'
import { readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createAsserter } from './test_assert.ts'
// ★★★ 用 Node 的 yaml 包解析，**不依赖 Python** ★★★
//
// ★★★★ 实测踩到（CI 的 macOS runner 上失败）：
//   `ModuleNotFoundError: No module named 'yaml'`
//   → macOS runner 的 Python **没装 PyYAML**（ubuntu 有）
//   → 同一份代码在两个 runner 上行为不同 → 又一个「环境差异」盲区。
//
// ★★ 改用 Node 的解法（更好）：
//   · `yaml` 是 app/package.json 的**正式依赖**（^2.9.1）
//   · 守卫跑在 app/ 下 → 直接 import，**零外部依赖**
//   → 不再受「某个 runner 缺某个 Python 模块」影响
import { parse as parseYamlText } from '../app/node_modules/yaml/dist/index.js'

const ROOT = resolve(import.meta.dirname, '..')
const WF_DIR = join(ROOT, '.github', 'workflows')

const asserter = createAsserter()
const check = asserter.check

/**
 * ★★★ 剥掉 YAML 注释行 ★★★
 *
 * ★★★ 为什么必须有这个函数（实测踩到三次）★★★：
 *
 *   本文件里有多处判据是「读 workflow 文件的某个片段，然后正则匹配」。
 *   → 而 YAML 里有**大量注释**，注释里常出现与配置**相同的字面量**
 *   → 正则会先匹配到注释里的那个 → **守卫误报自己**
 *
 *   实测三次：
 *     ① 注释里写「不给 contents: write」→ 被判为「越权给了 contents: write」
 *     ② 注释里写「`set -euo pipefail` 下 find 无匹配返回非 0」→ 被判为「启用了 set -e」
 *     ③ 注释里写「`No files were found with the provided path: mcp-out/.`」
 *        → 被判为「上传路径是 mcp-out/」
 *
 *   ★★ 而这类误报比「漏报」更危险：
 *     → 守卫误报 → 开发者以为有 bug → 去「修」一个不存在的问题
 *     → 或者更糟：为了让守卫变绿，把真正的问题改掉
 *
 * ★ 所以：**所有读 YAML 片段做判据的地方，都必须先剥注释**。
 */
function stripYamlComments(src: string): string {
  return src
    .split('\n')
    .filter((l) => !l.trim().startsWith('#'))
    .join('\n')
}

/** ★ 用 Python 的 yaml 解析（Node 侧没有内置 YAML 解析器） */
function parseYaml(file: string): { ok: boolean; error?: string; doc?: Record<string, unknown> } {
  try {
    // ★ 用 Node 的 yaml 包 —— 零外部依赖（见文件头的说明）
    const text = readFileSync(file, 'utf8')
    const doc = parseYamlText(text) as Record<string, unknown>
    return { ok: true, doc }
  } catch (e) {
    return { ok: false, error: (e as Error).message.slice(0, 400) }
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

  // ★★★ 注意：YAML 1.1 会把 on 解析成布尔 true ★★★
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
      // ★★★ 关键断言：dtolnay/rust-toolchain 的 with 里，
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
          // ★★ 判据：「必须是**字符串**」，而不是「必须含逗号」★★
          //   · 逗号分隔是**多个**目标时的形式
          //   · 只有一个目标时就是裸字符串（如 `x86_64-apple-darwin`）
          //   → 所以判据是「字符串」，逗号只是额外的一致性检查
          check(
            `★ ${f}/${jobName}：targets 是逗号分隔的字符串（不是 YAML 列表）`,
            typeof w['targets'] === 'string',
            `实际类型 ${Array.isArray(w['targets']) ? 'list' : typeof w['targets']} —— GitHub 会拒列表型`,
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

console.log('\n§3 ★ GitHub 自己的解析器是否接受（最强判据）')

// ★★★ 这一节的价值：本地 yaml.safe_load **能解析 ≠ GitHub 接受** ★★★
//
//   实测踩到两个只有 GitHub 才暴露的问题：
//     ① 「A sequence was not expected」—— YAML 结构对，但 action input 类型不对
//        （dtolnay/rust-toolchain 的 targets 要**逗号分隔字符串**，不是列表）
//     ② GitHub 显示「This run likely failed because of a workflow file issue」
//        —— **完全不提 YAML**，本地毫无线索
//
//   → 所以判据不能只看本地解析，**要让 GitHub 自己说一遍**。
//   → 用 gh workflow list 查状态：能被 GitHub 识别为 active 的
//     才说明它通过了 GitHub 的解析器。
//
// ★★★ 离线时（无网络 / 未装 gh）**跳过**这一节而不是判失败 ——
//   守卫不该因为环境问题误报红。

const GH_AVAILABLE: string | null = (() => {
  // ★ gh 可能装在 ~/.local/bin（不在 PATH 里）→ 逐个候选路径找
  const candidates = ['gh', join(process.env['HOME'] ?? '', '.local', 'bin', 'gh')]
  for (const c of candidates) {
    try {
      execFileSync(c, ['--version'], { stdio: 'ignore', timeout: 10000 })
      return c
    } catch {
      /* 试下一个 */
    }
  }
  return null
})()

if (!GH_AVAILABLE) {
  console.log('  · [skip] 未找到 gh CLI —— 跳过「GitHub 解析器」这一节')
} else {
  try {
    const out = execFileSync(
      GH_AVAILABLE,
      ['api', 'repos/ssinder/local-ai-assistant/actions/workflows'],
      { encoding: 'utf8', timeout: 30000 },
    )
    const list = JSON.parse(out) as { workflows: Array<{ name: string; path: string; state: string }> }
    const byPath = new Map(list.workflows.map((w) => [w.path, w]))

    for (const f of files) {
      const path = `.github/workflows/${f}`
      const wf = byPath.get(path)
      check(
        `★ ${f} 被 GitHub 识别（不是「workflow file issue」）`,
        wf !== undefined,
        `GitHub 上找不到 ${path} → 说明它没通过 GitHub 的解析器`,
      )
      if (wf) {
        check(
          `★ ${f} 在 GitHub 上是 active`,
          wf.state === 'active',
          `实际状态 ${wf.state}`,
        )
      }
    }
  } catch (e) {
    console.log('  · [skip] gh API 调用失败（网络或权限）—— 跳过这一节')
  }
}

console.log('\n§4 ★ 矩阵里的 runner 不能互相抢')

// ★★★★ 实测踩到（连续两轮各挂一个 macOS job）：
//   一轮「macOS (Apple Silicon)」被 cancelled，另一轮「macOS (Intel)」被 cancelled
//   → 两个 job **都用 macos-latest** → 抢**同一个 arm64 runner 池**
//   → 抢不到的那个**一直排队**（runner_name 为空、没有任何步骤）
//   → 直到 15 分钟后被取消
//
// ★ 判据：**同一个 os 标签不能被两个 job 同时用**
//   → macOS 的 arm64 runner 池数量有限，两个 job 抢同一个必有一个排队
//   → 修法：Intel 版用 macos-13（Intel 原生 runner，**独立池**）
const releaseDoc = parsed.get('release.yml')
if (releaseDoc) {
  const build = (releaseDoc['jobs'] as Record<string, { strategy?: { matrix?: { include?: Array<{ os?: string; plat?: string }> } } }>)
    ['build']
  const include = build?.strategy?.matrix?.include ?? []

  const byOs = new Map<string, string[]>()
  for (const m of include) {
    if (!m.os) continue
    const list = byOs.get(m.os) ?? []
    list.push(m.plat ?? '?')
    byOs.set(m.os, list)
  }

  for (const [os, plats] of byOs) {
    const unique = [...new Set(plats)]
    check(
      `★ ${os} 上没有两个 job 用同一个 runner 池（plats: ${plats.join(', ')}）`,
      unique.length === plats.length,
      `★ 两个 job 都用 ${os} → 抢同一个 runner 池 → 抢不到的那个会排队到被取消`,
    )
  }

  // ★ macOS 的两个变体必须用**不同的 os 标签**
  const macOs = include.filter((m) => (m.os ?? '').startsWith('macos')).map((m) => m.os!)
  check(
    '★ macOS 的多个变体用不同的 os 标签（arm64 与 x64 分开）',
    new Set(macOs).size === macOs.length,
    `实际：${macOs.join(', ')}`,
  )

  // ★ 每个 job 都要显式给 plat（否则运行时二进制会错配）
  for (const m of include) {
    check(`★ ${m.os} 的 plat 已显式声明`, typeof m.plat === 'string' && m.plat.length > 0)
  }

  // ★★★ macOS Intel 必须是**独立 job**，不能留在 matrix 里 ★★★
  //
  // ★ 实测：macos-13 的 runner 池常年排不上（排队 25+ 分钟拿不到 runner）
  //   · 若它留在 matrix 里 → **整个 build job 一直 pending**
  //     → publish 拿不到依赖 → **整个 Release 发不出来**
  //   · ★ `continue-on-error` 只在 job「失败」时生效，**解决不了「排队」**
  //   → 唯一解法：独立 job + publish 用 `if: always()`
  const jobs = releaseDoc['jobs'] as Record<string, {
    'continue-on-error'?: boolean
    needs?: string[] | string
    if?: string
    'runs-on'?: string
  }>

  check(
    '★ macOS Intel 是独立 job（build-intel）',
    'build-intel' in jobs,
    '★ Intel 必须独立成 job —— 留在 matrix 里会拖住整个 Release',
  )

  const intelJob = jobs['build-intel']
  if (intelJob) {
    check(
      '★ build-intel 设了 continue-on-error（排队/失败都不阻塞）',
      intelJob['continue-on-error'] === true,
    )
    check('★ build-intel 用 macos-13', intelJob['runs-on'] === 'macos-13')
  }

  const publishJob = jobs['publish']
  // ★★★ 这里曾经断言「publish 依赖 build-intel」—— 那是**错的** ★★★
  //
  //   ★ 曾经的意图：让 Intel 缺失时也能发布（靠 if: always()）
  //   ★ 但 GitHub 的语义是：job 必须等**所有 needs 完成**才启动
  //     → `if: always()` 只保证「依赖失败时也跑」，**不保证「不等依赖」**
  //   → 结果：Intel 排队（实测 25+ 分钟）→ publish 干等
  //   → 表现极具误导性：「两个平台都构建成功了，但 Release 一直不出现」
  //
  //   → 正确设计：publish **不依赖** build-intel，
  //     另设 backfill-intel 在 Intel 迟到时补传。
  //   （详细判据见 §14）
  check(
    '★ publish **不**依赖 build-intel（否则 Intel 排队会拖住发布）',
    Array.isArray(publishJob?.needs) && !publishJob.needs.includes('build-intel'),
    `实际 needs: ${JSON.stringify(publishJob?.needs)}`,
  )
  check(
    '★ publish 用 if: always()（构建失败也要跑，让断言拦住空 Release）',
    String(publishJob?.if ?? '').includes('always()'),
    `实际 if: ${publishJob?.if}`,
  )

  // ★ matrix 里不应该再有 macos-13（否则又回到「一起 pending」的问题）
  check(
    '★ matrix 里没有 macos-13（它已独立成 job）',
    !include.some((m) => (m.os ?? '').startsWith('macos-13')),
    '★ macos-13 在 matrix 里 → 排队会拖住整个 build job',
  )
}

console.log('\n§5 ★ Release 上传不能「静默失效」')

if (releaseDoc) {
  const publish = (releaseDoc['jobs'] as Record<string, {
    steps?: Array<{ name?: string; with?: Record<string, unknown>; run?: string }>
  }>)['publish']
  const steps = publish?.steps ?? []

  // ★ 找「创建 Release」那一步
  const createStep = steps.find((s) => s.with && 'files' in s.with)
  check('★ publish job 有「创建 Release」步骤（带 files 参数）', !!createStep)

  if (createStep) {
    const files = String(createStep.with!['files'] ?? '')
    // ★★★ 核心断言：必须**递归**通配 ★★★
    //   `artifacts/*` 只匹配一层 → 匹配不到嵌套目录里的文件
    //   → 而 action 在无文件时**不失败** → job 绿但 Release 空 → 静默失效
    check(
      '★ files 用递归通配（artifacts/**）',
      files.includes('**'),
      `实际 "${files}" —— 单层通配匹配不到嵌套目录里的安装包`,
    )
  }

  // ★ 必须有「资产数 > 0」的断言步骤
  const assertStep = steps.find((s) => (s.run ?? '').includes('assets | length'))
  check(
    '★ publish job 有「断言 Release 里有资产」步骤',
    !!assertStep,
    '★ 没有它的话，产物上传失败会「静默失效」（job 绿但 Release 空）',
  )
  if (assertStep) {
    check(
      '★ 断言步骤里真的做了数量比较',
      /\[.*-eq 0.*\]/.test(assertStep.run ?? '') || (assertStep.run ?? '').includes('-eq 0'),
      '断言步骤里没看到「数量为 0 则失败」的逻辑',
    )
  }

  // ★ 列出产物那步也要断言
  const listStep = steps.find((s) => (s.run ?? '').includes('find artifacts'))
  check('★ publish job 有「列出产物」步骤', !!listStep)
  if (listStep) {
    check(
      '★ 列出产物步骤里也有数量断言',
      (listStep.run ?? '').includes('-eq 0'),
      '列出产物却不检查数量 → 空目录也会通过',
    )
  }
}

// ─────────────────────────────────────────────────────────────
// §6 ★ Rust 测试命令必须逐个正确（不能一把 `cargo test --tests`）
// ─────────────────────────────────────────────────────────────
//
// ★★★ 为什么值得单独守（第五十三轮实测抓到）★★★
//
//   ★ 症状：`cargo test --tests` **编译失败**，CI 直接红：
//     `error[E0433]: could not find `hw` in the crate root`
//     `--> tests/real_device.rs:373:16`
//
//   ★ 根因：`app/src-tauri/tests/` 下两类文件**编译方式不同**：
//     · `real_device.rs` / `weak_device.rs`
//       → 用 `crate::hw::` 这种**crate 内部路径**
//       → 只能通过 `lib.rs` 里的 `#[path = "../tests/..."] #[cfg(test)] mod ...`
//         以 `include!` 方式编进 lib → **独立编译必然失败**
//     · `invariant_test.rs`
//       → 用 `local_ai_assistant_lib::` 这种**外部 crate 路径**
//       → 只能作为独立 integration test 编译
//
//   ★★★ 后果（不修就是假的）★★★
//     `cargo test --lib` 实测输出 **213 passed**（已含 include! 的 22 个）→ 数字没骗人
//     但 `invariant_test.rs`（守「选型排除理由措辞不变量」的那条护栏）
//     **从未在 CI 跑过** —— 它曾在作者机器上失败，修完一直没回归进 CI。
//     → 一条护栏在 CI 上是**失效的**，但所有数字看起来都正常。
//
// ★ 判据：
//   ① CI 必须显式跑 `invariant_test`（否则那条护栏形同虚设）
//   ② CI **不许**出现 `cargo test --tests`（会编译失败）
//   ③ Rust 测试的**总声明数**必须与实际能跑的数一致
//      → 防止有人只加 `--test xxx` 却忘了从别处减掉（重复计数）

console.log('\n§6 ★ Rust 测试命令逐个正确')

{
  const ciText = readFileSync(join(WF_DIR, 'ci.yml'), 'utf8')

  // ★ ① 显式跑 invariant_test
  check(
    '★ CI 显式跑 invariant_test（选型理由措辞不变量）',
    /cargo test --test invariant_test/.test(ciText),
    '★ 这条护栏曾真实失败过，不跑它 = 护栏在 CI 上失效',
  )

  // ★ ② 不许一把梭
  check(
    '★ CI 不使用 `cargo test --tests`（tests/ 下两类文件编译方式不同）',
    !/cargo test --tests/.test(ciText),
    '★ `cargo test --tests` 会因 real_device/weak_device 用 crate:: 路径而编译失败',
  )

  // ★ ③ 仍必须有主测试
  check(
    '★ CI 仍跑 cargo test --lib（主测试 213 项）',
    /cargo test --lib/.test(ciText),
    '★ 主测试不能被 --tests 取代',
  )

  // ★ ④ CI 声明的 Rust 测试数必须与 README 一致
  //   → CI job 名「Rust 测试（162 项）」曾与实际 213 不符（陈旧标签）
  //   → 数字写在 job 名里会漂移 → 守卫必须核对它
  const jobNameMatch = ciText.match(/name:\s*Rust 测试（(\d+)\s*项）/)
  check(
    '★ CI 的 Rust 测试 job 名里带了测试数',
    !!jobNameMatch,
    '★ 没写数字 → 数字漂移不会被发现（162 → 213 就是这么漂的）',
  )
  if (jobNameMatch) {
    // 实测：src 190 + include! 进 lib 的 real_device(7) + weak_device(15) = 212，
    //       + invariant_test(1) = 213
    const srcDir = join(ROOT, 'app', 'src-tauri', 'src')
    let rustTests = 0
    for (const f of readdirSync(srcDir)) {
      if (!f.endsWith('.rs')) continue
      rustTests += (readFileSync(join(srcDir, f), 'utf8').match(/#\[test\]/g) ?? []).length
    }
    const testsDir = join(ROOT, 'app', 'src-tauri', 'tests')
    let integrationTests = 0
    try {
      for (const f of readdirSync(testsDir)) {
        if (!f.endsWith('.rs')) continue
        integrationTests += (readFileSync(join(testsDir, f), 'utf8').match(/#\[test\]/g) ?? []).length
      }
    } catch {
      // 没有 tests/ 目录
    }
    // ★ 能跑的总��� = src 里的 + tests/ 里的全部
    //   （include! 的那 22 个就来自 tests/，不会重复计数）
    const runnableTotal = rustTests + integrationTests
    check(
      `★ CI job 名里的 Rust 测试数与实际一致（${jobNameMatch[1]}）`,
      Number(jobNameMatch[1]) === runnableTotal,
      `★ 真实可跑 ${runnableTotal} 个（src ${rustTests} + tests/ ${integrationTests}）`,
    )
  }
}

console.log('\n§7 ★ MCP server 的发布链路不能静默失效')

{
  const relText = readFileSync(join(WF_DIR, 'release.yml'), 'utf8')

  // ★ ① 构建步骤存在
  check(
    '★ release 构建 MCP server',
    /cargo build --bin mcp-server --release/.test(relText),
    '★ MCP server 没进 Release → 用户在 Claude Desktop 里配了却跑不起来',
  )

  // ★ ② 上传产物存在
  check(
    '★ release 上传 MCP server 产物',
    /mcp-out/.test(relText),
    '★ 构建了但没上传 = 白构建',
  )

  // ★★★ ③ 断言 MCP 产物真的在（防静默失效）★★★
  //
  //   ★ 为什么必须单独断言：
  //     macOS 版的 mcp-server **没有扩展名** → 找 `*.dmg/*.exe/*.tar.gz` 的那条断言
  //     **匹配不到它** → 「装了但没传上去」是静默失效
  check(
    '★ release 断言 MCP server 产物存在',
    /mcp-server\*/.test(relText) && /MCP_COUNT/.test(relText),
    '★ macOS 版 mcp-server 无扩展名 → 必须单独断言，否则上传缺失不会被发现',
  )

  // ★ ④ Release 的 files 通配必须递归（否则嵌套目录里的产物传不上去）
  check(
    '★ release 的 files 用递归通配（能覆盖 mcp-out/）',
    /files:\s*artifacts\/\*\*/.test(relText),
    '★ 一层通配匹配不到 artifact 解压后的嵌套目录',
  )

  // ★ ⑤ CI 里也要跑 MCP 的 Rust 测试
  const ciText2 = readFileSync(join(WF_DIR, 'ci.yml'), 'utf8')
  check(
    '★ CI 跑 MCP 的 Rust 测试',
    /cargo test --lib/.test(ciText2),
    '★ MCP 模块的 22 个测试（含 8 条反向验证）必须进 CI',
  )
}

// ─────────────────────────────────────────────────────────────
// §8 ★ CI 失败必须可诊断
// ─────────────────────────────────────────────────────────────
//
// ★★★ 为什么这条重要（实测踩到）★★★
//
//   2026-12-03 main 的一次 CI 只有 macOS job 失败（ubuntu 同提交通过），
//   但**失败原因查不到**：
//     · gh run view --log 需要 admin 权限（协作者 token 没有）
//     · actions/download-artifact 同理
//   → 只能靠「本地复现 + 逐个排除」来推断（大量时间成本）
//   → 而复现本身还可能出错：
//     实测用 `git archive` 的副本复现 → 没有 .git 目录
//     → 图标守卫（用 git ls-files 判断）必然失败
//     → 一度误判为「main 有真 bug」
//
// ★★ 这是本项目铁律「静默失效比报错危险」的变体：
//   「**不可诊断的失败比不失败更危险**」
//   → 它让人无法判断「该修代码」还是「该重跑」。
//
// ★ 判据：
//   ① 必须有失败诊断的**收集**步骤
//   ② 必须有诊断产物的**上传**步骤
//   ③ 上传必须是 `if: always()`（否则只在失败时传 ——
//      但「偶发失败」恰恰要靠成功那次的记录来对比）
//   ④ 诊断内容**不许**包含路径或文件内容（隐私口径）
console.log('\n§8 ★ CI 失败必须可诊断')

{
  const ciText = readFileSync(join(WF_DIR, 'ci.yml'), 'utf8')

  check(
    '★ CI 有诊断信息收集步骤',
    /ci-diagnostics/.test(ciText),
    '★ 没有诊断产物 → 失败原因查不到 → 只能靠猜',
  )
  check(
    '★ CI 有诊断产物上传步骤',
    /upload-artifact[\s\S]*?ci-diagnostics/.test(ciText) ||
      /ci-diagnostics[\s\S]*?upload-artifact/.test(ciText),
    '★ 收集了不上传等于没收集',
  )
  check(
    '★ 诊断上传用 if: always()',
    /if:\s*always\(\)[\s\S]*?upload-artifact/.test(ciText) ||
      /upload-artifact[\s\S]{0,400}?if:\s*always\(\)/.test(ciText),
    '★ 只在失败时上传 → 偶发失败无法对比「成功那次跑到哪」',
  )

  // ★ 隐私判据：诊断内容不许含用户路径或文件内容
  const diagBlock = ciText.match(/采集测试诊断信息[\s\S]*?(?=\n\s*- name:)/)
  check('能定位到诊断收集步骤', !!diagBlock)
  if (diagBlock) {
    const b = diagBlock[0]!
    check(
      '★ 诊断内容只含数值与版本号（不含路径 / 文件内容）',
      !/cat\s+\/\/|cat\s+~/i.test(b) && !/\.txt\"\s*>/.test(b),
      '★ 诊断产物会被公开上传 → 不能带用户路径或文件内容',
    )
  }

  // ★★★ 摘要步骤必须存在 ★★★
  //
  //   ★ 为什么只上传 artifact 不够：
  //     artifact 与 Actions 日志都要**额外权限**才能下载
  //     → 协作者（没有 admin 权限）看不到 → 失败依然不可诊断
  //     → 而「job 摘要」是**打开 workflow 页面就能看到**的 → 权限门槛为零
  check(
    '★ CI 把诊断写进 job 摘要（无需额外权限即可查看）',
    /GITHUB_STEP_SUMMARY/.test(ciText),
    '★ 只上传 artifact 的话，没有 admin 权限的人依然看不到失败原因',
  )
  check(
    '★ 摘要步骤用 if: always()（成功那次也要留档，供对比偶发失败）',
    /if:\s*always\(\)[\s\S]{0,2000}?GITHUB_STEP_SUMMARY/.test(ciText),
    '★ 只在失败时写摘要 → 偶发失败无法对比',
  )

  // ★★★ 注解（::error::）—— 这是**唯一机器可读**的失败原因出口 ★★★
  //
  //   ★★★ 为什么它不可替代（实测踩到三轮）★★★：
  //     · artifact 下载  → 401 Requires authentication
  //     · Actions 日志   → 403 Must have admin rights
  //     · job 摘要       → 页面能看到，但 **API 读不到**（output.summary 为 null）
  //     → 三条路都堵死 → 失败原因确实「查不到」
  //   → 而 `::error::` 注解走 check-runs/annotations 端点
  //     → **不需要 admin**、公开仓库**不需要 token**、**机器可读**
  //   → 所以这是让失败原因「能被程序自动取走」的唯一通路。
  check(
    '★ CI 把失败详情写进注解（::error::，机器可读且无需 admin 权限）',
    /::error/.test(ciText),
    '★ artifact / 日志 / 摘要三条路都查不到失败原因 → 注解是唯一机器可读的出口',
  )
  check(
    '★ 注解步骤用 if: always()',
    /if:\s*always\(\)[\s\S]{0,2000}?::error/.test(ciText),
    '★ 不写注解 → 失败时又变成「只知道红了，不知道为什么」',
  )
}

console.log('\n§9 ★ Pages 部署失败必须可诊断')

{
  const pagesText = readFileSync(join(WF_DIR, 'pages.yml'), 'utf8')

  // ★★★ 判据 ①：deploy job 显式声明权限（不靠继承碰运气）★★★
  //
  // ★★ 只取 deploy job 自己的段落 ★★
  //   → 不能匹配到文件末尾（那会把**顶层**的 permissions 也算进来）
  //   → 顶层有 `contents: read`（构建要读代码），deploy 不需要
  const deployMatch = pagesText.match(/\n  deploy:\n([\s\S]*)$/)
  check('能定位到 deploy job', !!deployMatch)
  if (deployMatch) {
    const deployBody = deployMatch[1]!
    // ★★★ 判据必须**排除注释行** ★★★
    //   实测踩到：守卫写的注释里含「不给 contents: write」这句
    //   → 正则把它当成实际配置 → 守卫误报自己
    //   → 这是本项目一贯的教训：「判据要匹配语义，不是匹配文本」
    const deployCode = stripYamlComments(deployBody)

    check(
      '★ deploy job 显式声明权限',
      /permissions:/.test(deployCode),
      '★ job 级 permissions 会覆盖顶层 → 不显式声明就是「靠继承碰运气」',
    )
    check(
      '★ deploy job 有 pages: write 与 id-token: write',
      /pages:\s*write/.test(deployCode) && /id-token:\s*write/.test(deployCode),
      '★ 缺一个都部署不了',
    )
    check(
      '★ deploy job 没有越权给 contents: write',
      !/contents:\s*write/.test(deployCode),
      '★ 部署不需要改仓库内容 → 与「守卫不许越权」纪律一致',
    )
  }

  // ★★★ 判据 ②：部署后自检（★ 实测踩到）★★★
  //
  //   实测：Pages 部署失败，报错是「Get Pages site failed」
  //   → **看不出该去哪儿改**（实际是仓库设置里没开 Pages）
  //   → 而仓库设置无法用代码修 → 每次都会重复踩 → 浪费排查时间
  //   → 所以必须在 workflow 里**明确写出排查路径**
  check(
    '★ Pages 有部署后自检',
    /部署后自检/.test(pagesText),
    '★ 部署失败时看不出该去哪儿改 → 重复踩同一个坑',
  )
  check(
    '★ Pages 自检里给出了「仓库设置里开启 Pages」的指引',
    /Settings\s*→\s*Pages|Settings → Pages/.test(pagesText),
    '★ 这是最常见的失败原因 → 必须写在 workflow 里而不是让人自己猜',
  )
}

console.log('\n§10 ★ Release 构建失败必须可诊断')

{
  const relText = readFileSync(join(WF_DIR, 'release.yml'), 'utf8')

  // ★ 运行时准备是最脆弱的一步（下载外部 40MB 产物）
  check(
    '★ Release 有运行时准备失败的诊断',
    /运行时准备失败/.test(relText),
    '★ 这一步依赖外部网络 → 间歇性失败是常态 → 必须可诊断',
  )
  check(
    '★ Release 的诊断用注解（机器可读 + 无需 admin 权限）',
    /::error/.test(relText),
    '★ artifact / 日志都要额外权限 → 协作者看不到失败原因',
  )
  check(
    '★ Release 诊断步骤用 if: failure()',
    /if:\s*failure\(\)/.test(relText),
    '★ 成功时不需要诊断信息',
  )

  // ★★ 运行时下载必须有重试（实测 HTTP/2 分帧错误）★★
  const sidecar = readFileSync(join(ROOT, 'scripts', 'setup_sidecar_binaries.py'), 'utf8')
  check(
    '★ 运行时下载有重试（实测 HTTP/2 分帧错误是间歇性的）',
    /--retry/.test(sidecar) && /attempt/.test(sidecar),
    '★ 单次下载失败 → 整个 Release 构建失败 → 用户看不到「只是网络抖动」',
  )
  check(
    '★ 运行时下载有 HTTP/1.1 回退',
    /--http1\.1/.test(sidecar),
    '★ GitHub release 的 CDN 在 HTTP/2 下偶发分帧错误 → 回退能绕开',
  )
  check(
    '★ 运行时下载失败时区分「404 文件名变了」与「网络问题」',
    /404/.test(sidecar) && /网络/.test(sidecar),
    '★ 两者的处置完全不同 → 必须分开说',
  )
}

console.log('\n§11 ★ Cargo 必须声明 default-run（多 binary 时的歧义）')

{
  const cargoToml = readFileSync(
    join(ROOT, 'app', 'src-tauri', 'Cargo.toml'),
    'utf8',
  )

  // ★★★ 判据：必须有 default-run ★★★
  //
  //   ★★★ 为什么必须有（实测踩到）★★★：
  //     本项目现在有**两个** bin target：
  //       · local-ai-assistant（桌面应用）
  //       · mcp-server（MCP stdio 服务器）
  //     → 加了第二个之后，`tauri build` 直接失败：
  //       `failed to find main binary, make sure you have a
  //        `package > default-run` in the Cargo.toml file`
  //
  //   ★★★ 而这个失败**极难自查** ★★★
  //     · 报错在打包阶段最后，前面几百行 Rust 编译输出
  //     · 「Release 构建失败」看不出是「多了一个 bin target」
  //     · ★ 而本地 `cargo build` **正常**（两个 bin 都能编）
  //     · ★ 只有 `tauri build` 会失败
  //     → 所以必须由守卫守住，否则下次加 binary 又会踩一遍
  check(
    '★ Cargo.toml 声明了 default-run',
    /default-run\s*=\s*"local-ai-assistant"/.test(cargoToml),
    '★ 有多个 bin target 时 tauri build 会失败，且报错看不出真实原因',
  )

  // ★ default-run 必须指向桌面应用，不是 MCP server
  check(
    '★ default-run 指向桌面应用（不是 mcp-server）',
    !/default-run\s*=\s*"mcp-server"/.test(cargoToml),
    '★ 指向错的话 tauri 会把 MCP server 当成桌面应用打包',
  )
}

console.log('\n§12 ★ MCP server 的收集步骤必须能真的找到产物')

{
  const relText = readFileSync(join(WF_DIR, 'release.yml'), 'utf8')

  // ★★★ 判据 ①：收集步骤必须有 working-directory ★★★
  //
  //   ★ 实测踩到：原来这个步骤**没设** working-directory
  //     → 它在仓库根目录跑 find target ...
  //     → 而 target 在 app/src-tauri/target → 找不到 → exit 1
  //     → 表现为「Release 构建失败」，但真实原因只是路径不对
  const collectBlock = relText.match(/- name: 收集 MCP server[\s\S]*?(?=\n      - name:)/)
  check('能定位到「收集 MCP server」步骤', !!collectBlock)
  if (collectBlock) {
    const b = collectBlock[0]!
    // ★★★ 判据必须**排除注释行** ★★★
    //   实测踩到：注释里写「`set -euo pipefail` 下 find 无匹配返回非 0」
    //   → 正则把它当成实际配置 → 守卫误报自己
    //   → 这是本项目一贯的教训：「判据要匹配语义，不是匹配文本」
    const bCode = stripYamlComments(b)

    check(
      '★ 收集步骤设了 working-directory: app/src-tauri',
      /working-directory:\s*app\/src-tauri/.test(b),
      '★ 没有它就在仓库根目录找 target → 永远找不到 → 构建失败',
    )
    check(
      '★ 收集步骤不因 find 无匹配而中止（不启用 set -e）',
      // ★ 判据是「没有 -e」，而不是「没有 set -euo pipefail」
      //   → 因为 `set -uo pipefail`（无 -e）是**正确的写法**：
      //     保留 pipefail（管道错误要发现），但不让 find 无匹配直接终止脚本
      !/set\s+-[a-z]*e/.test(bCode),
      '★ `set -e` + find 无匹配返回非 0 → 脚本在 find 那行就挂了 → 连友好提示都打不出来',
    )
    check(
      '★ 收集步骤兼容 Windows 的 .exe 后缀',
      /mcp-server\.exe/.test(b),
      '★ Windows 产物是 mcp-server.exe → 只找无后缀名会漏掉',
    )
    check(
      '★ 收集步骤排除 .app 包里的副本',
      /not -path/.test(b),
      '★ .app/Contents/MacOS/ 里也有 mcp-server → 全局 find 会命中错误的那个',
    )
  }

  // ★★★ 判据 ③：「收集」与「上传」的路径必须一致 ★★★
  //
  //   ★ 实测踩到：收集步骤设了 working-directory: app/src-tauri
  //     → 文件落在 app/src-tauri/mcp-out/
  //     → 而上传步骤的 path 是相对**仓库根**解析的（不是相对 working-directory）
  //     → 写 'mcp-out/' 就找不到 → `No files were found`
  //
  //   ★ 这类「两个步骤对同一个路径的认知不一致」是最容易反复踩的坑
  //   → 所以必须由守卫把两者绑在一起
  const uploadBlock = relText.match(/- name: 上传 MCP server[\s\S]*?(?=\n      - name:|\n  [a-z-]+:)/)
  check('能定位到「上传 MCP server」步骤', !!uploadBlock)
  if (uploadBlock && collectBlock) {
    // ★★★ 必须先剥掉注释行 ★★★（实测踩到第三次同一个坑）
    //   注释里写着「→ 找不到 → `No files were found with the provided path: mcp-out/.`」
    //   → 正则先匹配到注释里的那个 mcp-out/ → 守卫误报自己
    const uploadCode = stripYamlComments(uploadBlock[0]!)
    // ★ 只取路径本身（YAML 值的引号/末尾标点要去掉）
    const uploadPath = uploadCode.match(/path:\s*["']?([^"'\s]+)["']?/)?.[1]
    check(
      '★ 上传路径指向 app/src-tauri/mcp-out/（与收集步骤的输出一致）',
      uploadPath === 'app/src-tauri/mcp-out/',
      `★ 实际是「${uploadPath ?? '未找到'}」→ 上传的 path 相对**仓库根**解析，不是相对 working-directory`,
    )
    check(
      '★ 上传用 if-no-files-found: error（缺失即失败，不静默）',
      /if-no-files-found:\s*error/.test(uploadCode),
      '★ 静默跳过 = 「Release 没带 MCP server」而没人知道',
    )
  }

  // ★★★ 判据 ②：矩阵必须声明 args_target ★★★
  //   → 交叉编译时产物在 target/<triple>/release/ → 需要它来定位
  const matrixBlock = relText.match(/matrix:\s*\n\s*include:([\s\S]*?)\n\s*steps:/)
  check('能定位到 build job 的矩阵', !!matrixBlock)
  if (matrixBlock) {
    const m = matrixBlock[1]!
    const argCount = (m.match(/args_target:/g) ?? []).length
    const entryCount = (m.match(/args:/g) ?? []).length
    check(
      `★ 每个矩阵项都声明了 args_target（${argCount}/${entryCount}）`,
      argCount === entryCount && argCount > 0,
      '★ 缺 args_target → 收集步骤找不到交叉编译的产物',
    )
  }
}

// ─────────────────────────────────────────────────────────────
// §13 ★ 判据必须剥掉 YAML 注释（自检）
// ─────────────────────────────────────────────────────────────
//
// ★★★ 为什么这条值得单独守 ★★★
//
//   实测**三次**栽在同一个坑：读 workflow 片段做正则判据时，
//   正则先匹配到了**注释里**的字面量 → 守卫误报自己。
//
//   而这类误报比漏报更危险：
//     → 开发者以为有 bug → 去修一个不存在的问题
//     → 或者为了让守卫变绿，把真正的问题改掉
//
// ★ 判据：
//   ① 共享函数存在
//   ② 所有「读片段做判据」的地方都用了它（不能有裸的片段匹配）
//   ③ ★ 反向探针：注释里的字面量**不该**被当成配置
console.log('\n§13 ★ 判据必须剥掉 YAML 注释')

{
  const selfSrc = readFileSync(join(ROOT, 'scripts', 'test_workflow_yaml.ts'), 'utf8')

  check('★ 共享的注释过滤函数存在', /function stripYamlComments/.test(selfSrc))

  // ★★★ 判据要区分两类 ★★★
  //
  //   ★ 类型 A：**查存在性**（如「有没有 ::error::」）→ 注释不影响判断 → 无需剥
  //   ★ 类型 B：**查具体值**（如「path 是不是 xxx」）→ 注释里的相同字面量会误报 → 必须剥
  //
  //   → 所以判据只针对「查具体值」的形态：
  //     · `=== '...'`  → 值比较，注释里可能有同样字面量
  //     · `includes('...')` → 同上
  //   → 而 `test(/x/)`（查存在性）不在此列
  //
  //   ★ 实测三次误报都属类型 B：
  //     ① 「contents: write」→ 用 includes/=== 判定
  //     ② 「set -euo pipefail」→ 用 test() 但匹配的是具体命令行
  //     ③ 「mcp-out/.」→ 用 match() 取 path 值
  const valueCompareCalls = [
    "=== '",
    '=== "',
    ".includes('",
    '.includes("',
  ]
  let rawCount = 0
  const offenders: string[] = []
  for (const call of valueCompareCalls) {
    let idx = selfSrc.indexOf(call)
    while (idx !== -1) {
      // 取前面的变量名
      const before = selfSrc.slice(Math.max(0, idx - 60), idx)
      const varMatch = before.match(/([A-Za-z_][A-Za-z0-9_]*)\s*$/)
      const varName = varMatch?.[1] ?? ''
      // 目标是 workflow 相关的变量才需要剥
      if (/Text$|Body$|Block$|^b$/.test(varName) && !/Code$/.test(varName)) {
        rawCount++
        offenders.push(varName)
      }
      idx = selfSrc.indexOf(call, idx + 1)
    }
  }
  check(
    '★ 值比较类判据都用了剥注释的变量',
    rawCount === 0,
    `★ 找到 ${rawCount} 处（${[...new Set(offenders)].join(', ')}）—— 注释里的字面量会被当成配置（实测栽过三次）`,
  )

  // ★★★ 反向探针 ★★★
  //   构造一段「注释里有相同字面量」的 YAML，验证剥注释后判据不再误报
  const probe = [
    '# 注释里写：path: mcp-out/.',
    'path: app/src-tauri/mcp-out/',
  ].join('\n')
  const probeClean = stripYamlComments(probe)
  check(
    '★ 探针有效：剥注释后不再匹配到注释里的字面量',
    !/mcp-out\/\./.test(probeClean),
    '★ 守卫失效 —— 说明它抓不住「注释干扰判据」这个坑',
  )
  check(
    '★ 探针有效：剥注释后仍能匹配到真正的配置',
    /app\/src-tauri\/mcp-out\//.test(probeClean),
    '★ 守卫失效 —— 说明剥注释把真配置也剥掉了',
  )
}

// ─────────────────────────────────────────────────────────────
// §14 ★ publish 不能被 Intel 排队拖住
// ─────────────────────────────────────────────────────────────
//
// ★★★ 为什么（实测踩到，本轮定位）★★★
//
//   ★ GitHub 的语义：job 必须等**所有 needs 完成**才启动
//     （无论成功失败）→ `if: always()` 只保证「依赖失败时也跑」，
//     **不保证「不等依赖」**。
//   ★ 所以 `needs: [verify, build, build-intel]` = publish 必须等 Intel
//   ★ 而 macos-13 的 runner 池常年排不上（实测排队 25+ 分钟）
//   → ★ 结果：**两个平台都构建成功了，但 Release 一直不出现**
//   → 表现极具误导性（看起来像「构建成功了但发布失败」）
//
// ★ 判据：
//   ① publish 的 needs 里**不能**有 build-intel
//   ② 必须有补传机制（backfill-intel），否则 Intel 版永远进不了 Release
//   ③ 补传 job 的 artifact 名必须与 build-intel 的上传名一致
console.log('\n§14 ★ publish 不能被 Intel 排队拖住')

{
  const relText2 = readFileSync(join(WF_DIR, 'release.yml'), 'utf8')
  const relCode = stripYamlComments(relText2)

  // ① publish 的 needs
  const publishNeeds = relCode.match(/publish:[\s\S]*?needs:\s*\[([^\]]*)\]/)?.[1] ?? ''
  check(
    '★ publish 的 needs 里没有 build-intel',
    !/build-intel/.test(publishNeeds),
    `★ needs = [${publishNeeds.trim()}] → Intel 排队会拖住整个发布（实测踩到）`,
  )
  check(
    '★ publish 仍依赖 verify 与 build',
    /verify/.test(publishNeeds) && /\bbuild\b/.test(publishNeeds),
    '★ 真正必需的依赖不能少',
  )

  // ② 补传机制存在
  check(
    '★ 有补传 Intel 产物的机制（backfill-intel）',
    /backfill-intel:/.test(relCode),
    '★ publish 不等 Intel → 代价是 Release 缺 Intel 版 → 必须有补传',
  )
  check(
    '★ 补传 job 等 build-intel 与 publish',
    /backfill-intel:[\s\S]{0,400}?needs:[\s\S]{0,120}?build-intel/.test(relCode),
    '★ 补传必须等 Intel 构建完成',
  )

  // ③ artifact 名一致
  const uploadNames = [...relCode.matchAll(/name:\s*app-macos-intel[^\n]*/g)].map((m) => m[0].trim())
  check(
    '★ Intel artifact 名在上传与下载两处一致',
    uploadNames.length >= 2 && uploadNames.every((n) => n === uploadNames[0]),
    `★ 实测：${uploadNames.join(' | ')}`,
  )
}

// ─────────────────────────────────────────────────────────────
// §15 ★ 在 shell 里跑 gh 的 job 必须给 GH_TOKEN
// ─────────────────────────────────────────────────────────────
//
// ★★★ 为什么（实测踩到）★★★
//
//   ★ 现象：「创建 Release」成功，「断言 Release 里有资产」失败
//   ★ 根因：`softprops/action-gh-release` 用 action 自己的 token 机制
//     （走 GITHUB_TOKEN），而**直接在 shell 里跑 `gh` 需要 GH_TOKEN**
//   ★ 原来的断言用 `gh release view`（读公开信息 → 不需要 token）
//     → 所以这个缺失**一直存在但没暴露**
//   ★ 换成 `gh api`（因为它能看 draft Release）才暴露出来
//
// ★★ 而这类「隐式依赖」是 workflow 最容易踩的坑 ★★
//   → 一个 job 里同时用了 action 和 CLI → 两者认证方式不同
//   → 只有把两种都用上，才会发现其中一种没配 token
//
// ★ 判据：凡是 job 的 steps 里出现 `gh ` 命令，就必须有 env.GH_TOKEN
console.log('\n§15 ★ shell 里跑 gh 的 job 必须给 GH_TOKEN')

{
  const relText3 = readFileSync(join(WF_DIR, 'release.yml'), 'utf8')
  const relCode3 = stripYamlComments(relText3)

  // ★ 逐个 job 检查
  const jobBlocks = relText3.split(/\n  (?=[a-z-]+:\n)/)
  for (const block of jobBlocks) {
    const nameMatch = block.match(/^\s*([a-z-]+):\n/)
    if (!nameMatch) continue
    const jobName = nameMatch[1]!
    // ★★ 先剥掉注释行 ★★
    //   → 实测踩到：build job 的注释里写着
    //     「用 gh release view 看真实名字」—— 只是建议，不是执行
    //   → 不剥注释会误判「build job 跑 gh 却没给 token」
    const blockCode = stripYamlComments(block)
    // ★ 该 job 里有没有**真正执行**的 gh 命令
    //
    //   ★★ 不能只找 "gh " 这个子串 ★★
    //   → 实测踩到：build job 里有这么一行（在 Python 脚本的多行字符串里）
    //     `echo "- 若是 404 → ...（用 gh release view 看真实名字）"`
    //     → 那只是**打印给人看的提示文字**，不是执行 gh
    //     → 剥注释也剥不掉它（它不是 YAML 注释）
    //
    //   → 判据：gh 必须出现在**命令位置**
    //     · 行首（可能有缩进）：`gh api ...`
    //     · 或管道/命令连接之后：`... | gh api` / `&& gh api`
    const usesGh = /(?:^|\n)\s*(?:[a-z_]+=\S+\s+)?gh (api|release|workflow|run|repo)\b/m.test(
      blockCode,
    ) || /\|&?\s*gh (api|release|workflow|run|repo)\b/.test(blockCode)
    if (!usesGh) continue

    const hasToken = /GH_TOKEN:\s*\$\{\{\s*github\.token\s*\}\}/.test(block)
    check(
      `★ job「${jobName}」跑 gh 命令时给了 GH_TOKEN`,
      hasToken,
      '★ action 自带 token，但 shell 里直接跑 gh 需要 GH_TOKEN → 认证失败',
    )
  }
}

// ─────────────────────────────────────────────────────────────
// §16 ★ Release 发布前必须清掉旧资产
// ─────────────────────────────────────────────────────────────
//
// ★★★ 为什么（实测踩到）★★★
//
//   ★ Release 是按 tag **复用**的 → action-gh-release 只会**追加/覆盖同名**资产
//   ★ 实测：第一次构建产物名是「AI._0.2.0_aarch64.dmg」（中文被吞）
//     → 修好命名后重新构建 → 新产物「Local.AI.Assistant_...dmg」
//     → ★ **旧的两个残缺资产还在**（6 个资产里 2 个是坏的）
//     → 用户在 Releases 页面看到两个 dmg，会下错
//
// ★ 判据：
//   ① publish 里有「清理本 tag 的旧资产」步骤
//   ② 清理在「创建 Release」**之前**
//   ③ 清理用 gh api 且带 GH_TOKEN
console.log('\n§16 ★ Release 发布前必须清掉旧资产')

{
  const relText4 = readFileSync(join(WF_DIR, 'release.yml'), 'utf8')
  const relCode4 = stripYamlComments(relText4)

  check(
    '★ publish 里有「清理旧资产」步骤',
    /清理本 tag 的旧资产/.test(relCode4),
    '★ Release 按 tag 复用 → 旧资产不会自动消失 → 用户会下到坏的',
  )

  // ★ 清理必须在创建 Release 之前
  const cleanIdx = relCode4.indexOf('清理本 tag 的旧资产')
  const createIdx = relCode4.indexOf('- name: 创建 Release')
  check(
    '★ 清理在「创建 Release」之前',
    cleanIdx > -1 && createIdx > -1 && cleanIdx < createIdx,
    '★ 顺序反了 → 清理会删掉刚上传的资产',
  )

  check(
    '★ 清理步骤给了 GH_TOKEN（gh api 需要）',
    /GH_TOKEN:\s*\$\{\{\s*github\.token\s*\}\}/.test(
      relCode4.slice(cleanIdx, cleanIdx + 900),
    ),
  )
}

// ─────────────────────────────────────────────────────────────
// §17 ★ 注解消息长度必须在 GitHub 的限制内
// ─────────────────────────────────────────────────────────────
//
// ★★★ 为什么（实测踩到）★★★
//
//   ★ 现象：「失败详情写进注解」步骤 **success**，
//     但 API 里**一条注解都没有**
//   ★ 根因：GitHub 的注解消息上限是 **1024 字符**
//     → 我用了 3000 字节 → **整条注解被静默丢弃**
//     → 现象极具误导性：「诊断跑了，但什么信息都没产出」
//
// ★ 判据：所有 ::error / ::notice 的消息长度必须 < 1000
console.log('\n§17 ★ 注解消息长度必须在 GitHub 限制内')

{
  const ciText2 = readFileSync(join(WF_DIR, 'ci.yml'), 'utf8')
  const ciCode2 = stripYamlComments(ciText2)

  // ★ 找出所有写注解的地方，检查它们后面 pipe 到 head -c 的上限
  const annotationCalls = [...ciCode2.matchAll(/echo "::(error|notice)[^"]*"/g)]
  check(
    '★ 找到注解输出点',
    annotationCalls.length > 0,
    '★ 没有注解 → 失败不可诊断',
  )

  // ★ 对每个注解，检查消息长度是否**不可控**
  //   → 「不可控」= 消息里插入了变量或长文本（没有 head -c 兜底）
  //   → 而固定短消息（如「::notice::没有测试输出文件」）本来就不会超限
  const lines = ciCode2.split('\n')
  let overLimit: string[] = []
  for (const line of lines) {
    if (!/echo "::(error|notice)/.test(line)) continue
    // ★ 已有截断兜底 → 检查上限是否超
    //   （两种写法：head -c N 或 cut -c1-N 或 trim "$X" N）
    const m =
      line.match(/head -c (\d+)/) ??
      line.match(/cut -c1-(\d+)/) ??
      line.match(/trim "[^"]*" (\d+)/)
    if (m) {
      const limit = Number(m[1])
      if (limit > 1000) {
        overLimit.push(line.trim().slice(0, 80) + `  ← 限制 ${limit} > 1000`)
      }
      continue
    }
    // ★ 没有 head -c → 只有「消息里插了变量/长文本」才危险
    //   → 纯字面量的短消息是安全的
    const msgMatch = line.match(/::(?:error|notice)[^:]*::([^"]*)"/)
    if (!msgMatch) continue
    const msg = msgMatch[1]!
    // 消息里含变量插值或超过 100 字符 → 长度不可控 → 必须有兜底
    const hasInterpolation = msg.includes('${') || msg.includes('$(') || /\$\w/.test(msg)
    if (hasInterpolation || msg.length > 100) {
      overLimit.push(line.trim().slice(0, 80) + '  ← 消息长度不可控但没有 head -c 兜底')
    }
  }
  check(
    '★ 所有注解消息都控制在 1000 字符内',
    overLimit.length === 0,
    overLimit.length > 0
      ? `★ GitHub 注解上限 1024 字符，超限**整条注解被静默丢弃**：\n    ${overLimit.join('\n    ')}`
      : undefined,
  )
}

// ─────────────────────────────────────────────────────────────
// §18 ★ 注解必须直接写到 stdout（不能经过管道）
// ─────────────────────────────────────────────────────────────
//
// ★★★ 为什么（实测踩到，诊断改了 6 版才找到）★★★
//
//   ★ 现象：诊断步骤 **success**，但 API 里 **0 条注解**
//     → 反复怀疑「是不是 grep/正则写错了」
//     → 反复检查长度、编码、匹配模式 —— 全都没问题
//   ★ 真正的根因：`echo "::error ..." | head -c 950`
//     → echo 的 stdout **进了管道** → 被 head 消费掉了
//     → ★ GitHub 只解析**直接写到工作流 stdout** 的命令
//     → 注解根本没到 GitHub → 0 条
//     → 而步骤仍然 success → **极具误导性**
//
// ★★★ 规律：诊断要满足三个条件，缺一不可 ★★★
//   ① 能被程序取走（::error 注解，而非只写 artifact）
//   ② 包含真正的失败现场（上下文 + stderr）
//   ③ ★ 不能经过管道（管道会吃掉它）
//   ④ ★ 长度不超通道限制（1024 字符）
//
// ★ 判据：写注解的 echo 后面**不能**跟管道
console.log('\n§18 ★ 注解必须直接写到 stdout')

{
  const ciText3 = readFileSync(join(WF_DIR, 'ci.yml'), 'utf8')
  const ciCode3 = stripYamlComments(ciText3)

  const lines = ciCode3.split('\n')
  const piped: string[] = []
  for (const line of lines) {
    if (!/echo "::(error|notice)/.test(line)) continue
    // ★ echo 后面直接跟管道 → 注解会被管道吃掉
    if (/echo "::(?:error|notice)[^"]*"\s*\|/.test(line)) {
      piped.push(line.trim().slice(0, 90))
    }
  }
  check(
    '★ 注解的 echo 不接管道（否则 GitHub 收不到）',
    piped.length === 0,
    piped.length > 0
      ? `★ echo 的 stdout 进了管道 → 被消费掉 → 0 条注解：\n    ${piped.join('\n    ')}`
      : undefined,
  )

  // ★ 截断要用命令替换（结果进 echo 参数），而不是管道
  check(
    '★ 注解长度截断走命令替换（$(...)），不直接接管道',
    /\$\(printf|\$\(trim/.test(ciText3) || /trim /.test(ciText3),
    '★ 截断要在**参数里**完成，echo 的输出必须直达 stdout',
  )
}

// ─────────────────────────────────────────────────────────────
// §19 ★ Rust 测试失败也必须可诊断
// ─────────────────────────────────────────────────────────────
//
// ★★★ 为什么（实测踩到）★★★
//
//   ★ ubuntu 的 Rust job 失败（exit 101），但**看不到任何输出**
//     → cargo 的失败信息（哪个测试 panic 了、断言是什么）**只在 stderr**
//     → 而 artifact / 日志 / 摘要三条路都要额外权限
//     → 没有诊断就完全抓瞎（本轮就是这样查了好几轮）
//
// ★ 判据：
//   ① Rust 测试步骤保留完整输出到文件
//   ② 有 Rust 失败诊断步骤，用 ::error 注解（零权限门槛）
//   ③ 诊断里抓「失败测试名」与「panic 详情」
console.log('\n§19 ★ Rust 测试失败也必须可诊断')

{
  const ciText4 = readFileSync(join(WF_DIR, 'ci.yml'), 'utf8')
  const ciCode4 = stripYamlComments(ciText4)

  check(
    '★ Rust 测试保留完整输出到文件',
    /cargo test --lib[^\n]*tee/.test(ciCode4),
    '★ cargo 的失败信息在 stderr → 不留档就看不到',
  )
  check(
    '★ 有 Rust 失败诊断步骤',
    /Rust 失败诊断/.test(ciCode4),
    '★ Rust job 失败时看不到任何输出 → 只能瞎猜',
  )
  check(
    '★ Rust 诊断用注解（零权限门槛）',
    /::error title=Rust/.test(ciCode4),
  )
  check(
    '★ Rust 诊断抓「失败测试名」',
    /FAILED/.test(ciCode4) && /test result/.test(ciCode4),
    '★ 只给汇总行不够 → 要知道**哪个测试**挂了',
  )
  check(
    '★ Rust 诊断步骤用 if: failure()',
    /Rust 失败诊断[\s\S]{0,300}?if:\s*failure\(\)/.test(ciCode4),
    '★ 诊断步骤必须只在失败时跑（成功时不该产生噪声注解）',
  )
}

console.log(`\n${asserter.summary()}`)
if (asserter.counts.failed > 0) process.exit(1)
