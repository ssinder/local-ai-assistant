/**
 * ★★★★★ 复读退化的检测与恢复（第三十九轮）★★★★★
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【它守什么】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★ 实测（Qwen3.5-2B，合同精查路径）：
 *   偶发（~10~20%）出现**复读退化** —— 模型把同一段连续写多次，
 *   直到 token 耗尽 → JSON 坏 / 字段缺失 → 步骤失败 → **用户什么都拿不到**
 *
 * ★★★★ 为什么「加大 token 预算」是错的修法 ★★★★
 *   复读是**行为退化** → 给它更多 token = 让它复读更久
 *   → 实测：2000 → 4000 后仍然复读，用户白等 30~60 秒后**还是**失败
 *   → 正确修法：**改变提示措辞**，给模型一条新的生成路径
 *
 * ★★ 这是引擎的职责（不是场景的）：
 *   它是**模型能力边界**（2B 在长数组生成中会卡住）→ 任何场景都可能遇到
 */

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createAsserter } from './test_assert.ts'
import {
  detectRepetition,
  repetitionRetryHint,
  repairRepeatedArrayItems,
} from '../app/src/orchestrator/repetition.ts'

const asserter = createAsserter()
const check = asserter.check

function section(title: string): void {
  console.log(`\n\x1b[1m${title}\x1b[0m`)
}

