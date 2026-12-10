/**
 * ★★★★★ 第四十六轮：声明与实现的「三方契约」测试 ★★★★★
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【这个文件验什么】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★ 第四十五轮审计发现了 5 个高严重度问题，其中一个是**致命**的：
 *
 *   `paper-polish` 的 `outputs[]` 缺 `kind: docx` 声明 →
 *   `main.ts` 用 `outputs[].kind === 'docx'` **反推**要写的 Word 文件名 →
 *   派生出空串 → `{{output.docxPath}}` 渲染成空串 →
 *   而模板把**空串**当成「成功解析」（`missing = []`，不报错）→
 *   `export_docx` 拿到空路径 → 报「路径必须是绝对路径: 」
 *   → **Word 回写这条链路 100% 不可达**。
 *
 * ★★ 而 `e2e_docx.ts` 一直是**绿的** ——
 *   因为它**手动传了** `docxPath`，没有走产品那条「从 manifest 派生」的路径。
 *   → 这是「测试与产品必须用**同一个实现**算同一个量」的经典反例。
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【本文件的命题】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★ **路径必须从 manifest 派生，而不是测试手动传** ——
 *   否则测试验证的是「工具能用」，而产品验证的是「manifest 声明对不对」，
 *   **两者可以一个绿一个崩**。
 */

