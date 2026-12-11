/**
 * ★★★ 第三十二轮缺陷回归测试 ★★★
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【为什么要有这个文件】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★ 本轮修的每一个缺陷，都属于「**没有任何测试会变红**」的那一类：
 *
 *   | 缺陷 | 原来的症状 | 为什么测试不红 |
 *   |---|---|---|
 *   | `ctx` 未声明 | 论文聚合 ReferenceError | 只有 keepGoing 场景才触发，无测试 |
 *   | 档位拼写绕过 | 约束完全静默失效 | 测试用的是正确拼写 |
 *   | 静默截断 | 半份原文当完整用 | 测例文件都没超长 |
 *   | 中文数字漏报 | 规则确定性漏报 | 测例只用了阿拉伯数字 |
 *   | 校验器异常放行 | 规则永久失效 | 测例里的规则不崩 |
 *   | 空 content | 诊断方向错 | 测例都有内容 |
 *   | 排序崩溃 | 整个统计面板消失 | 测例的字段都齐全 |
 *
 * ★★ 所以这里**为每个缺陷补一条针对性测试** ——
 *   断言的是**意图**（"该拦的拦住" / "该报的报出来"），
 *   不是实现细节。
 *
 * ★★ 铁律提醒自己：
 *   写完这条测试后，**必须真的把修复回退掉跑一遍**，
 *   确认它会变红 —— 否则这就是一条「永远绿的假测试」。
 *   （第三十二轮就是这么验证的。）
 */

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { assemblePaperTool } from '../app/src/orchestrator/tools.ts'
import { checkCapability } from '../app/src/orchestrator/preflight.ts'
import { validateBusiness } from '../app/src/orchestrator/guard.ts'
import { renderScenarioBreakdown } from '../app/src/orchestrator/usage-scenarios.ts'
import { compileRuleForTest, loadScenario } from '../app/src/orchestrator/manifest-loader.ts'
import { CONTRACT_RULES } from '../app/src/orchestrator/contract-tools.ts'
import { nodeScenarioSource } from './test_host.ts'

const SCENARIOS_ROOT = resolve(import.meta.dirname, '../app/scenarios')

let passed = 0
let failed = 0

function check(label: string, cond: boolean, detail = ''): void {
  if (cond) {
    passed++
    console.log(`  ✓ ${label}`)
  } else {
    failed++
    console.log(`  ✗ ${label}${detail ? `\n      ${detail}` : ''}`)
  }
}

function section(title: string): void {
  console.log(`\n── ${title} ──`)
}

// ═══════════════════════════════════════════════════════════════
section('§1 论文聚合：ctx 未声明会抛 ReferenceError')

// ★ 缺陷：`assemblePaperTool` 的签名是 `async (args) => {...}`，
//   函数体里却用 `ctx?.onProgress?.()` —— 可选链防不住「未声明」。
//   → keepGoing 场景（有一段润色失败）必然崩。
{
  const paragraphs = [
    { index: 0, kind: 'heading', body: '一、引言' },
    { index: 1, kind: 'body', body: '本文提出了一种新的多模态特征融合方法。' },
    { index: 2, kind: 'body', body: '实验结果表明该方法优于基线。' },
  ]
  const polished = [
    { 润色后正文: '本文提出了一种新的多模态特征融合方法。' },
    { 润色后正文: '' }, // ← 空 → 触发「有段落没取到结果」分支
  ]

  let threw = ''
  let result = ''
  try {
    result = String(
      await (assemblePaperTool as any)(
        { paragraphs, polished },
        { grantedPaths: ['/tmp'], io: {}, onProgress: () => {} },
      ),
    )
  } catch (e) {
    threw = (e as Error).constructor.name + ': ' + (e as Error).message
  }

  check(
    '★ 部分段落失败时不抛 ReferenceError',
    !threw.includes('ReferenceError'),
    `抛出了：${threw}`,
  )
  check(
    '★ 聚合结果保留了原文段落（没有凭空丢掉）',
    result.includes('实验结果表明该方法优于基线'),
    `结果：${result.slice(0, 120)}`,
  )
}

// ═══════════════════════════════════════════════════════════════
section('§2 档位约束：拼错的 minModelTier 不能静默放行')

