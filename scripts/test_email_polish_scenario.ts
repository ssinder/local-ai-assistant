/**
 * ★★★★★ 邮件润色场景的行为测试（第三十五轮新增）★★★★★
 *
 * ★★ 重点验两件**这个场景特有**的事：
 *   ① **结构由程序保证** —— 称呼与落款原样保留，不受模型影响
 *   ② **事实不被改动** —— 数字与日期必须原样（业务规则）
 */

import {
  splitEmail,
  reassembleEmail,
} from '../app/scenarios/email-polish/tools/structure.ts'
import {
  renderEmailMarkdown,
} from '../app/scenarios/email-polish/tools/render.ts'
import { loadScenario } from '../app/src/orchestrator/manifest-loader.ts'
import { nodeScenarioSource } from './test_host.ts'
import { resolve } from 'node:path'

const SCENARIOS_ROOT = resolve(import.meta.dirname, '../app/scenarios')

let passed = 0
let failed = 0

function check(name: string, cond: boolean, detail = ''): void {
  if (cond) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.log(`  ✗ ${name}${detail ? `\n      ${detail}` : ''}`)
  }
}

function section(title: string): void {
  console.log(`\n\x1b[1m${title}\x1b[0m`)
}

const EMAIL = `李总：

您好，关于合同的事想跟您确认一下，附件是修改后的版本，主要是第 3 条的付款方式改了，麻烦您这周看一下。

顺颂时祺

张三`

