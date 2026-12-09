/**
 * ★★★★★ 守卫：一键安装脚本的正确性（第五十三轮新增）★★★★★
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【要守什么】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★ 为什么安装脚本必须单独守：
 *
 *   安装脚本是**分发漏斗的最上游** —— 用户还没装上，就先被执行了。
 *   → 它的失败是「第一印象级」的：一次失败 = 一个流失用户 + 一条差评。
 *   → 而且它**跑在别人的机器上**，本地 CI 不会自动发现它坏了。
 *
 * ★★ 三类高危盲区（本守卫逐个堵）：
 *
 *   盲区 ① **两个脚本行为漂移**
 *     install.sh 与 install.ps1 是同一套安装流程的两份实现。
 *     → 只改一个 = macOS 用户和 Windows 用户装出来的东西不一样。
 *     → 用户会在 issue 里说「文档说的和实际不符」→ 信任崩塌。
 *
 *   盲区 ② **资产名硬编码**
 *     Tauri 的产物名由 productName + 版本 + target 拼成，
 *     而本项目 productName 是中文「本地 AI 助手」→ 文件名带中文与空格。
 *     → 一旦硬编码 asset 名，Release 一改命名规则就全线装不上。
 *     → 正确解法：**运行时向 GitHub 要真实资产清单**，按后缀匹配挑。
 *     → 本守卫断言「脚本里不许出现硬编码的资产名」。
 *
 *   盲区 ③ **文档与脚本脱节**
 *     README 说「一条命令装好」，脚本里却没有对应命令 → 承诺落空。
 *     → 守卫断言 README 提到的安装命令在脚本里真的存在。
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【判据设计】
 * ═══════════════════════════════════════════════════════════════════
 *
 *   ★ 核心原则：**检查脚本的结构性不变量，而不是逐行比对内容**。
 *     → 逐行比对 = 脚本一改就红 → 守卫变成噪音 → 没人看。
 *     → 结构性不变量（关键步骤存在 / 不硬编码资产名 / 两边步骤对齐）
 *       = 脚本怎么重构都不会假红，真坏了必红。
 */

import { readFileSync, existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createAsserter } from './test_assert.ts'

const ROOT = resolve(import.meta.dirname, '..')

const asserter = createAsserter()
const check = asserter.check

// ─────────────────────────────────────────────────────────────
// §1 脚本存在且非空
// ─────────────────────────────────────────────────────────────

console.log('\n§1 安装脚本存在性')

const shPath = join(ROOT, 'install.sh')
const psPath = join(ROOT, 'install.ps1')

check('install.sh 存在', existsSync(shPath), '★ 分发漏斗最上游的文件不见了')
check('install.ps1 存在', existsSync(psPath), '★ Windows 用户没有一键安装路径')

if (!existsSync(shPath) || !existsSync(psPath)) {
  console.log(`\n${asserter.summary()}`)
  if (asserter.counts.failed > 0) process.exit(1)
  process.exit(0)
}

const sh = readFileSync(shPath, 'utf8')
const ps = readFileSync(psPath, 'utf8')

check(
  'install.sh 内容非空',
  sh.length > 500,
  `实测 ${sh.length} 字符 —— 可能是空壳`,
)
check(
  'install.ps1 内容非空',
  ps.length > 500,
  `实测 ${ps.length} 字符 —— 可能是空壳`,
)

// ─────────────────────────────────────────────────────────────
// §2 盲区 ②：资产名不许硬编码
// ─────────────────────────────────────────────────────────────

console.log('\n§2 资产名不得硬编码')

// ★★★ 判据：脚本必须**向 GitHub 要资产清单**，而不是写死文件名。
//   → 关键证据是它用了 releases/latest 的 API 并解析 browser_download_url。
for (const [name, src] of [['install.sh', sh], ['install.ps1', ps]] as const) {
  check(
    `${name} 从 GitHub API 取资产清单`,
    /browser_download_url|releases\/latest/.test(src),
    '★ 硬编码资产名 = Release 一改命名规则就全线装不上',
  )
  check(
    `${name} 解析真实资产清单`,
    /browser_download_url/.test(src),
    '★ 没有解析 browser_download_url → 拿不到真实文件名',
  )
}

