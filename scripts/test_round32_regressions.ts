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
import { compileRule } from '../app/src/orchestrator/manifest-loader.ts'
import { CONTRACT_RULES } from '../app/src/orchestrator/contract-tools.ts'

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
  const rule = compileRule('advice_matches_risk_count', src)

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

  const scenarioIds = ['resume-rewrite', 'paper-polish', 'contract-review']
  for (const id of scenarioIds) {
    check(
      `★ 场景「${id}」在前端场景表里`,
      mainSrc.includes(`id: '${id}'`),
      `main.ts 里找不到 id: '${id}'`,
    )
    check(
      `★ 场景「${id}」在界面里有标签与面板`,
      htmlSrc.includes(`data-scenario="${id}"`) && htmlSrc.includes(`id="panel-${id}"`),
      `index.html 里找不到 ${id} 的标签或面板`,
    )
  }

  check(
    '★ 合同审查的必填项判断已接入',
    mainSrc.includes('contractPath'),
    "main.ts 里找不到 contractPath",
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
