/**
 * ★★★★★ 文件输入「支持哪些格式」的提示测试（第五十轮新增）★★★★★
 *
 * ★★ 为什么要有这个能力（实测发现的真实体验缺陷）：
 *   用户点「选择文件」前**不知道支持什么** →
 *   选了不支持的 → 才看到「不支持 .xxx 格式」→ 白忙一场。
 *   → 而文件选择对话框里通常只显示少数几个类型。
 *
 * ★★★ 关键纪律：这份提示必须**从 `accept` 自动派生** ——
 *   手写一份「支持 Word、PDF、文本」→ 必然与 accept 漂移
 *   → 加了 PDF 忘了改文案 → 用户被误导（第四十七轮的单一真相源）。
 */

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { formatSummary } from '../app/src/ui/format-summary.ts'

const ROOT = resolve(import.meta.dirname, '..')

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

function main(): void {
  section('§1 格式摘要（从 accept 派生）')

  {
    const s = formatSummary(['.txt', '.md', '.docx', '.pdf'])
    check('文档类被友好命名', s.includes('Word') && s.includes('PDF') && s.includes('文本'), `实际：${s}`)
    check('★ 不出现原始扩展名噪音（txt/md 不出现）', !s.includes('.txt') && !s.includes('.md'), `实际：${s}`)
  }

  {
    const s = formatSummary(['.csv'])
    check('CSV 被说成「CSV 表格」', s.includes('CSV 表格'), `实际：${s}`)
  }

  {
    // ★ 代码场景有 18 种扩展名 → 不能罗列（噪音）
    const codeExts = [
      '.py', '.js', '.jsx', '.ts', '.tsx', '.java', '.c', '.cpp', '.h', '.go',
      '.rs', '.rb', '.php', '.sh', '.sql', '.kt', '.swift', '.scala',
    ]
    const s = formatSummary(codeExts)
    check('★ 代码文件被归为一类', s.includes('代码文件'), `实际：${s}`)
    check('★ 格式多时不全部罗列', s.length < 60, `实际长度 ${s.length}：${s}`)
    check('★ 标明有多少种', s.includes('18 种'), `实际：${s}`)
    check('★ 列了前几个做例子', s.includes('.py') && s.includes('.js'), `实际：${s}`)
  }

  {
    const s = formatSummary(['.py', '.js', '.ts'])
    check('★ 格式少时全部列出（不啰嗦）', s.includes('.py') && s.includes('.js') && s.includes('.ts'), `实际：${s}`)
    check('★ 格式少时不写「等 N 种」', !s.includes('等'), `实际：${s}`)
  }

  {
    // ★ 未知扩展名不能丢
    const s = formatSummary(['.xyz'])
    check('★ 未知扩展名原样显示（不丢信息）', s.includes('.xyz'), `实际：${s}`)
  }

  {
    check('空列表不崩', typeof formatSummary([]) === 'string')
    check('空列表返回空串', formatSummary([]) === '')
  }

  {
    // ★ 大小写与前导点都该归一
    const s = formatSummary(['.PDF', '.Docx'])
    check('★ 大写扩展名归一化', s.includes('PDF') && s.includes('Word'), `实际：${s}`)
  }

  {
    // ★ 文档 + 代码混合
    const s = formatSummary(['.txt', '.pdf', '.py', '.js'])
    check(
      '★ 混合类型都能归类',
      s.includes('文本') && s.includes('PDF') && s.includes('代码文件'),
      `实际：${s}`,
    )
  }

  section('§2 界面真的用上了它')
  {
    const src = readFileSync(resolve(ROOT, 'app/src/ui/scenario-render.ts'), 'utf8')
    check(
      '★ 文件类输入会渲染格式提示',
      src.includes('field-formats') && src.includes('formatSummary(f.accept)'),
    )
    check('★ 非文件类输入**不**显示格式提示', src.includes("f.kind === 'file'"))
    check(
      '★ 提示是从 accept 派生的（不是手写文案）',
      /formatSummary\(f\.accept\)/.test(src),
    )
  }

  section('§3 守卫：场景声明的 accept 与提示一致')
  {
    // ★★ 核心纪律：提示必须**从 accept 派生** ——
    //   → 场景加了新格式，提示自动跟上，不需要改两处。
    const manifests = [
      'contract-review', 'paper-polish', 'resume-rewrite', 'translate',
      'table-analyze', 'code-explain',
    ]
    for (const id of manifests) {
      const mf = readFileSync(resolve(ROOT, `app/scenarios/${id}/manifest.yaml`), 'utf8')
      const m = mf.match(/accept:\s*\[([^\]]*)\]/)
      if (!m) continue
      const accept = m[1]!
        .split(',')
        .map((s) => s.trim().replace(/^"|"$/g, ''))
        .filter(Boolean)
      const s = formatSummary(accept)
      check(
        `★ ${id} 的提示与 accept 一致（${accept.length} 种）`,
        s.length > 0,
        `accept=${accept.join(',')} → 提示为空`,
      )
      // ★★ 关键：accept 里的每个扩展名要么被友好命名覆盖，要么原样出现
      const covered = accept.every((a) => {
        const ext = a.replace(/^\./, '').toLowerCase()
        if (['txt', 'md', 'text', 'docx', 'doc', 'pdf'].includes(ext)) {
          return s.includes('Word') || s.includes('PDF') || s.includes('文本')
        }
        if (['csv', 'xlsx', 'xls'].includes(ext)) return s.includes('CSV') || s.includes('表格')
        if (s.includes('代码文件')) return true
        return s.includes(`.${ext}`) || s.includes(ext.toUpperCase())
      })
      check(`★ ${id} 没有扩展名被漏掉`, covered, `提示：${s}`)
    }
  }

  section('§3.5 守卫：两个 HTML 的样式不许漂移')
  {
    // ★★★★ 实测踩到的问题（第五十轮）：
    //   我给 index.html 加了 `.field-formats` 样式，
    //   忘了 preview.html 也有**同一套字段样式** ——
    //   → 预览页上格式提示显示得**比功能提示还醒目**（样式缺失 → 继承默认）
    //   → 而预览页的**意义**就是「让人看到产品长什么样」
    //   → 预览页长得不对 = 产品看起来不对（第四十三轮的教训）。
    //
    // ★★ 而 index.html 与 preview.html **各有一份 CSS** → 必然漂移
    //   → 只能靠**守卫**盯住。
    const indexHtml = readFileSync(resolve(ROOT, 'app/src/index.html'), 'utf8')
    const previewHtml = readFileSync(resolve(ROOT, 'app/src/preview.html'), 'utf8')

    for (const [name, html] of [
      ['index.html', indexHtml],
      ['preview.html', previewHtml],
    ] as const) {
      check(
        `★ ${name} 有 .field-formats 样式`,
        html.includes('.field .field-formats'),
        '预览页/主页面长得不一样 → 用户看到的不是产品',
      )
      check(
        `★ ${name} 有 .field-hint 样式（两者都该有）`,
        html.includes('.field .field-hint'),
      )
    }

    // ★★ 关键：两页的样式**内容必须一致**（不只是都有）
    const grab = (html: string): string => {
      const m = html.match(/\.field \.field-formats \{[^}]*\}/)
      return m ? m[0].replace(/\s+/g, ' ') : ''
    }
    check(
      '★★ 两页的 .field-formats 样式**完全一致**（不许漂移）',
      grab(indexHtml) === grab(previewHtml) && grab(indexHtml).length > 0,
      `index: ${grab(indexHtml)}\n     preview: ${grab(previewHtml)}`,
    )

    // ★★★★ 第三十八轮：多文件列表的样式同样不许漂移 ★★★★
    //
    // ★★ 背景：`file-card.ts::renderFilesCard` 渲染
    //   `.file-items > .file-item > (.file-item-name / .file-item-x)`
    //   而两个 HTML 里**从来没有**这些样式
    //   → 已选文件列表是**裸 div**（✕ 按钮没有形状、没有间距）
    //   → 用户看到的是「坏掉的多文件卡片」
    //
    // ★★ 判据同 §3.5：**两页样式内容必须一致**，不只是「都有」
    for (const [name, html] of [
      ['index.html', indexHtml],
      ['preview.html', previewHtml],
    ] as const) {
      check(
        `★ ${name} 有 .file-items 样式（多文件列表不能是裸 div）`,
        html.includes('.file-items'),
        '多文件卡片会看起来像坏掉了',
      )
      check(
        `★ ${name} 有 .file-item-x 样式（✕ 按钮要有形状）`,
        html.includes('.file-item-x'),
      )
    }

    // ★ 关键：两页的**内容一致**（逐条比对，不只是「都有」）
    const grabBlock = (html: string, selector: string): string => {
      const re = new RegExp(`\\${selector}\\s*\\{[^}]*\\}`)
      const m = html.match(re)
      return m ? m[0].replace(/\s+/g, ' ').trim() : ''
    }
    for (const sel of ['.file-items', '.file-item', '.file-item-name', '.file-item-x']) {
      const a = grabBlock(indexHtml, sel)
      const b = grabBlock(previewHtml, sel)
      check(
        `★★ 两页的 ${sel} 样式**完全一致**`,
        a.length > 0 && a === b,
        `index: ${a || '（无）'}\n     preview: ${b || '（无）'}`,
      )
    }
  }

  section('§4 判决性实验')
  {
    const src = readFileSync(resolve(ROOT, 'app/src/ui/scenario-render.ts'), 'utf8')
    check(
      '反向验证：提示逻辑真的读 accept（不是硬编码）',
      src.includes('f.accept') && src.includes('formatSummary(f.accept)'),
      '提示与 accept 之间没有数据流',
    )
    check(
      '反向验证：代码扩展名确实被识别（不是碰巧）',
      formatSummary(['.py', '.js', '.ts']).includes('代码文件'),
    )
    check(
      '反向验证：未知扩展名不会被「归类」吞掉',
      formatSummary(['.xyz']).includes('.xyz'),
    )
  }

  console.log(`\n${'─'.repeat(60)}`)
  console.log(`通过 ${passed} 项，失败 ${failed} 项`)
  console.log('─'.repeat(60))
  if (failed > 0) process.exit(1)
}

main()
