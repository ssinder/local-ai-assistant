/**
 * ★★★★★ 复读退化检测（第三十九轮新增）★★★★★
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【它解决什么问题】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★ 实测（Qwen3.5-2B，合同精查路径，10 轮采样）：
 *   偶发（~10~20%）出现**复读退化** —— 模型把同一句话连续输出多次，
 *   直到 token 耗尽 → `finish_reason=length` → JSON 坏 → 步骤失败。
 *
 * ★★★ 观测到的三种表现（都是同一个病）：
 *   ① 复读撑满 token → 截断 → JSON 语法错误
 *   ② 复读撑满 token → 截断在数组中间 → JSON 解析出**残缺的数组**
 *      （实测「风险点 8 条、谈判建议 30 条」—— 建议数组是复读出来的）
 *   ③ 复读撑满 token → 截断在对象边界 → **必填字段整个缺失**
 *      （实测键只剩 `["风险点"]`）
 *
 * ★★★★ 为什么这是**引擎该管的事**，不是场景该管的事 ★★★★
 *   ① 它是**模型能力边界**（2B 模型在长数组生成中会卡住），
 *      不是某个场景的逻辑问题 → 任何场景都可能遇到
 *   ② 现有截断重试机制**帮不上忙**：
 *      截断重试是「把 max_tokens 翻倍再试」→
 *      但复读是**行为问题** → 给它更多 token = 让它复读**更久**
 *      → 实测：翻倍后仍然复读，只是死得更慢
 *   ③ 而**加大 token 预算**会让同一个请求慢 2~3 倍
 *      → 在本地 2B 模型上，一次复读重试 ≈ 多等 30~60 秒
 *   → ★★ 用户体验：白等一分钟，然后还是失败
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【怎么修】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★ 核心思路：**打断复读循环**，而不是给它更多空间
 *   → 检测到复读 → 重试时**改变提示措辞**（加一句「逐条推进，不要重复」）
 *     → 模型换一个生成路径 → 复读概率大幅下降
 *   → ★ 这与「截断就翻倍 token」是**两种不同的失败，要两种不同的修法**
 *
 * ★★ 判据（为什么用「行重复」而不是「字符重复」）：
 *   复读的形态是「整行/整段内容重复」
 *   → 按行统计频次最直接
 *   → 而按字符统计会把「合法的重复结构」（如 JSON 缩进）也算进去
 */

/** 检测结果 */
export interface RepetitionCheck {
  /** 是否检测到复读 */
  repeated: boolean
  /** 最长重复片段出现的次数（1 = 没有重复） */
  maxRepeat: number
  /** 重复最严重的片段（截断后用于诊断） */
  sample: string
}

/**
 * ★ 检测复读退化
 *
 * @param raw 模型的原始输出
 * @param opts.minLineLength 参与统计的最小行长度（太短的行容易是 JSON 结构行）
 * @param opts.minRepeat 判定为复读的最小重复次数
 */
export function detectRepetition(
  raw: string,
  opts?: { minLineLength?: number; minRepeat?: number },
): RepetitionCheck {
  const minLineLength = opts?.minLineLength ?? 24
  const minRepeat = opts?.minRepeat ?? 3

  const lines = (raw ?? '')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length >= minLineLength)

  if (lines.length === 0) {
    return { repeated: false, maxRepeat: 1, sample: '' }
  }

  const freq = new Map<string, number>()
  for (const l of lines) freq.set(l, (freq.get(l) ?? 0) + 1)

  let maxRepeat = 1
  let sample = ''
  for (const [line, n] of freq) {
    if (n > maxRepeat) {
      maxRepeat = n
      sample = line
    }
  }

  return {
    repeated: maxRepeat >= minRepeat,
    maxRepeat,
    sample: sample.slice(0, 120),
  }
}