import { mkdirSync, writeFileSync, existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { loadScenario } from '../app/src/orchestrator/manifest-loader.ts'
import { nodeScenarioSource, nodeFileIO } from './test_host.ts'
import { mergeTools } from '../app/src/orchestrator/tool-registry.ts'
import { BUILTIN_TOOLS } from '../app/src/orchestrator/tools.ts'
import { Runner } from '../app/src/orchestrator/runner.ts'
import { makeDocx, initFflate } from './docx-fixture.ts'
import { renderTranslatePreview } from '../app/src/orchestrator/translate-preview.ts'

const ROOT = resolve(import.meta.dirname, '..')
const SCENARIOS_ROOT = resolve(ROOT, 'app/scenarios')

let pass = 0
let fail = 0

function check(name: string, cond: boolean, detail = ''): void {
  if (cond) {
    pass++
    console.log(`  ✓ ${name}`)
  } else {
    fail++
    console.log(`  ✗ ${name}${detail ? `\n      ${detail}` : ''}`)
  }
}

function section(title: string): void {
  console.log(`\n=== ${title} ===`)
}

await initFflate()
const source = nodeScenarioSource(SCENARIOS_ROOT)

// ══════════════════════════════════════════════════════════════
// 1. ★★★ 产品路径的路径派生（复刻 main.ts 的逻辑）
// ══════════════════════════════════════════════════════════════

section('1. ★★★ 产品路径的路径派生')

{
  const loaded = await loadScenario('paper-polish', { source, scenariosRoot: SCENARIOS_ROOT })
  const outputs = loaded.manifest.outputs ?? []

  // ★★★ 复刻 main.ts:427-452 的派生逻辑 ——
  //   关键：这里**必须**从 manifest 派生，不能手动传路径。
  const outputFile = outputs.find((o) => o.name === 'polished_paper')?.file ?? ''
  const extraOutputFile = outputs[1]?.file ?? ''
  const docxOutputFile = outputs.find((o) => o.kind === 'docx')?.file ?? ''

  check('★★★ 主产出文件名能派生出', outputFile.length > 0, outputFile)
  check('★★★ 附加产出文件名能派生出', extraOutputFile.length > 0, extraOutputFile)
  check('★★★ Word 回写文件名能派生出（第四十五轮修复）',
    docxOutputFile.length > 0 && docxOutputFile.endsWith('.docx'),
    docxOutputFile)

  // ★★★ 派生出空串是最危险的形态 ——
  //   因为模板把空串当成「成功解析」（missing = []）→ 不报错 → 工具拿到空路径。
  const { renderTemplate } = await import('../app/src/orchestrator/manifest-loader.ts')
  const rendered = renderTemplate('{{output.docxPath}}', {
    input: {},
    output: { docxPath: docxOutputFile ? `/out/${docxOutputFile}` : '' },
    stepValues: {},
    stepOutputs: {},
  } as never)
  check('★★★ 模板渲染出非空路径', rendered.text.length > 0, rendered.text)
  check('★★★ 模板没有「缺失变量」', rendered.missing.length === 0, rendered.missing.join(','))
}

// ══════════════════════════════════════════════════════════════
// 2. ★★★ 端到端：产品路径真的能生成 Word 回写稿
// ══════════════════════════════════════════════════════════════

section('2. ★★★ 端到端：产品路径生成 Word 回写稿')

{
  const loaded = await loadScenario('paper-polish', { source, scenariosRoot: SCENARIOS_ROOT })
  const outputs = loaded.manifest.outputs ?? []
  const outputFile = outputs.find((o) => o.name === 'polished_paper')?.file ?? ''
  const extraOutputFile = outputs[1]?.file ?? ''
  const docxOutputFile = outputs.find((o) => o.kind === 'docx')?.file ?? ''

  const workdir = join(tmpdir(), 'r46-docx-')
  mkdirSync(workdir, { recursive: true })
  const inputPath = join(workdir, '论文.docx')
  writeFileSync(
    inputPath,
    makeDocx([
      {
        text: '第一段正文内容，用来测试文档回写链路是否正常工作。这段文字需要足够长，超过论文场景的产出验收下限要求，否则产出物验收会不通过，验证就跑不到最后一步。',
      },
      {
        text: '第二段正文内容，同样是为了验证整个流程能跑通。Word 回写这条链路此前一直是不通的，本轮修复之后应该能生成回写稿文件。',
      },
    ]),
  )
  const outDir = join(workdir, '输出')
  mkdirSync(outDir, { recursive: true })

  const outPath = join(outDir, outputFile)
  const extraPath = join(outDir, extraOutputFile)
  const docxPath = join(outDir, docxOutputFile)

  // ★ 假 LLM：产出**等长但有变化**的文本
  //   - 等长 → 长度守恒护栏能过
  //   - 有变化 → `export_docx` 才肯回写（它只回写「确实有变化」的段落）
  const fakeLLM = {
    async chat(req: { user?: string }) {
      const src = String(req?.user ?? '')
      const m = src.match(/【待润色的段落】\s*([\s\S]*?)\s*【你的任务/)
      const original = (m?.[1] ?? src).trim()
      const body = original.replace(/内容/g, '文稿').replace(/测试/g, '检验') || original
      return {
        ok: true,
        content: JSON.stringify({
          润色后正文: body,
          改动类型: '语言润色',
          是否涉及数据或引文: '否',
        }),
        reasoningLength: 0,
        latencyMs: 1,
      }
    },
  }

  const runner = new Runner({
    // ★ 2026-12-10：门禁收紧后必须显式给出确认通道（本测试验的不是权限）
    confirm: async () => '允许',
    llm: fakeLLM as never,
    tools: mergeTools(
      BUILTIN_TOOLS,
      loaded.tools ?? {},
      (n) => loaded.toolScopes?.[n] ?? 'network',
    ) as never,
    io: nodeFileIO(),
    input: { file: inputPath },
    output: { path: outPath, reportPath: extraPath, docxPath },
    grantedPaths: [workdir],
  })
  const res = await runner.run(loaded)

  check('★★★ 执行成功', res.ok === true,
    res.error?.message?.split('\n')[0] ?? '')
  check('★★★ 润色稿 .txt 已生成', existsSync(outPath))
  check('★★★ 改动报告已生成', existsSync(extraPath))
  check('★★★ ★ Word 回写稿 .docx 已生成（第四十五轮修复）',
    existsSync(docxPath),
    `docxPath=${docxPath}`)
  if (existsSync(docxPath)) {
    check('★★★ Word 文件不是空的', readFileSync(docxPath).length > 100)
  }
}

// ══════════════════════════════════════════════════════════════
// 3. ★★★ 嵌套字段的取值白名单（加载期暴露「拼错即静默失效」）
// ══════════════════════════════════════════════════════════════

section('3. ★★★ 嵌套字段取值白名单')

{
  const { readFileSync, writeFileSync: ws } = await import('node:fs')
  const manifestPath = join(SCENARIOS_ROOT, 'translate', 'manifest.yaml')
  const original = readFileSync(manifestPath, 'utf8')

  // ★★ 四元组：标签 / 要替换的原文 / 替换成什么 / 断言用的正则
  //   （之前写成三元组，把「断言正则」当成了「替换文本」→
  //     replace() 把正则对象塞进了 manifest → 替换根本没发生 → 测试永远绿）
  const cases: Array<[string, string, string, RegExp]> = [
    ['preview 取值拼错', '    preview: translate', '    preview: translat', /preview:\s*translat\b/],
    ['capabilities kind 拼错', '  - kind: does', '  - kind: dows', /kind:\s*dows\b/],
    ['inputs type 拼错', '    type: file', '    type: flie', /type:\s*flie\b/],
  ]

  for (const [label, find, replacement, assertRe] of cases) {
    let threw = ''
    try {
      const patched = original.replace(find, replacement)
      // ★ 断言「替换真的发生了」—— 否则测试可能在测一个没被改动的文件
      if (!assertRe.test(patched)) {
        check(`★★★ ${label} → 替换生效`, false, '替换串没匹配上 manifest')
        continue
      }
      // 写到临时目录，用临时 manifest 加载
      const tmpDir = join(tmpdir(), `r46-${Date.now()}-${Math.random().toString(36).slice(2)}`)
      mkdirSync(tmpDir, { recursive: true })
      // 复制整个 translate 场景包
      const { cpSync } = await import('node:fs')
      cpSync(join(SCENARIOS_ROOT, 'translate'), join(tmpDir, 'translate'), { recursive: true })
      ws(join(tmpDir, 'translate', 'manifest.yaml'), patched, 'utf8')
      const tmpSource = nodeScenarioSource(tmpDir)
      await loadScenario('translate', { source: tmpSource, scenariosRoot: tmpDir })
    } catch (e) {
      threw = (e as Error).message
    }
    check(`★★★ ${label} → 加载期报错`, threw.includes('无法识别的取值'),
      threw.split('\n')[0] ?? '(没报错)')
  }
}

// ══════════════════════════════════════════════════════════════
// 4. ★★★ translate 预览渲染器
// ══════════════════════════════════════════════════════════════

section('4. ★★★ translate 预览渲染器')

{
  const html = renderTranslatePreview({
    segments: [
      { 序号: 1, 原文: '本季度营收增长了 25.4%。', 译文: 'Revenue grew 25.4% this quarter.', 字符数: 14 },
      { 序号: 2, 原文: '第二段原文。', 译文: 'Second paragraph.', 字符数: 6 },
    ],
    总段数: 2,
  })

  check('★★★ 渲染出预览容器', html.includes('class="preview"'))
  check('★★★ 逐段显示原文', html.includes('本季度营收增长了'))
  check('★★★ 逐段显示译文', html.includes('Revenue grew'))
  check('★★★ 显示总段数', html.includes('共 2 段'))
  check('★★★ 原文译文都有标签', html.includes('原文') && html.includes('译文'))

  // ★ 形状不对 → 空串（不渲染）
  check('★★★ null → 空串', renderTranslatePreview(null) === '')
  check('★★★ 数组 → 空串', renderTranslatePreview([]) === '')
  check('★★★ 字符串 → 空串', renderTranslatePreview('x') === '')

  // ★ 空对照表 ≠ 形状不对 → 给一句说明
  const emptyHtml = renderTranslatePreview({ segments: [], 总段数: 0 })
  check('★★★ 空对照表给一句说明（而不是空白）',
    emptyHtml.length > 0 && emptyHtml.includes('没有'), emptyHtml.slice(0, 60))

  // ★ 缺译文要标出来
  const partial = renderTranslatePreview({
    segments: [{ 序号: 1, 原文: '原文', 译文: '', 字符数: 2 }],
    总段数: 1,
  })
  check('★★★ 缺译出的段落被标出来', partial.includes('没有译出来'), partial.slice(0, 120))
}

// ══════════════════════════════════════════════════════════════
// 5. ★★★ system 提示词支持模板渲染
// ══════════════════════════════════════════════════════════════

section('5. ★★★ system 提示词支持模板渲染')

{
  const loaded = await loadScenario('translate', { source, scenariosRoot: SCENARIOS_ROOT })
  // ★ `translate_one` 在 foreach 的 **body** 里（不是顶层步骤）
  const fe = loaded.steps.find((s) => s.id === 'translate_segments') as
    | { body?: Array<{ id: string; system?: string }> }
    | undefined
  const step = fe?.body?.find((b) => b.id === 'translate_one')
  check('★★★ translate 的 system 里引用了 target_lang',
    (step?.system ?? '').includes('{{input.target_lang}}'),
    step?.system)
  check('★★★ system 里不再写死「英文」',
    !(step?.system ?? '').includes('翻译成英文'),
    step?.system)

  // ★ 用真实的模型请求路径验证渲染（假 LLM 收到的是渲染后的 system）
  const workdir = join(tmpdir(), 'r46-sys-')
  mkdirSync(workdir, { recursive: true })
  const inputPath = join(workdir, '原文.txt')
  writeFileSync(inputPath, '这是一段需要翻译的中文内容，用来验证 system 提示词真的被渲染成了用户选择的语言。')

  let seenSystem = ''
  const fakeLLM = {
    async chat(req: { system?: string }) {
      seenSystem = String(req?.system ?? '')
      return {
        ok: true,
        content: JSON.stringify({ 译文: 'Translated text.' }),
        reasoningLength: 0,
        latencyMs: 1,
      }
    },
  }

  const runner = new Runner({
    // ★ 2026-12-10：门禁收紧后必须显式给出确认通道（本测试验的不是权限）
    confirm: async () => '允许',
    llm: fakeLLM as never,
    tools: mergeTools(BUILTIN_TOOLS, loaded.tools ?? {}, (n) => loaded.toolScopes?.[n] ?? 'network') as never,
    io: nodeFileIO(),
    input: { file: inputPath, target_lang: 'Japanese' },
    output: { path: join(workdir, '译文.txt') },
    grantedPaths: [workdir],
  })
  await runner.run(loaded)

  check('★★★ 模型收到的 system 里是用户选的语种',
    seenSystem.includes('Japanese'), seenSystem)
  check('★★★ system 里没有残留模板占位符',
    !seenSystem.includes('{{'), seenSystem)
}

// ══════════════════════════════════════════════════════════════
// 6. ★ 反向断言：几个「曾经静默失效」的点必须守住
// ══════════════════════════════════════════════════════════════

section('6. ★ 反向断言')

{
  const { readFileSync } = await import('node:fs')

  // ① accept 与 expectExtensions 必须一致
  for (const id of ['resume-rewrite', 'paper-polish', 'contract-review', 'translate']) {
    const m = readFileSync(join(SCENARIOS_ROOT, id, 'manifest.yaml'), 'utf8')
    const acceptMatch = m.match(/accept:\s*\[([^\]]*)\]/)
    const expectMatch = m.match(/expectExtensions:\s*\[([^\]]*)\]/)
    if (!acceptMatch || !expectMatch) continue
    const accept = acceptMatch[1]!.split(',').map((x) => x.trim().replace(/^["']|["']$/g, '')).filter(Boolean)
    const expect = expectMatch[1]!.split(',').map((x) => x.trim().replace(/^["']|["']$/g, '')).filter(Boolean)
    // ★ 界面的 accept 必须是引擎 expectExtensions 的**子集**
    //   （引擎能支持的更多，但界面不该声称支持引擎不支持的）
    const notInEngine = accept.filter((a) => !expect.includes(a))
    check(`★★★ 「${id}」的 accept 不超出 expectExtensions`,
      notInEngine.length === 0,
      `accept 里有但引擎不认：${notInEngine.join(', ')}`)
  }

  // ② outputs[].file 声明了就必须真的有步骤写它
  const translateManifest = readFileSync(join(SCENARIOS_ROOT, 'translate', 'manifest.yaml'), 'utf8')
  const declaredFiles = [...translateManifest.matchAll(/file:\s*(\S+)/g)].map((m) => m[1]!)
  check('★★★ translate 的对照表文件名有对应的 write_file 步骤',
    translateManifest.includes('{{output.reportPath}}'),
    'outputs[1].file 声明了文件，但没有步骤写它')

  // ③ 附加产出的文案必须来自声明（不是硬编码）
  const mainSrc = readFileSync(resolve(ROOT, 'app/src/main.ts'), 'utf8')
  check('★★★ 附加产出文案来自场景声明',
    mainSrc.includes('extraOutputLabel') && !mainSrc.includes('改动报告：${esc(extraPath)}'),
    'main.ts 还硬编码着「改动报告：」')

  // ④ 翻译场景的附加产出文案不能是「改动报告」
  const trOutputs = readFileSync(join(SCENARIOS_ROOT, 'translate', 'manifest.yaml'), 'utf8')
  check('★★★ 翻译场景声明了自己的附加产出文案',
    /逐段对照/.test(trOutputs), '翻译场景的 outputs[1].label 不是「逐段对照」')
}

// ══════════════════════════════════════════════════════════════
// 汇总
// ══════════════════════════════════════════════════════════════

console.log(`\n${'─'.repeat(60)}`)
console.log(`通过 ${pass} 项，失败 ${fail} 项`)
if (fail > 0) {
  console.log('\n✗ 有断言未通过')
  process.exit(1)
}
console.log('✓ 全部通过')
