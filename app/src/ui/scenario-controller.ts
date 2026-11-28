/**
 * ★★★★★ 场景控制器 —— 声明驱动的场景界面（第四十二轮新增）★★★★★
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【这个文件解决什么问题】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★★ 第四十二轮审计发现的硬编码（都在 `main.ts`）：
 *
 *   ① `SCENARIOS: ScenarioUiConfig[]` —— 3 个场景的 tab/按钮/产出文件名全写死
 *   ② `state.scenario.resumePath / paperPath / contractPath / targetRole`
 *      —— **每个场景一组字段**
 *   ③ `scenarioReady()` —— 三段 if/else 判断各场景要什么必填项
 *   ④ `buildScenarioInputs()` —— 三段 if/else 组装 input 对象
 *   ⑤ `switchScenario()` —— 按 `#panel-<id>` 显隐手写面板
 *   ⑥ `pickFile()` —— 三个 `if (kind === 'resume')` 分支
 *
 * → **加一个场景要改 6 个文件**，12 个场景 = 72 处复制粘贴。
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【设计原则】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ① **值只有一个地方存** —— `values: Record<字段名, 字符串>`
 *    → 不再有「每个场景一组字段」。
 *
 * ② **必填判断由声明算出来** —— `missingRequiredFields()`
 *    → 不再有 if/else。
 *
 * ③ **输入组装是通用循环** —— 遍历声明的 fields，逐个取值。
 *    → 不再有 if/else。
 *
 * ④ **按钮禁用要说清为什么**（LobeChat 的 disabled-not-hidden 规则）
 *    → 置灰 + 说明缺什么，而不是让用户猜。
 */

import type { ScenarioManifest } from '../orchestrator/types.ts'
import {
  buildScenarioView,
  canRunScenario,
  missingRequiredFields,
  type ScenarioView,
} from './scenario-view.ts'
import { renderScenarioPanel, renderScenarioTab, showFieldError, clearFieldError } from './scenario-render.ts'
import { buildFileCardView, fileStateBlocksRun, type FileState } from './file-state.ts'
import {
  buildPermissionBadge,
  renderPermissionBadge,
  type PermissionState,
} from './permission-badge.ts'
import { renderFileCard } from './file-card.ts'

/** 一个场景在界面上的全部状态 */
export interface ScenarioUiState {
  /** 场景 id */
  activeId: string
  /** 所有场景的视图模型（按 id 索引） */
  views: Map<string, ScenarioView>
  /** ★ 所有场景的输入值（字段名 → 值）—— **只有一份** */
  values: Record<string, string>
  /**
   * ★ 文件字段的**状态**（第四十四轮新增）
   *
   * ★★★ 为什么状态要单独存：
   *   「格式不支持」「授权失败」这些**不能从路径推出来** ——
   *   它们是**过程里发生的事**（授权被拒、文件被删）。
   *   → 存在状态机里，界面才能**如实告诉用户**。
   */
  fileStates: Record<string, { state: FileState; message?: string }>
  /**
   * ★ 授权状态（第四十四轮）
   *
   * ★★ 为什么它与「文件状态」分开：
   *   文件状态是「**这个文件**能不能用」，授权状态是「**这个目录**能不能读」——
   *   前者每个文件一个，后者是**整个场景**一个。
   */
  permission: PermissionState
}

/** 控制器对外的回调 */
export interface ScenarioControllerHooks {
  /** 用户点了运行 */
  onRun: (scenarioId: string, input: Record<string, string>) => void
  /** 用户选了文件（返回路径，取消返回空串） */
  pickFile: (accept: string[]) => Promise<string>
  /**
   * ★ 用户选了文件夹（返回路径，取消返回空串）—— **第三十五轮新增**
   *
   * ★★ 为什么需要：
   *   纯文本场景（邮件润色/学习助手）**没有源文件**
   *   → 输出目录没处放 → 跑不起来。
   *   → 让用户明确选一个「结果保存到哪」→ 符合产品的隐私承诺
   *     （不写到自己不知道的地方）。
   */
  pickDir: () => Promise<string>
  /**
   * ★ 用户选了**多个**文件（第三十五轮新增）
   *
   * ★★ 返回**换行分隔**的路径串（不是数组）：
   *   `values` 是 `Record<string, string>`（单值），
   *   改成数组要动一大片（收集、必填校验、状态同步…）。
   *   → ★★ 用换行分隔：**文件路径里不能有换行**（macOS/Windows 都禁止）
   *     → 分隔是安全的 → 零改动。
   *   → 场景工具自己 split（票据场景知道怎么拆）。
   */
  pickFiles: (accept: string[]) => Promise<string>
  /** 状态变化时通知外部（更新按钮等） */
  onStateChange: (ready: { ok: boolean; reason?: string }) => void
  /**
   * ★ 授权结果回调（第四十四轮新增）
   *
   * @param granted 是否授权成功
   * @param message 失败时的原因（给用户看）
   *
   * ★★★ 为什么需要它：
   *   「只读授权目录」要做成**会变的徽标**，
   *   就得知道授权**到底成没成** ——
   *   而这件事只有宿主（Rust/Tauri）知道。
   */
  onGrant?: (granted: boolean, message?: string) => void
}

