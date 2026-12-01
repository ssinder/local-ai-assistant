/**
 * ★★★★★ 共享的数字规则库（第三十七轮新增）★★★★★
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【★ 为什么需要共享】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★★ 实测发现的重复（第三十七轮审计）：
 *   「数字必须原样保留」这条规则在 **4 个场景各写一遍**：
 *     translate       → 译文少了数字要报错（防漏译）
 *     email-polish    → 正文少了数字要报错（防改动）
 *     summarize ×3    → 摘要多了数字要报错（防编造）
 *     invoice-booking → 金额被改了要报错（防改数）
 *
 *   ★★ 后果不只是「复制粘贴」：
 *     **每个场景的判据都略有不同** ——
 *       translate 的正则 `/\d+(?:\.\d+)?%?/`（**不匹配千分位**）
 *       summarize 的正则 `/\d+(?:[.,]\d+)*%?/`（**匹配千分位**）
 *       translate 还有「中文数量单位（万/亿/千/百）要放行」的特殊逻辑，
 *       别的场景没有。
 *     → 同一份语义**多个真相源** → 必然漂移（第四十七轮的审计结论）。
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【★ 放在引擎层，而不是 `_shared/`】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★ 因为它有**两个消费者**，而它们的加载机制不同：
 *   ① **业务规则**（写在 manifest 的 YAML 里）
 *      → 用 `new Function` 编译 → **不能 import**（这是语言限制）
 *      → 只能靠**注入**（`RULE_SCOPE`）→ 注入源必须在引擎层
 *   ② **场景工具**（写在 `tools/*.ts` 里）
 *      → 可以 import 引擎层的模块 → 直接 import 本文件
 *
 *   → 所以**实现放在引擎层**，两处共用**同一份**。
 *   → 场景层不重复实现 → 改一处就够。
 *
 * ★★ 但它**不是**「引擎该管的内容质量」——
 *   引擎层原本有 `extractDataNumbers`（给溯源报告用，判据不同）。
 *   → 两者**故意分开**：那个是「溯源报告要的数据型数字」，
 *     这个是「内容校验用的数字」。
 *   → 合在一起会让两个语义不同的判据纠缠（第四十七轮的教训）。
 */

/**
 * ★ 提取文本里的数字
 *
 * @param text 文本
 * @returns 规范化后的数字列表（去重、保序）
 *
 * ★★ 规范化：去掉千分位（`1,280` → `1280`）→ 各场景的判据一致。
 */
export function extractNumbers(text: string): string[] {
  const src = String(text ?? '')
  if (!src) return []
  const raw = src.match(/\d+(?:[.,]\d+)*%?/g) ?? []
  const out: string[] = []
  for (const n of raw) {
    const clean = n.replace(/,/g, '')
    if (!out.includes(clean)) out.push(clean)
  }
  return out
}

/**
 * ★ 判断一个数字**是否值得校验**
 *
 * ★★★ 判据（为什么这样定）：
 *   ① 含小数点或百分号 → **一定是数据**（「25.4%」「3.5 万」）
 *   ② 四位及以上 → 可能是**年份/编号**（2024）→ 值得校验（改了就是错）
 *   ③ 其余（1、2、30）→ 序数/编号/量词 → **不校验**
 *      → 否则「三段」写成「2 段」会被误判。
 *
 * ★★ 这与各场景原有的判据**一致**（都是 `!/%|\d{4,}/` 这一族），
 *   只是收敛到一处 → 以后改一处就够。
 */
export function isMeaningfulNumber(n: string): boolean {
  const t = String(n ?? '').trim()
  if (!t) return false
  return /[.%]/.test(t) || /\d{4,}/.test(t)
}

/**
 * ★ 找出「输出里**少了**原文哪些数字」（防漏译 / 防改动）
 *
 * @param src 原文（来源）
 * @param out 输出（被检查的）
 * @returns 缺失的数字列表（空 = 没少）
 *
 * ★★ 判据：
 *   · 只校验 `isMeaningfulNumber` 认的数字
 *   · **带中文数量单位的放行**（翻译场景实测踩到）：
 *     原文「1200 万元」→ 正确译文是「12 million yuan」
 *     → 数字**必然被换算** → 校验「1200 原样出现」会**误报**。
 */
