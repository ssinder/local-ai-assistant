/**
 * ★★★★ 合同审查专用工具 —— 「确定性问题 0 模型参与」的落地 ★★★★
 *
 * 【为什么合同审查要单独一套工具，而不是复用 read_file + 让模型自己判断】
 *
 * 第一性原理：合同风险里有一部分是**纯数字/纯关键词**问题，
 * 它们**不需要任何智能**，只需要精确：
 *
 *   「付款周期 > 60 天」      → 正则 + 数值比较，100% 可靠
 *   「违约金比例 > 30%」      → 正则 + 数值比较，100% 可靠
 *   「竞业限制期限 > 2 年」    → 正则 + 数值比较，100% 可靠
 *
 * ★★ 把这些交给 2B 小模型来判断，结果是**不可复现的**：
 *   同一个合同，两次跑可能给出不同的风险结论。
 *   而用户拿到一份「时灵时不灵」的合同审查工具，会直接失去信任。
 *
 * → 规则命中 = 100% 确定（脚本算出，模型只负责转述）
 * → 模型判定 = 仅供参考（必须标记，且与规则结论冲突时降级为「待人工复核」）
 *
 * ★★★ 这条分工与本项目整个架构主张一致：
 *   「模型只做它擅长的那一步（读出条款类型与理由），其余全部走脚本。」
 *
 * 【与已有工具的关系】
 *
 * ★ 本文件**不重复实现** read_file —— 复用 tools.ts 的读文件能力，
 *   保证输入预检（空文件/乱码/截断）这条防线对合同同样生效。
 *
 * ★ 本文件新增的两个工具都是**纯函数式**的：
 *   splitContract  —— 纯文本 → 条款数组（无 IO）
 *   scanContractRules —— 条款数组 → 命中项数组（无 IO）
 *   两者都可被单元测试直接测，不需要文件系统。
 */

// ─────────────────────────────────────────────────────────────
// 类型
// ─────────────────────────────────────────────────────────────

/** 合同里的一条（按「第X条」切分） */
export interface ContractClause {
  /** 条款序号（1 起） */
  index: number
  /** 条款标题，如「付款方式」 */
  title: string
  /** 条款正文 */
  body: string
  /** 该条在原文中的字符偏移 —— 供 UI 定位与人工核对 */
  offset: number
}

/** 规则库命中的一项 */
export interface RuleHit {
  /** 规则 id */
  ruleId: string
  /** 规则中文名 */
  ruleName: string
  /** 风险级别 */
  level: 'high' | 'medium' | 'low'
  /** 命中的条款序号 */
  clauseIndex: number
  /** 命中的原文片段（供人工核对，不做改写） */
  evidence: string
  /** 说明这条为什么是风险 */
  reason: string
}

// ─────────────────────────────────────────────────────────────
// 规则库
// ─────────────────────────────────────────────────────────────

/**
 * ★★★ 本地规则库 —— 确定性风险扫描
 *
 * ★ 规则用「正则 + 数值阈值」表达，**不调用模型**。
 *   每条规则都必须能回答一个问题：
 *   「这条命中了，能在原文里指出是哪几个字吗？」
 *   答不上来的规则，说明它不该在规则库里（那是模型该做的事）。
 */
export interface ContractRule {
  id: string
  name: string
  level: RuleHit['level']
  /** 说明为什么是风险（面向小白） */
  reason: string
  /** 命中判定 */
  match: (clause: ContractClause) => { hit: boolean; evidence: string }
}