async function main(): Promise<void> {
  // ══════════════════════════════════════════════════════
  // §1 拆结构
  // ══════════════════════════════════════════════════════
  section('§1 拆出结构（称呼/正文/结尾/落款）')

  {
    const r = splitEmail(EMAIL)
    const p = r.parts
    check('★ 称呼被拆出来', p.greeting === '李总：', `实际「${p.greeting}」`)
    check('★ 结尾客套被拆出来', p.closing === '顺颂时祺', `实际「${p.closing}」`)
    check('★ 落款被拆出来', p.signature === '张三', `实际「${p.signature}」`)
    check(
      '★ 正文只剩中间那段',
      p.body.includes('关于合同的事') && !p.body.includes('顺颂时祺') && !p.body.includes('李总'),
      `实际「${p.body.slice(0, 60)}」`,
    )
    check('★ 正文字数单独统计', r.bodyChars > 0 && r.bodyChars < r.totalChars, `${r.bodyChars}/${r.totalChars}`)
  }

  {
    check('空文本不崩', splitEmail('').parts.body === '')
    check(
      '★ 只有一行时不误判',
      splitEmail('就一句话').parts.greeting === '',
    )
    check(
      '★ 英文邮件也能拆（Dear + Regards）',
      splitEmail('Dear Tom:\n\nPlease review the contract.\n\nBest regards\n\nAlice').parts.greeting ===
        'Dear Tom:',
    )
  }

  // ══════════════════════════════════════════════════════
  // §2 装回（★ 结构必须原样）
  // ══════════════════════════════════════════════════════
  section('§2 装回原结构（★ 模型碰不到称呼与落款）')

  {
    const r = splitEmail(EMAIL)
    const polished = '您好，关于合同的事想跟您确认一下。附件是修改后的版本，主要是第 3 条的付款方式做了调整，麻烦您这周看一下，谢谢。'
    const out = reassembleEmail(r.parts, polished)

    check('★ 称呼还在', out.includes('李总：'))
    check('★ 结尾还在', out.includes('顺颂时祺'))
    check('★ 落款还在', out.includes('张三'))
    check('★ 正文换成润色后的', out.includes('做了调整'))
    check('★ 原文正文没残留', !out.includes('付款方式改了'))
    check(
      '★ 顺序正确（称呼 → 正文 → 结尾 → 落款）',
      out.indexOf('李总：') < out.indexOf('做了调整') &&
        out.indexOf('做了调整') < out.indexOf('顺颂时祺') &&
        out.indexOf('顺颂时祺') < out.lastIndexOf('张三'),
      `实际：${out.replace(/\n/g, ' / ')}`,
    )
  }

  {
    // ★★★★ 真机 e2e 抓到的真实问题：模型**自己加了称呼和结尾**
    //   → 程序再装回一遍 → **称呼出现两次**
    //   → 修法：装回前剥掉模型加的结构件。
    const r = splitEmail(EMAIL)
    const echoed = '李总：您好，关于合同的事想跟您确认一下，麻烦您 30 号之前看一下。\n\n顺颂时祺'
    const out = reassembleEmail(r.parts, echoed)
    check(
      '★ 模型加的称呼被剥掉（不重复）',
      (out.match(/李总[:：]/g) ?? []).length === 1,
      `实际出现 ${(out.match(/李总[:：]/g) ?? []).length} 次：${out.replace(/\n/g, ' / ')}`,
    )
    check(
      '★ 模型加的结尾客套被剥掉（不重复）',
      (out.match(/顺颂时祺/g) ?? []).length === 1,
      `实际出现 ${(out.match(/顺颂时祺/g) ?? []).length} 次：${out.replace(/\n/g, ' / ')}`,
    )
    check(
      '★ 剥掉后正文内容还在',
      out.includes('关于合同的事'),
      `实际：${out.replace(/\n/g, ' / ')}`,
    )
  }

  {
    // ★★★★ 真机 e2e 抓到的两种**变形**（模型不是照抄）：
    //   ① 冒号后有空格：「李总： 您好，…」
    //   ② 结尾客套改字：「顺颂时祺」→「顺颂商祺」
    const r = splitEmail(EMAIL)
    const variant = '李总： 您好，关于合同的事想跟您确认一下，麻烦您 30 号之前看一下。\n\n顺颂商祺'
    const out = reassembleEmail(r.parts, variant)
    check(
      '★ 带空格的称呼被剥掉（不重复）',
      (out.match(/李总[:：]/g) ?? []).length === 1,
      `实际出现 ${(out.match(/李总[:：]/g) ?? []).length} 次：${out.replace(/\n/g, ' / ')}`,
    )
    check(
      '★ 改字的结尾客套被剥掉（不重复）',
      (out.match(/顺颂[时商]祺/g) ?? []).length === 1,
      `实际：${out.replace(/\n/g, ' / ')}`,
    )
    check(
      '★ 正文还在',
      out.includes('关于合同的事'),
      `实际：${out.replace(/\n/g, ' / ')}`,
    )
  }

  {
    // ★★★★ 真机 e2e 第三次抓到的形态：模型把**称呼、正文、结尾写在一行**
    //   「李总：您好，…审阅。顺颂时祺」
    //   → 结尾客套在**行尾**（不是独立一行）→ 只处理「整行」抓不到
    //   → 装回后结尾客套**出现两次**。
    const r = splitEmail(EMAIL)
    const oneLine = '李总：您好，关于合同的事想跟您确认一下，麻烦您 30 号之前看一下。顺颂时祺'
    const out = reassembleEmail(r.parts, oneLine)
    check(
      '★ 行尾的结尾客套被剥掉（不重复）',
      (out.match(/顺颂[时商]祺/g) ?? []).length === 1,
      `实际出现 ${(out.match(/顺颂[时商]祺/g) ?? []).length} 次：${out.replace(/\n/g, ' / ')}`,
    )
    check(
      '★ 一行式输出里称呼也没重复',
      (out.match(/李总[:：]/g) ?? []).length === 1,
      `实际出现 ${(out.match(/李总[:：]/g) ?? []).length} 次`,
    )
    check(
      '★ 正文内容还在',
      out.includes('麻烦您 30 号之前看一下'),
      `实际：${out.replace(/\n/g, ' / ')}`,
    )
  }

  {
    // ★★ 关键判决性实验：**模型返回空/乱码时，结构仍在**
    const r = splitEmail(EMAIL)
    const out = reassembleEmail(r.parts, '')
    check(
      '★ 正文为空时称呼与落款仍在（结构不依赖模型）',
      out.includes('李总：') && out.includes('张三'),
      `实际：${out.replace(/\n/g, ' / ')}`,
    )
  }

  // ══════════════════════════════════════════════════════
  // §3 排版
  // ══════════════════════════════════════════════════════
  section('§3 排版')

  {
    const md = renderEmailMarkdown('关于合同', '李总：\n\n正文\n\n张三', ['把「尽快」改成「本周五前」'])
    check('★ 主题显示', md.includes('主题：关于合同'))
    check('★ 邮件正文在', md.includes('李总：') && md.includes('正文'))
    check('★ 改动说明成列表', md.includes('**改了什么**') && md.includes('- 把「尽快」'))
    check(
      '★ 没主题时不含「主题：」',
      !renderEmailMarkdown('', '正文', []).includes('主题：'),
    )
    check(
      '★ 没改动时不留空节',
      !renderEmailMarkdown('x', '正文', []).includes('改了什么'),
    )
  }

  // ══════════════════════════════════════════════════════
  // §4 场景包声明
  // ══════════════════════════════════════════════════════
  section('§4 场景包声明')
  {
    const source = nodeScenarioSource(SCENARIOS_ROOT)
    const loaded = await loadScenario('email-polish', {
      source,
      scenariosRoot: SCENARIOS_ROOT,
    })
    check('场景加载成功', loaded.manifest.id === 'email-polish')
    const inputs = loaded.manifest.inputs ?? []
    check(
      '★ 有文本输入（主题 + 正文）',
      inputs.filter((i) => i.type === 'text').length === 2,
    )
    check(
      '★ ★ 有 dir 输入（纯文本场景的输出位置）',
      inputs.some((i) => i.type === 'dir'),
      `实际：${inputs.map((i) => i.type).join(',')}`,
    )
    check(
      '★ 有业务规则（数字日期不被改）',
      loaded.steps.some(
        (s) => s.type === 'llm' && (s.businessRules?.length ?? 0) > 0,
      ),
    )
    check(
      '★ 规则是 facts_preserved',
      loaded.steps.some((s) =>
        (s.businessRules ?? []).some((r) => r.id === 'facts_preserved'),
      ),
    )
    check(
      '★ 没有 foreach（所以不需要 guard 声明）',
      !loaded.steps.some((s) => s.type === 'foreach'),
    )
    check(
      '★ LLM 步骤上没有 guard（那会是空承诺）',
      !loaded.steps.some(
        (s) => s.type === 'llm' && (s as { guard?: unknown }).guard !== undefined,
      ),
    )
  }

  // ══════════════════════════════════════════════════════
  // §5 判决性实验
  // ══════════════════════════════════════════════════════
  section('§5 判决性实验')
  {
    // ★ 破坏判据：不做拆装（模型直接看到全文）→ 落款可能被删
    const r = splitEmail(EMAIL)
    const modelSawWhole = '您好，关于合同的事想跟您确认一下，麻烦看一下。' // 只润色了正文
    const naive = modelSawWhole
    const proper = reassembleEmail(r.parts, modelSawWhole)
    check(
      '反向验证：拆装让结构**必然保留**（不靠模型听话）',
      !naive.includes('李总：') && proper.includes('李总：') && proper.includes('张三'),
      `朴素：${naive.includes('李总：')}｜拆装后：${proper.includes('李总：')}`,
    )
  }

  {
    // ★ 破坏判据：业务规则不检查数字 → 模型改了日期也发现不了
    const source = nodeScenarioSource(SCENARIOS_ROOT)
    const loaded = await loadScenario('email-polish', {
      source,
      scenariosRoot: SCENARIOS_ROOT,
    })
    const rule = loaded.steps
      .find((s) => s.type === 'llm')
      ?.businessRules?.find((r) => r.id === 'facts_preserved')
    check('规则已加载', !!rule)
    if (rule) {
      const ctx = {
        upstream: {
          split_result: { parts: { body: '麻烦您这周 30 号之前看一下，金额是 1200 元。' } },
        },
      }
      // ★ 数字被改动 → 拦下
      const changed = rule.check(
        { 润色后正文: '麻烦您尽快看一下，金额是 1200 元。' },
        ctx,
      )
      check(
        '★ 数字被改动时拦下（30 号不见了）',
        typeof changed === 'string' && changed.length > 0,
        `实际返回：${String(changed)}`,
      )
      // ★ 数字原样 → 放行
      const same = rule.check(
        { 润色后正文: '麻烦您在 30 号之前看一下，金额是 1200 元。' },
        ctx,
      )
      check('★ 数字原样时放行（防过度拦截）', same === null, `实际返回：${String(same)}`)
    }
  }

  console.log(`\n${'─'.repeat(60)}`)
  console.log(`通过 ${passed} 项，失败 ${failed} 项`)
  console.log('─'.repeat(60))
  if (failed > 0) process.exit(1)
}

main().catch((e) => {
  console.error('测试崩溃：', e)
  process.exit(1)
})
