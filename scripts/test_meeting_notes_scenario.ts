/**
 * ★★★★★ 会议纪要场景的行为测试（第五十轮新增）★★★★★
 *
 * ★★ 重点验两件**这个场景特有**的事：
 *   ① **口语清洗** —— 「嗯」「那个」要去掉，但不能误删承载语义的词
 *   ② **结构化行动项** —— 负责人/做什么/什么时候 三字段的渲染与护栏
 */

import {
  cleanTranscript,
} from '../app/scenarios/meeting-notes/tools/clean.ts'
import {
  renderNotesMarkdown,
  renderSpeakerHint,
} from '../app/scenarios/meeting-notes/tools/render.ts'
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

const TRANSCRIPT = `张三：那个 嗯 今天我们主要就是说 上线的时间问题
李四：就是说 我觉得可以下周三上线
张三：好 那就下周三 张三负责把部署脚本写完
李四：嗯 那个 我负责写迁移脚本 呃 月底之前
王五：对了 灰度比例还没定 这个要再看看
`

async function main(): Promise<void> {
  // ══════════════════════════════════════════════════════
  // §1 口语清洗
  // ══════════════════════════════════════════════════════
  section('§1 口语清洗')

  {
    const r = cleanTranscript(TRANSCRIPT)
    check('★ 口水词被去掉', !r.text.includes('那个') && !r.text.includes('嗯'), `实际：${r.text.slice(0, 80)}`)
    check('★ 删了多少有计数', r.removedFillers > 0, `实际 ${r.removedFillers}`)
    check('★ 字数变少了', r.cleanedChars < r.originalChars, `${r.originalChars} → ${r.cleanedChars}`)
    check(
      '★ 承载语义的词**没被误删**',
      r.text.includes('张三') && r.text.includes('下周三') && r.text.includes('部署脚本'),
      `实际：${r.text.slice(0, 120)}`,
    )
    check(
      '★ 说话人被抽出来了',
      r.speakers.length === 3 && r.speakers.includes('张三') && r.speakers.includes('王五'),
      `实际：${r.speakers.join('、')}`,
    )
    check(
      '★ 重复的说话人只记一次',
      new Set(r.speakers).size === r.speakers.length,
      `实际：${r.speakers.join('、')}`,
    )
    check('★ 换行结构保留', r.text.split('\n').filter(Boolean).length >= 3, `实际 ${r.text.split('\n').filter(Boolean).length} 行`)
  }

  {
    check('空文本不崩', cleanTranscript('').cleanedChars === 0)
    check('只有空白不崩', cleanTranscript('   \n  ').text === '')
    check(
      '★ 没有说话人标记时说话人列表为空',
      cleanTranscript('就是随便聊聊 没什么人名').speakers.length === 0,
    )
    check(
      '★ 中文冒号也算说话人标记',
      cleanTranscript('张三：你好').speakers.includes('张三'),
    )
    check(
      '★ 不是说话人标记的不误判（如「注意：」）',
      !cleanTranscript('注意：这里有坑').speakers.includes('注意'),
      `实际：${cleanTranscript('注意：这里有坑').speakers.join('、')}`,
    )
  }

  // ══════════════════════════════════════════════════════
  // §2 结构化行动项的渲染
  // ══════════════════════════════════════════════════════
  section('§2 结构化行动项渲染')

  {
    const md = renderNotesMarkdown(
      {
        议题: [{ 标题: '上线时间', 讨论了什么: '讨论了部署排期。', 结论: '下周三上线' }],
        行动项: [
          { 负责人: '张三', 要做什么: '写完部署脚本', 什么时候之前: '下周三' },
          { 负责人: '', 要做什么: '确认灰度比例', 什么时候之前: '' },
        ],
        待确认: ['灰度比例还没定'],
      },
      { speakers: ['张三', '李四'], originalChars: 200, cleanedChars: 180 },
    )
    check('含议题节', md.includes('## 议题') && md.includes('### 1. 上线时间'))
    check('★ 结论单独标出', md.includes('**结论：**下周三上线'))
    check('含行动项节', md.includes('## 行动项'))
    check('★ 负责人加粗', md.includes('**张三**'))
    check('★ 截止时间在后面', md.includes('（下周三之前）'))
    check(
      '★ 负责人未明确时明说（不猜）',
      md.includes('**（负责人未明确）**'),
      `实际：${md.slice(0, 300)}`,
    )
    check('含待确认节', md.includes('## 待确认') && md.includes('灰度比例还没定'))
    check('★ 页脚说明发言人', md.includes('发言人：张三、李四'))
  }

  {
    const md = renderNotesMarkdown({ 议题: [], 行动项: [] })
    check(
      '★ 没有行动项时明说（不留空节）',
      md.includes('（会上没有定下明确的待办）'),
      `实际：${md.slice(0, 200)}`,
    )
    check('★ 没有议题时不含议题节', !md.includes('## 议题'))
  }

  // ══════════════════════════════════════════════════════
  // §3 说话人提示
  // ══════════════════════════════════════════════════════
  section('§3 说话人提示（防编造人名）')

  {
    const withNames = renderSpeakerHint(['张三', '李四'])
    check('★ 列出了说话人', withNames.includes('张三') && withNames.includes('李四'))
    check('★ 明确说「不要猜」', withNames.includes('不要猜'))

    const without = renderSpeakerHint([])
    check(
      '★ 没有说话人时**不提**这件事（否则模型会去编）',
      !without.includes('发言人：'),
      `实际：${without}`,
    )
    check('★ 而是明确要求留空', without.includes('留空'))
  }

  // ══════════════════════════════════════════════════════
  // §4 场景包声明
  // ══════════════════════════════════════════════════════
  section('§4 场景包声明')
  {
    const source = nodeScenarioSource(SCENARIOS_ROOT)
    const loaded = await loadScenario('meeting-notes', {
      source,
      scenariosRoot: SCENARIOS_ROOT,
    })
    check('场景加载成功', loaded.manifest.id === 'meeting-notes')
    check(
      '★ 有业务规则',
      loaded.steps.some(
        (s) => s.type === 'llm' && (s.businessRules?.length ?? 0) > 0,
      ),
    )
    check(
      '★ 规则包含「负责人必须来自转写」',
      loaded.steps.some((s) =>
        (s.businessRules ?? []).some((r) => r.id === 'owners_from_transcript'),
      ),
    )
    check(
      '★ 声明了会话投影（可指代议题）',
      loaded.manifest.session?.from === 'topics',
    )
    check(
      '★ 量词是「议题」',
      loaded.manifest.session?.unitNoun === '议题',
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
    // ★ 破坏判据：不清洗 → 口水词进到产出里
    const cleaned = cleanTranscript('嗯 那个 就是说 这个方案')
    check(
      '反向验证：清洗确实去掉了口水词（证明清洗在起作用）',
      !cleaned.text.includes('嗯') && !cleaned.text.includes('那个'),
      `实际：${cleaned.text}`,
    )
    check(
      '反向验证：清洗没删掉承载语义的内容',
      cleaned.text.includes('这个方案'),
      `实际：${cleaned.text}`,
    )
  }

  {
    // ★ 破坏判据：把「负责人未明确」渲染成空 → 用户看不出是谁
    const md = renderNotesMarkdown({
      行动项: [{ 负责人: '', 要做什么: '跟进', 什么时候之前: '' }],
    })
    check(
      '反向验证：负责人缺失时**显式标出**（而不是留空让人猜）',
      md.includes('（负责人未明确）'),
      `实际：${md.slice(0, 200)}`,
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
