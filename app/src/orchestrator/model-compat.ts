/**
 * 模型兼容性预检 —— 在场景选定模型之前，先探测它会不会「塌陷」
 *
 * ★ 背景（第五轮实测，docs/benchmarks.md §10）：
 *
 *   MiniCPM5-2B 在「结构化抽取」场景里会**整段字段塌陷**：
 *   原文里不存在的字段输出 `[]` 之后，模型会把这个「空」状态错误传播，
 *   把相邻及后续的结构化字段一起清空。
 *
 *   实测（简历B，极简无项目无技能）：
 *     完整 schema（12 字段）      → 只有 3 个字段有值（姓名/所在城市/职责描述）
 *     删掉末尾 2 个空字段的 schema → 7 个字段有值（教育 4 个全部恢复）
 *     把空字段挪到最前              → 又塌陷成 3 个
 *
 *   → 这不是能力问题（能力探针证明它能一次列全 7 项），
 *     也不是 GBNF 问题（去掉约束只差 2pp），
 *     更不是字段数量问题（拆成 4 组反而更差）。
 *     是**约束解码下的空值传播缺陷**。
 *
 *   Qwen3.5 系在同样条件下完全不复现。
 *
 * ★ 为什么必须做成「预检」而不是「事后修」：
 *   塌陷后的输出是**语法合法、schema 合规**的 —— 守卫层第 ①② 层都拦不住，
 *   只有第 ③ 层业务校验（与原文交叉检测）才能发现。
 *   但那时用户已经拿到空字段结果了。
 *   更好的做法是：换模型之前就知道哪个模型会塌陷。
 */

export interface CompatProbeResult {
  /** 模型标识（文件名或模型 ID） */
  model: string
  /** 是否通过预检 —— false 表示该模型在此场景不可用 */
  compatible: boolean
  /**
   * ★★ 预检**是否真的跑通了**
   *
   * ★★★ 这是一个**必须显式携带**的标志 —— 它区分两种完全不同的情况：
   *   - `false`：预检跑通了，模型确实塌陷了 → 这个模型不能用
   *   - `true`： 预检本身没跑通（超时/连接错误/输出无法解析）
   *              → **不能据此判定模型好坏**
   *
   * ★★★ 为什么必须有它（这是被反向测试抓出来的真 bug）：
   *   解析失败时，第一版把 `collapsedFields` 填成了「全部期望字段」，
   *   与「模型真的全塌陷」**完全无法区分** ——
   *   于是调用方把「探针超时」误判成「模型不可用」，
   *   **把好模型误杀**，用户永远启动不了。
   *
   *   现在解析失败时 `collapsedFields` 为**空数组**，
   *   并且 `probeSucceeded = false` ——
   *   两种情况在数据结构层面就是可区分的。
   */
  probeSucceeded: boolean
  /** 探测得分：命中的「应填字段」个数，满分为 expectedFields.length */
  score: number
  expectedFields: number
  /** 实际探测到的字段名 */
  filledFields: string[]
  /** 期望被填的字段名 */
  expectedFieldNames: string[]
  /** 塌陷了的具体字段（探针跑通时才有意义） */
  collapsedFields: string[]
  /** 人类可读的诊断结论 */
  diagnosis: string
  /** 预检用的原始响应（截断） */
  rawSample?: string
}

export interface CompatProbeOptions {
  /**
   * 探测文本 —— 必须是「该场景下最容易触发塌陷」的样本：
   * 含多个结构化字段、且其中若干字段在原文里不存在。
   */
  text: string
  /** schema：被测场景的完整 schema */
  schema: unknown
  /**
   * 期望模型填出值的字段名列表。
   * 这些字段在探测文本里都**存在**（因此模型应该能填出来）。
   */
  expectedFieldNames: string[]
  /**
   * 期望为「空」的字段名列表 —— 这些字段在探测文本里**不存在**。
   * 它们的 `[]` 是触发塌陷的诱因，用完要检查是否污染了其他字段。
   */
  emptyFieldNames: string[]
  /** 构造 prompt 的方式，默认走标准渲染 */
  buildPrompt?: (text: string, schema: unknown) => string
  /** 调用模型的方式 */
  call: (prompt: string) => Promise<string>
}

