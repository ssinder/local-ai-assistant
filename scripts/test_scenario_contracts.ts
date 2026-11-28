/**
 * ★★★★★ 通用场景契约套件 —— 遍历【所有】场景包并验证 ★★★★★
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【这个脚本解决什么问题】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★★ 第五十轮审计发现的最致命结构性债：
 *   每个新场景都要手写三套测试文件
 *   （test_<场景>.ts + e2e_<场景>.ts + e2e_<场景>_negative.ts），
 *   实测 `scripts/e2e_*.ts` 共 4792 行、大量复制粘贴。
 *   → 加一个 agent 的人力成本 = 400 行复制粘贴，**平台的边际成本没下降**。
 *
 * ★★★ 本脚本把这个成本降到 **O(1)**：
 *   自动发现 app/scenarios 下的所有场景包，自动加载、自动验证，
 *   场景包只需写一个 `contract.yaml` 声明「我期望什么」。
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【铁律：测试必须走产品那条路径】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★★★ 这里用的是**产品真正用的加载器**（`loadScenario`）
 *   + **产品真正用的声明解析**（`parseScenarioDecls`），
 *   而不是自己再读一遍 YAML。
 *   → 否则测试验的是「YAML 长得对」，产品验的是「声明能不能兑现」，
 *     两者可以一个绿一个崩（第四十六轮的教训）。
 *
 * ★★ 而且 `contract.yaml` 本身**走同一条路径**：
 *   它声明的每个期望值都要与**加载后的场景**比对 ——
 *   加载后的场景就是产品界面渲染时看到的那份。
 */

import { readdirSync, readFileSync, existsSync } from 'node:fs'
import { join, resolve } from 'node:path'

import { loadScenario } from '../app/src/orchestrator/manifest-loader.ts'
import {
  ScenarioContractChecker,
  parseScenarioContract,
  type ScenarioContract,
} from '../app/src/orchestrator/scenario-contract.ts'
import { nodeScenarioSource } from './test_host.ts'

const ROOT = resolve(import.meta.dirname, '..')
const SCENARIOS_ROOT = resolve(ROOT, 'app/scenarios')

let passed = 0
let failed = 0
const failures: string[] = []

function check(name: string, cond: boolean, detail = ''): void {
  if (cond) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    failures.push(`${name}${detail ? '\n      ' + detail : ''}`)
    console.log(`  ✗ ${name}${detail ? `\n      ${detail}` : ''}`)
  }
}

function section(title: string): void {
  console.log(`\n\x1b[1m${title}\x1b[0m`)
}

