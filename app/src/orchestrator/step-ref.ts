/**
 * ★★★★★ 步骤引用解析（第二十八轮新增） ★★★★★
 *
 * 【为什么要有这个模块】
 *
 * ★★★ 这是一次「**同类概念、两套实现**」的收敛。
 *
 *   manifest 里有两个字段都表示「指向另一个步骤的输出」：
 *     - `branch.basedOn`  → 分支判断依据
 *     - `foreach.items`   → 循环的数据源
 *
 *   ★ 它们的**语法是同一件事**（`步骤引用.字段路径`），
 *     但在第二十八轮之前，它们由**两个互不相认的解析器**实现：
 *       - branch  → `pickBranchValue()`：只取**一层**字段，且只认**步骤 id**
 *       - foreach → `resolveForEachItems()`：支持**多层**字段，但只认**步骤 id**
 *
 *   ★★★ 后果（真机实测踩到）：
 *     场景里写 `items: paper_split.bodyParagraphs`（**输出名**），
 *     而 `stepValues` 的键是**步骤 id**（`split_paper`）→ 查不到。
 *     → 报「数据来源不是一个数组」，而错误信息里还写着
 *       「检查上游步骤的 output 名」—— 提示是错的（output 名也不行）。
 *
 *   ★★ 更深的问题：**项目里本来就有两套并存的命名空间**
 *     - 步骤 id（`split_paper`）—— 步骤的**身份**
 *     - 输出名（`paper_split`）—— 步骤的**产物名**，跨步骤引用时更好读
 *     - 模板里的 `steps.<id>.value.<path>` —— 显式命名空间
 *
 *   → 只支持其中一套，场景作者就会反复踩坑；
 *     而「踩坑」在小白用户那里表现为「软件报了个看不懂的错」。
 *
 * 【★ 本模块的语义 —— 一处定义，三处复用】
 *
 *   解析顺序：
 *     ① `steps.` 前缀 → 显式命名空间（与模板语法完全一致）
 *     ② 裸引用       → 先查**步骤 id**，查不到再查**输出名**
 *     ③ 字段路径     → 支持嵌套对象与数组下标
 *
 *   ★ 为什么「步骤 id 优先」：
 *     步骤 id 是**唯一**的（一个场景里不重名），而输出名是**作者选的**
 *     （可能撞名）。→ 先查唯一的那套，符合「唯一优先」的直觉。
 *
 *   ★ 为什么仍然要支持输出名：
 *     因为模板的扁平兜底（`{{paper_split}}`）已经支持了输出名，
 *     而 `lookup()` 的 `steps.` 分支只支持步骤 id ——
 *     ★ 两套语义并存 = 场景作者要记两套规则 = 一定有人记错。
 *     → 统一成「三套都认」。
 */

/** ★ 解析步骤引用所需的上下文 */
export interface StepRefContext {
  /** 步骤 id → 该步骤的输出值 */
  stepValues: Record<string, unknown>
  /** 步骤 id → 该步骤的输出变量名 */
  stepOutputs: Record<string, string>
}

/** ★ 一个步骤引用拆开后的结构 */
export interface StepRefParts {
  /** 基础键 —— 步骤 id 或输出名 */
  key: string
  /** 字段路径 —— 已剥掉结构性的 `value` 段 */
  path: string[]
  /** ★ 是否写了显式命名空间前缀 `steps.` */
  explicit: boolean
}

/**
 * ★ 按路径取值 —— 支持嵌套对象与数组下标
 *
 * ★ 中间任一段不存在就返回 undefined（而不是抛错）：
 *   调用方据此判定「引用无效」，并给出可操作的错误提示。
 */
export function getPath(root: unknown, path: string[] | string): unknown {
  const segs = Array.isArray(path) ? path : path.split('.').filter((x) => x.length > 0)
  let cur: unknown = root
  for (const seg of segs) {
    if (cur === null || cur === undefined) return undefined
    if (Array.isArray(cur)) {
      const i = Number(seg)
      if (!Number.isInteger(i) || i < 0 || i >= cur.length) return undefined
      cur = cur[i]
      continue
    }
    if (typeof cur !== 'object') return undefined
    cur = (cur as Record<string, unknown>)[seg]
  }
  return cur
}

/**
 * ★★★ 按「键」找步骤的输出值 —— 先步骤 id，再输出名
 *
 * ★ 这是「双命名空间」的核心。
 *
 * @param key 步骤 id 或输出名
 * @param ctx 解析上下文
 * @returns 找不到返回 undefined
 */
export function resolveStepValue(key: string, ctx: StepRefContext): unknown {
  if (!key) return undefined

  // ① 步骤 id（唯一，优先）
  if (key in ctx.stepValues) return ctx.stepValues[key]

  // ② 输出名（作者选的，可能撞名）
  for (const [stepId, outName] of Object.entries(ctx.stepOutputs)) {
    if (outName === key) return ctx.stepValues[stepId]
  }

  return undefined
}