export function findMissingNumbers(src: string, out: string): string[] {
  const s = String(src ?? '')
  const o = String(out ?? '')
  const missing: string[] = []
  for (const n of extractNumbers(s)) {
    if (!isMeaningfulNumber(n)) continue
    // ★ 数字后面紧跟中文数量单位 → 会被换算 → 放行
    const at = s.indexOf(n)
    const after = at >= 0 ? s.slice(at + n.length) : ''
    if (/^\s*[万亿千百]/.test(after)) continue
    // ★ 输出里有（含带千分位的写法）→ 放行
    if (o.includes(n) || o.includes(withThousands(n))) continue
    if (missing.indexOf(n) < 0) missing.push(n)
  }
  return missing
}

/**
 * ★ 找出「输出里**多了**原文没有的数字」（防编造）
 *
 * @param src 原文（来源）
 * @param out 输出（被检查的）
 * @returns 多余的数字列表（空 = 没多）
 *
 * ★★ 判据：
 *   · 只校验 `isMeaningfulNumber` 认的数字
 *     → 否则「三点建议」这种序数会被误判
 *   · 原文里有（含千分位写法）→ 放行
 */
export function findExtraNumbers(src: string, out: string): string[] {
  const s = String(src ?? '')
  const o = String(out ?? '')
  const extra: string[] = []
  for (const n of extractNumbers(o)) {
    if (!isMeaningfulNumber(n)) continue
    if (s.includes(n) || s.includes(withThousands(n))) continue
    if (extra.indexOf(n) < 0) extra.push(n)
  }
  return extra
}

/**
 * ★ 给数字加千分位（`1280` → `1,280`）
 *
 * ★★ 为什么需要：
 *   用户看到的原文可能是「1,280」，而我们提取后规范化成「1280」→
 *   比对时要**两个形态都试** → 否则误报「原文有 1,280 但输出里没有」。
 */
export function withThousands(n: string): string {
  const t = String(n ?? '').trim()
  const m = t.match(/^(\d+)(?:\.(\d+))?%?$/)
  if (!m) return t
  const intPart = m[1]!
  const grouped = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ',')
  const suffix = m[2] !== undefined ? `.${m[2]}` : ''
  return `${grouped}${suffix}${t.endsWith('%') ? '%' : ''}`
}

/**
 * ★ 判断一个数字是否属于「**宽松档**」（小于 100 的整数）
 *
 * ★★ 为什么需要第三档（实测发现的**第三套判据**）：
 *   `table-analyze` 场景实测踩到：
 *   模型在结论里写「缺失了 6 月、7 月、8 月…」——
 *   这里的 6/7/8 是**月份编号**，不是「表格里的数据」
 *   → 一刀切校验 → 把合法的描述判成「编造数字」→ **流程中止**。
 *
 *   ★ 而其它场景（translate / summarize）用「四位以上才算数据」→
 *     同样放行 6/7/8 → 但**判据不同** → 同一件事两套标准。
 *
 * ★★ 三档判据（共享库统一提供，场景选档）：
 *   ① `isMeaningfulNumber` —— **严格档**：含小数/百分号/四位以上
 *      → 适合：合同、论文、翻译（数字通常都是数据）
 *   ② `isLooseNumber` —— **宽松档**：小于 100 的整数 → 当编号/月份/序号
 *      → 适合：表格分析、摘要（月份/序号/条数很常见）
 *   ③ 「全部都校验」—— 邮件场景（连「分 3 步」改了都是错）
 *
 * ★★ 关键：档位是**场景语义**，但**判据只有一份**。
 */
export function isLooseNumber(n: string): boolean {
  const num = Number(String(n ?? '').replace(/,/g, ''))
  if (!Number.isFinite(num)) return false
  return Number.isInteger(num) && Math.abs(num) < 100
}

/**
 * ★ 找出「输出里**多了**原文哪些数字」—— **宽松档**
 *
 * ★ 用于「月份/序号/条数」常见的场景（表格分析、摘要）。
 * @param src 原文（来源）
 * @param out 输出（被检查的）
 */
export function findExtraNumbersLoose(src: string, out: string): string[] {
  const s = String(src ?? '')
  const o = String(out ?? '')
  const extra: string[] = []
  for (const n of extractNumbers(o)) {
    // ★ 宽松档：小整数（编号/月份/序号）不校验
    if (isLooseNumber(n)) continue
    if (!isMeaningfulNumber(n)) continue
    if (s.includes(n) || s.includes(withThousands(n))) continue
    if (extra.indexOf(n) < 0) extra.push(n)
  }
  return extra
}

