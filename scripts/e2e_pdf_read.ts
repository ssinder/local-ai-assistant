/**
 * ★★★★★ PDF 读取的真机验收（第五十轮新增）★★★★★
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【这个脚本验什么】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★ PDF 是本轮**价值最高**的改动（90% 的真实文档是 PDF），
 *   所以必须验**真实文件 + 真实模型**。
 *
 * ★★ 四件真机才能验到的事：
 *   ① **康熙部首**：提取出的中文能识别出关键词
 *      （不修的话「甲方」「第一条」全变形 → 下游预检会误判）
 *   ② **无文本层必须明确拒绝**（不是静默产出空白）
 *   ③ **内容预检没被绕过**（`.docx` 曾整段绕过 → PDF 不能重复）
 *   ④ **真模型能读懂 PDF 转出来的文本**
 *
 * ★★ 判决性实验：同一个 PDF，
 *   「走 PDF 路径」vs「当纯文本读」→ **结果必须不同**。
 */

import { mkdtempSync, writeFileSync, existsSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'

import { LLMClient } from '../app/src/orchestrator/llm.ts'
import { readFileTool } from '../app/src/orchestrator/tools.ts'
import { nodeFileIO } from './test_host.ts'

const PORT = Number(process.env.E2E_PORT ?? 8399)
const BASE_URL = `http://127.0.0.1:${PORT}`
const API_KEY = process.env.E2E_API_KEY ?? 'testkey123'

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

/** ★ 一份真实的中文合同（文本） */
const CONTRACT_TEXT = `合同编号：HT-2026-001

第一条 本协议自双方签字之日起生效。
第二条 付款方式为银行转账，甲方应在收到发票后 30 日内支付。
第三条 乙方不承担任何间接损失。

甲方（盖章）：
乙方（盖章）：
`

/**
 * ★ 生成一份**有文本层**的中文 PDF
 *
 * ★★ 用 macOS 自带的 `cupsfilter`（文本 → PDF）。
 *   → 它生成的是**有文字对象**的 PDF（不是图片）→ 有文本层。
 * ★ 找不到就返回 null（**不伪造样本**）。
 */
function makeTextPdf(text: string): { path: string; cleanup: () => void } | null {
  const dir = mkdtempSync(join(tmpdir(), 'pdf-src-'))
  const src = join(dir, 'contract.txt')
  const out = join(dir, 'contract.pdf')
  writeFileSync(src, text, 'utf8')
  try {
    execFileSync('sh', ['-c', `cupsfilter "${src}" > "${out}"`], { stdio: 'ignore' })
    if (!existsSync(out)) return null
    return { path: out, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
  } catch {
    return null
  }
}

/** ★ 一份**无文本层**的 PDF（Illustrator 导出的矢量图，系统自带） */
const VECTOR_PDF =
  '/System/Library/Assistant/UIPlugins/MailUI.siriUIBundle/Contents/Resources/vip-filled.pdf'

async function main(): Promise<void> {
  const workdir = mkdtempSync(join(tmpdir(), 'e2e-pdf-'))

  section('§0 引擎连通性')
  {
    const res = await fetch(`${BASE_URL}/health`, {
      headers: { Authorization: `Bearer ${API_KEY}` },
    }).catch(() => null)
    check('引擎在跑', !!res && res.ok, '先起 llama-server（要带 --reasoning off）')
    if (!res?.ok) {
      console.log('\n引擎不可用，终止。')
      process.exit(1)
    }
  }

  // ══════════════════════════════════════════════════
  // §1 有文本层的 PDF（真文件真 IO）
  // ══════════════════════════════════════════════════
  section('§1 有文本层的 PDF（真文件 + 真 IO）')
  const made = makeTextPdf(CONTRACT_TEXT)
  if (!made) {
    console.log('  · 找不到 cupsfilter → 跳过（不伪造样本）')
  } else {
    const ctx = {
      io: nodeFileIO(),
      grantedPaths: [workdir, made.path.replace(/\/[^/]+$/, '')],
      preflight: { minChars: 10 },
      onProgress: () => {},
    } as never

    let text = ''
    let err: string | undefined
    try {
      text = (await readFileTool({ path: made.path }, ctx)) as string
    } catch (e) {
      err = (e as Error).message
    }

    check('读取成功', !err, `错误：${err}`)
    check('内容非空', text.trim().length > 0, `长度 ${text.length}`)

    // ★★★ 关键断言：关键词能识别（康熙部首已修复）
    for (const kw of ['第一条', '甲方', '乙方', '付款']) {
      check(
        `★ 关键词「${kw}」能识别`,
        text.includes(kw),
        `实际：${text.slice(0, 200)}`,
      )
    }
    check(
      '★ 没有康熙部首残留',
      ![...text].some((c) => {
        const cp = c.codePointAt(0)!
        return cp >= 0x2f00 && cp <= 0x2fd5
      }),
      `实际：${text.slice(0, 200)}`,
    )
    check(
      '★ 全角标点保留（原文忠实）',
      text.includes('（') || text.includes('）'),
      `实际：${text.slice(0, 200)}`,
    )

    // ══════════════════════════════════════════════════
    // §2 判决性实验：走 PDF 路径 vs 当纯文本读
    // ══════════════════════════════════════════════════
    section('§2 判决性实验：PDF 专用路径 vs 当纯文本读')
    {
      const raw = String(await nodeFileIO().read(made.path))
      check(
        '★ 当纯文本读全是乱码（PDF 是二进制）',
        raw.includes('�') || !raw.includes('第一条'),
        `纯文本前 100 字：${JSON.stringify(raw.slice(0, 100))}`,
      )
      check(
        '★ PDF 路径能读出可读文本',
        text.includes('第一条') && !text.includes('�'),
      )
      check(
        '★ 两条路径结果确实不同（证明分流生效）',
        raw !== text,
      )
    }

    // ══════════════════════════════════════════════════
    // §3 无文本层必须明确拒绝
    // ══════════════════════════════════════════════════
    section('§3 无文本层必须明确拒绝（不能静默产出空白）')
    {
      if (!existsSync(VECTOR_PDF)) {
        console.log('  · 系统里没找到矢量 PDF → 跳过')
      } else {
        const ctx2 = {
          io: nodeFileIO(),
          grantedPaths: [VECTOR_PDF.replace(/\/[^/]+$/, '')],
          preflight: { minChars: 10 },
          onProgress: () => {},
        } as never
        let err2: string | undefined
        try {
          await readFileTool({ path: VECTOR_PDF }, ctx2)
        } catch (e) {
          err2 = (e as Error).message
        }
        check(
          '★ 矢量 PDF 被明确拒绝（不是返回空）',
          !!err2 && (err2.includes('没有可以复制的文字') || err2.includes('扫描件')),
          `实际错误：${err2?.slice(0, 150) ?? '（没报错 → 静默产出了空白！）'}`,
        )
        check(
          '★ 错误文案给了可操作的出路',
          !!err2 && (err2.includes('docx') || err2.includes('txt')),
        )
      }
    }

    // ══════════════════════════════════════════════════
    // §4 内容预检不能被绕过
    // ══════════════════════════════════════════════════
    section('§4 内容预检不能被绕过（.docx 的血泪教训）')
    {
      const ctx3 = {
        io: nodeFileIO(),
        grantedPaths: [made.path.replace(/\/[^/]+$/, '')],
        // ★ 预检要求至少 500 字 —— 这个 PDF 远不够
        preflight: { minChars: 500 },
        onProgress: () => {},
      } as never
      let err3: string | undefined
      try {
        await readFileTool({ path: made.path }, ctx3)
      } catch (e) {
        err3 = (e as Error).message
      }
      check(
        '★ 内容太短被预检拦下（证明预检在 PDF 路径上生效）',
        !!err3 && err3.includes('检查未通过'),
        `实际错误：${err3?.slice(0, 150) ?? '（没报错 → 预检被绕过了）'}`,
      )
    }

    // ══════════════════════════════════════════════════
    // §5 真模型能读懂 PDF 转出来的文本
    // ══════════════════════════════════════════════════
    section('§5 真模型能读懂 PDF 转出来的文本')
    {
      const llm = new LLMClient({ baseUrl: BASE_URL, apiKey: API_KEY })
      const res = await llm.chat({
        system: '你是一个合同审阅助手。只依据给定的原文回答，不要编造。',
        user:
          `以下是一份合同的原文：\n${text}\n\n` +
          `问题：付款方式是什么？付款期限是多久？只回答一行。`,
        temperature: 0,
        maxTokens: 100,
      })
      check('模型调用成功', res.ok, `错误：${res.error?.message ?? '未知'}`)
      const out = res.ok ? (res.content ?? '') : ''
      check(
        '★ 回答里提到「转账」或「银行」（读懂了原文）',
        /转账|银行/.test(out),
        `实际：${out.slice(0, 200)}`,
      )
      check(
        '★ 回答里提到「30」或「三十」（付款期限）',
        /30|三十/.test(out),
        `实际：${out.slice(0, 200)}`,
      )
    }

    made.cleanup()
  }

  console.log(`\n${'─'.repeat(60)}`)
  console.log(`通过 ${passed} 项，失败 ${failed} 项`)
  console.log('─'.repeat(60))
  if (failed > 0) process.exit(1)
}

main().catch((e) => {
  console.error('e2e 崩溃：', e)
  process.exit(1)
})