export class ScenarioController {
  private state: ScenarioUiState
  private hooks: ScenarioControllerHooks
  private root: ParentNode

  constructor(
    root: ParentNode,
    manifests: ScenarioManifest[],
    hooks: ScenarioControllerHooks,
  ) {
    this.root = root
    this.hooks = hooks

    // ★ 把声明转成视图模型
    const views = new Map<string, ScenarioView>()
    for (const m of manifests) {
      const v = buildScenarioView(m)
      views.set(v.id, v)
    }

    // ★ 初始化每个场景的默认值（enum 的默认选项）
    const values: Record<string, string> = {}
    const fileStates: Record<string, { state: FileState; message?: string }> = {}
    for (const v of views.values()) {
      for (const f of v.fields) {
        values[f.name] = f.kind === 'enum' ? (f.defaultValue ?? f.choices?.[0]?.value ?? '') : ''
        if (f.kind === 'file') fileStates[f.name] = { state: 'empty' }
      }
    }

    const first = [...views.keys()][0] ?? ''
    this.state = { activeId: first, views, values, fileStates, permission: 'none' }
  }

  /** 当前场景的视图模型 */
  current(): ScenarioView | undefined {
    return this.state.views.get(this.state.activeId)
  }

  /** 当前场景的 id */
  currentId(): string {
    return this.state.activeId
  }

  /** 所有场景的视图模型 */
  allViews(): ScenarioView[] {
    return [...this.state.views.values()]
  }

  /**
   * ★ 渲染 tab 与面板
   *
   * ★ 只渲染**当前场景**的面板（切场景时重渲染）——
   *   渲染全部会让 DOM 里躺着三份隐藏面板，没意义。
   */
  render(): void {
    const tabs = this.root.querySelector('#scenario-tabs')
    if (tabs) {
      tabs.innerHTML = this.allViews()
        .map((v) => renderScenarioTab(v, v.id === this.state.activeId))
        .join('')
    }

    const host = this.root.querySelector('#scenario-panel-host')
    if (host) {
      const view = this.current()
      host.innerHTML = view ? renderScenarioPanel(view) : ''
    }

    const titleEl = this.root.querySelector('#scenario-card-title')
    const view = this.current()
    if (titleEl && view) titleEl.textContent = view.title

    this.bindEvents()
    this.notifyState()
  }