async function main(): Promise<void> {
  const source = nodeScenarioSource(SCENARIOS_ROOT)

  // ── 自动发现所有场景包 ────────────────────────────────
  //
  // ★ 与 Node 版 `ScenarioSource.listScenarioIds()` 用**同一个判据** ——
  //   过滤 `_` 前缀（`_shared` / `_templates` / `_demo-invoice` 不是场景）。
  //   → 避免「套件跑的场景集 ≠ 产品跑的场景集」。
  const scenarioIds = source.listScenarioIds
    ? await source.listScenarioIds()
    : readdirSync(SCENARIOS_ROOT, { withFileTypes: true })
        .filter((d) => d.isDirectory() && !d.name.startsWith('_'))
        .map((d) => d.name)
        .sort()

  section(`§0 场景发现（${scenarioIds.length} 个）`)
  console.log(`  场景：${scenarioIds.join('、')}`)
  check('至少发现了 1 个场景包', scenarioIds.length > 0)

  // ══════════════════════════════════════════════════════
  // §1 每个场景的通用契约
  // ══════════════════════════════════════════════════════
  for (const sid of scenarioIds) {
    section(`§1 场景「${sid}」`)

    // ── 加载（走产品那条路径）────────────────────────
    let loaded
    try {
      loaded = await loadScenario(sid, {
        source,
        scenariosRoot: SCENARIOS_ROOT,
      })
      check('场景包加载成功', true)
    } catch (e) {
      check('场景包加载成功', false, (e as Error).message)
      continue
    }

    // ── 契约声明（若存在）─────────────────────────────
    const contractPath = join(SCENARIOS_ROOT, sid, 'contract.yaml')
    let contract: ScenarioContract | undefined
    if (existsSync(contractPath)) {
      try {
        contract = parseScenarioContract(
          readFileSync(contractPath, 'utf8'),
          contractPath,
        )
        check('contract.yaml 解析成功', true)
      } catch (e) {
        check('contract.yaml 解析成功', false, (e as Error).message)
      }
    } else {
      // ★ 不是错误 —— 契约是**渐进增强**：
      //   没写契约的场景仍然跑通用检查（加载、label、技术术语）。
      //   → 但要提示，因为这意味着「新场景没享受 O(1) 的完整保护」。
      console.log('  · 没有 contract.yaml（只跑通用检查）')
    }

    // ── 跑契约检查 ───────────────────────────────────
    const result = ScenarioContractChecker.check(loaded, contract)
    const errors = result.violations.filter((v) => v.level === 'error')
    const warns = result.violations.filter((v) => v.level === 'warn')

    check(
      `契约检查通过（${result.passed} 项通过，${errors.length} 错误，${warns.length} 提醒）`,
      errors.length === 0,
      errors.map((e) => `[${e.rule}] ${e.detail}`).join('\n      '),
    )
    for (const w of warns) {
      console.log(`  · 提醒 [${w.rule}] ${w.detail.split('\n')[0]}`)
    }
  }

  // ══════════════════════════════════════════════════════
  // §1.5 守卫：每个场景都要有 mock 示例文件名
  // ══════════════════════════════════════════════════════
  //
  // ★★★★ 为什么需要这条守卫（实测踩到）：
  //   我给 summarize 场景加完后，mock 里**忘了**加它的示例文件名 →
  //   → 预览页显示「示例文件.txt」—— 而场景是「长文摘要」，
  //     用户会以为产品把文件搞混了。
  //   → ★★ 而**预览页的意义恰恰是「让人看到产品长什么样」**。
  //   → 所以这不是「mock 小瑕疵」，是「预览页失去了意义」。
  section('§1.5 每个场景都有 mock 示例文件名')
  {
    // ★★ 实测发现的**界面不一致**（第三十七轮审计）：
    //   各场景的「文件输入框标签」原本各说各话：
    //     代码文件 / 合同文件 / 论文文件 / 简历文件 / 会议转写
    //     要翻译的文档 / 要总结的文档 / CSV 表格
    //   → 用户在场景之间切换时，同一个控件**换了三种叫法**
    //     → 界面的一致性被破坏（第四十九轮的纪律）。
    //   → 统一成「**XX文件**」（文件是用户操作的对象，「文档」不如「文件」直观）。
    //
    // ★★ 判据：文件类输入的标签以「文件」结尾，或明确是**内容类型**（会议转写）。
    // ★ 用**正则**而不是 yaml 解析 ——
    //   这个脚本在 `scripts/` 下，而 `yaml` 包装在 `app/` 的 node_modules
    //   → 动态 import 解析不到（ERR_MODULE_NOT_FOUND）。
    //   → 而这里只需要「type 与 label 的配对」，正则足够。
    const inconsistent: string[] = []
    for (const sid of scenarioIds) {
      const mf = readFileSync(join(SCENARIOS_ROOT, sid, 'manifest.yaml'), 'utf8')
      const inputsBlock = mf.slice(
        mf.indexOf('\ninputs:'),
        mf.indexOf('\noutputs:') > 0 ? mf.indexOf('\noutputs:') : undefined,
      )
      // ★ 匹配「- name: … / type: file|files / label: …」
      const re = /-\s+name:[^\n]*\n(?:[^\n]*\n)*?\s+type:\s*(file|files)\s*\n(?:[^\n]*\n)*?\s+label:\s*(.+)/g
      let m: RegExpExecArray | null
      while ((m = re.exec(inputsBlock)) !== null) {
        const label = m[2]!.trim().replace(/^["']|["']$/g, '')
        if (label.length === 0) continue
        // ★ 允许两种：「XX文件」与明确的内容类型（会议转写）
        const ok = label.endsWith('文件') || label === '会议转写'
        if (!ok) inconsistent.push(`${sid}: ${label}`)
      }
    }
    check(
      '★ 文件输入框的标签统一（「XX文件」或明确的内容类型）',
      inconsistent.length === 0,
      `不一致的：${inconsistent.join('、')}\n` +
        `  → 用户在场景间切换时，同一个控件换了叫法 → 界面不一致。`,
    )
  }

  {
    // ★★★★ 实测踩到：我在 intro 里写了 `**逐张精确读出**` ——
    //   → intro 走的是 `esc()`（纯文本转义）→ **Markdown 标记原样显示**
    //   → 界面上出现「金额**逐张精确读出**、汇总由程序算」→ 用户看到星号。
    //   → ★ 而其它 9 个场景的 intro **都不用 Markdown** → 没人踩过。
    //   → 所以要**守卫**住：intro 是纯文本。
    const withMd: string[] = []
    for (const sid of scenarioIds) {
      const mf = readFileSync(join(SCENARIOS_ROOT, sid, 'manifest.yaml'), 'utf8')
      const m = mf.match(/^\s*intro:\s*(.+)$/m)
      if (m && /\*\*|`/.test(m[1]!)) withMd.push(sid)
    }
    check(
      '★ 场景的 intro 不用 Markdown（那是纯文本，会原样显示星号）',
      withMd.length === 0,
      `这些场景的 intro 带了 Markdown：${withMd.join('、')}`,
    )
  }

  {
    const mockSrc = readFileSync(join(ROOT, 'app/src/dev/mock-preview.ts'), 'utf8')
    const blockStart = mockSrc.indexOf('const SAMPLE_FILE')
    const blockEnd = mockSrc.indexOf('const sampleName')
    const sampleBlock =
      blockStart >= 0 && blockEnd > blockStart
        ? mockSrc.slice(blockStart, blockEnd)
        : ''
    // ★★ 判据要兼容**两种写法**：
    //   `'code-explain': 'x'`（带引号的键）
    //   `translate: 'x'`（JS 对象的合法简写，键不带引号）
    //   → 我第一版只查带引号的 → **误报 translate**。
    const missing = scenarioIds.filter(
      (id) => !sampleBlock.includes(`'${id}'`) && !sampleBlock.includes(`${id}:`),
    )
    check(
      `每个场景都有 mock 示例文件名（${scenarioIds.length} 个场景）`,
      missing.length === 0,
      `缺：${missing.join('、')}\n` +
        `  → 预览页会显示「示例文件.txt」—— 与场景不符。\n` +
        `  → 预览页的意义是「让人看到产品长什么样」，显示错文件 = 失去意义。`,
    )
  }

  // ══════════════════════════════════════════════════════
  // §2 套件自身的元保证
  // ══════════════════════════════════════════════════════
  section('§1.8 数字规则不许各场景各写一遍')
  {
    // ★★★★ 第三十七轮：审计发现「数字必须原样保留」这条规则在
    //   **4 个场景各写一遍**（translate / email-polish / summarize ×3 /
    //   invoice-booking）→ 而且**每个的判据都略有不同**。
    //   → 同一份语义**多个真相源** → 必然漂移（第四十七轮的审计结论）。
    //
    // ★★ 收敛后的形态：
    //   共享库 `app/src/orchestrator/numbers.ts` 提供
    //     extractNumbers / isMeaningfulNumber / findMissingNumbers / findExtraNumbers
    //   → 通过 `RULE_SCOPE` 注入给业务规则（规则是 `new Function` 编译的，不能 import）
    //   → 场景工具可直接 import 同一份实现
    //
    // ★★ 判据：场景的 YAML 里**不许再出现**手写的数字提取正则
    //   → 有人再写一份 → 立刻被抓到。
    const offenders: string[] = []
    for (const sid of scenarioIds) {
      const mf = readFileSync(join(SCENARIOS_ROOT, sid, 'manifest.yaml'), 'utf8')
      // ★ 只看**规则代码**部分（`check: |` 之后）
      const ruleBlocks = mf.split('check: |').slice(1)
      for (const blk of ruleBlocks) {
        // ★ 手写数字提取的特征：`.match(/...数字正则...)`
        if (/\.match\(\/[^)]*\\d/.test(blk)) {
          offenders.push(sid)
          break
        }
      }
    }
    check(
      '★ 场景规则不手写数字提取（用共享的数字规则库）',
      offenders.length === 0,
      `这些场景手写了数字提取：${[...new Set(offenders)].join('、')}\n` +
        `  → 同一份语义多个真相源 → 必然漂移。\n` +
        `  → 用共享库：findMissingNumbers / findExtraNumbers / extractNumbers。`,
    )
  }

  section('§2 套件自身的元保证')

  check(
    '每个场景都有 contract.yaml',
    scenarioIds.every((sid) => existsSync(join(SCENARIOS_ROOT, sid, 'contract.yaml'))),
    scenarioIds
      .filter((sid) => !existsSync(join(SCENARIOS_ROOT, sid, 'contract.yaml')))
      .map((sid) => `缺：${sid}/contract.yaml`)
      .join('\n      '),
  )

  // ── 判决性实验：套件必须真的会红 ───────────────────
  //
  // ★★★★ 这是本脚本**最关键**的一段 ——
  //   一个「永远绿」的契约套件 = 没有套件。
  //   → 必须构造一个**故意违规**的场景包，
  //     确认检查器**真的会判失败**，然后确认它被隔离掉。
  //
  // ★★ 做法：造一个临时场景包（声明了产出物但没有步骤产出它），
  //   跑检查器 → 断言**它被拦下了**。
  //   → 临时包建在系统临时目录，不污染仓库。
  section('§3 判决性实验：契约套件必须真的会红')
  {
    const { mkdtempSync, rmSync, mkdirSync, writeFileSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const tmpRoot = mkdtempSync(join(tmpdir(), 'scenario-contract-'))
    try {
      // 造一个「声明了产出物但没有步骤产出」的场景
      const badDir = join(tmpRoot, 'bad-scenario')
      mkdirSync(badDir, { recursive: true })
      writeFileSync(
        join(badDir, 'manifest.yaml'),
        [
          'id: bad-scenario',
          'name: 坏场景',
          'version: 1.0.0',
          'triggers: [测试]',
          'privacy: local-only',
          'ui:',
          '  tab: 测试',
          '  title: 测试',
          '  runLabel: 开始',
          'inputs:',
          '  - name: file',
          '    type: file',
          '    label: 文件',
          '    accept: [".txt"]',
          'outputs:',
          '  - name: never_produced',
          '    label: 不会出现的产出',
          '    file: 结果.txt',
          '    kind: text',
          'steps:',
          '  - id: only_step',
          '    label: 只有一步',
          '    type: script',
          '    tool: read_file',
          '    args:',
          '      path: "{{input.file}}"',
          '    output: something_else',
          '',
        ].join('\n'),
        'utf8',
      )

      const tmpSource = nodeScenarioSource(tmpRoot)

      // ★★★★ 注意：加载期**已经**会拦下这个场景（产出名对不上）
      //   → 这本身是正确的（双重防线：加载期 + 契约期）。
      //   → 但判决性实验要验的是「**契约检查器自己**会不会抓」，
      //     所以必须**绕过加载期** —— 直接构造一个已加载的场景对象。
      //
      // ★★★ 为什么不能只测加载期：
      //   加载期拦 = 第一道防线有效；
      //   契约期也抓 = 第二道防线**独立**有效。
      //   两者独立 → 「换个入口就绕过」不成立。
      let loadRejected = false
      try {
        await loadScenario('bad-scenario', {
          source: tmpSource,
          scenariosRoot: tmpRoot,
        })
      } catch {
        loadRejected = true
      }
      check(
        '加载期就拦下「产出名对不上」（第一道防线）',
        loadRejected,
        '加载期没拦 → 说明死声明能一路走到产品',
      )

      // ── 第二道防线：契约检查器**独立**抓 ──────────
      const badLoaded = {
        dir: badDir,
        manifest: {
          id: 'bad-scenario',
          name: '坏场景',
          version: '1.0.0',
          triggers: ['测试'],
          privacy: 'local-only' as const,
          ui: { tab: '测试', title: '测试', runLabel: '开始' },
          inputs: [
            { name: 'file', type: 'file' as const, label: '文件', accept: ['.txt'] },
          ],
          outputs: [
            {
              name: 'never_produced',
              label: '不会出现的产出',
              file: '结果.txt',
              kind: 'text' as const,
            },
          ],
          steps: [
            {
              id: 'only_step',
              label: '只有一步',
              type: 'script' as const,
              tool: 'read_file',
              args: { path: '{{input.file}}' },
              output: 'something_else',
            },
          ],
        },
        steps: [
          {
            id: 'only_step',
            label: '只有一步',
            type: 'script' as const,
            tool: 'read_file',
            args: { path: '{{input.file}}' },
            output: 'something_else',
          },
        ],
      }

      const r = ScenarioContractChecker.check(badLoaded as never)
      const caughtDead = r.violations.some((v) => v.rule.includes('死声明'))
      check(
        '契约检查器能独立抓出「声明了产出物却没人生产」（死声明）',
        caughtDead,
        `实际判出的问题：${r.violations.map((v) => v.rule).join('、') || '（无）'}`,
      )

      // ★ 反向验证：把死声明去掉后，必须**不再**报这个问题
      //   → 证明这个断言不是「恒真」
      const goodLoaded = {
        ...badLoaded,
        manifest: { ...badLoaded.manifest, outputs: [] },
      }
      const r2 = ScenarioContractChecker.check(goodLoaded as never)
      const stillCaught = r2.violations.some((v) => v.rule.includes('死声明'))
      check(
        '反向验证：去掉死声明后该项不再报错（证明断言不恒真）',
        !stillCaught,
        `去掉后仍报死声明：${r2.violations.filter((v) => v.rule.includes('死声明')).map((v) => v.detail).join('\n')}`,
      )

      // ★★★ 第三道验证：技术术语黑名单不是恒真
      {
        const withTerm = {
          ...goodLoaded,
          manifest: {
            ...goodLoaded.manifest,
            ui: { tab: '测试', title: '使用 token 统计', runLabel: '开始' },
          },
        }
        const r3 = ScenarioContractChecker.check(withTerm as never)
        check(
          '反向验证：界面文案里塞进技术术语会被抓（证明术语检查不恒真）',
          r3.violations.some(
            (v) => v.level === 'error' && v.rule.includes('技术术语'),
          ),
          `实际判出的问题：${r3.violations.map((v) => v.rule).join('、') || '（无）'}`,
        )
      }

      // ★★★★ 第四道验证：「恒成立的约束」必须被抓 ★★★★
      //
      //   ★ 这是第五十轮新增守卫的判决性实验 ——
      //   「空承诺」的第二种形态：**约束存在但永远不触发**。
      //   实测踩到：四个场景都写 `backends: [cuda, vulkan, metal, cpu]`
      //   （全部四个后端）→ 约束**恒成立** → 但作者以为做了限制。
      {
        const allExcluded = {
          ...goodLoaded,
          manifest: {
            ...goodLoaded.manifest,
            excludeBackends: ['cuda', 'vulkan', 'metal', 'cpu'],
          },
        }
        const r4 = ScenarioContractChecker.check(allExcluded as never)
        check(
          '反向验证：排除全部后端会被抓（防「恒成立的约束」）',
          r4.violations.some(
            (v) => v.level === 'error' && v.rule.includes('恒成立'),
          ),
          `实际判出的问题：${r4.violations.map((v) => v.rule).join('、') || '（无）'}`,
        )
      }

      // ★ 第五道验证：真实的排除列表**不该**被抓（防过度拦截）
      {
        const realExclude = {
          ...goodLoaded,
          manifest: {
            ...goodLoaded.manifest,
            excludeBackends: ['cpu'],
          },
        }
        const r5 = ScenarioContractChecker.check(realExclude as never)
        check(
          '反向验证：只排除 cpu 是合法约束（防过度拦截）',
          !r5.violations.some((v) => v.rule.includes('恒成立')),
          `被误判为：${r5.violations.filter((v) => v.rule.includes('恒成立')).map((v) => v.detail).join('\n')}`,
        )
      }
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true })
    }
  }

  // ══════════════════════════════════════════════════════
  // 汇总
  // ══════════════════════════════════════════════════════
  console.log(`\n${'─'.repeat(60)}`)
  console.log(`通过 ${passed} 项，失败 ${failed} 项`)
  if (failures.length > 0) {
    console.log(`\n失败明细：`)
    for (const f of failures) console.log(`  ✗ ${f}`)
  }
  console.log('─'.repeat(60))
  if (failed > 0) process.exit(1)
}

main().catch((e) => {
  console.error('契约套件崩溃：', e)
  process.exit(1)
})
