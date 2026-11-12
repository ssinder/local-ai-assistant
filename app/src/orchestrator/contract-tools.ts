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
 * 抽数字 —— 支持「30%」「60 天」「2 年」「三十天」「九十天」这类写法
 *
 * ★ 只认阿拉伯数字 + 常见中文数字。
 *   「三个月」这种「非数词量词」写法解析不了 → 返回 null → 规则不命中。
 *   ★ 这是**故意的保守**：宁可漏报，不要把「三个月」误判成「3 天」。
 *
 * ★★★ 第三十二轮修正：中文数字原来只匹配**单个汉字** ★★★
 *
 *   原正则 `/([一二两三四五六七八九十])\s*(%|天|日|年|个月|月)/`
 *   只能捕获一个字 → 「九十天」只匹配到「十」→ 解析成 **10**。
 *
 *   ★★ 后果（确定性规则漏报）：
 *     同一份合同，写「90 天」命中「付款周期过长」，
 *     写「九十天」**不命中** → 用户拿到完全相反的风险结论。
 *     而这套规则库的价值主张就是「100% 确定、可复现」——
 *     同义写法给出不同结论，直接打破了这个承诺。
 *
 *   → 改为捕获 1–3 个汉字，并做中文数字 → 阿拉伯数字转换。
 */
function extractNumber(text: string): number | null {
  const m = text.match(/(\d+(?:\.\d+)?)\s*(%|天|日|年|个月|月)/)
  if (m) return Number(m[1])

  // ★ 中文数字：捕获 1–3 个数词（覆盖「九十」「三十五」「一百」）
  const cm = text.match(/([一二两三四五六七八九十百]{1,3})\s*(%|天|日|年|个月|月)/)
  if (cm) return chineseToNumber(cm[1]!)

  return null
}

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
      const n = extractNumber(c.body)
      if (n === null) return { hit: false, evidence: '' }
      // ★★★ 第三十二轮修正：量词后缀必须**同时**认中文写法 ★★★
      //
      //   原来这里只从阿拉伯数字的正则里取后缀：
      //     c.body.match(/(\d+(?:\.\d+)?)\s*(%|天|日|年|个月|月)/)?.[2]
      //   → 中文写法（「九十天」）匹配不上 → 后缀为 undefined
      //   → isDays = false → 规则**永远不命中**。
      //
      //   ★ 这就是「改了一半」的典型：数字解析修好了，
      //     但量词判断还在用只认阿拉伯数字的正则 → 规则仍然漏报。
      //   → 改成直接看原文里紧跟数字的量词，中英文都认。
      const isDays = /天|日/.test(
        c.body.match(/(\d+(?:\.\d+)?|[一二两三四五六七八九十百]{1,3})\s*(%|天|日|年|个月|月)/)?.[2] ?? '',
      )
      if (!isDays || n <= 60) return { hit: false, evidence: '' }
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
      const n = extractNumber(c.body)
      if (n === null || n <= 30) return { hit: false, evidence: '' }
      if (!/%/.test(c.body)) return { hit: false, evidence: '' }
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
      const n = extractNumber(c.body)
      if (n === null || n <= 2) return { hit: false, evidence: '' }
      if (!/年/.test(c.body)) return { hit: false, evidence: '' }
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
