/**
 * ★★★ 极简 i18n（2026-12-09）★★★
 *
 * ## 为什么自己写
 *
 * 本项目的界面层是**原生 TS + 纯函数渲染**，没有框架。
 * 引入 i18next 只会带来一堆依赖与「异步加载语言包」的复杂度，
 * 而这里的需求只有两个：**文案与代码分离**、**中英双语**。
 *
 * ## 纪律
 *
 * ★ **中文是唯一真相源**：英文缺失时回落中文，绝不显示 key。
 * ★ **key 必须两语言齐全**（`test_i18n.ts` 会拦）—— 否则英文界面会漏字。
 * ★ 纯函数、不碰 node: —— 前端与测试跑同一份。
 * ★ 存储用 `localStorage`（拿不到就只在内存里生效，绝不抛错）。
 */
export type Locale = 'zh' | 'en'

/** 默认语言：中文（本项目的中文是逐轮打磨出来的） */
export const DEFAULT_LOCALE: Locale = 'zh'

export const LOCALES: readonly Locale[] = ['zh', 'en']

/** ★ 中文文案（与改造前逐字一致 —— 已有守卫断言的是这些字） */
const ZH: Record<string, string> = {
  // ── 首启向导 ──
  'wiz.step1.title': '准备',
  'wiz.step1.hint': '检测电脑，挑一个跑得动的模型',
  'wiz.step2.title': '启动',
  'wiz.step2.hint': '把模型加载进内存（第一次要十几秒）',
  'wiz.step3.title': '开工',
  'wiz.step3.hint': '把文件拖进来，或直接说你要做什么',
  'wiz.progress': '第 {n} 步 / 共 3 步',
  'wiz.toggle.expand': '查看上一步的详情',
  'wiz.toggle.collapse': '收起上一步的详情',
  'wiz.aria': '上手步骤',

  // ── 丢文件入口 ──
  'drop.noScenario': '先说说想做什么（或先选一个功能），我才知道这些文件该怎么处理。',
  'drop.assigned': '已把 {n} 个文件交给「{tab}」',
  'drop.noField': '「{tab}」不需要文件',
  'drop.unsupportedWith': '它不处理 {exts}（支持 {supported}）',
  'drop.unsupported': '它不处理 {exts}',
  'drop.missing': '还差：{fields}',
  'drop.ready': '可以开始了。',
  'drop.empty': '没有可处理的文件。',
  // ★ 场景名兜底（2026-12-11）：任何路径都不许把 undefined 漏给用户
  'drop.thisFeature': '这个功能',

  // ── 意图入口 ──
  'intent.placeholder': '告诉我想做什么，比如「帮我改简历」',
  'intent.hint': '告诉我你想做什么，我帮你找到对应的功能。',
  'intent.matched': '已切到「{label}」',
  'intent.ambiguous': '你说的事像是好几件 —— 选一个开始：',
  'intent.noMatch': '这几个功能现在能做 —— 挑一个开始：',
  'intent.general.label': '通用处理',
  'intent.general.desc': '让模型自己决定怎么处理（能做的事少一些，但更灵活）',

  // ── 没有模型时的引导 ──
  'guide.title': '还没有找到模型文件',
  'guide.dirWith': '把下载好的 <code>.gguf</code> 文件放进这个文件夹：<br /><code class="model-dir">{dir}</code>',
  'guide.dirWithout': '先选一个放模型的文件夹，再把下载好的 <code>.gguf</code> 文件放进去。',
  'guide.intro': '先装一个能跑的就行 —— 之后随时可以换：',
  'guide.badge.recommended': '推荐',
  'guide.badge.fastest': '最快上手',
  'guide.link': '打开模型下载页 ↗',
  'guide.linkNote': '（下载后点下面的「选择模型文件夹」重新扫描）',
  'guide.urlFallback': '如果链接打不开，手动复制这个网址到浏览器：',

  // ── 下载 ──
  'dl.button': '下载这个模型',
  'dl.note': '{label} —— 将下载 <code>{file}</code>（约 {size} GB）。下载时会联网，下载完成后可永久离线使用。',
  'dl.progress.preparing': '正在连接模型服务器…',
  'dl.progress.verifying': '下载完成，正在校验文件完整性…',
  'dl.progress.done': '下载完成并通过完整性校验',
  'dl.progress.failed': '下载失败',
  'dl.progress.starting': '正在准备下载…',
  'dl.progress.running': '已下载 {done} / {total} MB（{pct}%）',

  // ── 隐私卡片（2026-12-11 国际化）──
  'privacy.title': '隐私说明',
  'privacy.details': '查看完整能力边界',
  'privacy.promise': '你的文件只在这台电脑上处理，不会上传到任何服务器。',
  'privacy.net.never': '不联网',
  'privacy.net.local-only': '仅本机',
  'privacy.net.yes': '需要联网',
  'privacy.row.content.item': '简历 / 文档内容',
  'privacy.row.content.detail': '只在本机处理，不会被上传到任何服务器',
  'privacy.row.inference.item': '模型推理',
  'privacy.row.inference.detail': '在你自己的电脑上运行，连的是本机 127.0.0.1，不经过网络',
  'privacy.row.model.item': '模型文件',
  'privacy.row.model.detail.download': '需要联网下载一次（下载后可永久离线使用）',
  'privacy.row.model.detail.manual': '需要你自己下载模型文件放进「模型」文件夹，之后一直离线',
  'privacy.row.packages.item': '第三方功能（场景包）',
  'privacy.row.packages.detail': '只有你点「看看有什么可装的」或「安装」时才会联网获取；包只接受不含代码的声明文件，装完可永久离线使用',
  'privacy.row.telemetry.item': '使用统计 / 崩溃上报',
  'privacy.row.telemetry.detail': '本应用不采集任何统计信息，也不向外发送错误日志',
  'privacy.row.export.item': '结果导出',
  'privacy.row.export.detail': '文件保存在你授权的文件夹里',

  // ── 场景选择器收纳 + 一键开始（2026-12-09）──
  'picker.toggle': '换一个功能',

  // ── 语言开关 ──
  'lang.label': '界面语言',
  'lang.zh': '中文',
  'lang.en': 'English',
  'lang.partial': '英文界面还在补全中 —— 部分面板仍是中文。',
}

