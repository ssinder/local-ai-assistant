/**
 * ★ 邮件润色场景自带的工具 —— 拆出邮件的**结构**
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【★ 为什么需要拆结构】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★★ 邮件**不是普通文本** —— 它有固定的几段：
 *   ```
 *   张三：                       ← 称呼
 *   你好，关于合同的事……        ← 正文
 *   顺颂时祺                    ← 结尾客套
 *   张三                        ← 落款
 *   ```
 *   ★★ 而「润色」最容易出的错是**把结构弄乱**：
 *   - 把落款删了（用户发出去没有署名）
 *   - 把称呼改了（「李总」变成「李先生」—— 可能是错的）
 *   - 在正文后面凭空加一段「如有问题请随时联系」
 *
 * ★★ 所以：结构由**程序**拆出来并**原样保留**，
 *   只有**正文**交给模型润色 → 结构不可能被弄乱。
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【★ 为什么是场景自带（而不是进平台工具表）】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★ 「什么是邮件的称呼/落款」是**邮件场景特有的语义** ——
 *   别的场景里「张三：」只是普通的一行文本。
 */

/** 邮件的结构 */
export interface EmailParts {
  /** 称呼（如「李总：」） */
  greeting: string
  /** 正文（要润色的部分） */
  body: string
  /** 结尾客套话（如「顺颂时祺」） */
  closing: string
  /** 落款（如「张三」） */
  signature: string
}

/** 拆解结果 */
export interface EmailSplit {
  parts: EmailParts
  /** 原文总字数 */
  totalChars: number
  /** 正文字数（真正会被润色的部分） */
  bodyChars: number
}

/** ★ 结尾客套话的特征词（用于识别） */
const CLOSING_HINTS = [
  '顺颂时祺', '顺祝', '此致', '敬礼', '此致敬礼', '祝好', '祝祺', '顺候',
  '谢谢', '感谢', 'Best regards', 'Regards', 'Thanks', 'Sincerely', 'BR',
]

/**
 * ★ 结尾客套话的**核心词**（用于识别变形）
 *
 * ★★ 为什么单独一份（实测踩到）：
 *   模型会**改字** —— 「顺颂时祺」写成「顺颂商祺」→
 *   → 精确匹配（CLOSING_HINTS）抓不到 → 结尾客套在邮件里**重复出现**。
 *   → 判据：**包含**核心词 + 整行很短 → 删。
 */
const CLOSING_CORE = ['顺颂', '顺祝', '祝祺', '祝好', '此致敬礼', '敬礼', '感谢', '谢谢']

/** ★ 落款的特征词（用于识别） */
const SIGNATURE_HINTS = [
  '公司', '集团', '科技', '有限', '团队', '部', '中心', '学院', '医院', '银行',
  'Inc', 'Ltd', 'LLC', 'Corp', 'Co.',
]

/**
 * ★ 把邮件拆成「称呼 / 正文 / 结尾 / 落款」
 */
export function splitEmail(input: string): EmailSplit {
  const raw = String(input ?? '').replace(/\r\n/g, '\n').trim()
  const lines = raw.split('\n')

  const result: EmailParts = {
    greeting: '',
    body: '',
    closing: '',
    signature: '',
  }

  // ── 1. 称呼：第一行有「名字：」就整行算称呼 ──────────
  let start = 0
  if (lines.length > 0) {
    const first = (lines[0] ?? '').trim()
    // ★ 判据：短 + 以冒号结尾 → 是称呼
    //   「李总：」「王经理：」「Dear Tom:」
    if (first.length <= 30 && /[:：]\s*$/.test(first)) {
      result.greeting = first
      start = 1
    }
  }

  // ── 2. 落款 + 结尾：从末尾往前找 ────────────────────
  let end = lines.length
  const tail = lines
    .slice(start)
    .map((l) => l.trim())
    .filter((l) => l.length > 0)

  // ★ 末尾连续几行：**最后一行**可能是落款（短、无句末标点）
  //
  // ★★★ 关键：**不能直接用 `lines` 的索引**（实测踩到）：
  //   `tail` 是**过滤掉空行**后的非空行，而 `lines` 保留空行
  //   → 两个数组的**索引对不上**：
  //     原文「…正文\n\n顺颂时祺\n\n张三」
  //     lines = [称呼, '', 正文, '顺颂时祺', '', '张三']（6 行）
  //     tail  = [称呼, 正文, 顺颂时祺, 张三]（4 行）
  //   → 用 `lines.length - 1` 定位落款 → 指向了**空行**
  //   → 结尾客套「顺颂时祺」**识别不到** → 留在正文里被润色。
  //   → ★ 修法：**从末尾往前数非空行**，用相对偏移定位。
  if (tail.length >= 2) {
    const last = tail[tail.length - 1]!
    const isSignature =
      last.length <= 30 &&
      !/[。！？.!?；;]$/.test(last) &&
      // ★ 落款常含机构词，或就是一个短名字
      SIGNATURE_HINTS.some((h) => last.includes(h)) ||
      (last.length <= 12 && !/[:：]/.test(last))
    if (isSignature) {
      result.signature = last
      // ★★ 用**相对偏移**定位落款在 `lines` 里的位置
      let sigIdx = lines.length - 1
      while (sigIdx >= 0 && (lines[sigIdx] ?? '').trim() !== last) sigIdx--
      end = sigIdx

      // ★★ 落款**上面一个非空行**可能是结尾客套话
      let prevIdx = sigIdx - 1
      while (prevIdx >= start && (lines[prevIdx] ?? '').trim().length === 0) prevIdx--
      const prev = prevIdx >= start ? (lines[prevIdx] ?? '').trim() : ''
      if (
        prev.length > 0 &&
        prev.length <= 30 &&
        CLOSING_HINTS.some((h) => prev.includes(h))
      ) {
        result.closing = prev
        end = prevIdx
      }
    }
  }

  // ── 3. 剩下的是正文 ────────────────────────────────
  result.body = lines
    .slice(start, end)
    .join('\n')
    .trim()

  return {
    parts: result,
    totalChars: raw.length,
    bodyChars: result.body.length,
  }
}