// ★ 反向检查：不允许出现「看起来像硬编码产物名」的字符串
//   （形如 xxx_0.1.1_aarch64.dmg / local-ai-assistant_1.0.0.dmg）
const hardcodedAssetPattern =
  /[\w\u4e00-\u9fa5-]+_\d+\.\d+\.\d+_(aarch64|x86_64|arm64|x64)\.(dmg|exe|AppImage)/i
check(
  'install.sh 没有硬编码版本化产物名',
  !hardcodedAssetPattern.test(sh),
  '★ 匹配到硬编码产物名 → 换版本就装不上',
)
check(
  'install.ps1 没有硬编码版本化产物名',
  !hardcodedAssetPattern.test(ps),
  '★ 匹配到硬编码产物名 → 换版本就装不上',
)

// ─────────────────────────────────────────────────────────────
// §3 关键步骤必须存在（三个脚本都要有的核心能力）
// ─────────────────────────────────────────────────────────────

console.log('\n§3 核心步骤齐备')

const mustHaveSh: Array<[string, RegExp, string]> = [
  ['平台检查', /uname -s/, '没有平台检查 → 会在不支持的系统上装到一半崩'],
  ['架构检查', /uname -m/, '没有架构检查 → 下载错架构的包'],
  ['版本解析', /releases\/latest/, '拿不到版本 → 不知道装哪个'],
  ['模型下载', /huggingface\.co/, '没下模型 → 用户装完发现跑不起来'],
  ['SHA-256 校验', /sha|SHA/i, '模型没校验 → 损坏模型会静默产生垃圾输出'],
  ['自检步骤', /diagnose/, '没有自检 → 用户不知道下一步做什么'],
  ['卸载说明', /卸载|uninstall/i, '没告诉用户怎么卸载 → 体验不完整'],
  ['不装后台服务', /不装后台服务|不写启动项/, '必须显式承诺零残留 —— 这是隐私定位的一部分'],
]

for (const [label, re, why] of mustHaveSh) {
  check(`install.sh 含「${label}」`, re.test(sh), `★ ${why}`)
}

const mustHavePs: Array<[string, RegExp, string]> = [
  ['平台检查', /Windows_NT|IsWindows/, '没有平台检查 → 会在非 Windows 上崩'],
  ['架构检查', /PROCESSOR_ARCHITECTURE/, '没有架构检查 → 下载错架构的包'],
  ['版本解析', /releases\/latest/, '拿不到版本 → 不知道装哪个'],
  ['模型下载', /huggingface\.co/, '没下模型 → 用户装完发现跑不起来'],
  ['自检步骤', /diagnose/, '没有自检 → 用户不知道下一步做什么'],
  ['卸载说明', /卸载/, '没告诉用户怎么卸载 → 体验不完整'],
  ['静默安装', /\/S/, '没有静默安装标志 → 用户要点一堆下一步'],
]

for (const [label, re, why] of mustHavePs) {
  check(`install.ps1 含「${label}」`, re.test(ps), `★ ${why}`)
}

// ─────────────────────────────────────────────────────────────
// §4 盲区 ①：两个脚本的关键步骤必须对齐
// ─────────────────────────────────────────────────────────────

console.log('\n§4 两个脚本步骤对齐')

// ★★ 判据：同一个「能力名」，两个脚本都要实现。
//   → 新增能力时只改一边 → 这里变红 → 强制补齐。
const capabilityMarkers: Array<[string, RegExp, RegExp]> = [
  ['下载模型', /huggingface\.co/, /huggingface\.co/],
  ['取版本号', /releases\/latest/, /releases\/latest/],
  ['跑自检', /diagnose/, /diagnose/],
  ['卸载指引', /卸载/, /卸载/],
  ['跳过模型开关', /SkipModel|skip-model/, /SkipModel|skip-model/],
  ['自定义安装目录', /--prefix|Prefix/, /--prefix|Prefix/],
]