  /** 绑定事件（每次 render 后重新绑定，避免重复） */
  private bindEvents(): void {
    // ── tab 切换 ──
    for (const btn of this.root.querySelectorAll<HTMLElement>('.scenario-tab')) {
      btn.onclick = () => {
        const id = btn.dataset['scenario']
        if (id) this.switchTo(id)
      }
    }

    // ── 文本输入 ──
    for (const input of this.root.querySelectorAll<HTMLInputElement>('[data-kind="text"]')) {
      const name = input.dataset['input']
      if (!name) continue
      input.oninput = () => {
        this.state.values[name] = input.value
        clearFieldError(this.root, name)
        this.notifyState()
      }
    }

    // ── 多文件选择（第三十五轮：票据录入场景）──
    for (const btn of this.root.querySelectorAll<HTMLElement>('[data-files-pick]')) {
      const name = btn.dataset['filesPick']
      if (!name) continue
      btn.onclick = async () => {
        const picked = await this.hooks.pickFiles(
          this.current()?.fields.find((f) => f.name === name)?.accept ?? [],
        )
        if (!picked) return
        // ★★★ 追加（不覆盖）—— 用户可以「先选一批，再补几个」
        const existing = (this.state.values[name] ?? '')
          .split('\n')
          .map((p) => p.trim())
          .filter(Boolean)
        const incoming = picked.split('\n').map((p) => p.trim()).filter(Boolean)
        // ★ 去重（同一文件不重复算）
        const merged = [...new Set([...existing, ...incoming])]
        this.state.values[name] = merged.join('\n')
        // ★ 授权每个文件所在的目录
        for (const dir of new Set(merged.map((p) => p.replace(/[\\/][^\\/]*$/, '')))) {
          await this.hooks.grantDir?.(dir)
        }
        clearFieldError(this.root, name)
        this.notifyState()
      }
    }
    for (const btn of this.root.querySelectorAll<HTMLElement>('[data-file-remove]')) {
      const name = btn.dataset['fileRemove']
      const idx = Number(btn.dataset['index'])
      if (!name || Number.isNaN(idx)) continue
      btn.onclick = () => {
        const list = (this.state.values[name] ?? '')
          .split('\n')
          .map((p) => p.trim())
          .filter(Boolean)
        list.splice(idx, 1)
        this.state.values[name] = list.join('\n')
        this.notifyState()
      }
    }

    // ── 目录选择（第三十五轮：纯文本场景用）──
    for (const btn of this.root.querySelectorAll<HTMLElement>('[data-dir-pick]')) {
      const name = btn.dataset['dirPick']
      if (!name) continue
      btn.onclick = async () => {
        const dir = await this.hooks.pickDir()
        if (!dir) return
        this.state.values[name] = dir
        // ★ 目录也要授权（读写都在那里）
        await this.hooks.grantDir?.(dir)
        clearFieldError(this.root, name)
        this.notifyState()
      }
    }
    for (const btn of this.root.querySelectorAll<HTMLElement>('[data-dir-clear]')) {
      const name = btn.dataset['dirClear']
      if (!name) continue
      btn.onclick = () => {
        this.state.values[name] = ''
        this.notifyState()
      }
    }

    // ── 文件选择（第四十四轮：走**状态机**）──
    for (const btn of this.root.querySelectorAll<HTMLElement>('[data-pick]')) {
      const name = btn.dataset['pick']
      if (!name) continue
      btn.onclick = async () => {
        const view = this.current()
        const field = view?.fields.find((f) => f.name === name)
        // ★ 先显示「正在授权…」—— 授权要用户点系统弹窗，可能要好几秒
        this.setFileState(name, 'granting')
        const path = await this.hooks.pickFile(field?.accept ?? [])
        if (!path) {
          // ★ 用户取消 → 回到上一个状态（不是 empty）
          this.setFileState(name, this.state.values[name] ? 'ready' : 'empty')
          return
        }
        this.state.values[name] = path
        const input = this.root.querySelector(
          `[data-input="${CSS.escape(name)}"]`,
        ) as HTMLInputElement | null
        if (input) input.value = path
        clearFieldError(this.root, name)
        // ★ 让状态机重新判定（格式不符 / 正常）
        this.setFileState(name, 'ready')
        // ★ 授权成功了 → 徽标变成「只读授权目录」
        this.setPermission('granted')
      }
    }

    // ── 移除已选文件 ──
    for (const btn of this.root.querySelectorAll<HTMLElement>('[data-clear]')) {
      const name = btn.dataset['clear']
      if (!name) continue
      btn.onclick = () => {
        this.state.values[name] = ''
        const input = this.root.querySelector(
          `[data-input="${CSS.escape(name)}"]`,
        ) as HTMLInputElement | null
        if (input) input.value = ''
        this.setFileState(name, 'empty')
      }
    }

    // ── 枚举选择 ──
    for (const btn of this.root.querySelectorAll<HTMLElement>('[data-kind="enum"]')) {
      const name = btn.dataset['input']
      const value = btn.dataset['value']
      if (!name || value === undefined) continue
      btn.onclick = () => {
        this.state.values[name] = value
        // 切换 aria-pressed（分段控件的选中态）
        for (const sib of this.root.querySelectorAll<HTMLElement>(
          `[data-kind="enum"][data-input="${CSS.escape(name)}"]`,
        )) {
          sib.setAttribute('aria-pressed', sib.dataset['value'] === value ? 'true' : 'false')
        }
        this.notifyState()
      }
    }
  }