/**
 * ★ 把润色后的正文**装回**原来的邮件结构
 *
 * ★★ 这是「结构由程序保证」的关键一步：
 *   模型只改了正文 → 称呼、结尾、落款**原样放回**
 *   → **不可能**出现「落款被删了」这种事故。
 *
 * ★★★★ 但还要**剥掉模型自己加的结构件**（真机 e2e 抓到）：
 *   模型**经常不听「不要加称呼和落款」** → 正文里带上了
 *   「李总：」和「顺颂时祺」→ 程序再装回一遍 →
 *   → **称呼出现两次、结尾客套出现两次**（实测）。
 *   → ★★ 修法：装回前**先剥掉**模型加的结构件。
 *   → 判据：与原结构**完全一致**的行 → 删掉（重复的那份）
 *     与「原文没有但像称呼/结尾」的行 → 也删掉。
 */
export function reassembleEmail(parts: EmailParts, polishedBody: string): string {
  const stripped = stripStructuralEcho(parts, polishedBody)
  // ★★★★ 剥之前先看「剥完还剩东西吗」（真机 e2e 抓到）：
  //   模型**偶尔只返回称呼**（「李总：」）→ 剥掉称呼后正文就空了
  //   → 装回去的邮件变成「称呼 + 空 + 结尾 + 落款」→ **正文没了**。
  //   → ★ 修法：**剥完为空就不剥** ——
  //     此时把称呼留在正文里，好歹比空白强，
  //     而且业务规则（数字被改动）会拦住「正文不含 30」的情况 → 流程报错 → 用户知道没润色好。
  const body = stripped.trim().length > 0 ? stripped : polishedBody
  const chunks: string[] = []
  if (parts.greeting) chunks.push(parts.greeting)
  if (body.trim()) chunks.push(body.trim())
  if (parts.closing) chunks.push(parts.closing)
  if (parts.signature) chunks.push(parts.signature)
  return chunks.join('\n\n')
}

/**
 * ★ 剥掉「行尾的结尾客套话」
 *
 * ★★ 为什么要单独抽出来：
 *   剥称呼之后**还要**剥行尾的客套话，
 *   而剥称呼那一步会**提前返回** → 后面那一步就跳过了。
 *   → 抽成函数，两处都能调。
 */
function stripClosingTail(text: string): string {
  const t = text.trim()
  const tailMatch = t.match(/([顺祝此致敬谢][^。！？!?]{0,8}[。！!?]?)$/)
  if (tailMatch && CLOSING_CORE.some((h) => tailMatch[1]!.includes(h))) {
    return t.slice(0, t.length - tailMatch[0].length).trim()
  }
  return t
}