const EN: Record<string, string> = {
  'wiz.step1.title': 'Set up',
  'wiz.step1.hint': 'Check this computer and pick a model that fits',
  'wiz.step2.title': 'Start',
  'wiz.step2.hint': 'Load the model into memory (about 10–20 s the first time)',
  'wiz.step3.title': 'Work',
  'wiz.step3.hint': 'Drop a file here, or just say what you need',
  'wiz.progress': 'Step {n} of 3',
  'wiz.toggle.expand': 'Show details of the previous step',
  'wiz.toggle.collapse': 'Hide details of the previous step',
  'wiz.aria': 'Getting started steps',

  'drop.noScenario': 'Tell me what you want to do (or pick a feature) first, so I know how to handle these files.',
  'drop.assigned': 'Handed {n} file(s) to “{tab}”',
  'drop.noField': '“{tab}” does not need files',
  'drop.unsupportedWith': 'it does not handle {exts} (supported: {supported})',
  'drop.unsupported': 'it does not handle {exts}',
  'drop.missing': 'still needed: {fields}',
  'drop.ready': 'Ready to start.',
  'drop.empty': 'No files to work on.',
  'drop.thisFeature': 'this feature',

  'privacy.title': 'Privacy',
  'privacy.details': 'See the full capability boundary',
  'privacy.promise': 'Your files are processed only on this computer and are never uploaded to any server.',
  'privacy.net.never': 'No network',
  'privacy.net.local-only': 'This device only',
  'privacy.net.yes': 'Needs network',
  'privacy.row.content.item': 'Resumes / document content',
  'privacy.row.content.detail': 'Processed locally only; never uploaded to any server',
  'privacy.row.inference.item': 'Model inference',
  'privacy.row.inference.detail': 'Runs on your own computer, connecting to 127.0.0.1 only — never over the network',
  'privacy.row.model.item': 'Model files',
  'privacy.row.model.detail.download': 'Downloaded once over the network (fully offline afterwards)',
  'privacy.row.model.detail.manual': 'You download the model file yourself into the "models" folder; offline from then on',
  'privacy.row.packages.item': 'Third-party features (scenario packages)',
  'privacy.row.packages.detail': 'Network is used only when you click "See what is installable" or "Install"; packages may only contain declarative files without code, and work fully offline once installed',
  'privacy.row.telemetry.item': 'Usage stats / crash reports',
  'privacy.row.telemetry.detail': 'This app collects no statistics and sends no error logs',
  'privacy.row.export.item': 'Result export',
  'privacy.row.export.detail': 'Files are saved into the folder you authorized',

  'intent.placeholder': 'Tell me what you want, e.g. “help me improve my resume”',
  'intent.hint': 'Tell me what you want to do and I will find the right feature.',
  'intent.matched': 'Switched to “{label}”',
  'intent.ambiguous': 'That sounds like several things — pick one:',
  'intent.noMatch': 'Here is what I can do right now — pick one:',
  'intent.general.label': 'General processing',
  'intent.general.desc': 'Let the model decide how to handle it (fewer guarantees, more flexible)',

  'guide.title': 'No model file found yet',
  'guide.dirWith': 'Put the downloaded <code>.gguf</code> file in this folder:<br /><code class="model-dir">{dir}</code>',
  'guide.dirWithout': 'Pick a folder for models first, then put the downloaded <code>.gguf</code> file in it.',
  'guide.intro': 'Just install one that runs — you can switch later:',
  'guide.badge.recommended': 'Recommended',
  'guide.badge.fastest': 'Fastest start',
  'guide.link': 'Open the model download page ↗',
  'guide.linkNote': '(after downloading, click “Choose model folder” below to rescan)',
  'guide.urlFallback': 'If the link does not open, copy this address into your browser:',

  'dl.button': 'Download this model',
  'dl.note': '{label} — will download <code>{file}</code> (about {size} GB). Downloading needs network; once done it works fully offline.',
  'dl.progress.preparing': 'Connecting to the model server…',
  'dl.progress.verifying': 'Download finished, verifying the file…',
  'dl.progress.done': 'Download finished and verified',
  'dl.progress.failed': 'Download failed',
  'dl.progress.starting': 'Preparing the download…',
  'dl.progress.running': 'Downloaded {done} / {total} MB ({pct}%)',

  'picker.toggle': 'Switch feature',

  'lang.label': 'Language',
  'lang.zh': '中文',
  'lang.en': 'English',
  'lang.partial': 'The English UI is still being completed — some panels are still in Chinese.',
}