  /**
   * ★★★★★ 设置文件字段的状态并重绘卡片（第四十四轮）★★★★*
   *
   * @param name    字段名
   * @param state   状态
   * @param message 状态说明（错误时最重要）
   */
  setFileState(name: string, state: FileState, message?: string): void {
    this.state.fileStates[name] = { state, message }

    const view = this.current()
    const field = view?.fields.find((f) => f.name === name)
    if (!field) return

    const card = buildFileCardView(
      this.state.values[name] ?? '',
      field.accept,
      { state, message },
    )
    const host = this.root.querySelector(
      `[data-file-card="${CSS.escape(name)}"]`,
    ) as HTMLElement | null
    if (!host) return

    // ★ 只替换卡片自身，不重渲染整个面板 ——
    //   重渲染会**丢失用户正在输入的其他字段**。
    const holder = document.createElement('div')
    holder.innerHTML = renderFileCard(card, name)
    const fresh = holder.firstElementChild
    if (fresh) host.replaceWith(fresh)

    this.notifyState()
  }

  /**
   * ★★★★★ 设置授权状态并刷新徽标（第四十四轮）★★★★*
   *
   * ★ 徽标在每个文件字段旁（可能有多个）→ 全部一起更新。
   */
  setPermission(state: PermissionState, message?: string): void {
    this.state.permission = state
    const view = buildPermissionBadge(state)
    const html = renderPermissionBadge(view)
    for (const el of this.root.querySelectorAll<HTMLElement>('.scope-badge')) {
      el.outerHTML = html
    }
    this.notifyState()
  }

  /**
   * ★ 切换场景
   *
   * ★ 必须清掉上一次的进度与结果 ——
   *   否则用户切了场景还看到上一个场景的「已完成」，
   *   会以为新场景也跑过了（「看起来对但其实错了」的老问题）。
   */
  switchTo(id: string): void {
    if (this.state.activeId === id) return
    if (!this.state.views.has(id)) return
    this.state.activeId = id
    this.render()
    this.hooks.onStateChange({ ok: false })
  }

  /**
   * ★ 收集当前场景的输入（通用循环，无 if/else）
   *
   * @returns `{ input, missing }` —— missing 非空说明必填项没齐
   */
  collectInput(): { input: Record<string, string>; missing: string[] } {
    const view = this.current()
    if (!view) return { input: {}, missing: ['场景'] }
    const input: Record<string, string> = {}
    for (const f of view.fields) {
      input[f.name] = (this.state.values[f.name] ?? '').trim()
    }
    return { input, missing: missingRequiredFields(view, this.state.values) }
  }

  /** 当前能否运行 */
  ready(): { ok: boolean; reason?: string } {
    const view = this.current()
    if (!view) return { ok: false, reason: '没有可用的场景' }

    // ★★★★★ 第四十四轮：文件状态也要参与判定 ★★★★★
    //
    //   ★★★ 为什么：
    //     界面显示「不支持 .pdf 格式」，但按钮照样能点 →
    //     用户点了才看到引擎报错 → 「看起来能用但其实不对」。
    //   → 文件状态**阻塞**运行，且**说清为什么**。
    for (const f of view.fields) {
      if (f.kind !== 'file') continue
      const st = this.state.fileStates[f.name]?.state ?? 'empty'
      if (fileStateBlocksRun(st)) {
        const msg = this.state.fileStates[f.name]?.message ?? '这个文件还不能用'
        return { ok: false, reason: msg }
      }
    }

    return canRunScenario(view, this.state.values)
  }

  /** 通知外部状态变化 */
  notifyState(): void {
    this.hooks.onStateChange(this.ready())
  }

  /**
   * ★ 校验并运行
   *
   * ★ 缺什么就把错误**标在对应字段上**（而不是弹一个全局提示）——
   *   用户一眼知道该改哪里。
   */
  run(): void {
    const { input, missing } = this.collectInput()
    const view = this.current()

    if (missing.length > 0 && view) {
      // ★ 逐个标出缺哪个字段
      for (const f of view.fields) {
        if (!f.required) continue
        if ((this.state.values[f.name] ?? '').trim()) continue
        showFieldError(this.root, f.name, `请填写「${f.label}」`)
      }
      this.hooks.onStateChange({ ok: false, reason: `还需要填写：${missing.join('、')}` })
      return
    }

    this.hooks.onRun(this.state.activeId, input)
  }

  /**
   * ★ 清掉上一次的进度与结果（切换场景时调用）
   */
  resetProgress(): void {
    this.notifyState()
  }
}
