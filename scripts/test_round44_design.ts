/**
 * ★★★★★ 第四十四轮：三个设计模式的行为级测试 ★★★★★
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【本轮验什么】
 * ═══════════════════════════════════════════════════════════════════
 *
 * 第四十三轮调研出了 5 个值得抄的模式，本轮实现了剩下 3 个：
 *
 *   ① **文件卡片 + 6 态状态机**（抄 LobeChat `UploadStatus.tsx` + OWUI `FileItem.svelte`）
 *      → 原来「还没选 / 路径太长 / 格式不支持 / 授权失败」四种状态
 *        压在同一个 readonly input 里，后三种**根本表达不了**
 *   ② **单行 shimmer + 两段式分区**（抄 OWUI `app.css` + Cursor 首页）
 *      → 原来显示的是**模型原始输出**（JSON 碎片）→ 对用户是噪音
 *   ③ **权限徽标常驻**（抄 Cursor Run Modes）
 *      → 「只读授权目录」从**静态文字**变成**会变的状态**
 *
 * ★★★ 本文件的核心命题：
 *   这三个改动**都不会让任何现有测试变红** ——
 *   界面照样能显示，场景照样能跑。
 *   → 必须把「用户能知道状态」变成**可执行断言**。
 */

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import {
  buildFileCardView,
  checkAccepted,
  fileStateBlocksRun,
  humanSize,
  type FileState,
} from '../app/src/ui/file-state.ts'
import { buildPermissionBadge } from '../app/src/ui/permission-badge.ts'
import { formatDownloadSize } from '../app/src/orchestrator/auto-setup.ts'
import { buildRunStatusView, progressItemClass } from '../app/src/ui/run-status.ts'
import type { ScenarioProgress } from '../app/src/orchestrator/scenario-bridge.ts'
import { extname } from '../app/src/orchestrator/paths.ts'

const ROOT = resolve(import.meta.dirname, '..')
const APP_SRC = resolve(ROOT, 'app/src')

let pass = 0
let fail = 0

function check(name: string, cond: boolean, detail = ''): void {
  if (cond) {
    pass++
    console.log(`  ✓ ${name}`)
  } else {
    fail++
    console.log(`  ✗ ${name}${detail ? `\n      ${detail}` : ''}`)
  }
}

function section(title: string): void {
  console.log(`\n=== ${title} ===`)
}

// ══════════════════════════════════════════════════════════════
// 1. 扩展名判定（paths.ts 的唯一真相源）
// ══════════════════════════════════════════════════════════════

section('1. 扩展名判定')

{
  check('★★ 普通文件', extname('/a/b/简历.txt') === '.txt', extname('/a/b/简历.txt'))
  check('★★ 大写扩展名被归一', extname('/a/B.TXT') === '.txt', extname('/a/B.TXT'))
  check('★★ 双扩展名取最后一个', extname('报告.v2.txt') === '.txt', extname('报告.v2.txt'))
  check('★★ 没有扩展名', extname('/a/b/简历') === '', extname('/a/b/简历'))
  check('★★ 前导点不算扩展名', extname('/a/.gitignore') === '', extname('/a/.gitignore'))
  check('★★ Windows 路径', extname('C:\\docs\\简历.docx') === '.docx', extname('C:\\docs\\简历.docx'))
}

// ══════════════════════════════════════════════════════════════
// 2. 文件卡片的 6 态
// ══════════════════════════════════════════════════════════════

section('2. 文件卡片状态机')