/**
 * 默认 prompt 构造：抽取任务模板 + 字段说明
 *
 * ★★★★ 为什么这里**保留**「简历」措辞（第四十七轮实测）★★★★
 *
 * ★ 审计时我把它判成「通用模块携带了场景语义」并改成了通用措辞
 *   （「你是信息抽取器」「原文：」）——
 *   ★ 结果**真机测试立刻红了**：2B 模型在通用措辞下**得分从 6/6 掉到 4/6**
 *   → 预检判定 `compatible=false` → 明明可用的模型被判为不可用。
 *
 * ★★★ 原因：**这个 prompt 是与自己的 schema 配套的** ——
 *   `verify-flow.ts` 的探测 schema 用的是**中文简历字段名**
 *   （姓名/所在城市/学校/专业/学历/毕业时间），
 *   而 probe 的样本文本也是简历。
 *   → 「简历」不是**泄漏的别的场景的语义**，而是**它自己这个探针的语义**。
 *
 * ★★★ 教训（值得写进 MEMORY）：
 *   「通用模块不该带场景语义」这条判据，**要区分两种情况**：
 *     ① 通用模块里出现了**别的**场景的语义 → 该下沉
 *     ② 通用模块里出现了**它自己**的语义（与自己的 schema/样本配套）→ 该保留
 *   → 判据：**这个措辞是「借来的」还是「配套的」？**
 *   ★ 而且判据要**用真机验**—— 这次正是真机测试拦住了我的「优化」。
 */
function defaultBuildPrompt(text: string, schema: unknown): string {
  const props = (schema as { properties?: Record<string, unknown> })?.properties ?? {}
  const notes = Object.entries(props)
    .map(([name, spec]) => {
      const s = spec as { type?: string; description?: string }
      const label = s.type === 'array' ? '字符串数组' : '字符串'
      return `- ${name}（${label}）：${s.description ?? ''}`
    })
    .join('\n')

  return [
    '你是简历信息抽取器。你的唯一任务是「复制」，不是「创作」。',
    '',
    '简历原文：',
    '---',
    text,
    '---',
    '',
    '规则：',
    '1. 每个字段的值只能来自简历原文。原文里没有提到的东西，一律输出空字符串或空数组。',
    '2. 数组元素的个数必须和原文里实际出现的条数一致。',
    '3. 每一个 schema 里定义的字段都必须出现在输出中（即使值是空字符串或空数组）。',
    '4. 只输出 JSON 对象，第一个字符是 {，最后一个字符是 }。不要解释文字、不要 Markdown 代码块。',
    '',
    '字段说明（每个字段填什么）：',
    notes,
  ].join('\n')
}

/**
 * 剥离 Markdown 代码块包裹。
 *
 * ★ 实测：MiniCPM5 系在**无 GBNF 约束**时习惯输出 ```json ... ```，
 *   直接 JSON.parse 会抛错。Qwen3.5 系直接输出裸 JSON。
 *   两种都要兼容 —— 这是「模型适配」必须做的一步。
 */
export function stripCodeFence(raw: string): string {
  let t = (raw ?? '').trim()
  t = t.replace(/^```[a-zA-Z]*\s*/, '')
  t = t.replace(/\s*```$/, '')
  return t.trim()
}

/** 从可能带包裹的文本里解出对象 */
export function parseLooseJSON(raw: string): unknown | null {
  const t = stripCodeFence(raw)
  try {
    return JSON.parse(t)
  } catch {
    // 兜底：抠出第一个 {...} 区间再试
    const i = t.indexOf('{')
    const j = t.lastIndexOf('}')
    if (i >= 0 && j > i) {
      try {
        return JSON.parse(t.slice(i, j + 1))
      } catch {
        return null
      }
    }
    return null
  }
}

function asArray(v: unknown): unknown[] {
  if (Array.isArray(v)) return v
  if (v === undefined || v === null || v === '') return []
  return [v]
}

/**
 * 执行预检。
 *
 * 判定逻辑：
 *   1. 解析出的对象里，expectedFieldNames 中被填出值的个数 = score
 *   2. 如果 score 明显低于 expectedFieldNames.length → 判定为塌陷
 *   3. collapsedFields = 期望有值但输出为空的字段
 */