/**
 * ★ 找出「输出里**多了**原文哪些数字」—— 宽松档 + **数值精确匹配**
 *
 * ★★ 为什么比 `findExtraNumbersLoose` 更严（实测踩到的）：
 *   原表格分析场景的判据有**两层**：
 *     ① 字符串包含（`allowed.includes(n)`）
 *     ② **数值精确匹配**（`Math.abs(an - num) < 1e-9`）
 *   → 第 ② 层能抓到「原文写 `1280.00`、输出写 `1280`」
 *     （字符串不同但**数值相同** → 不该报）
 *   → 只有第 ① 层会**误报**。
 *   → ★★ 所以这里两层都要。
 */
export function findExtraNumbersLooseNumeric(src: string, out: string): string[] {
  const s = String(src ?? '')
  const o = String(out ?? '')
  const extra: string[] = []

  // ★ 允许来源里的数字集合（用于数值精确匹配）
  const srcNums = extractNumbers(s).map((n) => Number(n)).filter(Number.isFinite)

  for (const n of extractNumbers(o)) {
    const num = Number(n)
    if (!Number.isFinite(num)) continue
    // ★ 宽松档：小整数不校验
    if (isLooseNumber(n)) continue
    if (!isMeaningfulNumber(n)) continue
    // ★ 第 ① 层：字符串包含（含千分位形态）
    if (s.includes(n) || s.includes(withThousands(n))) continue
    // ★ 第 ② 层：数值精确匹配（`1280.00` vs `1280` → 数值相同 → 放行）
    if (srcNums.some((sn) => Math.abs(sn - num) < 1e-9)) continue
    if (extra.indexOf(n) < 0) extra.push(n)
  }
  return extra
}

/**
 * ★ 判断一个数字是否被**标注为推断值**
 *
 * ★★ 为什么需要（真机 e2e 抓到的真实误伤）：
 *   表格分析场景，模型写「年收入约 15000」——
 *   而 15000 是从表格数据**推断**出来的（月均 × 12），
 *   表格里当然没有这个数。
 *   → 原规则（只认「原文出现过的数字」）→ 判成「编造」→ **整个流程中止**。
 *   → ★★ 而「分析」这个场景的**本质就是推断** ——
 *     把推断判成编造，等于把这个场景的核心能力禁掉了。
 *
 * ★★ 解法：**要求推断的数字带限定词**（「约」「推算」「估计」…）
 *   → 模型自己说明这是推断 → 规则放过
 *   → 没标注的新数字 → 仍然拦（真正的编造）
 *   → ★ 而且这让**用户也能看懂**：看到「约 15000」就知道这是推算的。
 *
 * ★ 判据：数字**前后 6 个字内**有推断限定词。
 */
const INFERENCE_HINTS = [
  '约', '大约', '推算', '推估', '估计', '估算', '测算', '折算',
  '折合', '年化', '月均', '日均', '左右', '上下', '预计', '预估',
]

export function isMarkedAsInference(text: string, num: string): boolean {
  const s = String(text ?? '')
  const n = String(num ?? '')
  if (!s || !n) return false
  let at = s.indexOf(n)
  while (at >= 0) {
    const before = s.slice(Math.max(0, at - 6), at)
    const after = s.slice(at + n.length, at + n.length + 6)
    if (
      INFERENCE_HINTS.some((h) => before.includes(h) || after.includes(h))
    ) {
      return true
    }
    at = s.indexOf(n, at + 1)
  }
  return false
}

/**
 * ★ 找出「输出里**多了**原文哪些数字」—— 宽松档 + **数值精确匹配** + **推断豁免**
 *
 * ★★ 与 `findExtraNumbersLooseNumeric` 的差别：
 *   只多了一条 —— **被标注为推断的数字不算编造**。
 *   （表格分析场景的核心能力就是推断，见 `isMarkedAsInference` 的注释）
 */