const MESSAGES: Record<Locale, Record<string, string>> = { zh: ZH, en: EN }

const STORAGE_KEY = 'localai.locale'

let current: Locale = DEFAULT_LOCALE

/** 拿存储（拿不到返回 null —— 绝不抛错） */
function storage(): { getItem(k: string): string | null; setItem(k: string, v: string): void } | null {
  try {
    const s = (globalThis as { localStorage?: { getItem(k: string): string | null; setItem(k: string, v: string): void } })
      .localStorage
    return s ?? null
  } catch {
    return null
  }
}

export function getLocale(): Locale {
  return current
}

export function setLocale(l: Locale): void {
  current = l
  storage()?.setItem(STORAGE_KEY, l)
}

export function availableLocales(): readonly Locale[] {
  return LOCALES
}

/** 从浏览器语言推断（只认中/英，其余回落中文） */
export function detectLocale(raw?: string | null): Locale {
  const s = (raw ?? '').toLowerCase()
  return s.startsWith('en') ? 'en' : DEFAULT_LOCALE
}

/** 启动时初始化：先用保存过的选择，否则按浏览器语言 */
export function initLocale(): Locale {
  const saved = storage()?.getItem(STORAGE_KEY)
  if (saved === 'zh' || saved === 'en') {
    current = saved
    return current
  }
  const nav = (globalThis as { navigator?: { language?: string } }).navigator?.language
  current = detectLocale(nav)
  return current
}

export function hasKey(key: string): boolean {
  return key in ZH
}

export function keys(): string[] {
  return Object.keys(ZH).sort()
}

/**
 * ★ 取文案。
 *   缺失顺序：当前语言 → 中文 → key 本身（绝不显示 undefined）。
 *   占位符 `{name}` 用 params 填；缺的占位符**原样保留**（不静默吞掉）。
 */
export function t(key: string, params?: Record<string, string | number>): string {
  const raw = MESSAGES[current]?.[key] ?? ZH[key] ?? key
  if (!params) return raw
  return raw.replace(/\{(\w+)\}/g, (m, name: string) => (name in params ? String(params[name]) : m))
}