{
  // ★ 缺陷：`tierRank()` 对未知档位返回 0 → `tierAtLeast('tiny','samll')` 为 true
  //   → 拼错的约束**完全放行，连警告都没有**。
  const typo = checkCapability({
    currentTier: 'tiny',
    minModelTier: 'samll' as never,
    tierCeiling: null,
    strict: false,
  })
  check(
    '★ 拼错的 minModelTier 被判为失败（而不是放行）',
    typo.ok === false,
    `结果：${JSON.stringify(typo).slice(0, 200)}`,
  )
  check(
    '★ 错误信息说清了有效档位有哪些',
    typo.issues.some((i) => i.message.includes('tiny') && i.message.includes('small')),
    typo.issues[0]?.message?.slice(0, 200),
  )

  // ★ 对照：正确拼写时行为不变（tiny 低于 small → 警告但放行）
  const correct = checkCapability({
    currentTier: 'tiny',
    minModelTier: 'small' as never,
    tierCeiling: null,
    strict: false,
  })
  check(
    '★ 对照：正确拼写的 tiny/small 仍是警告级放行',
    correct.ok === true && correct.issues.length === 1 && correct.issues[0]!.level === 'warning',
    JSON.stringify(correct).slice(0, 200),
  )
}

// ═══════════════════════════════════════════════════════════════
section('§3 静默截断：代码自己造的截断必须被拦住')

{
  // ★ 缺陷：readFileTool 把**已经截断过的文本**交给 preflightInput 去「检测截断」，
  //   而 preflight 的检测是内容启发式（省略号 / 停在逗号 / 引号不配平）。
  //   → 代码自己造的截断点不需要长得像截断 → 静默放行。
  //
  // ★ 这里直接验证「显式标记」策略有效：
  //   加了显式截断标记后，预检必定命中。
  const { preflightInput } = await import('../app/src/orchestrator/preflight.ts')

  const raw = '甲方应当在合同签订之日起三十日内一次性支付全部款项。'.repeat(900)
  const maxChars = 40000
  const truncated = raw.slice(0, maxChars)

  // 未标记 → 启发式可能漏（这就是原缺陷）
  const unmarked = preflightInput(
    { text: truncated, source: '合同.txt' } as never,
    { allowTruncation: false } as never,
  )
  // 标记后 → 必定命中
  const marked = preflightInput(
    { text: `${truncated}\n……（内容截断：文件共 ${raw.length} 字，此处只包含前 ${maxChars} 字）`, source: '合同.txt' } as never,
    { allowTruncation: false } as never,
  )

  check(
    '★ 加了显式截断标记后，预检必定判定为截断',
    marked.ok === false && marked.issues.some((i) => i.message.includes('截断')),
    JSON.stringify(marked.issues).slice(0, 200),
  )
  check(
    '★ 对照：无标记的长文会被启发式放过（原缺陷的表现）',
    unmarked.ok === true,
    '启发式这次恰好抓到了 —— 说明「靠内容猜测」不可靠，必须靠显式标记',
  )
}

// ═══════════════════════════════════════════════════════════════
section('§4 中文数字：同一规则的两种写法必须一致命中')

