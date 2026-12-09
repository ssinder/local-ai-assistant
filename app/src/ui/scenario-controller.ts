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
// ★ 第三十八轮：补上 `renderFilesCard` —— 多文件卡片重绘要用它
import { renderFileCard, renderFilesCard, renderDirCard } from './file-card.ts'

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
  /**
   * ★★★★ 用户**手动改过**的字段（第三十九轮新增）★★★★
   *
   * ★★★ 为什么需要它（这是「预填不生效」的真缺陷）★★★
   *   enum 字段在**初始化时就有值**（默认值或第一个选项）：
   *     `values[f.name] = f.defaultValue ?? f.choices[0].value`
   *   → 所以「预填时若已有值就不覆盖」这条规则会**把默认值当成用户的选择**
   *   → 预填**永远不生效**
   *   → 实测（真机）：输入「帮我翻译成日文」→ 路由到翻译场景
   *     → 「译成什么语言」仍是 English（而不是 Japanese）
   *     → ★★ 这正是第三十七轮修的那个缺陷（预填写进死变量）的**残留**
   *
   * ★★ 修法：区分「**默认值**」与「**用户的选择**」★★
   *   → 只有**用户手动改过**的字段才不被预填覆盖
   *   → 默认值可以被预填覆盖（这正是预填的意义）
   *
   * ★★ 判据：**「已有值」不等于「用户选过」** ——
   *   前者可能是系统填的默认值，后者才是用户的意图
   */
  userEdited: Record<string, boolean>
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
  /**
   * ★★★★★ 授权一个目录（第三十八轮补）★★★★★
   *
   * ★★★ 为什么必须声明（这是**类型缺口**，不是功能缺陷）★★★
   *   调用侧早就用它了：
   *     → 选多文件时授权每个文件所在目录（`scenario-controller.ts:241`）
   *     → 选文件夹时授权那个目录（`:271`）
   *   而 `main.ts:1818` 也**传了**实现（`grantDirForScenario`）
   *   → 运行时**完全正常**（属性照常挂上、调用照常成功）
   *
   * ★★ 但它**没在接口里声明** → 后果：
   *   ① `tsc` 报 TS2353（对象字面量多了属性）
   *   ② ★★ 更危险的是：**这个洞是靠「typecheck 不查类型」才没暴露的**
   *      → 装了 tsc 立刻抓到 → 这正是「两个缺陷互相掩护」的实证：
   *         接口缺字段（TS 层）+ typecheck 无类型检查（工具层）
   *   ③ 将来若有人「清理」接口里「没用到的字段」，这个会**被删掉**
   *      → 而它是**被用到的** → 目录/多文件授权静默失效
   *
   * ★★ 判据：**接口是契约** —— 声明「宿主能给我什么」，
   *   而不只是「我目前用到了什么」。
   */
  grantDir?: (dir: string) => Promise<void>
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
    const userEdited: Record<string, boolean> = {}
    for (const v of views.values()) {
      for (const f of v.fields) {
        values[f.name] = f.kind === 'enum' ? (f.defaultValue ?? f.choices?.[0]?.value ?? '') : ''
        if (f.kind === 'file') fileStates[f.name] = { state: 'empty' }
      }
    }

    const first = [...views.keys()][0] ?? ''
    this.state = { activeId: first, views, values, fileStates, permission: 'none', userEdited }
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
      // ★ 第三十八轮：把当前值传进去 ——
      //   否则多文件卡片渲染成空态（用户选了文件，界面却显示「还没有选择文件」）
      host.innerHTML = view ? renderScenarioPanel(view, this.state.values) : ''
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
        // ★ 第三十九轮：标记「用户手动改过」→ 预填不再覆盖它
        this.state.userEdited[name] = true
        clearFieldError(this.root, name)
        this.notifyState()
      }
    }

    // ── 多文件选择（第三十五轮：票据录入场景）──
    // ★★★ 第三十八轮：把「选文件」「移出文件」抽成方法 ★★★★
    //   原因：多文件卡片**需要重绘**（选完/移出后界面要显示已选列表），
    //   而重绘 = 替换 DOM = **onclick 绑定丢失**
    //   → 所以初次绑定与重绘后必须用**同一套逻辑** → 抽成方法
    for (const btn of this.root.querySelectorAll<HTMLElement>('[data-files-pick]')) {
      this.bindFilesPick(btn)
    }
    for (const btn of this.root.querySelectorAll<HTMLElement>('[data-file-remove]')) {
      this.bindFileRemove(btn)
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
        // ★ 第三十八轮：重绘卡片 —— 否则选了目录，界面仍显示「还没有选择文件夹」
        this.renderDirCardFor(name)
        this.notifyState()
      }
    }
    for (const btn of this.root.querySelectorAll<HTMLElement>('[data-dir-clear]')) {
      const name = btn.dataset['dirClear']
      if (!name) continue
      btn.onclick = () => {
        this.state.values[name] = ''
        // ★ 第三十八轮：清空后也要重绘（否则界面还显示旧目录）
        this.renderDirCardFor(name)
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
        // ★ 第三十九轮：标记「用户手动改过」→ 预填不再覆盖它
        this.state.userEdited[name] = true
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
   * ★★★★ 绑定「选择多个文件」按钮（第三十八轮抽出）★★★★
   *
   * ★★ 为什么要抽成方法：
   *   多文件卡片在选完/移出后**必须重绘**（否则界面一直显示「还没有选择文件」），
   *   而重绘 = 替换 DOM = onclick 绑定丢失
   *   → 初次绑定与重绘后必须用**同一套逻辑**，否则两处会漂移
   */
  private bindFilesPick(btn: HTMLElement): void {
    const name = btn.dataset['filesPick']
    if (!name) return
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
      // ★★★ 重绘卡片 —— 否则界面还停在「还没有选择文件」
      this.renderFilesCard(name)
      this.notifyState()
    }
  }

  /**
   * ★★★★ 绑定「移出一个文件」按钮（第三十八轮抽出）★★★★
   */
  private bindFileRemove(btn: HTMLElement): void {
    const name = btn.dataset['fileRemove']
    const idx = Number(btn.dataset['index'])
    if (!name || Number.isNaN(idx)) return
    btn.onclick = () => {
      const list = (this.state.values[name] ?? '')
        .split('\n')
        .map((p) => p.trim())
        .filter(Boolean)
      list.splice(idx, 1)
      this.state.values[name] = list.join('\n')
      // ★★★ 重绘卡片 —— 否则列表不更新（用户点了 ✕ 但界面没变）
      this.renderFilesCard(name)
      this.notifyState()
    }
  }

  /**
   * ★★★★ 重绘多文件卡片（第三十八轮新增）★★★★
   *
   * ★★★★ 为什么必须有（这是一个**用户可见的功能失效**）★★★★
   *   `scenario-render.ts` 渲染 `files` 类型时**永远传空数组**：
   *     `control = renderFilesCard([], f.name)`
   *   → 卡片内容（已选几个、文件名列表、✕ 按钮）**永远是空态**
   *   → 用户选了 3 张发票，界面仍显示「还没有选择文件」
   *   → 而 `[data-file-remove]` 按钮**根本不存在** → **删除功能不可达**
   *
   * ★★ 判据：**界面必须反映它所知道的状态** ——
   *   控制器明明知道选了哪些文件（`this.state.values[name]`），
   *   界面却显示「没选」→ 界面在**说谎**。
   *
   * ★★★ 为什么不能整体重渲染面板：
   *   `render()` 会**丢失用户正在输入的其他字段**（如目标岗位）
   *   → 所以只替换卡片自身（同 `setFileState` 的做法）
   */
  private renderFilesCard(name: string): void {
    const host = this.root.querySelector(
      `[data-files-card="${CSS.escape(name)}"]`,
    ) as HTMLElement | null
    if (!host) return

    const paths = (this.state.values[name] ?? '')
      .split('\n')
      .map((p) => p.trim())
      .filter(Boolean)

    const holder = document.createElement('div')
    holder.innerHTML = renderFilesCard(paths, name)
    const fresh = holder.firstElementChild
    if (!fresh) return

    // ★ 只替换卡片自身，不重渲染整个面板（会丢失其他字段的输入）
    host.replaceWith(fresh)

    // ★★★ 重绘 = 新 DOM = 绑定丢失 → **必须重新绑定**
    for (const btn of (fresh as HTMLElement).querySelectorAll<HTMLElement>('[data-files-pick]')) {
      this.bindFilesPick(btn)
    }
    for (const btn of (fresh as HTMLElement).querySelectorAll<HTMLElement>('[data-file-remove]')) {
      this.bindFileRemove(btn)
    }
  }

  /**
   * ★★★★ 重绘目录卡片（第三十八轮新增）★★★★
   *
   * ★★ 与 `renderFilesCard` 同因：选了目录后不重绘 → 界面一直显示
   *   「还没有选择文件夹」→ **界面在说谎**（用户明明选了）
   */
  private renderDirCardFor(name: string): void {
    const host = this.root.querySelector(
      `[data-dir-card="${CSS.escape(name)}"]`,
    ) as HTMLElement | null
    if (!host) return

    const holder = document.createElement('div')
    holder.innerHTML = renderDirCard(this.state.values[name] ?? '', name)
    const fresh = holder.firstElementChild
    if (!fresh) return
    host.replaceWith(fresh)

    // ★ 重绘 = 新 DOM = 绑定丢失 → 重新绑定
    for (const btn of (fresh as HTMLElement).querySelectorAll<HTMLElement>('[data-dir-pick]')) {
      btn.onclick = async () => {
        const dir = await this.hooks.pickDir()
        if (!dir) return
        this.state.values[name] = dir
        await this.hooks.grantDir?.(dir)
        clearFieldError(this.root, name)
        this.renderDirCardFor(name)
        this.notifyState()
      }
    }
    for (const btn of (fresh as HTMLElement).querySelectorAll<HTMLElement>('[data-dir-clear]')) {
      btn.onclick = () => {
        this.state.values[name] = ''
        this.renderDirCardFor(name)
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

  /** 当前场景的视图模型（拖放分配需要知道「有哪些文件字段」） */
  currentView(): ScenarioView | null {
    return this.current() ?? null
  }

  /** 当前场景已填的值（只读副本） */
  currentValues(): Record<string, string> {
    return { ...this.state.values }
  }

  /**
   * ★★★ 把「拖进来 / 选进来」的文件写进当前场景（2026-12-09）★★★
   *
   * ★ 为什么不能复用 `setPrefillValues`：
   *   ① 它跳过「用户手动改过」的字段 —— 拖放是**明确的用户动作**，必须覆盖
   *   ② 文件字段还要改**文件状态**（ready）并**授权所在目录**
   *   ③ `files` 字段是**追加**语义（与「选文件」一致），不是覆盖
   *
   * ★ 授权仍然走同一条安全路径：`hooks.grantDir` → Rust 的 `grant_directory`。
   *   ★★ 不新增任何绕过 `permission.rs` 的通道。
   */
  async assignFiles(assignments: Record<string, string>): Promise<void> {
    const view = this.current()
    if (!view) return
    const fields = new Map(view.fields.map((f) => [f.name, f]))
    let changed = false

    for (const [name, value] of Object.entries(assignments ?? {})) {
      const f = fields.get(name)
      if (!f || (f.kind !== 'file' && f.kind !== 'files')) continue
      const incoming = (value ?? '').split('\n').map((s) => s.trim()).filter(Boolean)
      if (incoming.length === 0) continue

      if (f.kind === 'files') {
        const existing = (this.state.values[name] ?? '').split('\n').map((s) => s.trim()).filter(Boolean)
        this.state.values[name] = [...new Set([...existing, ...incoming])].join('\n')
      } else {
        this.state.values[name] = incoming[0]
        // ★ 文件状态必须是 ready —— 否则 `ready()` 会因为「empty」而拦住运行
        this.state.fileStates[name] = { state: 'ready' }
      }
      this.state.userEdited[name] = true

      // ★ 授权每个文件所在的目录（与「选文件」同一条安全路径）
      const dirs = new Set(
        (this.state.values[name] ?? '')
          .split('\n')
          .filter(Boolean)
          .map((p) => p.replace(/[\\/][^\\/]*$/, '')),
      )
      for (const dir of dirs) {
        await this.hooks.grantDir?.(dir)
      }
      changed = true
    }

    if (!changed) return
    this.render()
    this.notifyState()
  }

  /**
   * ★★★ 运行时加一个场景（2026-12-09）—— 生态开放必需 ★★★
   *
   * ★ 为什么不能「重建控制器」：控制器的 hooks 是构造时注入的，
   *   重建会丢事件绑定与当前输入状态。
   * ★ 值与文件状态是**扁平**的（按字段名），所以只需补新场景的字段默认值。
   */
  addScenario(manifest: ScenarioManifest): void {
    const v = buildScenarioView(manifest)
    if (this.state.views.has(v.id)) return
    this.state.views.set(v.id, v)
    for (const f of v.fields) {
      this.state.values[f.name] = f.kind === 'enum' ? (f.defaultValue ?? f.choices?.[0]?.value ?? '') : ''
      if (f.kind === 'file') this.state.fileStates[f.name] = { state: 'empty' }
    }
    this.render()
  }

  /**
   * ★★★ 移除一个场景（2026-12-09）—— 卸载已安装的包时用 ★★★
   *
   * ★ 当前场景被移除时要切到剩下的第一个，否则界面会停在一个不存在的场景上。
   */
  removeScenario(id: string): void {
    const view = this.state.views.get(id)
    if (!view) return
    this.state.views.delete(id)
    for (const f of view.fields) {
      delete this.state.values[f.name]
      delete this.state.fileStates[f.name]
      delete this.state.userEdited[f.name]
    }
    if (this.state.activeId === id) {
      this.state.activeId = [...this.state.views.keys()][0] ?? ''
    }
    this.render()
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

  /**
   * ★★★★ 预填输入值（第三十八轮新增）★★★★
   *
   * ★★★★ 为什么必须有这个方法（这是一个「写进死变量」的功能失效）★★★★
   *   意图路由命中后，`main.ts` 把预填值写进 `state.scenario.values`
   *   → 但**控制器用的是自己的私有状态** `this.state.values`
   *   → `state.scenario.values` 全项目**只被写、从不被读**（死变量）
   *   → ★★ 所以预填**从来没有生效过**：
   *     用户说「帮我翻译成日文」→ 路由到翻译场景
   *     → 「译成什么语言」应该已经是「日文」→ 实际仍是默认的 English
   *     → **用户少点一次的价值完全落空**
   *
   * ★★ 判据：**「声明了≠生效了」** ——
   *   预填的意图写在注释里、代码也在跑，但值没进到真正被消费的地方
   *   → ★ 这正是「同一份语义有多个真相源」的典型：
   *     `state.scenario.values`（main.ts 的）与 `this.state.values`（控制器的）
   *
   * ★★ 顺序也重要：**必须先设值再渲染**
   *   → 否则 `render()` 会用默认值覆盖掉刚设的值
   *   → 而 `switchTo()` 内部就会调 `render()`
   */
  setPrefillValues(values: Record<string, string>): void {
    const keys = Object.keys(values ?? {})
    if (keys.length === 0) return

    // ★ 只填**当前场景**的字段（别把别的场景的字段也塞进来）
    const view = this.current()
    const fields = new Set((view?.fields ?? []).map((f) => f.name))

    let changed = false
    for (const [name, value] of Object.entries(values)) {
      if (!fields.has(name)) continue
      // ★★★★ 第三十九轮：只跳过「**用户手动改过**」的字段 ★★★★
      //   ★★ 之前是「已有值就不覆盖」→ 但 enum 字段初始化时就有默认值
      //     → 默认值被当成「用户的选择」→ **预填永远不生效**（真机实测）
      //   → 现在按「用户是否动过」判断 → 默认值可被覆盖，用户选择受保护
      if (this.state.userEdited[name]) continue
      this.state.values[name] = value
      changed = true
    }
    if (!changed) return

    this.render()
    // ★ enum 的选中态是**分段控件**（aria-pressed）→ 渲染后要同步
    for (const name of Object.keys(values)) {
      const target = this.state.values[name] ?? ''
      if (!target) continue
      for (const sib of this.root.querySelectorAll<HTMLElement>(
        `[data-kind="enum"][data-input="${CSS.escape(name)}"]`,
      )) {
        sib.setAttribute('aria-pressed', sib.dataset['value'] === target ? 'true' : 'false')
      }
    }
    this.notifyState()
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