{
  // ── 空态 ──
  const empty = buildFileCardView('', ['.txt'])
  check('★★ 空路径 → empty 态', empty.state === 'empty', empty.state)
  check('★★ 空态没有文件名', empty.fileName === '')
  check('★★ 空态可以选文件', empty.canPick === true)

  // ── 正常 ──
  const ready = buildFileCardView('/Users/x/我的简历.docx', ['.txt', '.docx'], { sizeBytes: 12400 })
  check('★★★ 正常文件 → ready 态', ready.state === 'ready', ready.state)
  check('★★★ 只显示文件名（不含目录）', ready.fileName === '我的简历.docx', ready.fileName)
  // ★ 第四十九轮：「Word 文档」→「Word 文件」
  //   （产品原则：用户熟悉的是「Word 文件」，不是「Word 文档」这种格式名）
  check('★★ 类型标签是中文且用用户熟悉的说法', ready.typeLabel === 'Word 文件', ready.typeLabel)
  // ★ 第四十七轮：字节格式化统一到 **1000 进制**（与下载体积、厂商标称一致）
  //   12400 字节 = 12.4 KB → 两位小数 → "12.40 KB"
  check('★★ 大小是人类可读的', ready.sizeLabel === '12.40 KB', ready.sizeLabel)
  check('★★ ready 不阻塞运行', !fileStateBlocksRun('ready'))

  // ── 格式不支持 ──
  const bad = buildFileCardView('/Users/x/扫描件.pdf', ['.txt', '.docx'])
  check('★★★ 格式不符 → unsupported 态', bad.state === 'unsupported', bad.state)
  check('★★★ 错误信息点名了不支持的格式', (bad.message ?? '').includes('.pdf'), bad.message)
  check('★★★ 错误信息告诉用户该选什么', (bad.message ?? '').includes('.txt'), bad.message)
  check('★★★ unsupported 阻塞运行', fileStateBlocksRun('unsupported'))

  // ── 文件不存在 ──
  const missing = buildFileCardView('/Users/x/简历.txt', ['.txt'], { state: 'missing' })
  check('★★★ 文件不存在 → missing 态', missing.state === 'missing', missing.state)
  check('★★★ missing 阻塞运行', fileStateBlocksRun('missing'))

  // ── 授权中 / 授权失败 ──
  const granting = buildFileCardView('/Users/x/简历.txt', ['.txt'], { state: 'granting' })
  check('★★★ 授权中 → granting 态', granting.state === 'granting', granting.state)
  check('★★★ granting 有提示文字', !!granting.message, granting.message)

  const denied = buildFileCardView('/Users/x/简历.txt', ['.txt'], { state: 'denied' })
  check('★★★ 授权失败 → denied 态', denied.state === 'denied', denied.state)
  check('★★★ denied 阻塞运行', fileStateBlocksRun('denied'))

  // ── 格式判定的边界 ──
  check('★★ 不限格式时没有拒绝', checkAccepted('/a/b.pdf', undefined) === null)
  check('★★ 空 accept 数组不拒绝', checkAccepted('/a/b.pdf', []) === null)
  check('★★ 没有扩展名时给出理由',
    (checkAccepted('/a/b', ['.txt']) ?? '').includes('扩展名'),
    checkAccepted('/a/b', ['.txt']))
  check('★★ 大写扩展名也能匹配', checkAccepted('/a/B.TXT', ['.txt']) === null)
}

// ══════════════════════════════════════════════════════════════
// 3. 文件大小格式化
// ══════════════════════════════════════════════════════════════

section('3. 文件大小')

{
  // ★ 第四十七轮：口径统一到 **1000 进制**（原来 humanSize 是 1024 进制）
  check('★★ 字节', humanSize(512) === '512 B', humanSize(512))
  check('★★ KB', humanSize(2048) === '2.05 KB', humanSize(2048))
  check('★★ MB', humanSize(5 * 1000 * 1000) === '5 MB', humanSize(5 * 1000 * 1000))
  check('★★ 负数返回空', humanSize(-1) === '')
  check('★★ 非有限数返回空', humanSize(NaN) === '')
  // ★★★ 与下载体积的格式化**必须一致**（第四十七轮：曾有三份实现、两套口径）
  check('★★★ 文件卡片与下载体积用同一个实现（口径一致）',
    humanSize(2_740_937_888) === formatDownloadSize(2_740_937_888),
    `${humanSize(2_740_937_888)} vs ${formatDownloadSize(2_740_937_888)}`)
}

// ══════════════════════════════════════════════════════════════
// 4. 权限徽标
// ══════════════════════════════════════════════════════════════

section('4. 权限徽标（常驻状态）')

{
  const none = buildPermissionBadge('none')
  const granted = buildPermissionBadge('granted')
  const denied = buildPermissionBadge('denied')

  check('★★ 三种状态都有标签', !!none.label && !!granted.label && !!denied.label)
  check('★★ 三种状态文案不同',
    new Set([none.label, granted.label, denied.label]).size === 3,
    [none.label, granted.label, denied.label].join(' / '))
  check('★★★ 每种状态都有说明（tooltip）',
    [none, granted, denied].every((v) => v.hint.length > 0))
  check('★★ 授权成功的文案强调「只读」', granted.label.includes('只读'), granted.label)
  check('★★ 授权失败的文案说明要用户处理',
    denied.hint.includes('重新选择') || denied.hint.includes('权限'),
    denied.hint)
}

// ══════════════════════════════════════════════════════════════
// 5. 运行状态（shimmer + 两段式）
// ══════════════════════════════════════════════════════════════

section('5. 运行状态视图模型')