{
  const mk = (body: string) => ({ index: 1, title: '付款方式', body, offset: 0 })
  const hits = (body: string) =>
    CONTRACT_RULES.filter((r) => r.match(mk(body)).hit).map((r) => r.id)

  // ★ 缺陷：中文数字正则只捕获**单个汉字** → 「九十天」解析成 10
  //   → 付款周期规则漏报 → 同义写法给出不同结论。
  const pairs: [string, string][] = [
    ['付款周期 90 天', '付款周期 九十天'],
    ['付款周期 120 天', '付款周期 一百二十天'],
    ['付款周期 30 天', '付款周期 三十天'],
    ['付款周期 15 天', '付款周期 十五天'],
  ]
  for (const [arab, cn] of pairs) {
    const ha = hits(arab)
    const hc = hits(cn)
    check(
      `★ 「${arab}」与「${cn}」命中一致`,
      JSON.stringify(ha) === JSON.stringify(hc),
      `阿拉伯：${ha.join(',') || '(无)'}｜中文：${hc.join(',') || '(无)'}`,
    )
  }

  // ═══════════════════════════════════════════════════════════════
  // ★★★ 第三十三轮新增：中文**百分数**同样漏报 ★★★
  //
  //   第三十二轮修好了「九十天」，但只覆盖了「数词+量词」这一种结构。
  //   中文百分数的结构是「百分之」+ 数词（**数词在量词后面**），
  //   → 原正则压根不匹配 → extractNumber 返回 null → 规则漏报。
  //
  //   ★ 后果比「九十天」更严重：中文合同里「百分之五十」比「50%」更常见，
  //   而这套规则库的价值主张就是「100% 确定、可复现」。
  //
  //   ★★★ 为什么第三十二轮的测试没抓到：
  //   那批测例**只用了天数**，没覆盖百分比这条路径 ——
  //   「修好了一个洞，忘了旁边还有一个」。
  const pctPairs: [string, string][] = [
    ['支付合同总价款 50% 的违约金', '支付合同总价款百分之五十的违约金'],
    ['支付合同总价款 35% 的违约金', '支付合同总价款百分之三十五的违约金'],
    ['支付合同总价款 45% 的赔偿', '支付合同总价款百分之四十五的赔偿'],
  ]
  for (const [arab, cn] of pctPairs) {
    const ha = hits(arab)
    const hc = hits(cn)
    check(
      `★★ 「${arab}」与「${cn}」命中一致（中文百分数）`,
      JSON.stringify(ha) === JSON.stringify(hc) && ha.length > 0,
      `阿拉伯：${ha.join(',') || '(无)'}｜中文：${hc.join(',') || '(无)'}`,
    )
  }
  // ★ 关键：中文百分数必须**真的命中**（不能两边都不命中而"一致"）
  check(
    '★★ 中文「百分之五十」能命中违约金比例规则',
    hits('支付合同总价款百分之五十的违约金').includes('penalty-ratio-too-high'),
    hits('支付合同总价款百分之五十的违约金').join(',') || '(无)',
  )

  // ★ 竞业限制：年数也要中英文一致
  const compPairs: [string, string][] = [
    ['竞业限制，服务期结束后 3 年内不得任职竞对', '竞业限制，服务期结束后三年内不得任职竞对'],
    ['竞业限制，服务期结束后 5 年内不得任职竞对', '竞业限制，服务期结束后五年内不得任职竞对'],
  ]
  for (const [arab, cn] of compPairs) {
    const ha = hits(arab)
    const hc = hits(cn)
    check(
      `★★ 「${arab}」与「${cn}」命中一致（竞业年限）`,
      JSON.stringify(ha) === JSON.stringify(hc) && ha.length > 0,
      `阿拉伯：${ha.join(',') || '(无)'}｜中文：${hc.join(',') || '(无)'}`,
    )
  }

  // ═══════════════════════════════════════════════════════════════
  // ★★★ 第三十三轮最关键的一条：一条条款里有**多个数字**时 ★★★
  //
  //   缺陷：`extractNumber` 返回全文**第一个**「数字+量词」，
  //   但阈值规则的语义是「**有没有**超过阈值的值」。
  //
  //   实测（自造素材）：
  //     「…百分之三十…三十日内支付…最长不得超过九十日」
  //   → 第一个匹配是「三十日」→ n=30 ≤ 60 → **规则漏报**
  //   → 同一条款里的「九十天」根本没被取到
  //
  //   ★★ 这类条款在真实合同里极常见：
  //     付款条款往往同时含「预付百分之三十」「验收后三十日」「最长九十日」
  //     —— 结论完全取决于哪个数字先出现。
  check(
    '★★ 条款里有多个数字时，超阈值那个必须被看到（付款周期）',
    hits('甲方应支付合同总价款的百分之三十作为预付款，验收后三十日内支付，最长不得超过九十日。').includes(
      'payment-cycle-too-long',
    ),
    hits('甲方应支付合同总价款的百分之三十作为预付款，验收后三十日内支付，最长不得超过九十日。').join(',') || '(无)',
  )
  check(
    '★★ 条款里有多个数字时，超阈值那个必须被看到（违约金比例）',
    hits('乙方逾期交付的，每逾期一日按千分之五支付违约金；违约金比例为百分之五十。').includes(
      'penalty-ratio-too-high',
    ),
    hits('乙方逾期交付的，每逾期一日按千分之五支付违约金；违约金比例为百分之五十。').join(',') || '(无)',
  )
  // ★ 反向：只有小数值时**不应**命中（阈值规则不能过度触发）
  check(
    '★★ 只有小数值时不应命中付款周期规则',
    !hits('甲方应在验收后十五日内支付合同总价款的百分之三十。').includes('payment-cycle-too-long'),
    hits('甲方应在验收后十五日内支付合同总价款的百分之三十。').join(',') || '(无)',
  )
  check(
    '★★ 只有小数值时不应命中违约金比例规则',
    !hits('乙方逾期一日按千分之五支付违约金。').includes('penalty-ratio-too-high'),
    hits('乙方逾期一日按千分之五支付违约金。').join(',') || '(无)',
  )

  // ═══════════════════════════════════════════════════════════════
  // ★★★ 第三十三轮：天数**含义不同**导致的误报 ★★★
  //
  //   「逾期超过九十日可解约」里的九十日是**解约触发期**，
  //   「最长不得超过九十日」里的九十日是**付款周期** ——
  //   数字一样，含义完全不同。
  //
  //   不区分时：违约责任条款会被误判成「付款周期过长」，
  //   而报告里给的依据原文讲的是违约金 ——
  //   用户看到一条**不成立的风险**，对规则库的信任直接崩掉。
  check(
    '★★★ 解约/违约语境的天数不应误判为付款周期',
    !hits('乙方逾期交付的，每逾期一日按千分之五支付违约金；逾期超过九十日的，甲方有权解除本合同。').includes(
      'payment-cycle-too-long',
    ),
    hits('乙方逾期交付的，每逾期一日按千分之五支付违约金；逾期超过九十日的，甲方有权解除本合同。').join(',') || '(无)',
  )
  check(
    '★★★ 真正的付款周期（九十日）仍要命中',
    hits('甲方对乙方的付款周期最长不得超过九十日，逾期付款的乙方有权停止服务。').includes(
      'payment-cycle-too-long',
    ),
    hits('甲方对乙方的付款周期最长不得超过九十日，逾期付款的乙方有权停止服务。').join(',') || '(无)',
  )
}

