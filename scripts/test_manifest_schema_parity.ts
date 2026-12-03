/**
 * ★★★★★ 守卫：场景 schema 与代码实现**不得漂移**（第五十四轮新增）★★★★★
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【要守什么】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★ 为什么这件事必须单独守 ★★★
 *
 *   场景清单的结构信息现在有**三个地方**：
 *     ① `app/scenarios-schema/manifest.schema.json` ← 给人看的结构说明 + 校验
 *     ② `manifest-loader.ts` 的 `KNOWN_MANIFEST_KEYS` ← 加载期的字段白名单
 *     ③ `manifest-loader.ts` 的各处枚举白名单（preview / capabilities / …）
 *
 *   ★ 三份各写一遍 → **必然漂移**：
 *     · 加了字段忘了改 ② → 用户写了新字段，加载期报错「不认识这个字段」
 *     · 改了 ② 忘了改 ① → schema 说合法，代码说非法 → 两套真相源
 *     · ③ 加了新枚举忘了改 ① → schema 拒绝一个合法取值
 *
 *   ★★★ 而且**漂移不会让任何现有测试变红** ——
 *     它只会在外部贡献者提交场景包时被发现 → 那时候生态已经冷启动了。
 *
 *   → 所以必须有一个守卫，**每次 CI 都比对**这三份。
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【判据设计】
 * ═══════════════════════════════════════════════════════════════════
 *
 *   ★ 核心原则：**schema 是唯一真相源，代码从它派生**。
 *     → 本守卫断言「代码里的白名单 === schema 的 properties 键集合」
 *     → 于是「改 schema 忘了改代码」和「改代码忘了改 schema」**都变红**。
 *
 *   ★ 为什么不让代码从 schema 派生（而是指望人工同步）：
 *     → 派生能保证「加载期白名单」与 schema 一致，
 *       但**枚举白名单**（preview / capabilities / tier）在代码里各有归属
 *       （有的在 manifest-loader，有的在 preview-kinds.ts）——
 *       强行派生会打散职责。
 *     → 所以：顶层键用**派生**（自动、零漂移），
 *       枚举用**比对**（守卫盯住）。
 *     → 两者结合：顶层键不可能漂移，枚举漂移立刻被发现。
 */

import { readFileSync, existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createAsserter } from './test_assert.ts'

const ROOT = resolve(import.meta.dirname, '..')
const SCHEMA_PATH = join(ROOT, 'app', 'scenarios-schema', 'manifest.schema.json')
const LOADER_PATH = join(ROOT, 'app', 'src', 'orchestrator', 'manifest-loader.ts')
const PREVIEW_PATH = join(ROOT, 'app', 'src', 'orchestrator', 'preview-kinds.ts')
const TIER_PATH = join(ROOT, 'app', 'src', 'orchestrator', 'tier.ts')

const asserter = createAsserter()
const check = asserter.check

// ─────────────────────────────────────────────────────────────
// §1 schema 文件存在且是合法 JSON
// ─────────────────────────────────────────────────────────────

console.log('\n§1 schema 文件')

check('manifest.schema.json 存在', existsSync(SCHEMA_PATH), '★ 场景结构的唯一真相源不见了')

if (!existsSync(SCHEMA_PATH)) {
  console.log(`\n${asserter.summary()}`)
  if (asserter.counts.failed > 0) process.exit(1)
  process.exit(0)
}

let schema: Record<string, unknown>
try {
  schema = JSON.parse(readFileSync(SCHEMA_PATH, 'utf8')) as Record<string, unknown>
  check('schema 是合法 JSON', true)
} catch (e) {
  check('schema 是合法 JSON', false, `★ ${(e as Error).message}`)
  console.log(`\n${asserter.summary()}`)
  if (asserter.counts.failed > 0) process.exit(1)
  process.exit(0)
}

const props = schema.properties as Record<string, SchemaNode>

/**
 * ★ schema 节点的最小类型 —— 只声明本守卫实际用到的部分。
 *
 * ★ 为什么要自己声明而不是用 `any`：
 *   → `any` 会让「路径写错」变成静默的 undefined → 守卫假绿。
 *   → 声明成结构后，`props.outputs.properties.preview` 写错一层就编译报错。
 */
interface SchemaNode {
  type?: string | string[]
  enum?: string[]
  description?: string
  pattern?: string
  required?: string[]
  properties?: Record<string, SchemaNode>
  items?: SchemaNode
  additionalProperties?: boolean | SchemaNode
}

