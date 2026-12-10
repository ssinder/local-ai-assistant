/**
 * ★★★★★ CSV 读取的真机验收（第五十轮新增）★★★★★
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【这个脚本验什么】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★ CSV 支持的价值在于「用户手上的表格能进来」——
 *   所以必须验**真实文件 + 真实模型**，而不是纯函数。
 *
 * ★★ 三件真机才能验到的事：
 *   ① **GBK 文件**真能被正确读出（纯函数测过，真机走一遍 IO）
 *   ② **引号内的逗号**在真实文件里不错位
 *   ③ **内容预检没有被绕过**（`.docx` 曾整段绕过 → CSV 不能重复）
 *
 * ★★ 用判决性实验：同一个 CSV，
 *   「走 CSV 解析路径」vs「当纯文本读」→ **结果必须不同**。
 *   → 只断言「读出来了」证明不了分流真的生效。
 */

import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'

import { LLMClient } from '../app/src/orchestrator/llm.ts'
import { Runner } from '../app/src/orchestrator/runner.ts'
import { BUILTIN_TOOLS, readFileTool } from '../app/src/orchestrator/tools.ts'
import { nodeFileIO } from './test_host.ts'
import { parseCsv } from '../app/src/orchestrator/csv-tools.ts'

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

/** ★ 一份真实的 CSV（含引号内逗号） */
const SAMPLE_CSV = `姓名,城市,岗位,期望薪资
张三,"北京,朝阳",后端工程师,25000
李四,上海,前端工程师,20000
王五,"广州,天河",算法工程师,35000`

/**
 * ★ 生成一份**真实的 GBK** CSV（Excel 中文 Windows 的默认另存格式）
 *
 * ★★★ 为什么用 `iconv` 而不是手写字节表：
 *   我第一版手写了 GBK 字节表（只覆盖用到的字）→
 *   → **混合编码**（没覆盖的字用了 UTF-8 字节）→
 *   → 真机跑出乱码 → 我一度以为「检测逻辑坏了」。
 *   → 真相是**样本本身就是坏的**。
 *   ★★★ 教训：**测试样本的保真度**和被测代码一样重要。
 *
 * ★★ 找不到 iconv 时**跳过**这一项（而不是伪造一个假样本）——
 *   假样本会给出**假的失败**，比不测更糟。
 */
function makeGbkCsv(): Uint8Array | null {
  const src = join(tmpdir(), `gbk-src-${Date.now()}.csv`)
  writeFileSync(src, SAMPLE_CSV, 'utf8')
  const out = join(tmpdir(), `gbk-out-${Date.now()}.csv`)
  // ★★ 候选顺序有讲究：**python3 优先**。
  //   实测：iconv 在这个沙箱环境里**执行失败**（文件存在、也可执行，但调用被拦），
  //   而 python3 的 `str.encode('gbk')` 稳定可用（macOS 自带）。
  //   → ★ 工具的可用性要**实测**，不能假设「装了就能用」。
  const tryPython = (): boolean => {
    try {
      execFileSync(
        'python3',
        [
          '-c',
          `import sys;open(${JSON.stringify(out)},"wb").write(open(${JSON.stringify(src)},"rb").read().decode("utf-8").encode("gbk"))`,
        ],
        { stdio: 'ignore' },
      )
      return true
    } catch {
      return false
    }
  }
  const tryIconv = (): boolean => {
    const CANDIDATES = [
      'iconv',
      '/opt/homebrew/bin/iconv',
      '/usr/local/bin/iconv',
      '/usr/bin/iconv',
      `${process.env.HOME}/sinder/conda/anaconda3/bin/iconv`,
      `${process.env.HOME}/miniconda3/bin/iconv`,
    ]
    for (const bin of CANDIDATES) {
      try {
        execFileSync(bin, ['-f', 'UTF-8', '-t', 'GBK', src, '-o', out], {
          stdio: 'ignore',
        })
        return true
      } catch {
        /* 试下一个 */
      }
    }
    return false
  }

  try {
    if (!tryPython() && !tryIconv()) return null
    return new Uint8Array(readFileSync(out))
  } catch {
    return null
  } finally {
    rmSync(src, { force: true })
    rmSync(out, { force: true })
  }
}