// ═══════════════════════════════════════════════════════════════
section('§5 业务规则：校验器自身异常必须判失败')

{
  // ★ 缺陷：catch 里 level='warning' → ok 仍为 true
  //   → 规则里一个手滑就让整条规则**永久失效**，而流程正常成功。
  const crashing = {
    id: 'crashing_rule',
    description: '会崩的规则',
    check: new Function('value', 'ctx', "const p = undefined; return p['body'];") as never,
  }
  const res = validateBusiness({ a: 1 }, [crashing])
  check(
    '★ 校验器抛异常时判为失败（而不是静默放行）',
    res.ok === false,
    `ok=${res.ok} issues=${JSON.stringify(res.issues).slice(0, 200)}`,
  )
  check(
    '★ 异常被标为 error 级',
    res.issues.some((i) => i.level === 'error'),
    JSON.stringify(res.issues).slice(0, 200),
  )
  check(
    '★ 错误信息说清了「规则已失效」',
    res.issues.some((i) => i.message.includes('已失效')),
    res.issues[0]?.message?.slice(0, 200),
  )
}

// ═══════════════════════════════════════════════════════════════
section('§6 用量面板：字段缺失不能让整个面板消失')

{
  // ★ 缺陷：comparator 里 `a.scenarioId.localeCompare(...)`，
  //   字段缺失 → undefined → TypeError
  //   → 而它是在渲染整个面板的模板字符串里被调用 → 连全局统计一起没了。
  let threw = ''
  let html = ''
  try {
    html = renderScenarioBreakdown([
      { scenarioId: 'resume-rewrite', runs: 10, successfulRuns: 9, budgetHits: 1, avgTokensPerSuccess: 1000, avgLatencyMs: 3000 } as never,
      { runs: 5, successfulRuns: 4, budgetHits: 0, avgTokensPerSuccess: 500, avgLatencyMs: 1000 } as never,
    ])
  } catch (e) {
    threw = (e as Error).constructor.name + ': ' + (e as Error).message
  }
  check(
    '★ scenarioId 缺失时不抛错',
    threw === '',
    `抛出了：${threw}`,
  )
  check(
    '★ 其余场景仍然正常渲染',
    html.includes('resume-rewrite') || html.includes('简历'),
    html.slice(0, 200),
  )
}