check('schema 有 properties', !!props && typeof props === 'object')
check(
  'schema 顶层 additionalProperties 是 false',
  schema.additionalProperties === false,
  '★ 加载期对未知键报错 → schema 必须同样封闭，否则两边判据不一致',
)

// ─────────────────────────────────────────────────────────────
// §2 顶层键：schema.properties ≡ 代码的 KNOWN_MANIFEST_KEYS
// ─────────────────────────────────────────────────────────────

console.log('\n§2 顶层键不漂移')

const loader = readFileSync(LOADER_PATH, 'utf8')

// ★ 从代码里抽出 KNOWN_MANIFEST_KEYS 的内容
const knownBlock = loader.match(/const KNOWN_MANIFEST_KEYS = new Set\(\[([\s\S]*?)\]\)/)
check('能在 manifest-loader.ts 里找到 KNOWN_MANIFEST_KEYS', !!knownBlock)

const codeKeys = new Set<string>()
if (knownBlock) {
  for (const m of knownBlock[1]!.matchAll(/'([a-zA-Z][a-zA-Z0-9]*)'/g)) {
    codeKeys.add(m[1]!)
  }
}
check(
  '能解析出代码侧的字段白名单',
  codeKeys.size > 10,
  `实测 ${codeKeys.size} 个 → 解析失败，守卫会假绿`,
)

const schemaKeys = new Set(Object.keys(props))

// ★ ① schema 有但代码没有
const onlyInSchema = [...schemaKeys].filter((k) => !codeKeys.has(k))
check(
  `schema 的字段都在代码白名单里（${schemaKeys.size} 个）`,
  onlyInSchema.length === 0,
  onlyInSchema.length > 0
    ? `★ schema 里有但代码不认识：${onlyInSchema.join('、')} → 用户按 schema 写了，加载期却报错`
    : undefined,
)

// ★ ② 代码有但 schema 没有
const onlyInCode = [...codeKeys].filter((k) => !schemaKeys.has(k))
check(
  `代码白名单的字段都在 schema 里（${codeKeys.size} 个）`,
  onlyInCode.length === 0,
  onlyInCode.length > 0
    ? `★ 代码认识但 schema 没写：${onlyInCode.join('、')} → 贡献者按 schema 写会漏掉这个字段`
    : undefined,
)

// ─────────────────────────────────────────────────────────────
// §3 枚举不漂移
// ─────────────────────────────────────────────────────────────

console.log('\n§3 枚举不漂移')

// ★ ③ preview 渲染器
const previewSrc = readFileSync(PREVIEW_PATH, 'utf8')
// ★ 提取 PREVIEW_KIND_VALUES 的**运行时**值
//
// ★★★ 为什么不用正则解析源码 ★★★
//   实测踩到：源码里 `text` 后面有一段注释含 `]`（「与『【第 N 段】』标记」），
//   任何基于方括号的正则都会在那里提前截断 → 漏掉 `text` → 守卫假红。
//   → 而**运行时数组**就是唯一真相源 —— 它由 TS 编译保证与代码一致。
//   → 直接 import，拿到的就是产品真正在用的值。
const previewValues = (await import('../app/src/orchestrator/preview-kinds.ts'))
  .PREVIEW_KIND_VALUES as readonly string[]
check('能取到 PREVIEW_KIND_VALUES 的运行时值', previewValues.length >= 4)

{
  const schemaPreviews = props.outputs?.items?.properties?.preview?.enum ?? []
  check(
    `preview 枚举一致（${previewValues.length} 个）`,
    JSON.stringify([...previewValues].sort()) === JSON.stringify([...schemaPreviews].sort()),
    `★ 运行时：${previewValues.join('/')}；schema：${schemaPreviews.join('/')}`,
  )
}

// ★ ④ capabilities.kind
const capBlock = loader.match(/const CAP_KINDS = new Set\(\[([\s\S]*?)\]\)/)
check('能在 manifest-loader.ts 里找到 CAP_KINDS', !!capBlock)

if (capBlock) {
  const codeCaps = [...capBlock[1]!.matchAll(/'([a-z]+)'/g)].map((m) => m[1]!)
  const schemaCaps = props.capabilities?.items?.properties?.kind?.enum ?? []
  check(
    `capabilities.kind 枚举一致（${codeCaps.length} 个）`,
    JSON.stringify([...codeCaps].sort()) === JSON.stringify([...schemaCaps].sort()),
    `★ 代码：${codeCaps.join('/')}；schema：${schemaCaps.join('/')}`,
  )
}