/**
 * ★ 剥掉模型正文里**自己加的结构件**
 *
 * ★★ 判据（三条，任一命中就删）：
 *   ① 这一行**与原结构件完全相同**（模型照抄了一遍）
 *   ② 这一行**以原称呼开头**（如「李总：」/「李总：您好，…」）
 *   ③ 这一行**是结尾客套话**（含 CLOSING_HINTS 的特征词且很短）
 *
 * ★★ 为什么第 ③ 条要按「特征词 + 短」而不是精确匹配：
 *   模型常把「顺颂时祺」写成「顺颂时祺！」「顺颂时祺。」或换了个词
 *   → 精确匹配抓不到 → 重复仍在。
 */
function stripStructuralEcho(parts: EmailParts, polishedBody: string): string {
  const original = new Set(
    [parts.greeting, parts.closing, parts.signature]
      .map((s) => String(s ?? '').trim())
      .filter(Boolean),
  )
  const greetingCore = String(parts.greeting ?? '')
    .replace(/[:：]\s*$/, '')
    .trim()

  const kept = String(polishedBody ?? '')
    .split('\n')
    .map((line) => {
      const t = line.trim()
      if (t.length === 0) return line
      // ① 与原结构件完全相同 → 整行删
      if (original.has(t)) return ''
      // ② 以原称呼开头 → **只删称呼那部分**，后面的正文要留
      //    ★★ 实测踩到（两次）：
      //      模型常把称呼和正文写在**同一行**：
      //        「李总：您好，麻烦您 30 号之前看一下。」
      //        「李总： 您好，…」（**冒号后有空格**）
      //      → 整行删会把**正文也丢掉** → 邮件只剩称呼和落款。
      //      → 修法：剥掉称呼前缀，剩下的当正文。
      //    ★★ 判据要**容错空格**：用正则而不是 `startsWith`。
      if (greetingCore) {
        const escaped = greetingCore.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        const m = t.match(new RegExp(`^${escaped}\\s*[:：]\\s*`))
        if (m) {
          // ★★ 剥掉称呼后**还要继续检查行尾的客套话**（不能提前 return）：
          //   → 模型常把称呼、正文、结尾**写在一行**：
          //     「李总：您好，…审阅。顺颂时祺」
          //   → 剥了称呼就 return 的话，行尾的客套话**漏掉** → 装回后重复。
          const rest = t.slice(m[0].length).trim()
          return stripClosingTail(rest)
        }
      }
      // ③ 结尾客套话 → 删
      //    ★★ 实测踩到（真机 e2e，两种形态）：
      //      ① 整行就是客套话：「顺颂时祺」
      //      ② **行尾**是客套话：「…烦请您于 30 日前审阅。顺颂时祺」
      //         → 模型把称呼、正文、结尾**写在一行里**（很常见）
      //      → ② 只处理「整行」抓不到 → 结尾客套在邮件里**出现两次**。
      //    ★★ 还要容错**改字**（「顺颂时祺」→「顺颂商祺」）→ 用核心词判据。
      const stripped = t.replace(/[!！。.，,、\s]/g, '')
      // ① 整行就是客套话
      if (t.length <= 30 && CLOSING_HINTS.some((h) => stripped === h)) return ''
      if (t.length <= 12 && CLOSING_CORE.some((h) => stripped.includes(h))) return ''
      // ② 行尾是客套话 → 剥掉行尾那截
      const withoutTail = stripClosingTail(t)
      if (withoutTail !== t) return withoutTail
      return line
      return line
    })
    .join('\n')

  return kept
}

// ─────────────────────────────────────────────────────────────
// 工具形态
// ─────────────────────────────────────────────────────────────

/** ★ 拆邮件 */
export const splitEmailTool = async (
  args: Record<string, unknown>,
): Promise<unknown> => {
  const text = String(args['text'] ?? '')
  if (text.trim().length === 0) {
    throw new Error(
      '邮件正文是空的 —— 没有可润色的内容。\n' +
        '  → 请把要润色的邮件正文填进上面的输入框。',
    )
  }
  const split = splitEmail(text)
  if (split.parts.body.trim().length === 0) {
    throw new Error(
      '这封邮件里没有找到正文 —— 只看到了称呼和落款。\n' +
        '  → 请把正文也填进去（称呼和落款可以不管，程序会自己分开）。',
    )
  }
  return split
}

/** ★ 装回邮件 */
export const reassembleEmailTool = async (
  args: Record<string, unknown>,
): Promise<unknown> => {
  const parts = (args['parts'] ?? {}) as EmailParts
  const body = String(args['body'] ?? '')
  return reassembleEmail(
    {
      greeting: String(parts['greeting'] ?? ''),
      body: String(parts['body'] ?? ''),
      closing: String(parts['closing'] ?? ''),
      signature: String(parts['signature'] ?? ''),
    },
    body,
  )
}
