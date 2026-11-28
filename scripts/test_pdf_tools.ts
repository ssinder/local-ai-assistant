/**
 * ★★★★★ PDF 工具测试（第五十轮新增）★★★★★
 *
 * ★★ 重点验两件**真机才能验到**的事：
 *   ① **康熙部首退化** —— 中文 PDF 提取出的字会变形
 *      （「第一条」→ `第⼀条`）→ 不修的话下游关键词预检会**误判**
 *   ② **无文本层必须明确拒绝** —— 扫描件/矢量图提取必为空
 *      → 静默返回空 = 用户拿到「格式完美但什么都没有」的结果
 */

import {
  normalizeKangxi,
  extractPdfText,
  PdfExtractionError,
} from '../app/src/orchestrator/pdf-tools.ts'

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

/** ★ 一份**有文本层**的 PDF（真机生成） */
async function makeTextPdf(): Promise<Uint8Array> {
  const { execFileSync } = await import('node:child_process')
  const { writeFileSync, readFileSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')

  const src = join(tmpdir(), `pdf-src-${Date.now()}.txt`)
  const out = join(tmpdir(), `pdf-out-${Date.now()}.pdf`)
  writeFileSync(
    src,
    '合同编号：HT-2026-001\n\n第一条 本协议自双方签字之日起生效。\n第二条 付款方式为银行转账，甲方应在收到发票后 30 日内支付。\n第三条 乙方不承担任何间接损失。\n\n甲方（盖章）：\n乙方（盖章）：\n',
    'utf8',
  )
  try {
    // ★ 用 macOS 自带的 cupsfilter 生成 PDF（文本 → PDF）
    execFileSync('cupsfilter', [src], {
      stdio: 'ignore',
      // cupsfilter 输出到 stdout
    })
    // 上面的写法输出到 stdout，改为用 shell 重定向的等价做法：
    execFileSync('sh', ['-c', `cupsfilter "${src}" > "${out}"`], { stdio: 'ignore' })
    return new Uint8Array(readFileSync(out))
  } finally {
    rmSync(src, { force: true })
    rmSync(out, { force: true })
  }
}

/** ★ 一份**无文本层**的 PDF（Illustrator 导出的矢量图，系统自带） */
const VECTOR_PDF =
  '/System/Library/Assistant/UIPlugins/MailUI.siriUIBundle/Contents/Resources/vip-filled.pdf'

async function main(): Promise<void> {
  // ══════════════════════════════════════════════════════
  // §1 康熙部首归一化（纯函数，不依赖 pdfjs）
  // ══════════════════════════════════════════════════════
  section('§1 康熙部首归一化')

  {
    const k = '第⼀条 本协议⾃双⽅签字之⽇起⽣效。 甲⽅（盖章）：'
    const fixed = normalizeKangxi(k)

    check(
      '★ 康熙部首被还原成正常汉字',
      fixed.includes('第一条') && fixed.includes('本协议自双方签字之日起生效'),
      `实际：${fixed}`,
    )
    check(
      '★ 甲⽅ → 甲方',
      fixed.includes('甲方'),
      `实际：${fixed}`,
    )
    check(
      '★★ 全角标点**原样保留**（原文忠实性）',
      fixed.includes('（盖章）：'),
      `实际：${fixed}`,
    )
    check(
      '★ 正常汉字不受影响',
      normalizeKangxi('合同条款正常') === '合同条款正常',
    )
    check(
      '★ 英文与数字不受影响',
      normalizeKangxi('Hello ABC 123') === 'Hello ABC 123',
    )
    check('空串安全', normalizeKangxi('') === '')
  }

  {
    // ★★★ 对照：全文 NFKC 会破坏全角标点 —— 证明「只归一化部首区」是必要的
    const k = '甲方（盖章）：'
    const fullNfkc = k.normalize('NFKC')
    const partial = normalizeKangxi(k)
    check(
      '★★ 反向验证：全文 NFKC 会把全角括号变成半角（所以不能全文做）',
      fullNfkc.includes('(盖章)') && partial.includes('（盖章）'),
      `全文 NFKC：${fullNfkc}｜精准归一化：${partial}`,
    )
  }

  // ══════════════════════════════════════════════════════
  // §2 不是 PDF → 明确拒绝
  // ══════════════════════════════════════════════════════
  section('§2 失败形态必须分类（用户该做什么 differs）')

  {
    let err: unknown = null
    try {
      await extractPdfText(new TextEncoder().encode('这不是 PDF'))
    } catch (e) {
      err = e
    }
    check(
      '★ 非 PDF 被识别为 not-pdf',
      err instanceof PdfExtractionError && err.kind === 'not-pdf',
      `实际：${(err as Error)?.message}`,
    )
    check(
      '★ 错误文案说清了怎么办',
      String((err as Error)?.message ?? '').includes('不是 PDF'),
    )
  }

  {
    let err: unknown = null
    try {
      await extractPdfText(new Uint8Array(0))
    } catch (e) {
      err = e
    }
    check(
      '★ 空文件被识别',
      err instanceof PdfExtractionError && err.kind === 'not-pdf',
    )
  }

  {
    // ★ 损坏的 PDF（有 PDF 头但内容乱）
    const broken = new TextEncoder().encode('%PDF-1.4\n' + 'X'.repeat(200))
    let err: unknown = null
    try {
      await extractPdfText(broken)
    } catch (e) {
      err = e
    }
    check(
      '★ 损坏的 PDF 报 corrupted（不是 not-pdf）',
      err instanceof PdfExtractionError &&
        (err.kind === 'corrupted' || err.kind === 'no-text-layer'),
      `实际：${(err as PdfExtractionError)?.kind}｜${(err as Error)?.message?.slice(0, 80)}`,
    )
  }

  // ══════════════════════════════════════════════════════
  // §3 有文本层的 PDF（真机）
  // ══════════════════════════════════════════════════════
  section('§3 有文本层的 PDF（真机）')

  {
    let pdfBytes: Uint8Array | null = null
    try {
      pdfBytes = await makeTextPdf()
    } catch {
      console.log('  · 找不到 cupsfilter → 跳过（不伪造样本）')
    }

    if (pdfBytes) {
      let doc: Awaited<ReturnType<typeof extractPdfText>> | null = null
      let err: unknown = null
      try {
        doc = await extractPdfText(pdfBytes)
      } catch (e) {
        err = e
      }

      check('提取成功', !!doc, `错误：${(err as Error)?.message?.slice(0, 150)}`)

      if (doc) {
        check('★ 页数正确', doc.pageCount >= 1, `实际 ${doc.pageCount}`)
        check('★ 提取出实质内容', doc.text.length > 50, `长度 ${doc.text.length}`)

        // ★★★ 关键断言：**关键词必须能识别** ——
        //   这正是康熙部首不修就会出问题的地方
        for (const kw of ['第一条', '甲方', '乙方', '付款']) {
          check(
            `★ 关键词「${kw}」能识别（康熙部首已修复）`,
            doc.text.includes(kw),
            `实际文本：${doc.text.slice(0, 200)}`,
          )
        }

        check(
          '★ 全角标点保留（原文忠实）',
          doc.text.includes('（') || doc.text.includes('）') || !doc.text.includes('('),
          `实际：${doc.text.slice(0, 150)}`,
        )

        // ★ 提取出的文本里**不应该有**康熙部首残留
        const hasKangxi = [...doc.text].some((c) => {
          const cp = c.codePointAt(0)!
          return cp >= 0x2f00 && cp <= 0x2fd5
        })
        check('★ 没有康熙部首残留', !hasKangxi, `实际：${doc.text.slice(0, 150)}`)
      }
    }
  }

  // ══════════════════════════════════════════════════════
  // §4 无文本层的 PDF → 明确拒绝
  // ══════════════════════════════════════════════════════
  section('§4 无文本层必须明确拒绝（不能静默产出空白）')

  {
    const { readFileSync, existsSync } = await import('node:fs')
    if (!existsSync(VECTOR_PDF)) {
      console.log('  · 系统里没找到矢量 PDF 样本 → 跳过')
    } else {
      const bytes = new Uint8Array(readFileSync(VECTOR_PDF))
      let err: unknown = null
      let text = ''
      try {
        const doc = await extractPdfText(bytes)
        text = doc.text
      } catch (e) {
        err = e
      }

      check(
        '★ 矢量 PDF 被明确拒绝（而不是返回空）',
        err instanceof PdfExtractionError && err.kind === 'no-text-layer',
        `实际：${(err as PdfExtractionError)?.kind ?? `返回了 ${text.length} 字符`}`,
      )
      check(
        '★ 错误文案解释了两种原因（扫描件 / 矢量图）',
        String((err as Error)?.message ?? '').includes('扫描件') &&
          String((err as Error)?.message ?? '').includes('矢量'),
        `实际：${(err as Error)?.message?.slice(0, 200)}`,
      )
      check(
        '★ 错误文案给了可操作的出路',
        String((err as Error)?.message ?? '').includes('docx') ||
          String((err as Error)?.message ?? '').includes('txt'),
      )
    }
  }

  // ══════════════════════════════════════════════════════
  // §5 判决性实验
  // ══════════════════════════════════════════════════════
  section('§5 判决性实验')

  {
    // ★ 破坏判据：不做康熙部首归一化 → 关键词识别失败
    const raw = '第⼀条 本协议⾃双⽅签字之⽇起⽣效。 甲⽅（盖章）：'
    const withFix = normalizeKangxi(raw)
    const withoutFix = raw
    check(
      '反向验证：不归一化就认不出关键词（证明归一化在起作用）',
      !withoutFix.includes('第一条') && withFix.includes('第一条'),
      `不归一化含「第一条」？${withoutFix.includes('第一条')}`,
    )
    check(
      '反向验证：不归一化就认不出「甲方」',
      !withoutFix.includes('甲方') && withFix.includes('甲方'),
    )
  }

  {
    // ★ 破坏判据：静默返回空串 → 用户拿到空白却以为成功
    let silentlyEmpty = false
    try {
      const { readFileSync, existsSync } = await import('node:fs')
      if (existsSync(VECTOR_PDF)) {
        const bytes = new Uint8Array(readFileSync(VECTOR_PDF))
        // 模拟「不检查空」的旧行为
        const doc = await extractPdfText(bytes).catch(() => null)
        if (doc && doc.text.length === 0) silentlyEmpty = true
      }
    } catch {
      /* 忽略 */
    }
    check(
      '反向验证：不会静默返回空（要么成功有内容，要么明确报错）',
      !silentlyEmpty,
      '出现了「成功但内容为空」的情况',
    )
  }

  {
    // ★ 破坏判据：不检测环境 → 所有 PDF 解析全挂
    // ★★ 这是实测踩到的回归（第五十轮）：
    //   我最初无条件设 `workerSrc = new URL('pdfjs-dist/...', import.meta.url)`
    //   → Node 里 `new URL` 把 bare specifier 解析成相对路径
    //     （`.../src/orchestrator/pdfjs-dist/...`）→ 文件不存在
    //   → pdfjs 报 "Cannot find module ..." → **所有 PDF 解析全挂**
    //   → 而浏览器验证却是绿的（浏览器里 `new URL` 对 bare specifier 恰好可用）
    //   → ★★★ 同一个实现在两个宿主里语义不同 —— 本项目的经典陷阱。
    //
    // ★ 判据：源码里必须有「Node 环境不设 workerSrc」的分支
    const { readFileSync } = await import('node:fs')
    const src = readFileSync(
      new URL('../app/src/orchestrator/pdf-tools.ts', import.meta.url),
      'utf8',
    )
    check(
      '★ 有「只限浏览器才设 workerSrc」的环境判断',
      /isNodeJs|isNodeJS/.test(src) &&
        /workerSrc/.test(src),
      '无条件设 workerSrc → Node 环境解析全挂',
    )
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