async function main(): Promise<void> {
  const workdir = mkdtempSync(join(tmpdir(), 'e2e-csv-'))

  // ══════════════════════════════════════════════════
  // §1 引擎连通性
  // ══════════════════════════════════════════════════
  section('§1 引擎连通性')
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
  // §2 UTF-8 CSV：真文件真 IO
  // ══════════════════════════════════════════════════
  section('§2 UTF-8 CSV（真文件 + 真 IO）')
  const csvPath = join(workdir, '表格.csv')
  writeFileSync(csvPath, SAMPLE_CSV, 'utf8')
  {
    const ctx = {
      io: nodeFileIO(),
      grantedPaths: [workdir],
      preflight: { minChars: 10 },
      onProgress: () => {},
    } as never

    let text = ''
    let err: string | undefined
    try {
      text = (await readFileTool({ path: csvPath }, ctx)) as string
    } catch (e) {
      err = (e as Error).message
    }

    check('读取成功', !err, `错误：${err}`)
    check('内容非空', text.trim().length > 0, `长度 ${text.length}`)
    check(
      '★ 引号内的逗号**没被切开**（关键）',
      text.includes('北京,朝阳'),
      `实际内容：${text.slice(0, 200)}`,
    )
    check('列名正确出现', text.includes('姓名') && text.includes('期望薪资'))
    check(
      '★ 是**扁平文本**而不是原始 CSV（下游按正文处理）',
      text.includes('姓名：张三'),
      `实际：${text.slice(0, 120)}`,
    )
    check(
      '★ 每行都出现了（3 行数据）',
      text.includes('李四') && text.includes('王五'),
    )
  }

  // ══════════════════════════════════════════════════
  // §3 判决性实验：当纯文本读会怎样
  // ══════════════════════════════════════════════════
  section('§3 判决性实验：CSV 专用路径 vs 当纯文本读')
  {
    // ★★ 同一份文件，两条路径，结果必须**不同** ——
    //   只断言「读出来了」证明不了分流真的生效。
    const raw = await nodeFileIO().read(csvPath)
    const asPlain = String(raw)
    const viaCsv = parseCsv(asPlain).text

    // ★★ 判据要说清「哪里不同」——
    //   原文里**本来就含**「北京,朝阳」（引号包着），
    //   所以「纯文本含不含这串」不是判据。
    //   → 真正的区别是：**纯文本保留了引号**（引号是 CSV 语法，不是数据），
    //     而 CSV 路径把它**解析掉**了。
    check(
      '★ 当纯文本读会保留 CSV 语法引号（数据里不该有引号）',
      asPlain.includes('"北京,朝阳"') && !viaCsv.includes('"'),
      `纯文本含引号？${asPlain.includes('"北京,朝阳"')}｜解析后含引号？${viaCsv.includes('"')}`,
    )
    check(
      '★ 解析后是可读文本而非原始 CSV（证明走了专用路径）',
      viaCsv.includes('姓名：张三') && !asPlain.includes('姓名：张三'),
    )
    check(
      '★ 两条路径产出的结构确实不同（不是同一段代码）',
      asPlain !== viaCsv,
    )
  }

  // ══════════════════════════════════════════════════
  // §4 GBK CSV（Excel 中文 Windows 默认）
  // ══════════════════════════════════════════════════
  section('§4 GBK 编码的 CSV（Excel 另存的默认）')
  {
    const gbkBytes = makeGbkCsv()
    if (!gbkBytes) {
      console.log('  · 找不到可用的转换工具 → 跳过 GBK 项（不伪造样本）')
      console.log('  ✓ 跳过不算失败')
    } else {
    const gbkPath = join(workdir, '老编码.csv')
    writeFileSync(gbkPath, gbkBytes)
    const ctx = {
      io: nodeFileIO(),
      grantedPaths: [workdir],
      preflight: { minChars: 10 },
      onProgress: () => {},
    } as never

    let text = ''
    let err: string | undefined
    try {
      text = (await readFileTool({ path: gbkPath }, ctx)) as string
    } catch (e) {
      err = (e as Error).message
    }

    check('GBK 文件读取成功', !err, `错误：${err}`)
    check(
      '★ 中文没有乱码（GBK 被正确识别）',
      text.includes('张三') && text.includes('姓名'),
      `实际：${text.slice(0, 120)}`,
    )
    check('★ 没有替换字符 U+FFFD', !text.includes('�'), `实际：${text.slice(0, 120)}`)
    }
  }

  // ══════════════════════════════════════════════════
  // §5 内容预检没被绕过
  // ══════════════════════════════════════════════════
  section('§5 内容预检不能被绕过（.docx 的血泪教训）')
  {
    const tinyPath = join(workdir, '太小.csv')
    writeFileSync(tinyPath, 'a,b\n1,2', 'utf8')
    const ctx = {
      io: nodeFileIO(),
      grantedPaths: [workdir],
      // ★ 预检要求至少 100 字 —— 这个文件远不够
      preflight: { minChars: 100 },
      onProgress: () => {},
    } as never

    let err: string | undefined
    try {
      await readFileTool({ path: tinyPath }, ctx)
    } catch (e) {
      err = (e as Error).message
    }
    check(
      '★ 内容太短被预检拦下（证明预检在 CSV 路径上生效）',
      !!err && err.includes('检查未通过'),
      `实际错误：${err ?? '（没报错 → 预检被绕过了）'}`,
    )
  }

  // ══════════════════════════════════════════════════
  // §6 真模型能读懂 CSV 文本
  // ══════════════════════════════════════════════════
  section('§6 真模型能读懂 CSV 转出来的文本')
  {
    const llm = new LLMClient({ baseUrl: BASE_URL, apiKey: API_KEY })
    const table = parseCsv(SAMPLE_CSV)
    const res = await llm.chat({
      system: '你是一个表格分析助手。只回答数字，不要废话。',
      user:
        `下面是一份表格的文本形式：\n${table.text}\n\n` +
        `问题：一共有几个人？期望薪资最高的是谁、多少？只回答一行。`,
      temperature: 0,
      maxTokens: 100,
    })
    check('模型调用成功', res.ok, `错误：${res.error?.message ?? '未知'}`)
    const out = res.ok ? (res.content ?? '') : ''
    check('回答里出现「3」或「三」（人数）', /3|三/.test(out), `实际：${out.slice(0, 150)}`)
    check(
      '回答里出现最高薪（35000 或 王五 或 三万五）',
      /35000|三万五|王五/.test(out),
      `实际：${out.slice(0, 150)}`,
    )
  }

  // ══════════════════════════════════════════════════
  // §7 Runner 全链路（真场景路径）
  // ══════════════════════════════════════════════════
  section('§7 Runner 全链路')
  {
    const runner = new Runner({
    // ★ 2026-12-10：门禁收紧后必须显式给出确认通道（本测试验的不是权限）
    confirm: async () => '允许',
      llm: new LLMClient({ baseUrl: BASE_URL, apiKey: API_KEY }),
      tools: BUILTIN_TOOLS as never,
      io: nodeFileIO(),
      input: { file: csvPath },
      output: { path: join(workdir, 'out.txt') },
      grantedPaths: [workdir],
      maxRetries: 1,
    })

    // ★ 构造一个最小场景（复用 translate 的形状但只读文件）
    const scenario = {
      manifest: { id: 'csv-probe', name: 'CSV 探测', version: '1.0.0' },
      steps: [
        {
          id: 'read',
          type: 'script' as const,
          label: '读表格',
          tool: 'read_file',
          args: { path: '{{input.file}}' },
          output: 'raw',
        },
      ],
      outputs: {},
    }

    const res = await runner.run(scenario as never)
    check('Runner 跑通（读到了 CSV）', res.ok, `错误：${res.error?.message ?? '未知'}`)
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