{
  const mk = (message: string, level: string, detail?: string): ScenarioProgress =>
    ({ phase: 'running', message, detail, level } as unknown as ScenarioProgress)

  // ── 空 ──
  const empty = buildRunStatusView([], '')
  check('★★ 没有进度时没有进行中项', empty.runningItems.length === 0)
  check('★★ 没有进度时也没有已完成项', empty.doneItems.length === 0)

  // ── 全部完成 ──
  const allDone = buildRunStatusView([mk('读取文件', 'ok'), mk('拆分段落', 'ok')], '')
  check('★★★ 完成的两项都归到「已完成」', allDone.doneItems.length === 2, String(allDone.doneItems.length))
  check('★★★ 完成时没有「进行中」项', allDone.runningItems.length === 0)
  check('★★★ 完成时状态文案是「整理结果」', allDone.current.includes('整理结果'), allDone.current)

  // ── 有进行中 ──
  const mixed = buildRunStatusView(
    [mk('读取文件', 'ok'), mk('逐段润色', 'info', '第 3 段'), mk('写回文件', 'ok')],
    '',
  )
  check('★★★ 进行中的被单独挑出来', mixed.runningItems.length >= 1, String(mixed.runningItems.length))
  check('★★★ 状态行带上了当前步骤的说明',
    mixed.current.includes('逐段润色'), mixed.current)

  // ── 实时文本 ──
  const withStream = buildRunStatusView([mk('生成中', 'info')], '模型正在输出…')
  check('★★ 有实时文本时标记为有', withStream.hasStream === true)
  check('★★ 没有实时文本时标记为无',
    buildRunStatusView([mk('生成中', 'info')], '   ').hasStream === false)

  // ── 进度项的 CSS 类 ──
  check('★★ 进行中的项带 active',
    progressItemClass({ id: 'x', message: 'm', level: 'info', active: true }).includes('active'))
  check('★★ 完成的项不带 active',
    !progressItemClass({ id: 'x', message: 'm', level: 'ok', active: false }).includes('active'))
  check('★★ 失败的项标成 error',
    progressItemClass({ id: 'x', message: 'm', level: 'error', active: false }).includes('error'))
}

// ══════════════════════════════════════════════════════════════
// 6. ★ 反向断言：样式与结构不能被删掉
// ══════════════════════════════════════════════════════════════

section('6. ★ 反向断言（样式与结构在位）')

{
  const html = readFileSync(resolve(APP_SRC, 'index.html'), 'utf8')
  const previewHtml = readFileSync(resolve(APP_SRC, 'preview.html'), 'utf8')

  // ① 文件卡片
  check('★★★ 文件卡片样式在 index.html', html.includes('.file-card'))
  check('★★★ 文件卡片样式在 preview.html', previewHtml.includes('.file-card'))
  check('★★★ 旧的 .file-pick 输入框样式已移除',
    !html.includes('.file-pick input[type="text"]'),
    '说明界面还在用只读输入框显示路径')

  // ② shimmer
  check('★★★ shimmer 动画在 index.html', html.includes('@keyframes shimmer'))
  check('★★★ shimmer 动画在 preview.html', previewHtml.includes('@keyframes shimmer'))
  check('★★★ 状态行样式在位', html.includes('.status-line'))
  check('★★★ 两段式分区标题在位', html.includes('.run-section'))
  check('★★★ 时间线样式在位', html.includes('.timeline'))

  // ③ 权限徽标
  check('★★★ 权限徽标样式在 index.html', html.includes('.scope-badge'))
  check('★★★ 权限徽标样式在 preview.html', previewHtml.includes('.scope-badge'))

  // ④ 实时预览降级
  check('★★★ 实时预览有折叠开关', html.includes('id="stream-toggle"'))
}

// ══════════════════════════════════════════════════════════════
// 7. 场景包声明与真实场景的兼容性
// ══════════════════════════════════════════════════════════════

section('7. 真实场景的 accept 声明')

{
  const { loadScenario } = await import('../app/src/orchestrator/manifest-loader.ts')
  const { nodeScenarioSource } = await import('./test_host.ts')
  const scenariosRoot = resolve(ROOT, 'app/scenarios')
  const src = nodeScenarioSource(scenariosRoot)

  for (const id of ['resume-rewrite', 'paper-polish', 'contract-review']) {
    const loaded = await loadScenario(id, { source: src, scenariosRoot })
    const fileField = loaded.manifest.inputs?.find((i) => i.type === 'file')
    check(`★★★ 「${id}」声明了文件输入与扩展名`,
      !!fileField && !!fileField.accept && fileField.accept.length > 0,
      JSON.stringify(fileField))

    // ★ 用真实声明走一遍状态机 —— 确认不会误判成 unsupported
    if (fileField?.accept) {
      const sample = `/tmp/sample${fileField.accept[0]}`
      const view = buildFileCardView(sample, fileField.accept)
      check(`★★★ 「${id}」的合法文件不被判为不支持`, view.state === 'ready', view.state)
    }
  }
}

// ══════════════════════════════════════════════════════════════
// 汇总
// ══════════════════════════════════════════════════════════════

console.log(`\n${'─'.repeat(60)}`)
console.log(`通过 ${pass} 项，失败 ${fail} 项`)
if (fail > 0) {
  console.log('\n✗ 有断言未通过')
  process.exit(1)
}
console.log('✓ 全部通过')
