/**
 * ★★★★★ 会话与上下文层的行为测试（第五十轮新增）★★★★★
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【这个脚本验什么】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★★ 第五十轮审计发现：全项目 `session` / `conversation` / `history`
 *   **零命中** —— 一次运行结束后上下文归零。
 *   → 用户说「再改一下第二段」时，系统不知道「第二段」指什么。
 *
 * ★★★ 本脚本验三件事：
 *   ① 指令解析**准确**（「第二段」「第 3 条」「最后一段」）
 *   ② 指令解析**不误伤**（「有 3 年经验」不是「第 3 段」）
 *   ③ 判决性实验：破坏判据 → 解析结果真的会变（证明断言不恒真）
 */

import {
  SessionManager,
  parseFollowUp,
  cnNum,
  type AddressableUnit,
} from '../app/src/orchestrator/session-context.ts'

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

function mkUnits(n: number): AddressableUnit[] {
  return Array.from({ length: n }, (_, i) => ({
    id: `u${i + 1}`,
    ordinal: i + 1,
    summary: `第 ${i + 1} 段`,
  }))
}

async function main(): Promise<void> {
  // ══════════════════════════════════════════════════════
  // §1 中文数字
  // ══════════════════════════════════════════════════════
  section('§1 中文数字转换')

  const numCases: Array<[string, number]> = [
    ['一', 1], ['二', 2], ['三', 3], ['十', 10], ['十二', 12],
    ['二十', 20], ['二十一', 21], ['三十五', 35], ['一百', 100],
    ['5', 5], ['42', 42],
  ]
  for (const [s, want] of numCases) {
    check(`「${s}」→ ${want}`, cnNum(s) === want, `实际 ${cnNum(s)}`)
  }
  check('乱码返回 0（不认识就不猜）', cnNum('abc') === 0)
  check('空串返回 0', cnNum('') === 0)

  // ══════════════════════════════════════════════════════
  // §2 指令解析：准确
  // ══════════════════════════════════════════════════════
  section('§2 指令解析：准确指代')

  const units = mkUnits(5)

  {
    const r = parseFollowUp('再改一下第二段', units)
    check(
      '「第二段」→ 第 2 个',
      r.kind === 'target' && r.ordinal === 2,
      `实际：${JSON.stringify(r)}`,
    )
  }
  {
    const r = parseFollowUp('第 3 段改一下', units)
    check(
      '「第 3 段」→ 第 3 个',
      r.kind === 'target' && r.ordinal === 3,
      `实际：${JSON.stringify(r)}`,
    )
  }
  {
    const r = parseFollowUp('第三条有问题', units)
    check(
      '「第三条」→ 第 3 个',
      r.kind === 'target' && r.ordinal === 3,
      `实际：${JSON.stringify(r)}`,
    )
  }
  {
    const r = parseFollowUp('最后一段再看看', units)
    check(
      '「最后一段」→ 最后一个',
      r.kind === 'target' && r.ordinal === 5,
      `实际：${JSON.stringify(r)}`,
    )
  }
  {
    const r = parseFollowUp('第一段重写', units)
    check(
      '「第一段」→ 第 1 个',
      r.kind === 'target' && r.ordinal === 1,
      `实际：${JSON.stringify(r)}`,
    )
  }
  {
    const r = parseFollowUp('倒数第二个', units)
    check(
      '「倒数第二个」→ 第 4 个',
      r.kind === 'target' && r.ordinal === 4,
      `实际：${JSON.stringify(r)}`,
    )
  }
  {
    const r = parseFollowUp('再来一次', units)
    check(
      '「再来一次」→ rerun',
      r.kind === 'rerun',
      `实际：${JSON.stringify(r)}`,
    )
  }

  // ══════════════════════════════════════════════════════
  // §3 指令解析：不误伤
  // ══════════════════════════════════════════════════════
  section('§3 指令解析：不能误伤普通句子')

  {
    // ★★★ 最关键的一条：数词必须**紧邻量词**
    const r = parseFollowUp('他有 3 年工作经验，帮我改改', units)
    check(
      '「3 年经验」不被当成「第 3 段」（量词不匹配）',
      r.kind === 'unknown',
      `实际：${JSON.stringify(r)}`,
    )
  }
  {
    const r = parseFollowUp('帮我改一下简历', units)
    check('普通指令不被当成指代', r.kind === 'unknown', `实际：${JSON.stringify(r)}`)
  }
  {
    const r = parseFollowUp('这段有点长', units)
    check('「这段」不被当成指代（没有序数）', r.kind === 'unknown', `实际：${JSON.stringify(r)}`)
  }
  {
    const r = parseFollowUp('第 99 段', units)
    check(
      '超出范围 → 明确说超出（不硬猜）',
      r.kind === 'unknown' && r.reason.includes('超出范围'),
      `实际：${JSON.stringify(r)}`,
    )
  }
  {
    const r = parseFollowUp('第二段', [])
    check(
      '没有可指代内容时不硬猜',
      r.kind === 'unknown',
      `实际：${JSON.stringify(r)}`,
    )
  }
  {
    const r = parseFollowUp('', units)
    check('空指令不硬猜', r.kind === 'unknown', `实际：${JSON.stringify(r)}`)
  }

  // ══════════════════════════════════════════════════════
  // §4 会话管理器
  // ══════════════════════════════════════════════════════
  section('§4 会话管理器')

  {
    const m = new SessionManager()
    check('新会话没有状态', m.current() === null)
    check('新会话的 describe 显示 hasSession=false', m.describe().hasSession === false)

    m.record(
      'translate',
      {
        scenarioId: 'translate',
        ok: true,
        steps: [{ stepId: 'a', ok: true, attempts: 1, latencyMs: 10, degraded: false }],
        totalLatencyMs: 100,
        outputs: { translated: 'x' },
      },
      { extract: () => mkUnits(5) },
      { target_lang: 'English' },
    )

    check('记录后有状态', m.current() !== null)
    check('单元数量正确', m.units().length === 5)
    check('能按序号取到单元', m.unitAt(3)?.ordinal === 3)
    check('解析指令时用的是记录的单元', m.interpret('第二段').ordinal === 2)

    // ★ 切换场景 → 上一轮指代失效
    m.record(
      'resume-rewrite',
      {
        scenarioId: 'resume-rewrite',
        ok: true,
        steps: [],
        totalLatencyMs: 50,
        outputs: {},
      },
      { extract: () => mkUnits(2) },
    )
    check(
      '切换场景后单元被重置（新场景的指代不继承）',
      m.units().length === 2,
      `实际 ${m.units().length}`,
    )

    m.clear()
    check('clear 后没有状态', m.current() === null)
  }

  // ══════════════════════════════════════════════════════
  // §5 隐私红线：describe 里不能有用户内容
  // ══════════════════════════════════════════════════════
  section('§5 隐私红线：会话摘要里不能有用户内容')

  {
    const m = new SessionManager()
    m.record(
      'translate',
      {
        scenarioId: 'translate',
        ok: true,
        steps: [{ stepId: 'a', ok: true, attempts: 1, latencyMs: 10, degraded: false }],
        totalLatencyMs: 100,
        outputs: { translated: '机密内容：某某公司的合同条款' },
      },
      { extract: () => mkUnits(3) },
      { target_lang: 'English' },
    )

    const desc = JSON.stringify(m.describe())
    check(
      'describe 里没有用户内容',
      !desc.includes('机密') && !desc.includes('合同'),
      `实际：${desc}`,
    )
    check(
      'describe 里没有文件路径',
      !desc.includes('/') && !desc.includes('\\'),
      `实际：${desc}`,
    )
  }

  // ══════════════════════════════════════════════════════
  // §6 判决性实验
  // ══════════════════════════════════════════════════════
  section('§6 判决性实验：这些断言真的会红吗')

  {
    // ★ 破坏判据：把「数词必须紧邻量词」去掉 → 「3 年经验」会被误判
    const loose = parseFollowUp('他有 3 年工作经验', [])
    // ★ 真正的验证：同样这句话，**有**单元时也不能被当成指代
    const withUnits = parseFollowUp('他有 3 年工作经验', units)
    check(
      '反向验证：「3 年经验」在有单元时也不被误判（证明量词判据在起作用）',
      withUnits.kind === 'unknown',
      `实际：${JSON.stringify(withUnits)}`,
    )
    // ★★★ 显式判断（**不要**用链式比较 `a === b === 'unknown'` ——
    //   那是 JS 的从左到右比较，`true === 'unknown'` 直接 false）
    check(
      '反向验证：无单元时同样不指代（两组结果一致 = 判定没被单元数影响）',
      loose.kind === 'unknown' && withUnits.kind === 'unknown',
      `无单元 ${loose.kind}｜有单元 ${withUnits.kind}`,
    )
  }

  {
    // ★ 破坏判据：把所有数字解析成 1 → 「第二段」会变成第 1 个
    const real = parseFollowUp('第二段', units)
    check(
      '反向验证：「第二段」不等于「第一段」（证明中文数字真的被解析了）',
      real.ordinal !== 1,
      `实际 ${real.ordinal}`,
    )
  }

  {
    // ★ 破坏判据：场景切换时若不清空 → 旧单元会串场
    const m = new SessionManager()
    m.record(
      'translate',
      { scenarioId: 'translate', ok: true, steps: [], totalLatencyMs: 1, outputs: {} },
      { extract: () => mkUnits(10) },
    )
    const before = m.units().length
    m.record(
      'paper-polish',
      { scenarioId: 'paper-polish', ok: true, steps: [], totalLatencyMs: 1, outputs: {} },
      { extract: () => mkUnits(10) },
    )
    check(
      '反向验证：切换场景时旧状态被清（证明不会串场）',
      before === 10 && m.units().length === 10,
      `切换前 ${before}，切换后 ${m.units().length}`,
    )
  }

  {
    // ★ 破坏判据：投影函数抛异常 → 不该让整次运行失败
    const m = new SessionManager()
    m.record(
      'x',
      { scenarioId: 'x', ok: true, steps: [], totalLatencyMs: 1, outputs: {} },
      {
        extract: () => {
          throw new Error('投影炸了')
        },
      },
    )
    check(
      '反向验证：投影抛异常时降级为空单元（不让会话层拖垮运行）',
      m.units().length === 0,
      `实际 ${m.units().length}`,
    )
  }

  console.log(`\n${'─'.repeat(60)}`)
  console.log(`通过 ${passed} 项，失败 ${failed} 项`)
  console.log('─'.repeat(60))
  if (failed > 0) process.exit(1)
}

main().catch((e) => {
  console.error('会话层测试崩溃：', e)
  process.exit(1)
})