for (const [label, reSh, rePs] of capabilityMarkers) {
  check(
    `能力「${label}」两个脚本都实现了`,
    reSh.test(sh) && rePs.test(ps),
    `★ 两边不一致 → 用户在不同平台装出不同的东西`,
  )
}

// ★★ 隐含的对齐项：两个脚本的默认模型必须与**共享目录**一致
//
// ★★★ 2026-12-09 修正（这次改造抓到的假绿）★★★
//
//   原来的判据是硬编码 `Qwen/Qwen3.5-2B-GGUF` 与 `qwen3.5-2b-q4km.gguf`，
//   而**那个仓库根本不存在**（HF API 返回 Repository not found）——
//   守卫却一直是绿的：它匹配到的是注释里的那串字。
//   → 判据必须**锁定到真相源**（model-catalog.json），而不是硬编码字面量，
//     更不能靠「文件里出现过这串字」这种会被注释骗过的匹配。
const catalog = JSON.parse(
  readFileSync(resolve(ROOT, 'app/src/orchestrator/model-catalog.json'), 'utf8'),
) as { recommendedId: string; models: Array<{ id: string; repo: string; file: string; sha256: string }> }
const recModel = catalog.models.find((m) => m.id === catalog.recommendedId)
check('目录里有推荐模型', () => Boolean(recModel), '★ recommendedId 指向不存在的模型')

if (recModel) {
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  // ★ 只认**赋值语句**（行首），注释里出现不算
  const shRepo = new RegExp(`^DEFAULT_MODEL_REPO="${esc(recModel.repo)}"`, 'm').test(sh)
  const psRepo = new RegExp(`^\\s*\\[string\\]\\$ModelRepo = '${esc(recModel.repo)}'`, 'm').test(ps)
  check(
    '两个脚本默认模型仓库与目录一致',
    shRepo && psRepo,
    `★ 脚本必须下载目录里的真实仓库 ${recModel.repo}（不一致 = 用户下不到模型）`,
  )

  const shFile = new RegExp(`^DEFAULT_MODEL_FILE="${esc(recModel.file)}"`, 'm').test(sh)
  const psFile = new RegExp(`^\\s*\\[string\\]\\$ModelFile = '${esc(recModel.file)}'`, 'm').test(ps)
  check(
    '两个脚本默认模型文件名与目录一致',
    shFile && psFile,
    `★ 脚本必须下载目录里的真实文件 ${recModel.file}`,
  )

  const shSha = new RegExp(`^DEFAULT_MODEL_SHA="${esc(recModel.sha256)}"`, 'm').test(sh)
  const psSha = new RegExp(`^\\s*\\[string\\]\\$ModelSha\\s*= '${esc(recModel.sha256)}'`, 'm').test(ps)
  check(
    '两个脚本都带上钉死的 SHA-256',
    shSha && psSha,
    '★ 没有 SHA 就没有完整性校验（分段下载损坏只有 SHA 能查）',
  )

  check(
    '★ 脚本不再指向那个不存在的仓库',
    !/^DEFAULT_MODEL_REPO="Qwen\/Qwen3\.5-2B-GGUF"/m.test(sh) &&
      !/^\s*\[string\]\$ModelRepo = 'Qwen\/Qwen3\.5-2B-GGUF'/m.test(ps),
    '★ 该仓库已确认不存在（HF API: Repository not found）',
  )
}

// ─────────────────────────────────────────────────────────────
// §5 隐私承诺在脚本里也成立（不许悄悄联网拉文档）
// ─────────────────────────────────────────────────────────────

console.log('\n§5 脚本的隐私边界')