/**
 * ★★ 按**量词类别**提取条款里出现的**全部**数值
 *
 * ★★★ 第三十三轮重构：从「取第一个数」改成「按类别取全部数」 ★★★
 *
 * 【原实现的结构性缺陷】
 *
 *   `extractNumber(text)` 返回**第一个**匹配到的「数字 + 量词」。
 *   但规则的语义是「**有没有**超过阈值的值」，不是「第一个值是多少」。
 *
 *   实测（第三十三轮自造素材）：
 *     条款原文含「百分之三十」+「九十日」
 *     → 第一个匹配是「三十日」（来自「三十」紧跟「日」）
 *     → n = 30 ≤ 60 → **规则漏报**
 *     → 同一条款里的「九十天」根本没被取到
 *
 *   ★★ 这类缺陷在真实合同里极常见：
 *     一条付款条款往往同时含「预付百分之三十」「验收后三十日」「最长九十日」
 *     —— 只看第一个数，规则结论完全取决于**哪个数字先出现**，
 *     这与规则库「可复现」的承诺背道而驰。
 *
 * 【新语义】
 *
 *   返回一个「数值 → 量词类别」的清单，规则按自己关心的类别取**最大值**：
 *   - `percent`  百分比（30% / 百分之五十）
 *   - `days`     天数（60 天 / 九十日）
 *   - `years`    年数（2 年 / 三年）
 *   - `months`   月数（3 个月 / 三个月）
 *
 * ★ 为什么用「最大值」而不是「第一个」：
 *   阈值规则的语义就是「存在一个超过阈值的值」→ 取最大值语义正确，
 *   且与数字在原文中的出现顺序**无关** —— 这才是「可复现」。
 *
 * ★ 为什么把「量词类别」显式建模，而不是继续让每条规则自己写正则：
 *   第三十二轮「九十天」的洞、第三十三轮「百分之五十」的洞、
 *   这次「只看第一个数」的洞 —— **根子都是同一个**：
 *   「数字怎么写」与「阈值怎么比」被拆散在多处，
 *   每修一处都会漏掉另一处。
 *   → 收敛到**一个**提取入口，规则只声明「我关心哪类量」。
 */
interface NumberFacts {
  /** 百分比 */
  percent: number[]
  /** 天数 */
  days: number[]
  /** 年数 */
  years: number[]
  /** 月数 */
  months: number[]
  /**
   * ★★★ 第三十三轮：带**上下文**的天数事实 ★★★
   *
   *   为什么需要上下文：
   *     「逾期超过九十日可解约」里的九十日是**解约触发期**，
   *     「最长不得超过九十日」里的九十日是**付款周期** ——
   *     数字一样，**含义完全不同**。
   *
   *   ★ 不带上下文就会**误报**：
   *     违约责任条款里的「九十日」被当成付款周期 →
   *     报告里出现一条「付款周期过长」但依据原文讲的是违约金 ——
   *     用户看到的是**错误的风险标签**。
   *
   *   ★★★ 这条规则库的核心价值是「100% 确定」——
   *     误报和漏报一样伤信任。所以宁可**不报**也不误报。
   */
  dayFacts: Array<{ value: number; context: string }>
}

/**
 * 按量词类别提取全部数值（中英文写法统一处理）
 *
 * ★ 中文数字解析失败时**跳过**而不是中断整段 ——
 *   「三个月」这种写法解析不了，但它不影响同条款里其他数字。
 */
function extractNumberFacts(text: string): NumberFacts {
  const facts: NumberFacts = { percent: [], days: [], years: [], months: [], dayFacts: [] }

  const push = (value: number | null, unit: string): void => {
    if (value === null) return
    if (unit === '%') facts.percent.push(value)
    else if (unit === '天' || unit === '日') facts.days.push(value)
    else if (unit === '年') facts.years.push(value)
    else if (unit === '个月') facts.months.push(value)
    else if (unit === '月') facts.months.push(value)
  }

  // 形态①：中文百分数（百分之五十 / 千分之五）
  //   → 数词在量词**后面**，必须单独处理。
  for (const m of text.matchAll(/[百千]分之\s*([一二两三四五六七八九十]{1,3})/g)) {
    push(chineseToNumber(m[1]!), '%')
  }

  // 形态②：阿拉伯数字 + 量词（30% / 60 天 / 2 年 / 3 个月）
  for (const m of text.matchAll(/(\d+(?:\.\d+)?)\s*(%|天|日|年|个月|月)/g)) {
    push(Number(m[1]), m[2]!)
  }

  // 形态③：中文数词 + 量词（三十天 / 九十天 / 三个月）
  for (const m of text.matchAll(/([一二两三四五六七八九十百]{1,3})\s*(%|天|日|年|个月|月)/g)) {
    push(chineseToNumber(m[1]!), m[2]!)
  }

  // ★★★ 天数事实带**上下文**（第三十三轮新增）★★★
  //
  //   目的：区分「这个天数说的是什么事」。
  //   「逾期超过九十日」→ 解约触发期 → 不是付款周期
  //   「最长不得超过九十日」→ 付款周期 → 是
  //
  //   上下文取「数字前 24 个字」——
  //   足够覆盖「逾期超过」/「最长不得超过」这类限定语，
  //   又不会把整条款都拉进来。
  for (const m of text.matchAll(
    /(\d+(?:\.\d+)?)\s*(天|日)|([一二两三四五六七八九十百]{1,3})\s*(天|日)/g,
  )) {
    const value = m[1] !== undefined ? Number(m[1]) : chineseToNumber(m[3]!)
    if (value === null) continue
    const start = Math.max(0, m.index ?? 0)
    facts.dayFacts.push({
      value,
      context: text.slice(Math.max(0, start - 24), start),
    })
  }

  return facts
}