// ═══════════════════════════════════════════════════════════════
section('§7 合同报告：建议与风险点必须一一对应（护栏生效）')

{
  // ★ 缺陷：schema 的 description 写着「条数必须一样多」，
  //   但**没有任何一层在检查** → 小模型偶尔不遵守 → e2e 随机失败。
  const src = `(value) => {
    const v = value || {};
    const risks = Array.isArray(v['风险点']) ? v['风险点'] : [];
    const advice = Array.isArray(v['谈判建议']) ? v['谈判建议'] : [];
    if (risks.length !== advice.length) {
      return \`风险点有 \${risks.length} 条，谈判建议有 \${advice.length} 条 —— 两者必须一一对应\`;
    }
    return null;
  }`
  const rule = compileRuleForTest('advice_matches_risk_count', src)

  const good = validateBusiness(
    { '风险点': [{ n: 1 }, { n: 2 }], '谈判建议': ['a', 'b'] },
    [rule],
  )
  check('★ 一一对应时放行', good.ok === true, JSON.stringify(good.issues).slice(0, 150))

  const bad = validateBusiness(
    { '风险点': [{ n: 1 }, { n: 2 }], '谈判建议': ['a'] },
    [rule],
  )
  check('★ 建议少一条时拦住', bad.ok === false, JSON.stringify(bad.issues).slice(0, 150))

  const phantom = validateBusiness(
    { '风险点': [], '谈判建议': ['凭空建议'] },
    [rule],
  )
  check('★ 凭空产出建议时拦住', phantom.ok === false, JSON.stringify(phantom.issues).slice(0, 150))

  // ★★★ 还要确认场景 manifest 里**真的挂了这条规则** ——
  //   否则上面验的是「我刚写的规则」，而产品根本没启用它。
  const manifest = readFileSync(
    resolve(import.meta.dirname, '../app/scenarios/contract-review/manifest.yaml'),
    'utf8',
  )
  check(
    '★ 场景 manifest 里两条路径都挂了这条护栏',
    (manifest.match(/advice_matches_risk_count/g) ?? []).length >= 2,
    `manifest 里出现 ${(manifest.match(/advice_matches_risk_count/g) ?? []).length} 次`,
  )
}

// ═══════════════════════════════════════════════════════════════
section('§8 界面接线：每个场景包都要有入口')

{
  // ★ 缺陷：contract-review 的场景包、引擎、护栏、e2e 全部就绪，
  //   但前端 SCENARIOS 表里没有它 → 用户看到统计里有合同审查，
  //   却找不到入口 → 功能存在但等于不存在。
  const mainSrc = readFileSync(resolve(import.meta.dirname, '../app/src/main.ts'), 'utf8')
  const htmlSrc = readFileSync(resolve(import.meta.dirname, '../app/src/index.html'), 'utf8')

  // ★★★★★ 第四十三轮：入口机制从「前端硬编码表」变成「场景包声明」 ★★★★★
  //
  // ★★★ 这里的**意图**依然完全成立：
  //   「每个场景包都要有入口」——
  //   contract-review 的包、引擎、护栏、e2e 全就绪，
  //   但前端没有入口 → 用户看到统计里有合同审查，却找不到入口
  //   → 功能存在但等于不存在。
  //
  //   → 断言的**机制**要跟着新架构走：
  //     ① 场景清单来自 manifest（前端不再手写场景表）
  //     ② 场景有 ui.tab（tab 的文案由声明给出）
  //     ③ 场景有 inputs 声明（面板由声明渲染）
  const scenarioIds = ['resume-rewrite', 'paper-polish', 'contract-review']
  for (const id of scenarioIds) {
    const manifestSrc = readFileSync(
      resolve(import.meta.dirname, `../app/scenarios/${id}/manifest.yaml`),
      'utf8',
    )
    check(
      `★ 场景「${id}」声明了 ui.tab（界面入口由声明给出）`,
      /ui:\s*\n/.test(manifestSrc) && /tab:\s*\S/.test(manifestSrc),
      `${id}/manifest.yaml 里没有 ui.tab`,
    )
    check(
      `★ 场景「${id}」声明了 inputs（面板由声明渲染）`,
      /inputs:\s*\n/.test(manifestSrc),
      `${id}/manifest.yaml 里没有 inputs 段`,
    )
  }

  check(
    '★ 前端从 manifest 读场景清单（不是手写场景表）',
    mainSrc.includes('listScenarios') && mainSrc.includes('applyScenarioManifests'),
    'main.ts 里没有「从 manifest 读场景清单」的逻辑',
  )
  check(
    '★ 界面有动态的 tab 容器与面板容器',
    htmlSrc.includes('id="scenario-tabs"') && htmlSrc.includes('id="scenario-panel-host"'),
    'index.html 里没有动态容器 —— 界面会什么都不显示',
  )
}

