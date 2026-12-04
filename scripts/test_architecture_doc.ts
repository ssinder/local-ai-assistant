/**
 * ★★★★★ 守卫：核心论证文档不可退化（第五十五轮新增）★★★★★
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【要守什么】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★ 「模型不控制流程」是本项目最独特的资产，也是万星赛道上最反共识的取舍。
 *
 *   → 它写在文档里，但**没有任何机器校验**。
 *   → 而这类文档有很典型的退化方式：
 *     ① 删掉「反面证据」那一节（因为它让论证看起来「不够自信」）
 *     ② 只留结论不列数据（变成营销话术）
 *     ③ 数据与结论脱节（数字还在，但不再支撑那个结论）
 *
 * ★ 尤其 ① 最危险：**主动列出反面证据恰恰是这个论证可信的原因**。
 *   → NVIDIA 的立场论文说小模型该做 agent 的窄步骤
 *   → xLAM-2-8b 多轮 70% 高于 Claude Opus 4.5
 *   → 有小模型 agent 真实成功的案例
 *   → 这些如果被删掉，论证就变成了「只挑对自己有利的证据」——
 *     而懂行的人一看就知道，反而更不可信。
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【判据设计】
 * ═══════════════════════════════════════════════════════════════════
 *
 *   ★ 核心原则：**守「论证的完整性」，不守「具体措辞」**。
 *     → 不检查某句话怎么写的（那会逼着人写套话）
 *     → 检查「该有的部分在不在」「关键数据还在不在」
 */

import { readFileSync, existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createAsserter } from './test_assert.ts'

const ROOT = resolve(import.meta.dirname, '..')
const ARCH_PATH = join(ROOT, 'docs', 'architecture.md')
const EVAL_PATH = join(ROOT, 'docs', 'eval', 'README.md')
const README = join(ROOT, 'README.md')
const README_EN = join(ROOT, 'README.en.md')

const asserter = createAsserter()
const check = asserter.check

// ─────────────────────────────────────────────────────────────
// §1 文档存在
// ─────────────────────────────────────────────────────────────

console.log('\n§1 核心文档存在')

check('docs/architecture.md 存在', existsSync(ARCH_PATH), '★ 核心论证文档不见了')
check('docs/eval/README.md 存在', existsSync(EVAL_PATH), '★ 评测台文档不见了')

if (!existsSync(ARCH_PATH) || !existsSync(EVAL_PATH)) {
  console.log(`\n${asserter.summary()}`)
  if (asserter.counts.failed > 0) process.exit(1)
  process.exit(0)
}

const arch = readFileSync(ARCH_PATH, 'utf8')
const evalDoc = readFileSync(EVAL_PATH, 'utf8')

// ─────────────────────────────────────────────────────────────
// §2 ★ 论证的四个必要部分都在
// ─────────────────────────────────────────────────────────────

console.log('\n§2 论证完整性')

// ★ ① 数据支撑
check(
  '架构文档有实测数据（BFCL 榜单）',
  /BFCL/i.test(arch) && /\d+(\.\d+)?%/.test(arch),
  '★ 没有数据的架构论证只是观点',
)

// ★★★ ② 反面证据（最容易被删，也最不该被删）★★★
const counterEvidenceMarkers = [
  { re: /反面证据|counter-evidence/i, label: '有「反面证据」章节' },
  { re: /NVIDIA|arXiv 2506\.02153/i, label: '提到了 NVIDIA 的立场论文（最强反面证据）' },
  { re: /xLAM/i, label: '提到了 xLAM（反例：小模型多轮比大模型高）' },
  { re: /not|不是.*单调|并非单调|不可预测|unpredictable/i, label: '承认了「不单调 / 不可预测」' },
]
for (const m of counterEvidenceMarkers) {
  check(
    `架构文档${m.label}`,
    m.re.test(arch),
    '★ 删掉反面证据会让论证变成「只挑有利证据」→ 懂行的人一看就知道 → 更不可信',
  )
}

// ★ ③ 代价
check(
  '架构文档列出了代价',
  /代价|cost|trade-?off/i.test(arch),
  '★ 一个决策总有代价，不说清楚就是误导',
)

// ★ ④ 结论可验证
check(
  '架构文档指向可验证的评测',
  /eval|评测/i.test(arch),
  '★ 主张必须配一个能跑的验证器，否则只是营销话术',
)

// ─────────────────────────────────────────────────────────────
// §3 关键数据没被篡改
// ─────────────────────────────────────────────────────────────

console.log('\n§3 关键数据完整')

// ★★★ 关键数据必须与榜单一致 ★★★
//   → 如果有人「优化」数据（比如把 41.8% 写成 41.8% 但换成了别的模型）
//     守卫抓不住；但如果把数字整个删了，抓得住
const KEY_FACTS: Array<[string, RegExp]> = [
  ['Qwen3-8B 多轮 41.8%', /Qwen3-8B[\s\S]{0,120}?41\.8/],
  ['Qwen3-1.7B 多轮 11.0%', /Qwen3-1\.7B[\s\S]{0,120}?11\.0/],
  ['Llama-3.3-70B 多轮 21.5%', /Llama-3\.3-70B[\s\S]{0,120}?21\.5/],
  ['xLAM-2-8b 多轮 70.0%', /xLAM-2-8b[\s\S]{0,120}?70\.0/],
]
for (const [label, re] of KEY_FACTS) {
  check(
    `架构文档保留关键数据：${label}`,
    re.test(arch),
    `★ 这个数字是论证的支点 —— 删掉它论证就塌了`,
  )
}