/**
 * 取某一类量词的**最大值**（无则 null）
 *
 * ★ 取最大值而非第一个 —— 见上面 NumberFacts 的长注释。
 */
/**
 * ★★★★ 收窄 kind（第三十八轮）★★★★
 *
 * ★★ 为什么不能是 `keyof NumberFacts`：
 *   `NumberFacts` 里有一个 `dayFacts` 字段，类型是
 *   `Array<{ value: number; context: string }>`（带出处，不是纯数字）
 *   → `facts[kind]` 的类型就是 `number[] | {value,context}[]`
 *   → `Math.max(...arr)` 要求 `number[]` → tsc 报 TS2345
 *
 * ★★ 为什么**收窄类型**而不是加断言：
 *   实际调用点只用 `'percent'` / `'years'` / `'days'` / `'months'`，
 *   **从不用** `dayFacts`（它需要带出处，走另一条路径）
 *   → 所以正确做法是让类型**表达真实的约束**
 *   → 而不是 `as number[]` 硬转（那是「断言掩盖真实契约」）
 */
function maxOf(
  facts: NumberFacts,
  kind: Exclude<keyof NumberFacts, 'dayFacts'>,
): number | null {
  const arr = facts[kind]
  return arr.length ? Math.max(...arr) : null
}

/**
 * ★ 取「**确实是付款周期**」的天数最大值
 *
 * ★★★ 第三十三轮新增：消解「天数含义不同」的误报 ★★★
 *
 *   问题：违约责任条款里的「逾期超过九十日」是**解约触发期**，
 *   不是付款周期。但两者都是「天数 + 超过 60」→
 *   → 规则误报「付款周期过长」，依据原文却讲的是违约金。
 *
 *   判据（**保守**：宁可漏报也不误报）：
 *   - 天数前面 24 字里出现「逾期/解约/违约/赔偿/终止/解除」→ **排除**
 *   - 出现「付款/支付/结算/对账/最长/不得超过/不迟于/之内」→ **算**
 *   - 两者都没有 → **算**（原文本来就在付款相关条款里）
 *
 *   ★ 为什么保守是对的：
 *     这套规则库卖的是「100% 确定、可复现」。
 *     误报会让用户白紧张；漏报只是少提醒一条。
 *     → 两者都不可接受，但**误报更伤信任**（用户发现一条不成立就再也不信了）。
 */
function maxPaymentCycleDays(facts: NumberFacts): number | null {
  const candidates = facts.dayFacts.filter((d) => {
    if (d.value <= 60) return false
    const ctx = d.context
    // ★ 排除「不是付款周期」的语境
    if (/逾期|解约|违约|赔偿|终止|解除|滞纳|罚款/.test(ctx)) return false
    return true
  })
  if (!candidates.length) return null
  return Math.max(...candidates.map((d) => d.value))
}

// ★★★ 第三十三轮：删除了旧的 `extractNumber(text)` ★★★
//
//   它返回「全文第一个数字+量词」，语义上与阈值规则**不兼容**
//   （规则问的是「有没有超过阈值的值」，不是「第一个值是多少」）。
//
//   ★ 为什么直接删掉而不是留着：
//   留着的唯一风险就是「下一个人顺手用了它」→ 同样的 bug 再犯一次。
//   → 阈值型规则一律走 `maxOf(extractNumberFacts(...), kind)`。

/**
 * ★ 中文数字 → 阿拉伯数字
 *
 * 支持：一 / 十 / 十五 / 二十 / 三十 / 三十五 / 九十九 / 一百 / 一百二十
 *
 * ★ 规则（与中文习惯一致）：
 *   - 「十X」= 10 + X        （十五 → 15）
 *   - 「X十Y」= X*10 + Y    （三十五 → 35）
 *   - 「X十」= X*10         （三十 → 30）
 *   - 「X百」= X*100        （一百 → 100）
 *   - 「X百Y十Z」= X*100 + Y*10 + Z
 *
 * ★ 解析不了就返回 null → 规则不命中（保持「宁可漏报」的保守约定）。
 */