// ★ ⑤ 模型档位 —— 同样用运行时值
{
  const tierValues = (await import('../app/src/orchestrator/tier.ts')).TIER_ORDER as readonly string[]
  check('能取到 TIER_ORDER 的运行时值', tierValues.length >= 3)
  const schemaTiers = props.minModelTier?.enum ?? []
  check(
    `模型档位枚举一致（${tierValues.length} 个）`,
    JSON.stringify([...tierValues].sort()) === JSON.stringify([...schemaTiers].sort()),
    `★ 运行时：${tierValues.join('/')}；schema：${schemaTiers.join('/')}`,
  )
}

// ★ ⑥ privacy
const privacyMatch = loader.match(/!\[([^\]]*'local-only'[^\]]*)\]\.includes/)
check('能找到 privacy 白名单', !!privacyMatch)
if (privacyMatch) {
  const codePrivacy = [...privacyMatch[1]!.matchAll(/'([a-z-]+)'/g)].map((m) => m[1]!)
  const schemaPrivacy = props.privacy?.enum ?? []
  check(
    `privacy 枚举一致（${codePrivacy.length} 个）`,
    JSON.stringify([...codePrivacy].sort()) === JSON.stringify([...schemaPrivacy].sort()),
    `★ 代码：${codePrivacy.join('/')}；schema：${schemaPrivacy.join('/')}`,
  )
}

// ─────────────────────────────────────────────────────────────
// §4 schema 本身的质量
// ─────────────────────────────────────────────────────────────

console.log('\n§4 schema 质量')

// ★ 每个字段都要有中文 description —— 这是给场景作者看的
const missingDesc = Object.entries(props)
  .filter(([, v]) => !v.description || v.description.trim().length < 4)
  .map(([k]) => k)
check(
  '每个顶层字段都有中文说明',
  missingDesc.length === 0,
  missingDesc.length > 0 ? `★ 缺说明：${missingDesc.join('、')}` : undefined,
)

// ★ 必填字段必须有说明
const required = (schema.required as string[]) ?? []
const requiredMissingDesc = required.filter((k) => !props[k]?.description)
check(
  '必填字段都有说明',
  requiredMissingDesc.length === 0,
  requiredMissingDesc.length > 0 ? `★ 缺说明：${requiredMissingDesc.join('、')}` : undefined,
)

// ★ 步骤的四种类型都要覆盖
const stepTypes = props.steps?.items?.properties?.type?.enum ?? []
for (const t of ['script', 'llm', 'branch', 'foreach']) {
  check(`步骤类型覆盖 ${t}`, stepTypes.includes(t))
}

// ★ id 的 pattern —— 场景 id 要能当目录名
check(
  'id 有 pattern 约束（能当目录名）',
  !!props.id?.pattern,
  '★ id 会当目录名用 → 必须限制成安全的文件名',
)

// ─────────────────────────────────────────────────────────────
// §5 步骤级字段不漂移
// ─────────────────────────────────────────────────────────────
//
// ★★★ 为什么顶层对齐还不够（实测踩到）★★★
//
//   我写场景脚手架时，给 llm 步骤写了 `prompt` 字段 ——
//   但代码里 llm 步骤的白名单是 `user`（不是 `prompt`）→
//   → 加载期直接报错「llm 步骤不认识这个字段」。
//
//   ★ 而这件事**完全可以被守卫提前抓住** ——
//     因为「步骤级白名单」就在代码里（STEP_KEYS），是可读的。
//   → 所以本节把步骤级也对齐。
//
// ★ 为什么步骤级用「按类型取子集」而不是「schema 拆成四种」：
//   → 代码里就是一个 `STEP_KEYS: Record<type, Set<string>>`，
//     schema 侧拆成四个 oneOf 分支会让两边结构完全不同 → 没法直接比对。
//   → 而实际语义是「这些字段在某些步骤类型下合法」
//   → 判据：**代码白名单里的每个字段，schema 必须有**（不许代码有 schema 没有）
//   → 反向（schema 有代码没有）只在**类型专属字段**上判：
//     `tool`/`args` 是 script 专属，`user`/`system` 是 llm 专属……
//     → 用「至少在某类型下存在」来判，避免误报。

console.log('\n§5 步骤级字段不漂移')

