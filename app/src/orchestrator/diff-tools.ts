/**
 * ★★★★★ 文本差异对照（第三十轮新增） ★★★★★
 *
 * 【它解决什么】
 *
 * 第二十九轮做了「逐段改动溯源报告」——
 *   每段给出「原文 / 改后」两段并列。
 *
 * ★★★ 但那只是**并排**，不是**对照**：
 *   原文 200 字、改后 200 字，两段之间可能只差 3 个字，
 *   用户要靠眼睛一行一行找 —— 而这恰恰是用户**最累**的一步。
 *   → 于是报告「有信息」但「不好用」。
 *
 * ★★★ 更要命的是一种**隐蔽的误导**：
 *   两段并列时，用户很容易**扫读**，
 *   扫读的注意力落在「开头和结尾」（首尾变化最显眼），
 *   而**中间**那处改动（往往是数据）就被跳过了。
 *   → 用户以为「我核对过了」，其实只核对了首尾。
 *
 * 【为什么必须自己做，而不用第三方 diff 库】
 *
 *   ① **体积** —— 产品要给电脑小白用，装包越轻越好。
 *      成熟的 diff 库动辄 100KB+（含语言语法高亮），
 *      而我们只需要「两段中文文本的差异」。
 *   ② **可控性** —— 我们不需要「按行/按词/按字符」三种模式的切换，
 *      也不需要交互式合并。只需要一个确定性的结果。
 *   ③ **纯函数** —— 本文件**不做任何 IO**，
 *      输入两个字符串，输出差异片段。
 *      → 可以在没有文件系统的环境里直接测。
 *
 * 【★★★ 关键设计一：中文按「字」，英文按「词」】
 *
 *   英文有天然词边界（空格），中文没有。
 *   若把中文按空格切，整篇中文会被当成**一个 token** ——
 *   → 差异只会显示「整段被替换」，等于没有 diff。
 *
 *   → 规则：
 *     中文汉字    → 一个字一个 token（细粒度，能定位到具体字）
 *     英文/希腊字母 → 一个词一个 token（粗粒度，避免碎成字母）
 *     数字        → 整个数字一个 token（`0.92` / `12%` / `1e-4` 不拆）
 *     标点        → 一个一个
 *
 * ★★★ 为什么数字不能拆：
 *   「0.92」若拆成 `0` `.` `9` `2`，
 *   那么「0.93」→「0.92」会显示成「9→2」，
 *   而真正的问题是**整个数据被改了**。
 *   → 数字作为一个整体，差异就是「0.93 → 0.92」，一眼看穿。
 *
 * 【★★★ 关键设计二：差异算法用「公共块锚点」，不用朴素 LCS】
 *
 *   ★★★ 这是**实测踩出来的坑**，值得完整记录：
 *
 *     朴素 LCS（最长公共子序列）在中文改写上会**错得很离谱**。
 *     真实用例：
 *       原文：相比基线方法
 *       改后：相较于基线方法
 *
 *     LCS 的最优解有两个，长度都是 3：
 *       ① 相 + 基线     （保留「相」和「基线」）
 *       ② 相 + 比?（错）
 *     而朴素的平局裁决（删字优先）会挑中**最差的那个**，
 *     结果输出：
 *       把「比基线」改成「较于线」
 *
 *     ★★★ 这比「不显示差异」还糟：
 *       用户看到「比基线 → 较于线」，
 *       根本读不出发生了什么，而真实改动只是「比」→「较于」。
 *
 *   → 改用**最长公共块锚点**（patience diff 的简化版）：
 *     ① 先剥掉公共前缀与公共后缀
 *     ② 在剩下的部分里找**最长的连续公共片段**作为锚点
 *     ③ 以锚点为界，递归处理左右两段
 *
 *     上面那个用例：
 *       剥前缀「相」、剥后缀「方法」→ 剩「比基线」vs「较于基线」
 *       最长公共块 = 「基线」（2 个字）
 *       → 左段「比」vs「较于」→ 锚点为 0 → 整段替换
 *       → 结果：把「比」改成「较于」  ✓
 *
 *   ★★ 为什么「最长公共块」比「最长公共子序列」更适合改写：
 *     改写的本质是「**某一块被换掉了**」，
 *     而公共块锚点天然保证「没动的部分整块保留」——
 *     这正是用户想看到的（「基线方法」原封不动）。
 *
 * 【★★ 一个必须诚实说明的处理：比对前丢掉所有空白】
 *
 *   比对时把空白**全部去掉**（不只是折叠）。
 *   → 原因：中文论文里空格极不统一（有的段有空格、有的没有），
 *     若把空白当 token，一个段落的空格差异会淹没真正的文字差异。
 *
 *   ★★★ 但这会带来一个**必须说清楚**的语义：
 *     「空白差异」在报告里**看不到**。
 *   → 所以报告里明确标注「忽略空格差异」——
 *     宁可说清楚我们忽略了什么，也不能让用户以为「所有差异都在这里」。
 *
 * 【★★★ 另一个必须说清楚的事：diff 不做语义判断】
 *
 *   diff 只回答「**哪些字变了**」，不回答「**这次改动好不好**」。
 *   → 好处：完全确定性，同样两段文字永远得到同样的结果。
 *   → 代价：模型把「达到了」改成「达到了」之外的任何同义替换，
 *     只要字面不同就会显示出来 —— 这正是我们要的。
 *
 * ★★★ 而「改动好不好」由**别的层**负责：
 *   内容守恒护栏（长度偏离 >40% 判失败）
 *   ＋ 业务规则（数据型数字必须原样保留）
 *   → diff 只负责**展示**，不负责**判断**。
 *   这条分工必须清楚，否则就会有人想「让 diff 顺便判断一下语义」。
 */

// ─────────────────────────────────────────────────────────────
// 类型
// ─────────────────────────────────────────────────────────────

/** ★ 差异片段 —— 三种 */
export interface DiffSegment {
  /** equal=两边一样；del=只在原文里；ins=只在改后里 */
  type: 'equal' | 'del' | 'ins'
  /** 该片段的文本 */
  text: string
}

/**
 * ★★★★ 差异条目（第三十八轮：提到模块顶层）★★★★
 *
 * ★★★ 为什么必须提到顶层（原来是 `summarizeDiff()` 里的局部 type alias）★★★
 *   `tryExpand()` 与 `tryPadUneven()` 是**模块级函数**，
 *   它们在参数类型里用 `Item` → 但 `Item` 定义在**另一个函数体内**
 *   → **函数作用域** → 外层看不见 → tsc 报 TS2304「Cannot find name 'Item'」×4
 *
 * ★★ 为什么这个错误「看起来无害」：
 *   `Item` 只出现在**类型注解位置** → 运行时被擦除 → 不报 ReferenceError
 *   → 但它说明了一件事：**这三个函数的类型契约其实是断的**
 *   → 而 `tryExpand` / `tryPadUneven` 是**真机热点路径**
 *     （论文润色 / 摘要的改动报告都走这里）
 *
 * ★★ 判据：**类型定义放哪，要看谁要用它** ——
 *   只有它自己用 → 局部；模块级函数要用 → 提到顶层。
 */