function chineseToNumber(s: string): number | null {
  const digits: Record<string, number> = {
    一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5,
    六: 6, 七: 7, 八: 8, 九: 9,
  }
  const units: Record<string, number> = { 十: 10, 百: 100 }

  let total = 0      // 已完成的部分（如「一百」的 100）
  let current = 0    // 当前正在读的数字（如「三十五」中的 5）
  let seen = false   // 是否见过任何有效数字

  for (const ch of s) {
    if (ch in digits) {
      current = digits[ch]!
      seen = true
    } else if (ch in units) {
      const unit = units[ch]!
      // ★ 「十」前没有数字 → 视作 1（「十五」= 15，不是「零十五」）
      total += (current === 0 ? 1 : current) * unit
      current = 0
      seen = true
    } else {
      return null // 出现不认识的字 → 解析失败
    }
  }

  if (!seen) return null
  return total + current
}

/**
 * ★★ 规则库本体
 *
 * ★ 覆盖的是「查表即可判定」的风险 —— 阈值明确、可复现。
 *   「条款是否对甲方不利」这种需要理解语义的问题，**不在这里**，
 *   那是模型那一步的事（并且必须允许它回答「不确定」）。
 */
export const CONTRACT_RULES: ContractRule[] = [
  {
    id: 'payment-cycle-too-long',
    name: '付款周期过长',
    level: 'high',
    reason: '付款周期超过 60 天，占用你大量现金流，且通常意味着对方也缺钱。',
    match: (c) => {
      const m = c.body.match(/付款|支付|结算|对账/)
      if (!m) return { hit: false, evidence: '' }
      // ★★★ 第三十三轮重构：按量词类别取**最大值**，而不是「第一个数」 ★★★
      //
      //   原来这里取全文第一个「数字+量词」——
      //   实测条款「百分之三十」+「九十日」时，
      //   先匹配到的是「三十日」→ n=30 ≤ 60 → **规则漏报**。
      //   → 现在只取「天数」这一类的最大值 → 90 → 命中。
      //
      //   ★ 语义更对：阈值规则问的是「**有没有**超过阈值的值」，
      //     与数字在原文中的出现顺序无关 —— 这才是「可复现」。
      //
      // ★★★ 第三十三轮再修正：排除「解约/违约」语境的天数 ★★★
      //   「逾期超过九十日」不是付款周期 → 误报会让用户白紧张。
      const n = maxPaymentCycleDays(extractNumberFacts(c.body))
      if (n === null) return { hit: false, evidence: '' }
      return { hit: true, evidence: c.body.slice(0, 60) }
    },
  },
  {
    id: 'penalty-ratio-too-high',
    name: '违约金比例过高',
    level: 'high',
    reason: '违约金超过 30% 属于明显失衡，一旦触发你将承担远超预期的损失。',
    match: (c) => {
      if (!/违约金|赔偿/.test(c.body)) return { hit: false, evidence: '' }
      // ★★★ 第三十三轮重构：只看「百分比」这一类的最大值 ★★★
      //   （原来取全文第一个数 → 条款里的「三十日」会抢先匹配 → 漏报）
      const n = maxOf(extractNumberFacts(c.body), 'percent')
      if (n === null || n <= 30) return { hit: false, evidence: '' }
      return { hit: true, evidence: c.body.slice(0, 60) }
    },
  },
  {
    id: 'unilateral-modification',
    name: '对方可单方变更',
    level: 'high',
    reason: '对方可以单方面修改合同内容，而你无法拒绝 —— 这是最常见的「坑」。',
    match: (c) => {
      if (!/(单方|单方面|自行)?(有权)?(变更|调整|修改)/.test(c.body)) return { hit: false, evidence: '' }
      if (!/单方|无需|事先?同意|书面同意/.test(c.body)) return { hit: false, evidence: '' }
      return { hit: true, evidence: c.body.slice(0, 60) }
    },
  },
  {
    id: 'unlimited-liability',
    name: '无限责任',
    level: 'high',
    reason: '没有责任上限，意味着最坏情况你要赔光全部。',
    match: (c) => {
      if (!/责任|赔偿|损失/.test(c.body)) return { hit: false, evidence: '' }
      if (!/(全部|所有|一切|无限|不设上限|无上限)/.test(c.body)) return { hit: false, evidence: '' }
      return { hit: true, evidence: c.body.slice(0, 60) }
    },
  },
  {
    id: 'non-compete-too-long',
    name: '竞业限制期限过长',
    level: 'medium',
    reason: '竞业限制超过 2 年会实质性影响你换工作，法律上通常不被支持。',
    match: (c) => {
      if (!/竞业/.test(c.body)) return { hit: false, evidence: '' }
      // ★★★ 第三十三轮重构：只看「年数」这一类的最大值 ★★★
      //   （原来取全文第一个数 → 「五年」可能被前面的「五年内」之外的东西抢先匹配）
      const n = maxOf(extractNumberFacts(c.body), 'years')
      if (n === null || n <= 2) return { hit: false, evidence: '' }
      return { hit: true, evidence: c.body.slice(0, 60) }
    },
  },
  {
    id: 'payment-before-acceptance',
    name: '先付款后验收',
    level: 'medium',
    reason: '要求先付全款再验收/交付，一旦对方违约你几乎没有追回手段。',
    match: (c) => {
      if (!/预付|首付|全款|先行支付|提前支付/.test(c.body)) return { hit: false, evidence: '' }
      if (!/验收|交付|完成|提供/.test(c.body)) return { hit: false, evidence: '' }
      return { hit: true, evidence: c.body.slice(0, 60) }
    },
  },
  {
    id: 'no-refund',
    name: '无条件不退不换',
    level: 'medium',
    reason: '无论交付质量如何都不支持退款，出了问题你没有退出机制。',
    match: (c) => {
      if (!/不退|不换|不予退款|不得退款|概不退款/.test(c.body)) return { hit: false, evidence: '' }
      return { hit: true, evidence: c.body.slice(0, 60) }
    },
  },
]