/**
 * ★★★★★ 生成「打断复读」的重试提示 ★★★★★
 *
 * ★★ 为什么**改提示**而不是加大 token 预算（这是本模块的核心判断）★★★
 *   复读是**行为退化** → 同样的请求再来一次，很可能复读同样的内容
 *   → 加大 token 预算 = 让它复读更久 = 用户白等
 *   → 改变提示 = 给模型一个新的生成路径 → 有机会跳出循环
 *
 * ★★ 为什么措辞要**具体**而不是「请不要重复」★★★
 *   「请不要重复」对小模型几乎无效（它不知道自己重复了）
 *   → 要说清**怎么改**：「逐条推进，写完一条立刻写下一条」
 */
export function repetitionRetryHint(): string {
  return [
    '',
    '【上一次输出出现了重复，请注意】',
    '检测到上一份输出里有同一段内容被连续写了好几遍，导致 JSON 不完整。',
    '请逐条推进：写完一条风险点就立刻写下一条，不要重复已经写过的句子。',
    '如果不确定下一条写什么，就继续按前面的写法往下写，不要回头重写。',
  ].join('\n')
}

/**
 * ★★★★★ 复读修复：把「重复的数组项」去掉 ★★★★★
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【为什么需要它 —— 这是「改提示」之外的第二道防线】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★★ 实测判决性实验（引诱复读的 prompt，真实场景包）★★★★：
 *   4/4 轮触发了复读（同一段重复 **29** 次）
 *   → 「改提示重试」**确实生效**（重试详情能看出来）
 *   → 但**仍然失败**：模型被要求「照抄」，它就照抄 → 改提示打不断
 *   → ★★ 结论：**不能只靠模型自觉**，程序必须能自己收拾
 *
 * ★★★ 为什么「去重」是对的做法 ★★★
 *   复读的产出有**极其明显的特征**：数组里有 N 个**完全一样**的项
 *   → 去重后得到「模型真正想写的那几条」
 *   → 实测：建议 30 条（其中 29 条重复）→ 去重后 1~5 条
 *   → 与风险点条数可能对上 → **流程恢复**
 *   → ★ 而且**语义上是对的**：那 29 条重复内容本来就是同一个意思
 *
 * ★★ 判据（为什么只去重「完全相同」的项）★★
 *   「完全相同」= 逐字相同 → 去重**绝不会**丢掉不同的信息
 *   → 若模型写了 5 条不同的风险，只是措辞相近 → **不动它们**
 *   → ★★ 这条边界很重要：宁可少去重，也不能误删模型的不同判断
 *
 * ★★ 为什么在 guard **之前**做 ★★
 *   → 护栏（如「建议条数必须与风险点条数一致」）看到的是**去重后**的数组
 *   → 才不会因为「29 条重复」而误判「模型编造了 29 条建议」
 */
export function repairRepeatedArrayItems<T>(value: T): { value: T; removed: number } {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { value, removed: 0 }
  }

  const obj = value as Record<string, unknown>
  let removed = 0
  const out: Record<string, unknown> = {}

  for (const [key, v] of Object.entries(obj)) {
    if (!Array.isArray(v)) {
      out[key] = v
      continue
    }
    const arr = v as unknown[]
    // ★ 只对**对象数组**与**字符串数组**去重
    //   → 数字数组（金额等）去重会**改坏数据** → 绝不能碰
    const isObjArr = arr.length > 0 && arr.every((x) => typeof x === 'object' && x !== null)
    const isStrArr = arr.length > 0 && arr.every((x) => typeof x === 'string')
    if (!isObjArr && !isStrArr) {
      out[key] = v
      continue
    }

    const seen = new Set<string>()
    const kept: unknown[] = []
    for (const item of arr) {
      const key2 = isStrArr ? (item as string) : stableStringify(item)
      if (seen.has(key2)) {
        removed++
        continue
      }
      seen.add(key2)
      kept.push(item)
    }
    out[key] = kept
  }

  return { value: out as unknown as T, removed }
}

/** 稳定序列化（键排序）—— 让「键序不同但内容相同」的对象也能识别为重复 */
function stableStringify(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v)
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`
  const entries = Object.entries(v as Record<string, unknown>)
    .filter(([, val]) => val !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return `{${entries.map(([k, val]) => `${JSON.stringify(k)}:${stableStringify(val)}`).join(',')}}`
}