// ★ 单调性反例必须同时在（只有 41.8% 没有 70.0% 就成了「越大越好」的误导）
check(
  '同时给出了「同规模但分数差 66 个点」的反例',
  /3\.9/.test(arch) && /70\.0/.test(arch),
  '★ 只列低分不列高分 = 选择性引用',
)

// ─────────────────────────────────────────────────────────────
// §4 评测台文档完整
// ─────────────────────────────────────────────────────────────

console.log('\n§4 评测台文档')

check('评测台说明了自己测什么', /测什么|判据|保证/i.test(evalDoc))
check('评测台说明了为什么不用真实模型', /为什么不用真实模型|stub|确定性/i.test(evalDoc))
check(
  '评测台声明了反向探针',
  /反向探针|反例|probe/i.test(evalDoc),
  '★ 判据必须证明自己抓得住真的违规 —— 否则抓不住也看不出来',
)

// ─────────────────────────────────────────────────────────────
// §5 README 前置了核心论点
// ─────────────────────────────────────────────────────────────

console.log('\n§5 README 前置')

const readme = readFileSync(README, 'utf8')
const readmeEn = readFileSync(README_EN, 'utf8')

// ★ 核心论点必须出现在 README 的**前 60 行**（第一屏）
const head = readme.split('\n').slice(0, 60).join('\n')
check(
  'README 第一屏提到「模型不控制流程」',
  head.includes('模型不控制流程') || head.includes('流程控制模型'),
  '★ 这是本项目最独特的卖点 —— 埋在下面等于没有',
)
check(
  'README 第一屏提到「不可预测」这个论点',
  head.includes('不可预测'),
  '★ 真正有力的论点是「不可预测」，不是「分数低」',
)

const headEn = readmeEn.split('\n').slice(0, 60).join('\n')
check(
  "README (English) first screen mentions the core claim",
  headEn.includes("doesn't control the flow") || headEn.includes('flow controls the model'),
  '★ 两份 README 说法要一致',
)

// ★ README 必须有「不可预测」的数据支撑，不能只有结论
check(
  'README 给出了多轮分数不可预测的数据',
  /41\.8/.test(readme) && /70\.0/.test(readme),
  '★ 只给结论不给数据 = 营销话术',
)

// ─────────────────────────────────────────────────────────────
// §5b 评测报告必须是确定性产物
// ─────────────────────────────────────────────────────────────
//
// ★★★ 为什么这条重要 ★★★
//
//   评测报告 `docs/eval/latest.json` 是**每次跑都会重写**的文件。
//   → 如果它含时间戳 → 每次跑测试都产生一份 diff
//   → **噪音会淹没真正的改动** → 贡献者开始无视这个文件的变更
//   → 而「这个文件变了」本该是一个强信号（评测结果变了）
//
//   → 判据：报告里不许有时间戳字段。
//     时间戳该去的地方是 CI 的 artifact（它记录「什么时候跑的」）。

console.log('\n§5b 评测报告是确定性产物')

{
  const reportPath = join(ROOT, 'docs', 'eval', 'latest.json')
  check('docs/eval/latest.json 存在', existsSync(reportPath), '★ 评测报告不见了')

  if (existsSync(reportPath)) {
    const report = readFileSync(reportPath, 'utf8')
    check(
      '★ 评测报告不含时间戳（避免每次跑都产生 diff 噪音）',
      !/generatedAt|timestamp|generated_at/i.test(report),
      '★ 带时间戳 = 每次跑测试都改文件 → 真正的改动会被噪音淹没',
    )
    check(
      '★ 评测报告含场景清单',
      /"scenarios"/.test(report) && /"id"/.test(report),
    )
    check(
      '★ 评测报告含保证条款',
      /"guarantees"/.test(report),
    )
  }
}

// ─────────────────────────────────────────────────────────────
// §6 反向验证：守卫不是恒成立
// ─────────────────────────────────────────────────────────────

console.log('\n§6 反向验证')

{
  // ★ 探针：删掉「反面证据」章节后，判据必须抓到
  const stripped = arch.replace(/反面证据[\s\S]*$/, '')
  check(
    '★ 探针有效：删掉反面证据会被判为失效',
    !/NVIDIA|arXiv 2506\.02153/.test(stripped),
    '★ 守卫失效 —— 它抓不住「删掉诚实部分」这个最常见的退化',
  )
}
{
  // ★ 探针：把关键数据删掉，判据必须抓到
  const stripped = arch.replace(/41\.8/g, '99.9')
  check(
    '★ 探针有效：篡改关键数据会被判为失效',
    !/Qwen3-8B[\s\S]{0,120}?41\.8/.test(stripped),
    '★ 守卫失效 —— 它抓不住数据被改',
  )
}

console.log(`\n${asserter.summary()}`)
if (asserter.counts.failed > 0) process.exit(1)