// ─────────────────────────────────────────────────────────────
// 分条
// ─────────────────────────────────────────────────────────────

/**
 * ★★ 按「第X条 / 第X章」把合同正文切成条款
 *
 * ★ 为什么必须切条：
 *   整份合同塞进 prompt 会挤爆小模型的 ctx，
 *   而且模型在长文本里定位条款的准确率显著下降。
 *   → 切条后每次只处理 3~5 条。
 *
 * ★ 为什么切条要在**脚本**里做：
 *   这是纯字符串处理，模型做会引入不稳定性（切点飘移）。
 *
 * @param text 合同全文
 */
export function splitContract(text: string): ContractClause[] {
  const src = text ?? ''
  // 匹配「第X条」「第X章」「一、」这类条款起始标记
  const re = /^\s*(?:第\s*[0-9一二三四五六七八九十百]+\s*[条章节]|【[^】]{1,20}】)\s*/gm
  const marks: Array<{ index: number; len: number }> = []
  let m: RegExpExecArray | null
  while ((m = re.exec(src)) !== null) {
    marks.push({ index: m.index, len: m[0].length })
  }

  // 一个标记都找不到 → 整份当成一条（总比什么都不产出好）
  if (marks.length === 0) {
    const body = src.trim()
    return body ? [{ index: 1, title: '合同正文', body, offset: 0 }] : []
  }

  const clauses: ContractClause[] = []
  for (let i = 0; i < marks.length; i++) {
    const start = marks[i]!.index + marks[i]!.len
    const end = i + 1 < marks.length ? marks[i + 1]!.index : src.length
    const raw = src.slice(start, end).trim()
    if (!raw) continue
    // 标题 = 正文第一行（到第一个换行或句号前）
    const title = raw.split(/[\n。；;]/)[0]!.trim().slice(0, 40) || `第${i + 1}条`
    clauses.push({
      index: clauses.length + 1,
      title,
      body: raw,
      offset: start,
    })
  }
  return clauses
}

// ─────────────────────────────────────────────────────────────
// 规则扫描
// ─────────────────────────────────────────────────────────────

/**
 * ★★★ 跑规则库扫描 —— 100% 确定性
 *
 * @param clauses 分条结果
 * @param rules 可注入自定义规则（测试用；缺省用标准规则库）
 */
export function scanContractRules(
  clauses: ContractClause[],
  rules: ContractRule[] = CONTRACT_RULES,
): RuleHit[] {
  const hits: RuleHit[] = []
  for (const c of clauses) {
    for (const r of rules) {
      let res: { hit: boolean; evidence: string }
      try {
        res = r.match(c)
      } catch {
        // ★ 规则本身出错不能拖垮整条流程 —— 跳过这条规则继续
        continue
      }
      if (!res.hit) continue
      hits.push({
        ruleId: r.id,
        ruleName: r.name,
        level: r.level,
        clauseIndex: c.index,
        evidence: res.evidence,
        reason: r.reason,
      })
    }
  }
  return hits
}