/**
 * ★★★ 把引用拆成「基础键 + 字段路径」
 *
 * ★★★ 关于 `value` 段的处理 —— 这是本模块最微妙的一处：
 *
 *   模板语法是 `steps.<id>.value.<path>`，
 *   而 `items:` / `basedOn:` 是**裸引用**（`.<id>.<path>`）。
 *   场景作者从模板复制过来时很容易带上 `value` ——
 *   → 让两种写法都能跑，比让作者记住两套语法更可靠。
 *
 *   ★ 但**不能无条件剥掉** `value`：
 *     如果某个步骤的输出里真的有一个叫 `value` 的字段
 *     （很常见，比如 `{value: 42}`），
 *     无条件剥掉就会把 `x.value` 误解成「x 本身」。
 *     → 规则：**只有当被引用对象里没有 `value` 这个自有字段时才剥掉**。
 *
 * @param ref 引用字符串
 */
export function splitStepRef(ref: string): StepRefParts {
  const raw = (ref ?? '').trim()
  if (!raw) return { key: '', path: [], explicit: false }

  // ★ 剥掉显式命名空间前缀 `steps.`
  const explicit = raw.startsWith('steps.')
  const body = explicit ? raw.slice('steps.'.length) : raw

  const dot = body.indexOf('.')
  const key = dot < 0 ? body : body.slice(0, dot)
  const path = dot < 0 ? [] : body.slice(dot + 1).split('.').filter((x) => x.length > 0)
  return { key, path, explicit }
}

/**
 * ★★★ 剥掉结构性的 `value` 段
 *
 * @param path 原始字段路径
 * @param value 被引用对象的整体值
 * @param explicit 是否写了显式命名空间
 */
function stripValueSegment(path: string[], value: unknown, explicit: boolean): string[] {
  if (path.length === 0 || path[0] !== 'value') return path

  // ★ 显式命名空间：`value` 就是「这一步的产出」的结构标记 → 无条件剥掉
  if (explicit) return path.slice(1)

  // ★ 裸引用：只有当被引用对象**没有** `value` 自有字段时才剥掉
  if (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    !Object.prototype.hasOwnProperty.call(value, 'value')
  ) {
    return path.slice(1)
  }
  return path
}

/**
 * ★★★ 解析一个步骤引用 —— `steps.<id>.value.<path>` 或 `<id>.<path>`
 *
 * @param ref 引用字符串
 * @param ctx 解析上下文
 * @returns 找不到返回 undefined
 */
export function resolveStepRef(ref: string, ctx: StepRefContext): unknown {
  const { key, path, explicit } = splitStepRef(ref)
  if (!key) return undefined

  const value = resolveStepValue(key, ctx)
  if (value === undefined) return undefined
  if (path.length === 0) return value

  const segs = stripValueSegment(path, value, explicit)
  if (segs.length === 0) return value
  return getPath(value, segs)
}

/**
 * ★★★ 只解析「基础引用」—— 返回被引用步骤的**整个输出**，忽略字段路径
 *
 * ★ 用途：`branch` 步骤把自己的产出登记成「被引用步骤的整个输出」，
 *   然后再由 `pickRefField` 从里面取字段。
 *   → 这个「先整体、后取字段」的两段式是 branch 的既有语义，
 *     改动它会波及 contract-review 的分支判定，所以这里保持不变。
 *
 * @param ref 引用字符串
 * @param ctx 解析上下文
 * @returns 找不到返回 undefined
 */
export function resolveStepRefBase(ref: string, ctx: StepRefContext): unknown {
  const { key } = splitStepRef(ref)
  if (!key) return undefined
  return resolveStepValue(key, ctx)
}

/**
 * ★★★ 从「已解析的步骤输出」里按引用里的字段路径取值
 *
 * ★ 与 `resolveStepRef` 的区别：
 *   - `resolveStepRef` 自己去找步骤输出（要 ctx）
 *   - `pickRefField` 是「输出已经拿到了，只取字段」
 *
 * ★ 为什么拆成两段：
 *   `branch` 步骤的产出登记的是**被引用步骤的整个输出**（既有语义），
 *   字段提取发生在判定的那一刻。拆开写，两处各司其职。
 *
 * @param ref 引用字符串（字段路径部分会被用上）
 * @param value 已解析的步骤输出
 */
export function pickRefField(ref: string, value: unknown): unknown {
  const { path, explicit } = splitStepRef(ref)
  if (path.length === 0) return value
  const segs = stripValueSegment(path, value, explicit)
  if (segs.length === 0) return value
  return getPath(value, segs)
}

/**
 * ★ 列出「可用的步骤引用名」—— 供错误提示使用
 *
 * ★★★ 为什么要这个：
 *   报错时说「检查上游步骤的 output 名」等于没给用户任何可操作信息。
 *   → 直接把**能用的名字**列出来，用户一眼就知道写错了什么。
 */
export function listStepRefNames(ctx: StepRefContext): string[] {
  const names = new Set<string>()
  for (const stepId of Object.keys(ctx.stepValues)) names.add(stepId)
  for (const outName of Object.values(ctx.stepOutputs)) names.add(outName)
  return [...names].sort()
}