for (const [name, src] of [['install.sh', sh], ['install.ps1', ps]] as const) {
  // ★ 只允许三类联网：GitHub（拿应用）、HuggingFace（拿模型）、GitHub Pages（项目自己的文档站）
  const urls = [...src.matchAll(/https?:\/\/[^\s"')]+/g)].map((m) => m[0])
  const bad = urls.filter((u) => {
    return !(
      /github\.com|githubusercontent\.com|huggingface\.co|api\.github\.com/.test(u) ||
      // ★ 项目自己的 GitHub Pages 文档站 —— 属于「自己人」
      /ssinder\.github\.io/.test(u)
    )
  })
  check(
    `${name} 只访问 GitHub 与 HuggingFace`,
    bad.length === 0,
    `★ 出现第三方域名：${[...new Set(bad)].join(', ')} → 安装过程不该碰任何别的服务器`,
  )
}

// ─────────────────────────────────────────────────────────────
// §6 README 与脚本对齐（文档承诺 = 脚本能力）
// ─────────────────────────────────────────────────────────────

console.log('\n§6 README 与脚本对齐')

const readme = readFileSync(join(ROOT, 'README.md'), 'utf8')

check(
  'README 提到了一键安装',
  /install\.sh|一键安装/.test(readme),
  '★ README 没提一键安装 → 用户不知道有这条捷径',
)
check(
  'README 提到 Windows 用 install.ps1',
  /install\.ps1/.test(readme),
  '★ README 没提 Windows 安装脚本 → Windows 用户以为只能源码编译',
)

console.log('\n§7 收尾')

// ─────────────────────────────────────────────────────────────
// §8 ★ 产物名必须可用（不能是吞掉中文的残缺名）
// ─────────────────────────────────────────────────────────────
//
// ★★★ 为什么这条重要（实测踩到）★★★
//
//   实际产出的 asset 名是：
//     `AI._0.2.0_aarch64.dmg`        ← ★ 应该是「本地 AI 助手_0.2.0_aarch64.dmg」
//     `AI._0.2.0_x64-setup.exe`
//
//   ★ 根因：Tauri 的 `mainBinaryName` 默认取 productName 的**首字母**
//     而 productName 是中文「本地 AI 助手」→ 切分后只剩 "AI."
//     → 中文和空格被吞 → 文件名变成残缺的 "AI._0.2.0_aarch64.dmg"
//
//   ★★★ 后果 ★★★
//     · 用户在 Releases 页面看到的是看不懂的文件名
//     · install.sh 虽然按后缀（aarch64/x64）还能匹配上，但** fragile**
//     · 更糟：不同平台/版本可能产生不同的残缺名 → 匹配规则会飘
//
// ★ 修法：显式设 mainBinaryName 为英文
//   → 产物名变成 local-ai-assistant_0.2.0_aarch64.dmg（稳定、可读、可匹配）
console.log('\n§8 ★ 产物名必须可用')

{
  const confPath = join(ROOT, 'app', 'src-tauri', 'tauri.conf.json')
  check('tauri.conf.json 存在', existsSync(confPath))

  if (existsSync(confPath)) {
    const conf = JSON.parse(readFileSync(confPath, 'utf8')) as Record<string, unknown>
    const mainBinaryName = conf['mainBinaryName'] as string | undefined

    check(
      '★ tauri.conf 显式声明 mainBinaryName',
      typeof mainBinaryName === 'string' && mainBinaryName.length > 0,
      '★ 它管 app 内的可执行文件名（app/Contents/MacOS/…）',
    )

    if (typeof mainBinaryName === 'string') {
      check(
        '★ mainBinaryName 是纯 ASCII',
        /^[a-zA-Z0-9._-]+$/.test(mainBinaryName),
        `★ 实测「${mainBinaryName}」→ 产物名会含中文/空格，在各处（脚本、URL、文件名）都易出问题`,
      )
    }

    // ★★★ productName 才是安装包名的来源 ★★★
    //
    //   ★★ 实测踩到（查 Tauri v2 官方配置文档确认）★★：
    //     · **productName** → macOS: 决定 .app 与 .dmg 的名字
    //                        → Windows: 决定安装包名与安装目录
    //     · **mainBinaryName** → 只改 app **内部**的可执行文件名
    //       → **不影响**安装包名！
    //
    //   ★ 而 productName 是中文「本地 AI 助手」时，Tauri 的
    //     「取首字母」逻辑会把它变成 "AI." → 产物名残缺
    //     → 实测产物名：`AI._0.2.0_aarch64.dmg`（中文与空格被吞）
    //
    //   ★ 正确解法：productName 用英文，中文显示名放 bundle.macOS.bundleName
    const productName = conf['productName'] as string | undefined
    check(
      '★ productName 是纯 ASCII（它决定安装包名）',
      typeof productName === 'string' && /^[a-zA-Z0-9 ._-]+$/.test(productName),
      `★ 实测「${productName}」→ 中文会被 Tauri 的取首字母逻辑吞成「AI.」`,
    )

    // ★ 中文显示名仍要保留 —— 用户在 macOS 上看到的应该是中文
    const macBundle = (conf['bundle'] as Record<string, unknown> | undefined)?.[
      'macOS'
    ] as Record<string, unknown> | undefined
    check(
      '★ macOS 的 bundleName 是中文（用户在访达里看到的中文名）',
      typeof macBundle?.['bundleName'] === 'string' &&
        /[\u4e00-\u9fa5]/.test(macBundle['bundleName'] as string),
      '★ productName 改英文后，中文名要靠 bundleName 保住',
    )
  }

  // ★ install.sh 必须按后缀匹配，而不是按完整文件名（中文名会变）
  const shSrc = readFileSync(shPath, 'utf8')
  check(
    '★ install.sh 按架构后缀匹配资产（不硬编码完整文件名）',
    /aarch64|arm64/.test(shSrc) && /x64|intel/.test(shSrc),
    '★ 完整文件名会随版本号变 → 只能按后缀匹配',
  )
}

// ─────────────────────────────────────────────────────────────
// §9 ★ 安装脚本的实测踩坑必须守住
// ─────────────────────────────────────────────────────────────
//
// ★★★ 判据 ①：hdiutil attach 不能用 -quiet ★★★
//
//   ★ 实测踩到：`-quiet` 抑制了 hdiutil 的输出，
//     而挂载点路径正是在输出里 → grep 拿不到 → 「挂载 dmg 失败」
//     → ★ 但 dmg 明明挂载成功了（手动跑能挂上）
//     → 表现为「安装失败」，但真实原因只是取不到路径
//
// ★★★ 判据 ②：下载要有重试 + HTTP/1.1 回退 ★★★
//
//   ★ 实测踩到：GitHub release 的 CDN 在 HTTP/2 下偶发分帧错误 / 502
//     → 而这是**分发漏斗最上游** → 失败 = 用户第一步就放弃
//   → 与 setup_sidecar_binaries.py 用同一套策略
console.log('\n§9 ★ 安装脚本的实测踩坑')

{
  check(
    '★ install.sh 不用 hdiutil -quiet（它会抑制挂载点输出）',
    !/hdiutil attach[^\n]*-quiet/.test(sh),
    '★ 挂载点路径在 hdiutil 的输出里 → -quiet 会让脚本以为挂载失败',
  )
  check(
    '★ install.sh 从 hdiutil 输出里取挂载点',
    /hdiutil attach[\s\S]{0,200}?grep -o '\/Volumes\//.test(sh),
  )
  check(
    '★ install.sh 的下载有重试',
    /--retry/.test(sh),
    '★ 这是分发漏斗最上游 → 一次网络抖动 = 一个流失用户',
  )
  check(
    '★ install.sh 的下载有 HTTP/1.1 回退',
    /--http1\.1/.test(sh),
    '★ GitHub release 的 CDN 在 HTTP/2 下偶发分帧错误',
  )
  check(
    '★ install.sh 优先装到 /Applications（并记住实际路径）',
    /\/Applications\//.test(sh) && /APP_PATH=/.test(sh),
    '★ 提示必须说**实际装到哪**，不能想当然',
  )}

console.log(`\n${asserter.summary()}`)
if (asserter.counts.failed > 0) process.exit(1)