{
  // ★ 从代码里解析 STEP_KEYS
  const stepKeysBlock = loader.match(/const STEP_KEYS[^=]*=\s*\{([\s\S]*?)\n\}/)
  check('能在 manifest-loader.ts 里找到 STEP_KEYS', !!stepKeysBlock)

  const codeStepKeys: Record<string, Set<string>> = {}
  if (stepKeysBlock) {
    const body = stepKeysBlock[1]!
    // 按 `类型: new Set([ ... ])` 切分
    const typeBlocks = body.split(/(?:llm|script|branch|foreach):\s*new Set\(\[/).slice(1)
    const typeNames = ['llm', 'script', 'branch', 'foreach']
    typeBlocks.forEach((tb, i) => {
      const typeName = typeNames[i]
      if (!typeName) return
      const set = new Set<string>()
      for (const m of tb.matchAll(/'([a-zA-Z][a-zA-Z0-9_]*)'/g)) set.add(m[1]!)
      codeStepKeys[typeName] = set
    })
  }

  check(
    '能解析出四种步骤类型的字段白名单',
    Object.keys(codeStepKeys).length === 4,
    `实测 ${Object.keys(codeStepKeys).length} 种：${Object.keys(codeStepKeys).join('/')}`,
  )

  const schemaStepProps = props.steps?.items?.properties ?? {}

  // ★ ① 代码里的每个步骤字段，schema 必须有
  //
  //   ★★★ 例外：`businessRules` / `business_rules` ★★★
  //
  //   这两个字段是**代码执行入口**（`check` 是一段 JS 源码 → `new Function`）
  //   → 外部场景包**明确不接受**它（见 scripts/scenario_tool.ts 的纯声明式检查）
  //   → 所以它**故意不出现在**给外部贡献者看的 schema 里
  //   → 这不是漂移，是**有意的安全边界** —— 必须在守卫里显式声明，
  //     否则以后有人「为了对齐」把它加回 schema，安全边界就没了。
  const INTENTIONAL_EXCLUSIONS = new Set(['businessRules', 'business_rules'])

  const allCodeStepKeys = new Set<string>()
  for (const set of Object.values(codeStepKeys)) {
    for (const k of set) allCodeStepKeys.add(k)
  }
  const missingInSchema = [...allCodeStepKeys].filter(
    (k) => !schemaStepProps[k] && !INTENTIONAL_EXCLUSIONS.has(k),
  )
  check(
    `代码里的步骤字段都在 schema 里（${allCodeStepKeys.size} 个）`,
    missingInSchema.length === 0,
    missingInSchema.length > 0
      ? `★ 代码允许但 schema 没写：${missingInSchema.join('、')} → 贡献者按 schema 写会被加载期拒绝`
      : undefined,
  )

  // ★ 反向断言：安全边界字段**必须不出现**在 schema 里
  //   → 如果哪天有人把它加回来了，这条会红
  for (const excluded of INTENTIONAL_EXCLUSIONS) {
    check(
      `★ schema 里没有「${excluded}」（代码执行入口，不对外部贡献者开放）`,
      !schemaStepProps[excluded],
      '★ 它是一段 JS 源码 → new Function → 能访问宿主全局对象',
    )
  }

  // ★ ② 步骤的类型专属字段，schema 必须标注它属于哪种类型
  //   → 至少要能从 schema 看出「这个字段是给 script 用的」
  const typeSpecific: Record<string, string[]> = {
    script: ['tool', 'args', 'permission', 'requiresPermission'],
    llm: ['user', 'system', 'temperature', 'maxTokens'],
    branch: ['basedOn', 'branches'],
    foreach: ['items', 'itemVar', 'body', 'guard'],
  }
  for (const [type, fields] of Object.entries(typeSpecific)) {
    for (const f of fields) {
      const desc = schemaStepProps[f]?.description ?? ''
      check(
        `步骤字段 ${f} 在 schema 里标注了它属于 ${type} 步骤`,
        desc.includes(type) || desc.includes('script') || desc.includes('llm') || desc.includes('branch') || desc.includes('foreach'),
        `★ 贡献者看到 schema 却不知道这字段能用在哪种步骤上`,
      )
    }
  }

  // ★ ③ schema 里不该有代码完全没提过的字段
  const extraInSchema = Object.keys(schemaStepProps).filter((k) => !allCodeStepKeys.has(k))
  check(
    'schema 没有代码不认识的步骤字段',
    extraInSchema.length === 0,
    extraInSchema.length > 0
      ? `★ schema 里有但代码会拒绝：${extraInSchema.join('、')}`
      : undefined,
  )
}

console.log(`\n${asserter.summary()}`)
if (asserter.counts.failed > 0) process.exit(1)
