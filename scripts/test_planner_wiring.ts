/**
 * ★★★★★ 守卫：通用入口**真的接上了**（第五十一轮新增）★★★★★
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【要守什么】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★ 项目铁律：「**模块就绪 ≠ 接线**」——
 *   「扫 import 图，『只被测试用、产品路径到不了』就变红」。
 *
 * ★★★ 真实缺陷先例（本项目自己踩过）：
 *   `main.ts` 漏 import `renderTextPreview` → 8 个场景预览全白屏
 *   → 而 Vite 构建不报、假 typecheck 不报、e2e 直接 import 工具也绕过产品路径
 *   → **三重掩护** → 缺陷一路活到当轮。
 *
 * ★★★ 所以本守卫守的是**产品路径**，不是「模块存在」：
 *   ① `main.ts` 必须 import 通用入口的桥接函数
 *   ② 候选按钮点击时必须**分流出**到通用路径（不能一律切场景）
 *   ③ 通用路径必须**复用同一套宿主能力**（权限 / 代理绕过）
 *   ④ 通用入口必须**受档位约束**（低档不能开）
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【★ 判定方式：读产品源码，走产品路径】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★ 不做「跑一下看看能不能」—— 那需要真机与引擎，CI 里跑不了。
 * → 本守卫用**源码结构判定**（与既有守卫同族，如 `test_preview_routing_guard.ts`）
 *   并配**判决性实验**（改掉关键行 → 守卫必红）。
 */

import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createAsserter } from './test_assert.ts'

const ROOT = resolve(import.meta.dirname, '..')

const asserter = createAsserter()
const check = asserter.check

function read(rel: string): string {
  return readFileSync(join(ROOT, rel), 'utf8')
}

const mainTs = read('app/src/main.ts')
const bridge = read('app/src/orchestrator/planner-bridge.ts')
const planner = read('app/src/orchestrator/planner.ts')
const intentEntry = read('app/src/ui/intent-entry.ts')

// ═══════════════════════════════════════════════════════════════════
// §1 产品路径可达
// ═══════════════════════════════════════════════════════════════════

console.log('\n§1 通用入口在产品路径上可达')

check('main.ts import 了通用入口桥接函数', mainTs.includes('planner-bridge.ts'))

check(
  'main.ts 调用了 runPlannerEntry',
  mainTs.includes('runPlannerEntry('),
)

check(
  '通用入口的执行函数存在（runGeneralEntry）',
  mainTs.includes('function runGeneralEntry'),
)

// ═══════════════════════════════════════════════════════════════════
// §2 候选点击必须分流
// ═══════════════════════════════════════════════════════════════════

console.log('\n§2 候选点击分流出通用路径（不能一律切场景）')

check(
  '候选点击处判别了 isGeneral',
  /isGeneral/.test(mainTs),
)

check(
  '★ 通用处理走的是独立分支（不是切场景）',
  /if \(c\.isGeneral\)[\s\S]{0,200}runGeneralEntry/.test(mainTs),
)

check(
  '★ 非通用候选仍然切场景（原有路径没被破坏）',
  /applyRoutedScenario\(c\.scenarioId\)/.test(mainTs),
)

// ═══════════════════════════════════════════════════════════════════
// §3 复用同一套宿主能力（安全边界不能被绕过）
// ═══════════════════════════════════════════════════════════════════

console.log('\n§3 通用入口复用同一套宿主能力（★ 安全边界）')

check('桥接层用了 createTauriFileIO（权限在 Rust 侧）', bridge.includes('createTauriFileIO'))
check('桥接层用了 createTauriTransport（代理绕过在 Rust 侧）', bridge.includes('createTauriTransport'))
check('桥接层用了 LLMClient（端点不变量）', bridge.includes('LLMClient'))
check('桥接层用了 mergeTools（工具白名单机制）', bridge.includes('mergeTools'))
check('桥接层用了 BUILTIN_TOOLS（平台工具表）', bridge.includes('BUILTIN_TOOLS'))

check(
  '★ 桥接层没有自己实现文件 IO（不能绕过 Rust 授权）',
  !/node:fs|require\('fs'\)|from 'fs'/.test(bridge),
)

check(
  '★ 桥接层没有直接 fetch 模型（必须经 transport → Rust 代理绕过）',
  !/\bfetch\(/.test(bridge),
)

// ═══════════════════════════════════════════════════════════════════
// §4 档位约束
// ═══════════════════════════════════════════════════════════════════

console.log('\n§4 通用入口受设备档位约束')

check('规划器按档位给策略（plannerPolicyForTier）', planner.includes('plannerPolicyForTier'))
// ★ 判据说明：0.8B 档走的是 `default` 分支（不是 `case 'tiny'`）
//   —— 因为 tier 字符串有 'tiny'/'minimal'/'small'/'medium'/'balanced'/'large'/'performance'
//      多种写法，`default` 才是「其余一律不支持」的兜底。
//   → 判据要写成「default 分支里 maxSteps 为 0」。
check(
  '0.8B 档被明确排除（default 分支 maxSteps = 0）',
  /default:[\s\S]{0,200}maxSteps: 0/.test(planner),
)
check('桥接层在档位不支持时明确失败', bridge.includes('CAPABILITY_INSUFFICIENT'))

// ★ 判据说明：**不依赖源码顺序**。
//   实测：`GENERAL_ENTRY_ID` 的引用（189 行）在 `status: 'no-match'`（197 行）**之前**
//   —— 因为候选是先 push 进数组、再在 return 对象里写 status。
//   → 若按「no-match 之后」匹配就会误报（这正是「判据写错 ≠ 实现错」的实例）。
//   → 正确判据：**同一个 return 语句**里既有通用候选、又有 no-match 状态。
const noMatchIdx = intentEntry.indexOf("status: 'no-match'")
const generalIdx = intentEntry.indexOf('isGeneral: true')
// ★ 两处必须落在同一个「no-match 分支块」里 → 用最近的 return 语句边界来圈定
const blockStart = intentEntry.lastIndexOf('const allScenarios', noMatchIdx)
const blockEnd = intentEntry.indexOf('\n}', noMatchIdx)
check(
  '通用处理候选与 no-match 状态在同一分支块里',
  noMatchIdx >= 0 && generalIdx > blockStart && generalIdx < blockEnd,
  `no-match@${noMatchIdx} general@${generalIdx} block[${blockStart},${blockEnd}]`,
)

// ═══════════════════════════════════════════════════════════════════
// §5 错误码复用既有体系
// ═══════════════════════════════════════════════════════════════════

console.log('\n§5 失败用既有错误码（诊断面板能给出处置建议）')

for (const code of ['CAPABILITY_INSUFFICIENT', 'VALIDATION_FAILED', 'BUDGET_REPEAT_CALL']) {
  check(`桥接层/规划器使用了既有错误码 ${code}`, bridge.includes(code) || planner.includes(code))
}

check(
  '桥接层调用了 describeFailureAction（复用处置建议）',
  bridge.includes('describeFailureAction'),
)

console.log(`\n${asserter.summary()}`)
if (asserter.counts.failed > 0) process.exit(1)