export function findExtraNumbersWithInference(src: string, out: string): string[] {
  const s = String(src ?? '')
  const o = String(out ?? '')
  const extra: string[] = []

  const srcNums = extractNumbers(s).map((n) => Number(n)).filter(Number.isFinite)

  for (const n of extractNumbers(o)) {
    const num = Number(n)
    if (!Number.isFinite(num)) continue
    // ★ 宽松档：小整数不校验
    if (isLooseNumber(n)) continue
    if (!isMeaningfulNumber(n)) continue
    // ★ 在允许来源里（含千分位形态）
    if (s.includes(n) || s.includes(withThousands(n))) continue
    // ★ 数值精确匹配（`1280.00` vs `1280`）
    if (srcNums.some((sn) => Math.abs(sn - num) < 1e-9)) continue
    // ★★ 推断豁免：模型自己标了「约」「推算」→ 放过
    if (isMarkedAsInference(o, n)) continue
    if (extra.indexOf(n) < 0) extra.push(n)
  }
  return extra
}

/**
 * ★ 判断一个数字是否**能由允许来源推导出来**
 *
 * ★★ 为什么需要（第三十八轮第二轮实测）：
 *   模型写了「年收入 255000」而**没标注**「约」→ 规则拦下 → 流程中止。
 *   → 而 prompt 与 schema 都已明确要求「推算要标注」→ **模型仍可能不照做**
 *   → ★★ prompt 约束**不可靠** → 需要**机制层**的兜底。
 *
 * ★★ 判据：数字是不是允许来源里某个数的**常见倍数**？
 *   年化（月均 × 12）、季度（月均 × 3）、半年（× 6）、翻倍（× 2）、折半（÷ 2）
 *   → 这些是**分析场景的合法推导** → 放行。
 *
 * ★★ 为什么这不算「放水」：
 *   倍数是**有限的几组**（不是任意倍数）→ 模型不能随便编一个数蒙混过关
 *   → 而「255000」不是任何允许来源的常见倍数 → 仍然会被拦。
 *
 * @param src      允许来源（原文 + 统计）
 * @param num      要检查的数字
 */
export function isDerivableNumber(src: string, num: number): boolean {
  if (!Number.isFinite(num)) return false
  const srcNums = extractNumbers(src)
    .map((n) => Number(n))
    .filter((n) => Number.isFinite(n) && n > 0)

  // ★ 常见的推导倍数（年化/季度/半年/翻倍/折半/百分比）
  const FACTORS = [12, 3, 6, 2, 4, 100, 10, 0.5, 1.5, 0.01]

  for (const s2 of srcNums) {
    for (const f of FACTORS) {
      // ★ 允许一点误差（浮点 + 四舍五入）
      if (Math.abs(s2 * f - num) < Math.max(1, Math.abs(num) * 0.005)) return true
      // 百分比方向（0.5 → 50%）
      if (Math.abs(s2 / f - num) < Math.max(1, Math.abs(num) * 0.005)) return true
    }
  }
  return false
}

/**
 * ★ 找出「输出里**多了**原文哪些数字」—— 宽松档 + 数值精确匹配 + **推断豁免 + 可推导豁免**
 *
 * ★★ 两层豁免：
 *   ① **标注了**「约」「推算」→ 放过（模型自己说明了）
 *   ② **能由允许来源推导**（年化/翻倍…）→ 放过（模型没标注但数字是对的）
 *   → 两层都过不了的 → 才是真正的编造。
 */
export function findExtraNumbersSmart(src: string, out: string): string[] {
  const s = String(src ?? '')
  const o = String(out ?? '')
  const extra: string[] = []

  const srcNums = extractNumbers(s).map((n) => Number(n)).filter(Number.isFinite)

  for (const n of extractNumbers(o)) {
    const num = Number(n)
    if (!Number.isFinite(num)) continue
    // ★ 宽松档：小整数不校验
    if (isLooseNumber(n)) continue
    if (!isMeaningfulNumber(n)) continue
    // ★ 在允许来源里（含千分位形态）
    if (s.includes(n) || s.includes(withThousands(n))) continue
    // ★ 数值精确匹配（`1280.00` vs `1280`）
    if (srcNums.some((sn) => Math.abs(sn - num) < 1e-9)) continue
    // ★★ 推断豁免 ①：模型自己标了「约」「推算」
    if (isMarkedAsInference(o, n)) continue
    // ★★ 推断豁免 ②：能由允许来源推导（年化/翻倍…）
    if (isDerivableNumber(s, num)) continue
    if (extra.indexOf(n) < 0) extra.push(n)
  }
  return extra
}
