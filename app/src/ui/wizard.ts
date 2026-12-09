/**
 * ★★★ 首启三步向导（2026-12-09）★★★
 *
 * ## 为什么需要
 *
 * 改造前首屏是**一列 6 张卡片**（自动配置 / 你的电脑 / 已选模型 / 开始 / 场景 / 使用统计）。
 * 对已经装好模型的老用户没问题，但对**第一次打开的小白**：
 *   · 他不知道该看哪一张、该点哪一个
 *   · 「吞吐 186 GB」「显存加速 Metal」这类词在第一屏就糊脸
 *   · 「每屏一件事」这条界面规则被违反了
 *
 * → 向导把首屏收敛成 **3 步**，每一步只显示这一步该看的卡片：
 *   ① 准备：检测电脑 + 挑一个跑得动的模型（没有模型时给三档下载）
 *   ② 启动：把模型加载进内存
 *   ③ 开工：把文件拖进来 / 直接说你要做什么
 *   历史步骤折叠成一行，随时可以「查看上一步的详情」展开。
 *
 * ## 为什么是纯函数
 *
 * 「当前该显示哪几张卡片」是**产品判断**，写死在 main.ts 里既测不了、
 * 也会和已有的 `style.display = 'block'` 散落逻辑打架。
 * → 这里只做计算，main.ts 只负责把结果应用到 DOM。
 */
import { esc } from '../orchestrator/html.ts'
import { t } from './i18n.ts'

export type WizardStep = 1 | 2 | 3

export interface WizardState {
  /** 自动配置已跑过（硬件与选型报告已生成）—— 决定第 1 步要不要显示详情卡片 */
  detected: boolean
  /** 已自动配置成功，且选出了一个**能跑**的模型 */
  configured: boolean
  /** 引擎已启动 */
  engineReady: boolean
}

export interface WizardStepDef {
  id: WizardStep
  title: string
  hint: string
}

/**
 * ★ 三步定义（顺序即流程顺序）。
 *
 * ★★ 为什么是**函数**而不是常量：文案要跟着语言走 ——
 *   模块级常量在 import 时就冻结了，切语言不会生效。
 */
export function wizardSteps(): WizardStepDef[] {
  return [
    { id: 1, title: t('wiz.step1.title'), hint: t('wiz.step1.hint') },
    { id: 2, title: t('wiz.step2.title'), hint: t('wiz.step2.hint') },
    { id: 3, title: t('wiz.step3.title'), hint: t('wiz.step3.hint') },
  ]
}

/**
 * 受向导管理的卡片 id（顺序 = 页面顺序）。
 * ★ 隐私卡片**不在**这里 —— 它是产品的承诺，任何时候都必须在首屏可见。
 */
export const WIZARD_CARDS = [
  'card-auto',
  'card-hw',
  'card-model',
  'card-start',
  'card-scenario',
  'card-usage',
] as const

/** 当前处于第几步 */
export function currentStep(s: WizardState): WizardStep {
  if (!s.configured) return 1
  if (!s.engineReady) return 2
  return 3
}

/**
 * 某一步该显示哪些卡片。
 *
 * ★ 第 1 步的「你的电脑 / 已选模型」只有在检测跑完后才有内容 ——
 *   一上来就显示空卡片比不显示更糟（用户会以为界面坏了）。
 */
export function cardsForStep(step: WizardStep, detected: boolean): string[] {
  switch (step) {
    case 1:
      return detected ? ['card-auto', 'card-hw', 'card-model'] : ['card-auto']
    case 2:
      return ['card-start']
    case 3:
      return ['card-scenario', 'card-usage']
  }
}

export interface WizardVisibility {
  step: WizardStep
  /** 本步该显示的卡片 */
  show: string[]
  /** ★ 已完成步骤的卡片 —— 折叠成一行，可展开回看 */
  past: string[]
  /** ★ 还没到的步骤的卡片 —— 必须隐藏，**不能**被「展开」放出来 */
  future: string[]
}

export function wizardVisibility(s: WizardState): WizardVisibility {
  const step = currentStep(s)
  const show = cardsForStep(step, s.detected)
  const past: string[] = []
  const future: string[] = []
  for (const def of wizardSteps()) {
    if (def.id === step) continue
    const cards = cardsForStep(def.id, s.detected)
    if (def.id < step) past.push(...cards)
    else future.push(...cards)
  }
  return { step, show, past, future }
}

/**
 * 某张卡片此刻是否可见。
 *
 * ★ 只有**本步**与**已完成的步骤**（展开时）可见；
 *   还没到的步骤必须保持隐藏 —— 否则「展开详情」会把用户没准备好的界面糊他脸上。
 */
export function isCardVisible(id: string, s: WizardState, expanded = false): boolean {
  const v = wizardVisibility(s)
  return v.show.includes(id) || (expanded && v.past.includes(id))
}

/** 步骤条 HTML */
export function renderWizardBar(s: WizardState, expanded = false): string {
  const { step, past } = wizardVisibility(s)
  const items = wizardSteps()
    .map((def) => {
      const state = def.id < step ? 'done' : def.id === step ? 'current' : 'todo'
      const mark = state === 'done' ? '✓' : String(def.id)
      return `
      <li class="wiz-item wiz-${state}">
        <span class="wiz-mark">${mark}</span>
        <span class="wiz-title">${esc(def.title)}</span>
        <span class="wiz-hint">${esc(def.hint)}</span>
      </li>`
    })
    .join('')

  const toggle =
    past.length > 0
      ? `<button id="wiz-toggle" class="wiz-toggle" data-expanded="${expanded ? '1' : '0'}">${esc(
          expanded ? t('wiz.toggle.collapse') : t('wiz.toggle.expand'),
        )}</button>`
      : ''

  return `
    <nav class="wiz-bar" aria-label="${esc(t('wiz.aria'))}">
      <div class="wiz-progress">${esc(t('wiz.progress', { n: step }))}</div>
      <ol class="wiz-list">${items}</ol>
      ${toggle}
    </nav>`
}