// ═══════════════════════════════════════════════════════════════
section('§9 合同原文引用：省略号截断不是编造，但串条款要拦下')

{
  // ★★★★ 第三十三轮新增：quote_from_source 的两个真实缺陷 ★★★★
  //
  // ★★ 缺陷①（主因，真机跑出来的）：
  //   模型引用原文时末尾加了「……」表示截断，
  //   而校验器要求整段逐字全等 → 判定「可能是编造」→
  //   重试 2 次耗尽 → **整个合同审查场景失败**（真机上直接跑不出来）。
  //
  // ★★ 缺陷②：
  //   规则描述说「能在**被判定条款**的原文中找到」，
  //   实现却拿**所有命中条款的合并文本**比对 → 串到别的条款也放行。
  //
  // ★★★ 关键：这里**从真实 manifest 加载规则**，
  //   而不是把 check 源码抄一份到测试里 ——
  //   抄一份 = 测的是「我抄的那份」，不是产品跑的那份。
  //   （第三十二轮的铁律：测试与产品必须用同一个实现。）
  const scenario = await loadScenario('contract-review', {
    source: nodeScenarioSource(SCENARIOS_ROOT),
    scenariosRoot: SCENARIOS_ROOT,
  })
  const analyzeStep = scenario.steps.find((s) => s.id === 'analyze_clauses')
  const quoteRule = (analyzeStep as any)?.businessRules?.find(
    (r: any) => r.id === 'quote_from_source',
  )
  check(
    '★ 场景包里能找到 quote_from_source 规则',
    !!quoteRule,
    'analyze_clauses 步骤上没有这条规则',
  )

  // ★ 模拟 collect_flagged_clauses 的输出结构（两条命中条款）
  const flagged = {
    flagged: [
      {
        clauseIndex: 4,
        title: '合同价款及支付方式',
        body: '合同价款及支付方式\n本合同总价款为人民币捌拾万元整（￥800,000.00）。甲方应于本合同签订后十个工作日内支付合同总价款的百分之三十作为预付款。',
        ruleNames: ['付款周期过长'],
        levels: ['high'],
      },
      {
        clauseIndex: 6,
        title: '违约责任',
        body: '违约责任\n任何一方违反本合同约定，应向守约方支付合同总价款百分之五十的违约金。',
        ruleNames: ['违约金比例过高'],
        levels: ['high'],
      },
    ],
    text: '【条款 1】（原文第 4 条 · 合同价款及支付方式）\n条款正文：\n合同价款及支付方式\n本合同总价款为人民币捌拾万元整（￥800,000.00）。\n\n【条款 2】（原文第 6 条 · 违约责任）\n条款正文：\n违约责任\n任何一方违反本合同约定，应向守约方支付合同总价款百分之五十的违约金。',
    count: 2,
  }

  // ★★★ 注意：validateBusiness 对**数组**是逐元素校验的 ——
  //   数组分支会自己算 arrayIndex（覆盖掉传进来的）。
  //   → 所以要模拟「第 i 条是某个元素」，必须把**整个数组**传进去。
  //
  // ★★ 而且只看**目标元素**的结果，不看整体 ok ——
  //   前面填的占位元素本来就会校验失败，
  //   整体 ok 会把它们的失败也算进来 → 分不清是谁的问题。
  const runQuote = (value: unknown, arrayIndex: number) => {
    const arr: unknown[] = []
    for (let i = 0; i < arrayIndex; i++) arr.push({ '原文引用': '占位文字' })
    arr.push(value)
    const r = validateBusiness(arr, [quoteRule], {
      upstream: { flagged },
    })
    // 目标元素的 issue 路径是 `$[arrayIndex]`
    const targetIssues = r.issues.filter((i) => i.path === `$[${arrayIndex}]`)
    return targetIssues.length === 0
  }

  // ① 正常引用（无省略号）→ 放行
  check(
    '★ 逐字引用原文时放行',
    runQuote({ '原文引用': '本合同总价款为人民币捌拾万元整' }, 0) === true,
  )

  // ② ★ 核心回归：末尾带「……」的截断引用 → 必须放行（原来是拦下 → 场景失败）
  check(
    '★ 引用末尾带省略号（截断写法）时放行',
    runQuote(
      { '原文引用': '本合同总价款为人民币捌拾万元整（￥800,000.00）。甲方应于本合同签订后十个工作日内支付合同总价款的百分之三十作为预付款……' },
      0,
    ) === true,
    '省略号是模型表示「此处截断」的书写习惯，不是编造',
  )

  // ③ ★ 中间带省略号（跳过一段）→ 每一段都要在原文里 → 放行
  check(
    '★ 引用中间带省略号时放行（两段都在原文里）',
    runQuote(
      { '原文引用': '本合同总价款为人民币捌拾万元整……百分之三十作为预付款。' },
      0,
    ) === true,
  )

  // ④ 真编造（原文里根本没有的字）→ 必须拦下
  check(
    '★ 引用原文里不存在的字时拦下（编造防护仍在）',
    runQuote({ '原文引用': '本合同总价款为人民币壹佰万元整' }, 0) === false,
    '这是这条护栏的核心目的，不能被省略号容忍逻辑削弱',
  )

  // ⑤ ★ 缺陷②回归：引用抄自**别的条款** → 必须拦下
  check(
    '★ 引用出自另一条条款时拦下（张冠李戴）',
    runQuote({ '原文引用': '任何一方违反本合同约定' }, 0) === false,
    '条款 1 的引用不能抄条款 2 的原文',
  )

  // ⑥ 反向：引用抄自**自己**那条 → 放行
  check(
    '★ 引用出自自己那条条款时放行',
    runQuote({ '原文引用': '任何一方违反本合同约定' }, 1) === true,
  )

  // ⑦ ★ 引擎层：arrayIndex 必须真的传进规则
  //   （这是「声明与实现一致」的保证 —— 规则得知道自己是第几个）
  //   ★ 用**返回值**探针而不是读闭包变量 ——
  //     规则源码是被 new Function 编译的，访问不到测试文件的模块作用域。
  const probeRule = compileRuleForTest(
    'probe',
    `(value, ctx) => {
      const i = ctx && typeof ctx.arrayIndex === 'number' ? ctx.arrayIndex : -1;
      const n = ctx && typeof ctx.arrayLength === 'number' ? ctx.arrayLength : -1;
      return i + ':' + n;
    }`,
  )
  const probe = validateBusiness([{ a: 1 }, { a: 2 }, { a: 3 }], [probeRule], {
    upstream: {},
  })
  const probeMsg = probe.issues[0]?.message ?? ''
  check(
    '★ 引擎把 arrayIndex 传给了业务规则（第 0 个 → 0:3）',
    probeMsg.includes('0:3'),
    `探针返回：${probeMsg.slice(0, 80)}`,
  )

  // ⑧ 非数组输出时不该有 arrayIndex（避免误导规则作者）
  const probeObj = validateBusiness({ a: 1 }, [probeRule], { upstream: {} })
  const probeObjMsg = probeObj.issues[0]?.message ?? ''
  check(
    '★ 非数组输出时规则拿不到 arrayIndex（-1:-1）',
    probeObjMsg.includes('-1:-1'),
    `探针返回：${probeObjMsg.slice(0, 80)}`,
  )
}

console.log('')
console.log('══════════════════════════════════════════════════════════════')
console.log(`通过 ${passed} · 失败 ${failed}`)
console.log('══════════════════════════════════════════════════════════════')

if (failed > 0) {
  console.log('')
  console.log('✗ 有缺陷回归了 —— 说明修复被回退或没生效')
  process.exit(1)
}
console.log('✓ 全部通过')