type Item =
  | { kind: 'change'; del: string; ins: string }
  | { kind: 'equal'; text: string }

/**
 * ★ 一处改动 —— 把相邻的「删除段」与「新增段」配对成「改了什么」
 *
 * ★★ 为什么要配对：
 *   diff 的原始输出是「删了 X、加了 Y」两条。
 *   但用户想看的是「**把 X 改成了 Y**」——
 *   → 所以相邻的 del + ins 合成一条 replace。
 */
export interface DiffOp {
  kind: 'replace' | 'delete' | 'insert'
  /** 原文里被去掉的（replace/delete 时有值） */
  from: string
  /** 改后新增的（replace/insert 时有值） */
  to: string
}

/** ★ 差异汇总 */
export interface DiffSummary {
  /** 配对后的改动清单 */
  ops: DiffOp[]
  /** 删掉的字符数 */
  deletedChars: number
  /** 新增的字符数 */
  insertedChars: number
}

// ─────────────────────────────────────────────────────────────
// 分词
// ─────────────────────────────────────────────────────────────

/**
 * ★★★ 分词规则 —— 顺序有讲究
 *
 *   ① 数字（含小数/百分号/科学计数法）→ 整个数字一个 token
 *   ② 英文词（含连字符与撇号，如 `TM-score`、`don't`）→ 一个词一个 token
 *   ③ 汉字 → 一个字一个 token
 *   ④ 其它非空白字符（标点等）→ 一个一个
 *
 * ★★ 数字必须在英文**之前**试：
 *   「1e-4」若先试英文词规则，`e` 会被吃掉，`-4` 又变成数字 → 拆成三块。
 *
 * ★★ 英文词规则必须允许连字符：
 *   「TM-score」若拆成 `TM` `-` `score`，
 *   而模型把它改成「TM score」（去掉连字符）→
 *   diff 会显示「删掉 -、新增 空格」，而不是「删掉连字符」——
 *   → 差异被放大成三处，噪音掩盖了真问题。
 */