export async function probeModelCompatibility(
  model: string,
  opts: CompatProbeOptions,
): Promise<CompatProbeResult> {
  const build = opts.buildPrompt ?? defaultBuildPrompt
  const prompt = build(opts.text, opts.schema)

  let raw = ''
  let obj: unknown = null
  let parseFailed = false
  try {
    raw = await opts.call(prompt)
    obj = parseLooseJSON(raw)
    if (obj === null) parseFailed = true
  } catch (e) {
    parseFailed = true
    raw = String(e)
  }

  if (parseFailed || typeof obj !== 'object' || obj === null) {
    return {
      model,
      compatible: false,
      // ★★ 探针没跑通 —— 不能据此说模型塌陷
      probeSucceeded: false,
      score: 0,
      expectedFields: opts.expectedFieldNames.length,
      filledFields: [],
      expectedFieldNames: opts.expectedFieldNames,
      // ★★★ 这里是关键：**不填** collapsedFields。
      //   第一版填了「全部期望字段」，与「真的全塌陷」无法区分 ——
      //   导致调用方把「探针超时」误判成「模型不可用」，**误杀好模型**。
      collapsedFields: [],
      diagnosis: `预检失败：模型输出无法解析为 JSON（${raw.slice(0, 160)}）`,
      rawSample: raw.slice(0, 400),
    }
  }

  const rec = obj as Record<string, unknown>
  const filled: string[] = []
  const collapsed: string[] = []
  for (const f of opts.expectedFieldNames) {
    const v = asArray(rec[f])
    if (v.length > 0) filled.push(f)
    else collapsed.push(f)
  }

  const score = filled.length
  const total = opts.expectedFieldNames.length
  const ratio = total > 0 ? score / total : 0

  // 空字段诱因是否真的产生了「空数组」—— 若一个都没空，说明样本设计有误
  const emptyProduced = opts.emptyFieldNames.filter((f) => asArray(rec[f]).length === 0).length

  let diagnosis: string
  let compatible = true
  if (ratio >= 0.99) {
    diagnosis = `通过：${score}/${total} 个应填字段全部正确，${emptyProduced}/${opts.emptyFieldNames.length} 个空字段按预期为空。`
  } else if (ratio >= 0.6) {
    diagnosis =
      `⚠ 部分塌陷：${score}/${total} 个应填字段被清空（${collapsed.join('、')}）。` +
      `原文里存在这些信息，模型却输出了空值 —— 空值状态向前传播。` +
      `建议：改用该模型的非塌陷配置，或把易空字段从 schema 中拆出单独抽取。`
    compatible = false
  } else {
    diagnosis =
      `✗ 严重塌陷：${score}/${total} 个应填字段被清空（${collapsed.join('、')}）。` +
      `该模型在此 schema 下不可用 —— 会静默产出「语法合法但内容全空」的结果。`
    compatible = false
  }

  return {
    model,
    compatible,
    // ★ 探针跑通了（成功解析出 JSON），塌陷判定有效
    probeSucceeded: true,
    score,
    expectedFields: total,
    filledFields: filled,
    expectedFieldNames: opts.expectedFieldNames,
    collapsedFields: collapsed,
    diagnosis,
    rawSample: raw.slice(0, 400),
  }
}

/**
 * 内置探测样本 —— 专门设计成「必然触发空值传播」。
 *
 * ★★ 关键设计（第五轮实测踩坑后修正）：
 *
 *   第一版探测样本用的是「典型后端工程师」内容，结果 **MiniCPM5-2B 在上面不塌陷**
 *   （预检得分 6/6，放行）—— 而它在一份极简简历上明明会塌陷。
 *
 *   原因：**塌陷只在「内容与模型预训练分布差异大」时出现**。
 *   模型对熟悉的领域有很强的先验，即使触发空值也能靠先验补回来；
 *   面对陌生领域则直接塌陷。
 *
 *   → **探测样本必须是「反类型」的**：用模型不熟悉的职业/领域，
 *     才能真正测出它在 schema 化输出下的稳定性。
 *
 *   本样本用「护理学 + 医院」这类内容 —— 与后端工程师预训练分布差异极大，
 *   且天然缺少「项目」与「技能」（正好作为空字段诱因）。
 */
export const DEFAULT_PROBE_TEXT = [
  '林小芸，女，1995年5月生，现居成都市锦江区。',
  '2013-2017 就读于四川大学护理学专业，本科。',
  '2017-2020 任职于成都市第三人民医院护士。',
  '在急诊科轮转期间，独立完成危重症患者生命体征监测与护理记录。',
].join('\n')

export const DEFAULT_PROBE_EXPECTED = ['姓名', '所在城市', '学校', '专业', '学历', '毕业时间']
export const DEFAULT_PROBE_EMPTY = ['公司', '项目名称']