function main(): void {
  section('§1 复读检测：识别重复')
  {
    const repeated = [
      '{"风险点": [',
      '    {"规则名称": "无限责任", "风险描述": "乙方对因履行本合同造成的所有损失承担无限责任，这意味着最坏的情况要赔到破产为止，风险极高"}',
      '    {"规则名称": "无限责任", "风险描述": "乙方对因履行本合同造成的所有损失承担无限责任，这意味着最坏的情况要赔到破产为止，风险极高"}',
      '    {"规则名称": "无限责任", "风险描述": "乙方对因履行本合同造成的所有损失承担无限责任，这意味着最坏的情况要赔到破产为止，风险极高"}',
    ].join('\n')

    const r = detectRepetition(repeated)
    check('★ 检测到复读', r.repeated)
    check('★ 重复次数正确', r.maxRepeat === 3, `实际 ${r.maxRepeat}`)
    check('★ 给出样本片段', r.sample.length > 0)
  }

  section('§2 复读检测：正常输出**不能**误报')
  {
    const normal = `{
  "风险点": [
    {
      "规则名称": "付款周期过长",
      "风险描述": "甲方应在乙方交付并经甲方验收合格后 90 日内支付全部服务费，付款周期长达三个月，严重占用资金",
      "依据原文": "甲方应在乙方交付并经甲方验收合格后 90 日内支付全部服务费。",
      "严重程度": "高"
    },
    {
      "规则名称": "违约金比例过高",
      "风险描述": "甲方逾期付款的，每日按未付金额的百分之一向乙方支付违约金，该比例明显过高",
      "依据原文": "甲方逾期付款的，每日按未付金额的百分之一向乙方支付违约金。",
      "严重程度": "高"
    }
  ],
  "谈判建议": [
    "要求把付款周期从 90 天改为 30 天，并约定分期付款以缓解现金流压力",
    "要求把违约金比例从每日 1% 改为每日 0.05%，并设置总额上限不超过合同总价的 10%"
  ],
  "总体评价": "本合同在付款周期与违约责任两方面对甲方较为不利，建议在签署前明确修改上述关键条款。"
}`
    const r = detectRepetition(normal)
    check(
      '★ 正常输出不判复读',
      !r.repeated,
      `实际 maxRepeat=${r.maxRepeat}，误报会让正常输出也走改提示的重试路径`,
    )
    check('★ 正常输出的 maxRepeat = 1', r.maxRepeat === 1, `实际 ${r.maxRepeat}`)
  }

  section('§3 复读检测：边界情况')
  {
    check('★ 空输出不判复读', !detectRepetition('').repeated)
    check('★ 很短的输出不判复读', !detectRepetition('{}').repeated)
    // ★ 短行（JSON 结构行）不应被计入 —— 它们天然会重复
    const withShortLines = ['{', '  "a": 1,', '  "a": 1,', '  "a": 1,', '}'].join('\n')
    check(
      '★ 短行重复不判复读（JSON 结构行天然重复）',
      !detectRepetition(withShortLines).repeated,
      `实际 ${JSON.stringify(detectRepetition(withShortLines))}`,
    )
  }

  section('§4 复读修复：去重（第二道防线）')
  {
    // ★★★ 核心安全边界：只去重「完全相同」的项 ★★★
    const input = {
      风险点: [
        { 规则名称: 'A', 风险描述: '甲' },
        { 规则名称: 'A', 风险描述: '甲' },
        { 规则名称: 'B', 风险描述: '乙' },
      ],
      谈判建议: ['建议一', '建议一', '建议一', '建议二'],
      总体评价: '评价',
    }
    const r = repairRepeatedArrayItems(input)
    check(
      '★ 对象数组的重复项被去掉',
      Array.isArray(r.value.风险点) && r.value.风险点.length === 2,
      `实际 ${JSON.stringify(r.value.风险点)}`,
    )
    check(
      '★ 字符串数组的重复项被去掉',
      Array.isArray(r.value.谈判建议) && r.value.谈判建议.length === 2,
      `实际 ${JSON.stringify(r.value.谈判建议)}`,
    )
    check('★ 统计了剔除了几个', r.removed === 3, `实际 ${r.removed}`)

    // ★★ 安全边界：**不同的内容一律保留** ★★
    const different = {
      风险点: [
        { 规则名称: 'A', 风险描述: '甲' },
        { 规则名称: 'A', 风险描述: '乙' },
      ],
    }
    const r2 = repairRepeatedArrayItems(different)
    check(
      '★★ 内容不同的项**全部保留**（不能误删模型的不同判断）',
      r2.value.风险点.length === 2 && r2.removed === 0,
      `实际 ${JSON.stringify(r2.value.风险点)} removed=${r2.removed}`,
    )

    // ★★ 键序不同但内容相同 → 应识别为重复（稳定序列化）
    const reordered = {
      风险点: [
        { a: 1, b: 2 },
        { b: 2, a: 1 },
      ],
    }
    const r3 = repairRepeatedArrayItems(reordered)
    check(
      '★★ 键序不同的相同内容也算重复（稳定序列化）',
      r3.value.风险点.length === 1 && r3.removed === 1,
      `实际 ${JSON.stringify(r3.value.风险点)} removed=${r3.removed}`,
    )

    // ★★★ 数字数组**绝不能**去重（会改坏金额等数据）★★★
    const nums = { 金额: [100, 100, 200] }
    const r4 = repairRepeatedArrayItems(nums)
    check(
      '★★★ 数字数组**不去重**（重复金额是合法数据）',
      Array.isArray(r4.value.金额) && r4.value.金额.length === 3,
      `实际 ${JSON.stringify(r4.value.金额)}`,
    )

    // ★ 非对象输入不炸
    check('★ 非对象输入原样返回', repairRepeatedArrayItems(null).value === null)
    check('★ 数组输入原样返回', Array.isArray(repairRepeatedArrayItems([1, 2]).value))
  }

  section('§5 打断复读的提示')
  {
    const hint = repetitionRetryHint()
    check('★ 提示非空', hint.length > 0)
    check('★ 提示说清了「怎么改」', /逐条推进/.test(hint), hint)
    check(
      '★ 提示不是空泛的「不要重复」',
      hint.includes('逐条推进') && hint.includes('不要重复已经写过的句子'),
      hint,
    )
    // ★★ 判据：提示必须能**真的改变生成路径**
    //   → 必须给出**可执行**的替代动作，而不是只说「别重复」
    check('★ 提示包含可执行动作', /写完一条/.test(hint), hint)
  }

  section('§6 runner 接上了这个机制')
  {
    const runnerSrc = readFileSync(
      resolve(import.meta.dirname, '../app/src/orchestrator/runner.ts'),
      'utf8',
    )
    check(
      '★ runner import 了复读检测',
      runnerSrc.includes("from './repetition.ts'"),
    )
    check(
      '★ 截断分支里用了 detectRepetition',
      // ★ 注意：`detectRepetition(r.content)` 在 `if (finishReason==='length')` **之前**调用
      //   （两种分支都要用同一个检测结果）→ 所以断言要允许「前」或「后」
      /detectRepetition\(r\.content\)[\s\S]{0,300}finishReason === 'length'/.test(
        runnerSrc,
      ) || /finishReason === 'length'[\s\S]{0,600}detectRepetition/.test(runnerSrc),
      '截断时必须先区分「内容太长」与「复读退化」',
    )
    check(
      '★ 校验失败分支里也用了 detectRepetition',
      /!guarded\.ok\)[\s\S]{0,900}detectRepetition/.test(runnerSrc),
      '复读撑满 token 但 JSON 恰好合法时会走校验失败分支',
    )
    check(
      '★ 重试时用 repetitionRetryHint 改提示',
      runnerSrc.includes('repetitionRetryHint()'),
      '必须真的改变下一次请求的提示，否则等于没修',
    )
    check(
      '★★ guard **之前**做了复读去重（第二道防线）',
      /repairRepeatedArrayItems/.test(runnerSrc) &&
        runnerSrc.indexOf('repairRepeatedArrayItems') <
          runnerSrc.indexOf('const guarded = guardStructured('),
      '去重必须在 guard 之前 → 护栏看到的才是去重后的数组',
    )
    // ★★★ 判决性实验：把「改提示」的分支去掉 → 断言必须能发现 ★★★
    const stripped = runnerSrc.replace(/repetitionBroken\s*\?[^:]*:/, 'false ?')
    check(
      '★★★ 判决性实验：去掉改提示分支后源码会变（守卫不是恒成立）',
      stripped !== runnerSrc,
      '替换没匹配上 → 探针没进去 → 假绿',
    )
  }

  console.log(`\n${'─'.repeat(60)}`)
  console.log(asserter.summary())
  console.log('─'.repeat(60))
  if (asserter.counts.failed > 0) process.exit(1)
}

main()