const TOKEN_RE =
  /\d+(?:[.,]\d+)*(?:[eE][+-]?\d+)?%?|[A-Za-z]+(?:[-'][A-Za-z]+)*|[\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff]|[^\s]/g

/**
 * ★ 把文本切成差异比较用的 token
 *
 * ★ 空白**全部丢掉**（不折叠、不保留）——
 *   理由见文件头「必须诚实说明的处理」：
 *   空白差异会淹没真正的文字差异，而报告里会明确说明这一点。
 *
 * @param text 任意文本
 * @returns token 数组
 */
export function tokenizeForDiff(text: string): string[] {
  const norm = (text ?? '').trim()
  if (!norm) return []
  return norm.match(TOKEN_RE) ?? []
}

// ─────────────────────────────────────────────────────────────
// 差异计算 —— 公共块锚点
// ─────────────────────────────────────────────────────────────

/**
 * ★★★ 计算预算 —— 防止长文本把 CPU 拖死
 *
 * ★ 为什么要有预算：
 *   找最长公共块是 O(n·m) 的。
 *   两个 5000 token 的段落 → 2500 万次比较 → 明显卡顿。
 *
 * ★ 超预算怎么办：**整段替换**
 *   → 宁可给一个粗糙但**正确**的结果，也不给一个精确但**跑不完**的结果。
 */
const MAX_CELLS = 4_000_000

/**
 * ★ 一个「锚点」—— 连续公共片段的位置
 */
interface Anchor {
  /** 在 a 中的起止（[start, end)） */
  aStart: number
  aEnd: number
  /** 在 b 中的起止（[start, end)） */
  bStart: number
  bEnd: number
}

/**
 * ★★★ 找最长的连续公共片段（最长公共子串）
 *
 * ★ 动态规划：`dp[i][j] = a[i-1]===b[j-1] ? dp[i-1][j-1]+1 : 0`
 *   滚动一行即可（只要上一行），内存 O(m)。
 *
 * ★★ 平局裁决：**先出现者胜**（i 从小到大、j 从小到大，只在严格更长时更新）。
 *   → 保证同样输入永远得到同样结果（diff 的结果会被写进给用户看的报告，
 *     必须可复现 —— 否则「同一篇论文跑两次报告不一样」会让用户失去信任）。
 *
 * @param uniqueOnly 只考虑「在两边各只出现一次」的 token（patience 的做法）
 */
function findLongestCommonRun(
  a: string[],
  b: string[],
  budget: { left: number },
  uniqueOnly: boolean,
): Anchor | null {
  const n = a.length
  const m = b.length
  if (n === 0 || m === 0) return null

  const cells = n * m
  if (cells > budget.left) {
    budget.left = 0
    return null
  }
  budget.left -= cells

  // ★ uniqueOnly 模式需要先算出现次数
  let aCount: Map<string, number> | null = null
  let bCount: Map<string, number> | null = null
  if (uniqueOnly) {
    aCount = new Map()
    bCount = new Map()
    for (const t of a) aCount.set(t, (aCount.get(t) ?? 0) + 1)
    for (const t of b) bCount.set(t, (bCount.get(t) ?? 0) + 1)
  }

  let prev = new Uint32Array(m + 1)
  let cur = new Uint32Array(m + 1)
  let best = 0
  let bestI = 0
  let bestJ = 0

  for (let i = 1; i <= n; i++) {
    cur[0] = 0
    const ai = a[i - 1]!
    for (let j = 1; j <= m; j++) {
      const bj = b[j - 1]!
      if (ai === bj && (!uniqueOnly || (aCount!.get(ai) === 1 && bCount!.get(bj) === 1))) {
        cur[j] = prev[j - 1]! + 1
        if (cur[j]! > best) {
          best = cur[j]!
          bestI = i
          bestJ = j
        }
      } else {
        cur[j] = 0
      }
    }
    const tmp = prev
    prev = cur
    cur = tmp
  }

  if (best === 0) return null
  return {
    aStart: bestI - best,
    aEnd: bestI,
    bStart: bestJ - best,
    bEnd: bestJ,
  }
}

/**
 * ★★★ 找锚点 —— 先找「两边都唯一」的，再退而求其次
 *
 * ★★ 为什么优先用「唯一」的公共片段（patience diff 的核心智慧）：
 *   像「的」「了」这种字在中文里到处都是。
 *   若拿它当锚点，锚点之后的**对齐关系**就全乱了 ——
 *   而「乱对齐」正是朴素 LCS 最严重的失真来源。
 *   → 只在两边都**只出现一次**的字，才配当锚点。
 *
 * ★ 找不到唯一的怎么办：
 *   退回到「任意公共片段里最长的那个」——
 *   仍然比朴素 LCS 好（因为它是**连续**的）。
 */
function findAnchor(a: string[], b: string[], budget: { left: number }): Anchor | null {
  const unique = findLongestCommonRun(a, b, budget, true)
  if (unique) return unique
  return findLongestCommonRun(a, b, budget, false)
}

/**
 * ★ 把连续同类型的片段合并（diff 的原始输出常常是碎的）
 */
function pushSegment(out: DiffSegment[], type: DiffSegment['type'], text: string): void {
  if (!text) return
  const last = out[out.length - 1]
  if (last && last.type === type) {
    last.text += text
    return
  }
  out.push({ type, text })
}

/**
 * ★★★ 核心：两个 token 序列的差异
 *
 * ★ 步骤（每个区域都走一遍）：
 *   ① 剥公共前缀
 *   ② 剥公共后缀
 *   ③ 找锚点（最长公共块）
 *   ④ 以锚点为界，把左右两段放进待处理栈
 *
 * ★ 用**栈**而不是递归：
 *   深递归在「两边完全不同的长文本」上可能栈溢出，
 *   而栈的深度只与「区域数」有关，不随文本长度线性增长。
 *
 * ★★★ 栈里放的是「待办项」，有两种：
 *   - 区域（还要继续拆）
 *   - 文本片段（直接输出）
 *   ★ 为什么要能放「文本片段」：
 *     公共**后缀**必须排在中间内容的**后面**输出，
 *     而中间内容是通过压栈**延后**处理的 ——
 *     若把后缀直接输出了，顺序就错了。
 *   ★★ 这是一个真实的顺序 bug（第三十轮实测踩到）：
 *     原文「AB」→ 改后「AXB」，
 *     错误输出是「A」「B」相等 + 「X」新增 —— 顺序颠倒，
 *     而结果依然「看起来像有差异」→ 极易漏检。
 */
function diffTokens(a: string[], b: string[]): DiffSegment[] {
  const out: DiffSegment[] = []
  const budget = { left: MAX_CELLS }
  type Todo =
    | { kind: 'region'; ai: number; aj: number; bi: number; bj: number }
    | { kind: 'emit'; type: DiffSegment['type']; text: string }

  const stack: Todo[] = [
    { kind: 'region', ai: 0, aj: a.length, bi: 0, bj: b.length },
  ]

  while (stack.length > 0) {
    const todo = stack.pop()!

    // ── 直接输出 ──
    if (todo.kind === 'emit') {
      pushSegment(out, todo.type, todo.text)
      continue
    }

    let { ai, aj, bi, bj } = todo

    // ── ① 公共前缀 ──
    let p = 0
    while (ai + p < aj && bi + p < bj && a[ai + p] === b[bi + p]) p++
    if (p > 0) {
      pushSegment(out, 'equal', a.slice(ai, ai + p).join(''))
      ai += p
      bi += p
    }

    // ── ② 公共后缀（不得与前缀重叠）──
    let s = 0
    while (aj - s > ai && bj - s > bi && a[aj - 1 - s] === b[bj - 1 - s]) s++
    if (s > 0) {
      aj -= s
      bj -= s
    }

    const aMid = a.slice(ai, aj)
    const bMid = b.slice(bi, bj)
    if (aMid.length === 0 && bMid.length === 0) {
      // ★ 只有公共后缀 → 直接输出（它排在中间内容之后，而中间是空的）
      if (s > 0) pushSegment(out, 'equal', a.slice(aj, aj + s).join(''))
      continue
    }

    // ★★★ 公共后缀压栈 —— 它必须在**中间内容之后**输出 ★★★
    //   栈是后进先出：先压后缀，再压右段、左段 →
    //   弹出顺序 = 左段 → 右段 → 后缀。顺序正确。
    if (s > 0) {
      stack.push({ kind: 'emit', type: 'equal', text: a.slice(aj, aj + s).join('') })
    }

    if (aMid.length === 0) {
      pushSegment(out, 'ins', bMid.join(''))
      continue
    }
    if (bMid.length === 0) {
      pushSegment(out, 'del', aMid.join(''))
      continue
    }

    // ── ③ 找锚点 ──
    const anchor = findAnchor(aMid, bMid, budget)
    if (!anchor) {
      // ★ 没有公共块 → 整段替换
      //   （预算耗尽时也会走这里 —— 宁可粗糙，不可卡死）
      pushSegment(out, 'del', aMid.join(''))
      pushSegment(out, 'ins', bMid.join(''))
      continue
    }

    // ── ④ 以锚点为界，左右两段继续处理 ──
    //
    // ★★★ 压栈顺序 = 弹出顺序的**逆序** ★★★
    //   栈是后进先出，所以要让弹出顺序是
    //     左段 → 锚点 → 右段 → 后缀
    //   就必须按「后缀 → 右段 → 锚点 → 左段」的顺序压栈。
    //
    // ★★★ 锚点本身**必须**作为 equal 输出 ★★★
    //   这是第三十轮实测踩到的真 bug：
    //   锚点代表「两边都有的文字」，
    //   若不输出它，那段文字就从 diff 里**凭空消失**了 ——
    //   而它一消失，两侧的 del/ins 就会被错误地并到一起，
    //   产出「把『准位』改成『精锁』」这种**内容对不上**的描述。
    //   → 那比不显示差异更糟：读起来像那么回事，其实是错的。
    stack.push({
      kind: 'region',
      ai: ai + anchor.aEnd,
      aj,
      bi: bi + anchor.bEnd,
      bj,
    })
    stack.push({
      kind: 'emit',
      type: 'equal',
      text: a.slice(ai + anchor.aStart, ai + anchor.aEnd).join(''),
    })
    stack.push({
      kind: 'region',
      ai,
      aj: ai + anchor.aStart,
      bi,
      bj: bi + anchor.bStart,
    })
  }

  return out
}

/**
 * ★★★ 两段文本的差异片段
 *
 * @param original 原文
 * @param polished 改后
 * @returns 差异片段（按顺序）
 */
export function diffText(original: string, polished: string): DiffSegment[] {
  return diffTokens(tokenizeForDiff(original), tokenizeForDiff(polished))
}

/**
 * ★★★ 两段文本的差异摘要（推荐入口）
 *
 * ★ 为什么单独给这个入口：
 *   「合并短公共段」需要**原文/改后的全文**做子串校验，
 *   而 `summarizeDiff(segments)` 只拿到片段 ——
 *   → 所以合并逻辑必须能拿到全文，否则**不敢合并**。
 *   → 这个函数把两件事绑在一起，调用方不会漏传。
 *
 * @param original 原文
 * @param polished 改后
 * @returns 改动清单 + 字数统计
 */
export function diffSummary(original: string, polished: string): DiffSummary {
  return summarizeDiff(diffText(original, polished), { original, polished })
}

// ─────────────────────────────────────────────────────────────
// 改动清单
// ─────────────────────────────────────────────────────────────

/**
 * ★★★ 「短公共片段」可以被吸收进改动 —— 的阈值
 *
 * ★ 什么意思：
 *   原文「准确定位」→ 改后「精确锁定」
 *   锚点是「确定」（2 个字），
 *   不吸收时报告会说：把「准」改成「精」；把「位」改成「锁」 —— 两条，很碎。
 *   吸收后会说：把「准确定位」改成「精确锁定」 —— 一条，读得懂。
 *
 * ★ 为什么限 2 个字：
 *   「确定」「的了」这种两字碎片当锚点本来就不可靠，
 *   把它并进改动里反而更自然；
 *   而三字以上的公共块（「本文提出了」「基线方法」）
 *   是**有意义**的锚点，吸收进去会把改动描述得过长。
 */
const ABSORB_MAX_CHARS = 2

/**
 * ★★★ 「向前扩展」的阈值 —— 单字改动最多向前吸收几个字
 *
 * 【★★★ 为什么需要这一步（第三十轮真机实测发现的缺陷）】
 *
 *   真机上模型把「两部分**组**成」改成「两部分**构**成」，
 *   diff 报出来的是：
 *     · 把「组」改成「构」
 *
 *   ★★★ 这条描述**读不通**：
 *     「组」这个字在中文里不是独立词，
 *     用户看到「把组改成构」根本不知道发生了什么。
 *   → 而真实改动是「**组成**」→「**构成**」。
 *
 * 【★★★ 根因：只合并了「改动—短公共段—改动」，没处理「公共段在右侧」】
 *
 *   「组成」→「构成」的对齐是：
 *     [del: 组] [equal: 成]      ← 公共段在改动的**右侧**
 *
 *   原来的合并规则要求「改动—equal—改动」三件套，
 *   这里只有「改动—equal」，**匹配不上** → 不合并 → 留下单字碎片。
 *
 * 【★★★ 解法：向前扩展】
 *
 *   把改动的**前一个**公共段的尾部字符吸收进来：
 *     [equal: …由编码器和解码器两部分] [del: 组] [equal: 成]
 *                                              ↓ 吸收前面 1 个字
 *     [equal: …两部分] [del: 组成] [equal: 成]
 *
 *   → 报出来是「把「组成」改成「构成」」—— 读得懂。
 *
 * 【★★★ 为什么只向前、不向后】
 *
 *   向前扩展符合中文的**语序直觉**：
 *   「X 组 成」→「X 构 成」，差异落在词的前半段，
 *   把它和它**前面**的字合起来才是完整的词。
 *   → 「把『组』改成『构』」加上后面的「成」反而更碎。
 *
 * 【★★★ 安全条件（与「吸收短公共段」同一条纪律）】
 *
 *   扩展后的「原文侧 / 新文侧」必须**在全文里真的存在**：
 *     合并算法一旦出错，产出的描述会「读起来像那么回事」但内容对不上 ——
 *     那比不合并更糟。
 *   ★ 校验不过就**放弃扩展**（宁可碎，不可错）。
 */
const EXPAND_MAX_CHARS = 1

/**
 * ★ 去掉所有空白 —— 用于子串校验
 *
 * ★ 为什么校验前要去空白：
 *   tokenize 丢掉了所有空白（见文件头），
 *   而合并出来的「准确定位」在原文里可能是「准 确 定 位」（带空格）。
 *   → 不去掉空白就会误判「不在原文里」→ 白白放弃合并。
 */
function stripSpaces(text: string): string {
  return (text ?? '').replace(/\s+/g, '')
}

/**
 * ★★★ 试着把相邻公共段吸收进单字改动（向两侧扩展）
 *
 * @param dir  +1 = 向后吸收（右侧 equal 段），-1 = 向前吸收（左侧 equal 段）
 * @returns 吸收成功返回 true；失败返回 false（调用方试另一个方向）
 *
 * ★★★ 失败时**必须保持原样**：
 *   宁可碎，不可错 —— 扩展出来的描述若与原文对不上，
 *   那比「把「组」改成「构」」更糟（后者至少是字面事实）。
 */
function tryExpand(
  out: Item[],
  neighbor: Item | undefined,
  change: { del: string; ins: string },
  dir: 1 | -1,
  normOriginal: string | null,
  normPolished: string | null,
): boolean {
  // ★ 条件 ①：相邻必须是 equal 段
  if (!neighbor || neighbor.kind !== 'equal' || neighbor.text.length === 0) return false

  // ★ 条件 ②：只吸收**实词**（跳过标点）★★★
  //
  //   ★★★ 为什么不能直接切字：
  //     公共段常以标点开头（「，解码器则」「。编码器」），
  //     直接切会把标点吸进改动描述 →
  //     「把「结构，」改成「架构，而解」」——读不通，还盖住了真改动。
  //   → 用 `takeWordish` 跳过标点，只取实词。
  const picked = takeWordish(neighbor.text, dir === -1)
  const abs = picked.word
  const rest = picked.rest
  // ★ 没取到实词 → 无从扩展
  if (!abs) return false

  const from = dir === 1 ? change.del + abs : abs + change.del
  const to = dir === 1 ? change.ins + abs : abs + change.ins

  // ★ 条件 ③：全文子串校验
  const okFrom = normOriginal === null ? false : normOriginal.includes(from)
  const okTo = normPolished === null ? false : normPolished.includes(to)
  if (!okFrom || !okTo) return false

  // ★★★ 落地 ★★★
  //
  //   两种方向的差别只在「equal 段在 out 里的位置」：
  //     dir=+1（向后）：equal 段在**后面**，还没进 out
  //       → 缩短后的 equal 段 + 扩展后的改动，一起 push
  //     dir=-1（向前）：equal 段在**前面**，已经在 out 里
  //       → 先把它 pop 掉，再 push 缩短版 + 扩展后的改动
  if (dir === -1) {
    const last = out[out.length - 1]
    if (!last || last.kind !== 'equal') return false
    out.pop()
  }
  if (rest.length > 0) out.push({ kind: 'equal', text: rest })
  out.push({ kind: 'change', del: from, ins: to })
  return true
}

/**
 * ★★★ 是不是**标点/符号**（不是汉字、不是字母数字）
 *
 * ★ 为什么需要它：
 *   真实改写里，标点常常「顺带」变了：
 *     原文「12 层 Transformer 结构，解码器……」
 *     改后「12 层 Transformer 架构，而解码器……」
 *   diff 若把标点也吸进改动描述，
 *   就会给出「把「结构，」改成「架构，而解」」——
 *   ★★★ 标点混在词里，描述读不通，还把真正的改动盖住了。
 *   → 吸收时**跳过标点**，只吸收实词。
 */
function isPunctOnly(text: string): boolean {
  if (!text) return true
  // ★ 汉字、字母、数字都算「实词」
  return !/[㐀-䶿一-鿿豈-﫿\w]/.test(text)
}

/**
 * ★★★ 从公共段里取「实词」部分（跳过开头的标点）
 *
 * @param text  公共段文本
 * @param fromEnd true = 从尾部取（向前扩展）；false = 从头部取（向后扩展）
 * @returns 取到的实词 + 剩余部分
 *
 * ★★★★ 第三十三轮修正：同时跳过**虚词**（第三十三轮新增）★★★
 *   虚词本身就是完整的描述单元（「和」→「与」不需要扩展），
 *   吸进来必然跨词边界（「和计」这种碎片）。
 *   → 虚词只出现在**句首/句尾**时才会被取到，
 *     这时它同样不该被吸收 → 直接跳过，继续往里找实词。
 */
function takeWordish(
  text: string,
  fromEnd: boolean,
): { word: string; rest: string } {
  if (!fromEnd) {
    // ★ 从头部取：跳过开头的标点
    let i = 0
    while (i < text.length && isPunctOnly(text[i]!)) i++
    const word = text.slice(i, i + EXPAND_MAX_CHARS)
    return { word, rest: text.slice(0, i) + text.slice(i + word.length) }
  }
  // ★ 从尾部取：跳过结尾的标点
  let j = text.length
  while (j > 0 && isPunctOnly(text[j - 1]!)) j--
  const word = text.slice(Math.max(0, j - EXPAND_MAX_CHARS), j)
  return { word, rest: text.slice(0, Math.max(0, j - EXPAND_MAX_CHARS)) + text.slice(j) }
}

/**
 * ★★★★ 第三十三轮新增：改动的**位置一致性**校验 ★★★★
 *
 * ★★★ 这个函数修的是一个真机跑出来的缺陷：
 *
 *   原文：「……端到端预测框架，在多个公开基准数据集上的实验结果表明，该方法相较于……」
 *   改后：「……端到端预测框架；实验结果表明，该方法在多个公开基准数据集上，相较于……」
 *
 *   旧逻辑产出的改动清单里有：
 *     1. 把「，」改成「；实验结果表明，该方法在」
 *     2. 把「的实验结果表明，该方法」改成「，相」
 *     3. 把「和计」改成「与计」
 *
 *   ★★★ 这三条**没有一条是字面事实**：
 *     第 1 条：改后那串确实在改后文本里，但它**横跨了整个语序调整** ——
 *             「；实验结果表明，该方法在」不是一个「替换」，
 *             而是把一整块内容搬到了别处。
 *     第 2 条：同理。
 *     第 3 条：「和计」在原文里确实相邻（「和计**算效率**」），
 *             但它是**跨词边界的碎片** —— 中文里没有「和计」这个词，
 *             用户看到只会困惑「和计是什么」。
 *
 * ★★★ 旧逻辑为什么放行：
 *   安全条件③只校验「整串在原文/改后里**存在**」——
 *   而上面三条都**碰巧存在**（只是不在对应位置 / 不是词）。
 *   → 「存在」是**必要条件**，不是**充分条件**。
 *
 * ★★★ 修法：增加**位置一致性**判断 ——
 *   一处「把 X 改成 Y」必须满足：
 *     ① X 出现在原文里
 *     ② Y 出现在改后里
 *     ③ ★★★ **X 后面紧跟的内容 == Y 后面紧跟的内容**
 *        （即：这确实是「同一处」的替换，而不是「把 A 处的内容搬到 B 处」）
 *   ④ ★★★ X 与 Y 的长度**相近**（差得太远就不是「替换」而是「搬运」）
 *
 *   不满足 → 不报「把 X 改成 Y」，而是**退回**成
 *     「删掉 X」+「加上 Y」两条 —— 那两条永远是字面事实。
 *
 * ★★★ 为什么「退回」比「硬报」好：
 *   「删掉「，」」「加上「；实验结果表明，该方法在」」—— 啰嗦但**不骗人**。
 *   而「把「，」改成「；实验结果表明，该方法在」」—— 读起来像回事，
 *   实际上是在描述一次内容搬运，用户核对时会困惑「原文哪里有这串」。
 *   → **宁可啰嗦，不可误导**（与项目铁律「宁可碎，不可错」一致）。
 */

/** ★ 描述里允许的最大长度差（超过就不是「替换」而是「搬运」） */
const POSITION_MAX_LEN_DIFF = 4

/** ★ 允许的最大相对位置偏移（全文长度的 8%） */
const POSITION_MAX_OFFSET_RATIO = 0.08

/**
 * ★★★★ 第三十三轮新增：中文**虚词**表 ★★★★
 *
 * ★★★ 为什么需要它：
 *   「把「和计」改成「与计」」—— 这条描述里的「和计」**不是词**。
 *   它是「和」+「计算」的开头被拼在一起的**跨词碎片**。
 *   用户看到只会困惑：「和计是什么」。
 *
 * ★★★ 根因在扩展逻辑（tryExpand / tryPadUneven）：
 *   它把相邻公共段的一个字吸进改动描述，
 *   但**没区分这个字是不是本来就独立的词**。
 *   → 虚词（和/与/的/了/是/在/与/及/或/也/都/就/而/并/但/则）
 *     本身就是完整的功能词，吸进来必然跨词边界。
 *   → 实词（计算/结果/模型/结构…）吸进来才可能是「组成→构成」这种正确的构词。
 *
 * ★★★ 修法：
 *   扩展时**跳过虚词** —— 虚词自己就是完整的描述单元，
 *   不需要也不应该被扩展。
 *   → 「把「和」改成「与」」这才是字面事实，也是用户想看的。
 *
 * ★ 为什么用「表」而不是判断规则：
 *   中文虚词没有无歧义的语法判据 ——
 *   「和」在「和计算」里是连词，在「平和」里是词的一部分。
 *   → 有限的高频虚词表是**可核查**的（能列出每一张表），
 *     比一个说不清边界的启发式规则更可靠。
 */
const FUNCTION_WORDS = new Set([
  '的', '了', '是', '在', '和', '与', '及', '或', '也', '都', '就', '而',
  '并', '但', '则', '又', '再', '才', '还', '把', '被', '给', '让', '使',
  '为', '以', '于', '其', '之', '所', '有', '无', '不', '很', '更', '最',
])

/**
 * ★ 判断一个字符是不是**虚词**（本身就是完整的描述单元，不该被扩展）
 */
function isFunctionWord(text: string): boolean {
  if (!text) return false
  // ★ 只对**单字**判定 —— 多字片段（如「计算」）不是虚词
  if (text.length !== 1) return false
  return FUNCTION_WORDS.has(text)
}

/**
 * ★ 判断一处替换是否**位置一致**
 *
 * @param from 改前的文字
 * @param to 改后的文字
 * @param original 原文全文（去空白）
 * @param polished 改后全文（去空白）
 * @returns true = 可以放心说「把 X 改成 Y」
 *
 * ★★★★ 第三十三轮修正：判据从「后续内容相同」改成「**相对位置一致**」★★★
 *
 *   ★★★ 为什么不能用「后续内容相同」：
 *     真实的替换**后面跟着的内容常常也变了** ——
 *       「一种」→「两个」：后面的句子结构完全不同
 *       「0.92」→「0.93」：后面跟着「，学习率」
 *     → 用「后续相同」判会把这些**正常的替换**全降级成「删掉/加上」，
 *       报告变得啰嗦且丢失了「改了什么」的信息。
 *     （第一版就是这么写的 —— 结果 12 条既有测试全红。）
 *
 * ★★★ 正确的判据是「**这确实是同一处**」：
 *   「一种」在原文的位置，与「两个」在改后的位置，
 *   在**全文中的相对位置**应该一致（同一个百分位附近）。
 *
 *   → 语序调整那种「把 A 处的内容搬到 B 处」：
 *     改后那串的位置会明显偏离 → 判为不一致 → 降级。
 *   → 正常替换：位置基本对齐 → 判为一致 → 保留 replace。
 */
function isPositionConsistent(
  from: string,
  to: string,
  original: string,
  polished: string,
): boolean {
  if (!from || !to) return true
  if (!original.length || !polished.length) return true

  // ★ 长度差太大 → 是「搬运」不是「替换」
  if (Math.abs(from.length - to.length) > POSITION_MAX_LEN_DIFF) return false

  // ★ 找原文里 from 的**最佳**位置：
  //   取「相对位置最接近 to 在改后里的相对位置」的那一处。
  const toAt = polished.indexOf(to)
  if (toAt < 0) return false
  const toRatio = toAt / polished.length

  let bestDelta = Infinity
  let searchFrom = 0
  while (true) {
    const at = original.indexOf(from, searchFrom)
    if (at < 0) break
    const ratio = at / original.length
    const delta = Math.abs(ratio - toRatio)
    if (delta < bestDelta) bestDelta = delta
    searchFrom = at + 1
  }
  if (bestDelta === Infinity) return false

  // ★ 允许的偏移窗口：全文长度的 8%
  //   → 正常替换的偏移远小于此；语序搬运会明显超出。
  return bestDelta <= POSITION_MAX_OFFSET_RATIO
}

/**
 * ★★★ 两侧长度不等时，从相邻公共段**补一个字到短的那一侧**
 *
 * 【场景】
 *   原文「……模块，用于在预测过程中……」
 *   改后「……模块，旨在预测过程中……」
 *   diff 的对齐：del="用于" ins="旨"（2 字 vs 1 字）
 *   → 真实改动是「用于」→「旨在」。
 *
 * 【为什么需要】
 *   「把「用于」改成「旨」」读起来莫名其妙 ——
 *   「旨」单独不成词。
 *   → 补上「在」变成「把「用于」改成「旨在」」才读得通。
 *
 * @param dir +1 = 从右侧 equal 段取字；-1 = 从左侧 equal 段取字
 * @returns 补齐成功返回 true
 *
 * ★★★ 失败时**保持原样**（宁可碎，不可错）。
 */
function tryPadUneven(
  out: Item[],
  neighbor: Item | undefined,
  change: { del: string; ins: string },
  dir: 1 | -1,
  normOriginal: string | null,
  normPolished: string | null,
): boolean {
  // ★ 条件 ①：相邻必须是 equal 段
  if (!neighbor || neighbor.kind !== 'equal' || neighbor.text.length === 0) return false

  // ★ 条件 ③：只在两侧**长度不同**时启用
  if (change.del.length === change.ins.length) return false

  // ★ 只吸收**实词**（跳过标点）—— 与 tryExpand 同一纪律
  const picked = takeWordish(neighbor.text, dir === -1)
  const abs = picked.word
  const rest = picked.rest
  if (!abs) return false

  // ★ 把补的字加到**短的那一侧**
  //
  //   ★ 方向决定字加在哪：
  //     dir=+1：字在改动**后面** → 加在末尾
  //     dir=-1：字在改动**前面** → 加在开头
  const from = dir === 1 ? change.del : abs + change.del
  const to = dir === 1 ? change.ins + abs : change.ins

  // ★ 条件 ②：全文子串校验
  const okFrom = normOriginal === null ? false : normOriginal.includes(from)
  const okTo = normPolished === null ? false : normPolished.includes(to)
  if (!okFrom || !okTo) return false

  // ★★★ 落地 ★★★
  if (dir === -1) {
    const last = out[out.length - 1]
    if (!last || last.kind !== 'equal') return false
    out.pop()
  }
  if (rest.length > 0) out.push({ kind: 'equal', text: rest })
  out.push({ kind: 'change', del: from, ins: to })
  return true
}

/**
 * ★★★ 把差异片段配成「改动清单」
 *
 * ★★ 为什么要这一步：
 *   diff 的原始输出是「删 X、加 Y」两条碎片。
 *   用户想知道的是「**把什么改成了什么**」。
 *   → 相邻的 del + ins 合成一条 replace。
 *
 * ★★★ 一个重要的语义边界：
 *   「替换」是**字面**的，不是**语义**的。
 *   把「达到了」改成「达到」，diff 显示「删掉『了』」——
 *   这是因为「了」这个字真的没了。
 *   → 至于「这样改通顺吗」，不是 diff 的职责。
 *
 * 【★★ 配对算法：先切「改动块」，再按需合并】
 *
 *   第一步：把片段序列切成两类条目
 *     - 改动块（change）：连续的 del/ins 归为一块
 *       块内 del 拼起来 = 原文侧；块内 ins 拼起来 = 新文侧
 *     - 公共段（equal）：两边都有的文字
 *
 *   第二步：**合并**被短公共段隔开的相邻改动块
 *     原文「准确定位」→ 改后「精确锁定」，
 *     朴素的配对会给出三条：
 *       把「准」改成「精」／把「定位」改成「锁定」（分两截）
 *     用户读不出来。
 *     → 合并后给出**一条**：把「准确定位」改成「精确锁定」。
 *
 * ★★★ 合并的**安全条件**（缺一不可）：
 *
 *   ① 公共段够短（≤ 2 字）—— 三字以上的公共块是有意义的锚点，
 *      并进去会让描述变得又长又难读。
 *   ② ★★★ 合并结果必须**在原文/改后里真的存在** ★★★
 *      合并后的「原文侧」必须是原文的子串，
 *      「新文侧」必须是改后的子串。
 *      ★ 这条是**硬性自检**：
 *        合并算法一旦出错，产出的描述会「读起来像那么回事」，
 *        但内容对不上 —— 那比不合并更糟。
 *      ★★ 而「锚点文字」有个坑：
 *        锚点（两边都有的那段文字）**本来就不在** del/ins 里 ——
 *        它是独立的 equal 段。
 *        → 所以不能靠「equal 段是否出现在 del/ins 里」来判断，
 *          只能靠**全文子串校验**。
 *      ★★ 没有全文时（context 缺省）→ **不合并**：
 *        宁可碎，不可错。
 */
export function summarizeDiff(
  segments: DiffSegment[],
  context?: { original?: string; polished?: string },
): DiffSummary {
  let deletedChars = 0
  let insertedChars = 0

  // ── 第一步：切成条目 ──
  const items: Item[] = []
  for (const seg of segments) {
    if (seg.type === 'equal') {
      const last = items[items.length - 1]
      if (last && last.kind === 'equal') last.text += seg.text
      else items.push({ kind: 'equal', text: seg.text })
      continue
    }
    if (seg.type === 'del') deletedChars += seg.text.length
    else insertedChars += seg.text.length

    const last = items[items.length - 1]
    if (last && last.kind === 'change') {
      if (seg.type === 'del') last.del += seg.text
      else last.ins += seg.text
    } else {
      items.push({
        kind: 'change',
        del: seg.type === 'del' ? seg.text : '',
        ins: seg.type === 'ins' ? seg.text : '',
      })
    }
  }

  // ★★ 子串校验用的「去空白全文」——
  //   tokenize 丢掉了所有空白，所以校验时也必须去掉，
  //   否则「准确定位」在原文里是「准确定位」（本来就没空格），
  //   但换一个有空格的长句就会误判为「不在原文里」。
  const normOriginal = context?.original ? stripSpaces(context.original) : null
  const normPolished = context?.polished ? stripSpaces(context.polished) : null

  // ── 第二步：合并（受安全条件约束）──
  //
  // ★ 用索引循环而不是 `indexOf` ——
  //   `indexOf` 按**值**查找，而相邻的 equal 段可能内容相同
  //   （例如两处都出现「的」）→ 会找到**错误**的那一个。
  //   → 这类「按值找位置」的写法在有重复元素时必然出错。
  const merged: Item[] = []
  let i = 0
  while (i < items.length) {
    const item = items[i]!
    const prev = merged[merged.length - 1]
    const next = items[i + 1]

    if (
      prev &&
      prev.kind === 'change' &&
      item.kind === 'equal' &&
      item.text.length <= ABSORB_MAX_CHARS &&
      next &&
      next.kind === 'change'
    ) {
      const from = prev.del + item.text + next.del
      const to = prev.ins + item.text + next.ins
      // ★★★ 安全条件 ②：合并结果必须在原文/改后里**真的存在** ★★★
      const okFrom = normOriginal === null ? false : normOriginal.includes(from)
      const okTo = normPolished === null ? false : normPolished.includes(to)
      if (okFrom && okTo) {
        merged.pop()
        merged.push({ kind: 'change', del: from, ins: to })
        i += 2 // ★ 跳过被合并掉的下一个改动块
        continue
      }
    }
    merged.push(item)
    i++
  }

  // ── 第二步之二：向两侧扩展（解决中文单字碎片）─────────────
  //
  // ★★★ 第三十轮真机实测发现的缺陷：
  //   「两部分**组**成」→「两部分**构**成」被报成「把「组」改成「构」」——
  //   单字在中文里不是独立词，这条描述读不通。
  //
  // ★ 做法：单字改动的**相邻公共段**若有字，把它吸收进改动的两侧。
  //   [equal: …两部分] [del: 组] [equal: 成]
  //        ↑ 向后吸收 ↑        ↑ 向前吸收
  //   → 变成 [equal: …两部分] [del: 组成] [equal: 成]
  //   → 报出来是「把「组成」改成「构成」」—— 读得懂。
  //
  // ★★★ 为什么**向后优先**：
  //   中文构词习惯是「动词+补语」「名词+后缀」：
  //     「组**成**」「使**用**」「引**入**」「嵌**入**」
  //   → 改动字在**前**，完整的词在**后**。
  //   「把「组」改成「构」」加上后面的「成」才是「组成→构成」。
  //
  // ★★★ 为什么要**向前兜底**：
  //   有些词是「前缀+词根」：「**重**要」「**特**别」
  //   → 这时改动字在**后**，完整词在**前**。
  //   → 向后吸收不成（右侧没有公共段），就试向前。
  //
  // ★★★ 安全条件（缺一不可）：
  //   ① 相邻必须有 equal 段（否则无从吸收）
  //   ② 吸收的字符数 ≤ EXPAND_MAX_CHARS
  //   ③ ★★★ 扩展后的两侧必须在原文/改后里**真的存在**
  //   ④ ★★★ 只对**单字**改动生效 ——
  //      多字改动本来就读得通（「把「准确定位」改成「精确锁定」」），
  //      再扩展只会把描述拉长、让真正的改动被淹没。
  const expanded: Item[] = []
  for (let mi = 0; mi < merged.length; mi++) {
    const item = merged[mi]!
    if (item.kind !== 'change') {
      expanded.push(item)
      continue
    }

    // ★ 条件 ④：只处理单字改动
    //
    //   ★★★ 并且**两侧都有内容**（不是纯插入/纯删除）——
    //     纯插入（del 为空）扩展出来的描述会变成「把「X」改成「XY」」，
    //     那不是「改动」，是「在 X 后面加了 Y」——
    //     ★ 而把插入说成「替换」会**误导**用户以为原有个字被改掉了。
    //     → 纯插入/纯删除**不扩展**，保持「加上「X」」的原始说法。
    const hasBoth = item.del.length > 0 && item.ins.length > 0
    // ★ 允许参与的改动长度：≤ EXPAND_MAX_CHARS（1 字），
    //   **或**两侧长度不等（补齐场景：「用于」2 字 vs「旨」1 字）
    const uneven = item.del.length !== item.ins.length
    // ★★★★ 第三十三轮新增：虚词改动**不扩展**（第三十三轮新增）★★★
    //   「和」→「与」：两个都是完整的连词，真实改动就是单字替换。
    //   若也去扩展，就会把后面的「计」吸进来 → 「和计」→「与计」——
    //   而「和计」根本不是词（它是「和」+「计算」的开头被拼在一起的碎片）。
    //   ★ 为什么这不是「跳过虚词取字」能解决的：
    //     那样改的是「选哪个字来扩展」，而这里的问题是
    //     「这个改动**本来就不该**被扩展」——
    //     虚词自己就是完整的描述单元，扩展它必然跨词边界。
    //   → 判据：改动字本身是虚词 → 跳过扩展，保持「把「和」改成「与」」。
    const isFunctionChange =
      item.del.length === 1 &&
      item.ins.length === 1 &&
      isFunctionWord(item.del) &&
      isFunctionWord(item.ins)
    const isSingle =
      hasBoth &&
      !isFunctionChange &&
      (item.del.length <= EXPAND_MAX_CHARS && item.ins.length <= EXPAND_MAX_CHARS || uneven)
    if (!isSingle) {
      expanded.push(item)
      continue
    }
    const prev = expanded[expanded.length - 1]
    const next = merged[mi + 1]

    // ★★★ 长度不等 → **只走补齐**，不走扩展 ★★★
    //
    //   ★ 为什么分开：
    //     扩展把公共字加到**两侧**（del 和 ins 都加），
    //     而补齐只加到**短的那一侧**。
    //     → 两者混用会把描述拉长：
    //       「批大小」→「Batchsize设置」若走扩展 → 「批大小为」→「Batchsize设置为」
    //         （把「为」也吸进来了，描述变长、真正的改动被淹没）
    //     → 长度不等时「短的那侧」才是要补的一侧。
    if (uneven) {
      if (tryPadUneven(expanded, next, item, +1, normOriginal, normPolished)) {
        mi++
        continue
      }
      if (tryPadUneven(expanded, prev, item, -1, normOriginal, normPolished)) {
        continue
      }
      expanded.push(item)
      continue
    }

    // ★ 尝试方向一：**向后**吸收（中文构词的主方向）
    //
    //   ★★★ 注意：向后扩展会**吃掉** next（那个 equal 段）的头部，
    //     所以成功后必须 `mi++` 跳过它 ——
    //     否则那个 equal 段会被 push 两次，
    //     产出「解码器则」被截成「解」+「而解」这种**倒退**的碎片。
    if (tryExpand(expanded, next, item, +1, normOriginal, normPolished)) {
      mi++ // ★★★ 跳过已被吸收的 equal 段
      continue
    }

    // ★ 尝试方向二：**向前**吸收（兜底）
    //   tryExpand 失败时**不改 out** → 这里补 push 原改动。
    if (tryExpand(expanded, prev, item, -1, normOriginal, normPolished)) {
      continue
    }

    expanded.push(item)
  }

  // ── 第三步：转成 ops ──
  const ops: DiffOp[] = []
  for (const item of expanded) {
    if (item.kind === 'equal') continue
    if (item.del && item.ins) {
      // ★★★★ 第三十三轮：位置一致性校验（第三十三轮新增）★★★★
      //   「把 X 改成 Y」必须真的是「同一处」的替换 ——
      //   否则退回成「删掉 X」+「加上 Y」两条（啰嗦但字面为真）。
      //
      // ★★★★ 关键：**拿不到全文时不否决**（第三十三轮修正）
      //   summarizeDiff(segs) 不传 context 时 normOriginal/normPolished 是 null ——
      //   那时**无法判断**位置，不等于「位置不一致」。
      //   → 保守否决会把所有正常替换都降级成「删掉/加上」，
      //     报告变得啰嗦且丢掉「改了什么」的信息（实测 8 条既有测试全红）。
      //   → 判据：只有在**能判断**的时候才否决。
      const canCheck = normOriginal !== null && normPolished !== null
      const canReplace =
        !canCheck ||
        isPositionConsistent(item.del, item.ins, normOriginal!, normPolished!)
      if (canReplace) {
        ops.push({ kind: 'replace', from: item.del, to: item.ins })
      } else {
        ops.push({ kind: 'delete', from: item.del, to: '' })
        ops.push({ kind: 'insert', from: '', to: item.ins })
      }
    } else if (item.del) {
      ops.push({ kind: 'delete', from: item.del, to: '' })
    } else if (item.ins) {
      ops.push({ kind: 'insert', from: '', to: item.ins })
    }
  }

  return { ops, deletedChars, insertedChars }
}

// ─────────────────────────────────────────────────────────────
// 渲染
// ─────────────────────────────────────────────────────────────

/**
 * ★ 差异标记 —— 刻意用**成对的可见符号**，而不是控制字符
 *
 * ★★ 为什么不用 ANSI 颜色码：
 *   报告是写进 .txt 文件的，用户会用记事本 / TextEdit 打开，
 *   那里没有颜色 → 用户看到一堆 `ESC[31m` → 更糟。
 *   → 用 ASCII 风格的 `[-…-]` / `{+…+}`，任何编辑器都显示得出来。
 */
export const DEL_MARK = '[-'
export const DEL_END = '-]'
export const INS_MARK = '{+'
export const INS_END = '+}'

/**
 * ★★★ 渲染成「一行带标记的差异」
 *
 * @param original 原文
 * @param polished 改后
 * @returns 形如 `本文提出…达到[-了-]0.92，相[-比-]{+较于+}基线…`
 */
export function renderInlineDiff(original: string, polished: string): string {
  return diffText(original, polished)
    .map((seg) => {
      if (seg.type === 'equal') return seg.text
      if (seg.type === 'del') return `${DEL_MARK}${seg.text}${DEL_END}`
      return `${INS_MARK}${seg.text}${INS_END}`
    })
    .join('')
}

/**
 * ★ 把一处改动说成中文
 *
 * ★★ 措辞的取舍：
 *   「把 X 改成 Y」/「删掉 X」/「加上 Y」
 *   —— 都是**动作**，用户一眼知道模型做了什么。
 *   不用「删除」「新增」这种术语。
 */
export function describeDiffOp(op: DiffOp): string {
  if (op.kind === 'replace') return `把「${op.from}」改成「${op.to}」`
  if (op.kind === 'delete') return `删掉「${op.from}」`
  return `加上「${op.to}」`
}

/**
 * ★★★ 渲染改动清单（多行）
 *
 * @param ops 改动清单
 * @param limit 最多列几条（超出用「另有 N 处」收尾）
 * @returns 每行一条
 */
export function renderOpList(ops: DiffOp[], limit = 8): string[] {
  if (ops.length === 0) return []
  const lines: string[] = []
  const shown = Math.min(ops.length, limit)
  for (let i = 0; i < shown; i++) {
    lines.push(`    ${i + 1}. ${describeDiffOp(ops[i]!)}`)
  }
  if (ops.length > shown) {
    lines.push(`    …… 另有 ${ops.length - shown} 处改动`)
  }
  return lines
}
