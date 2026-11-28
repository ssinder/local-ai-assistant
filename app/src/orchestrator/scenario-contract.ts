/**
 * ★★★★★ 场景契约套件 —— 「加场景」的测试成本从 O(场景数) 降到 O(1) ★★★★★
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【这个模块解决什么问题】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★★ 第五十轮审计发现的**最致命的结构性债**：
 *
 *   每个新场景都要手写三套测试文件：
 *     test_<场景>.ts          —— 单元测试
 *     e2e_<场景>.ts           —— 真机端到端
 *     e2e_<场景>_negative.ts  —— 真机反向测试
 *
 *   实测规模：`scripts/e2e_*.ts` 共 **4792 行**，大量是**复制粘贴**：
 *   同一个「起引擎 → 建场景 → 跑 → 断言」的骨架在 9 个文件里各写一遍。
 *   → **加一个场景 = 再写三个文件 ≈ 再加 400 行复制粘贴**。
 *   → 这不是「测试不够」，是**测试架构错了**——
 *     它把「这个场景该测什么」与「怎么测」焊在了一起。
 *
 * ★★★ 后果（真正致命的地方）：
 *   「我们之后要根据不同场景设计不同 agent」——
 *   但每加一个 agent 都要付出 O(1) 个**手写**测试文件的人力成本，
 *   而这些文件 90% 的内容是重复的骨架。
 *   → **平台的边际成本没有下降**，只是把成本从「写引擎」转到了「写测试」。
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【解法：契约即声明】
 * ═══════════════════════════════════════════════════════════════════
 *
 *   场景包**自己声明**「我期望什么」，套件**自动跑**：
 *
 *   ```yaml
 *   # app/scenarios/<id>/contract.yaml
 *   expect:
 *     outputs:
 *       - name: rewritten
 *         kind: json
 *     inputs:
 *       - name: file
 *         type: file
 *         required: true
 *     steps: 4            # 步骤数
 *     ...
 *   ```
 *
 *   套件对**每一个**场景自动验：
 *     ① 加载成功（manifest 语法、严格键校验、离线不变量）
 *     ② **声明 ↔ 步骤 ↔ 产出物三者对得上**（第四十六轮审计的核心）
 *     ③ **无死声明**（声明了却没步骤产出 / 步骤产出却没声明）
 *     ④ 每个输入都有界面入口、每个产出都有预览
 *     ⑤ 模板变量全部可解析（不留「运行时才发现未解析」）
 *     ⑥ 界面文案无技术术语（第四十九轮的纪律，自动化）
 *     ⑦ 步骤 label 全部声明了中文名（第四十七轮的纪律，自动化）
 *
 * ★★ 为什么这样能救「加场景成本」：
 *   新场景只需写**一个** `contract.yaml`（几十行声明），
 *   套件自动发现并验证它 →
 *   **测试的人力成本从「写 400 行复制粘贴」降到「写 30 行声明」**。
 *
 * ★★★★ 铁律：**测试必须走产品那条路径** ——
 *   套件验的是「从 manifest 派生出来的声明是否与实际一致」，
 *   而 manifest 派生正是产品渲染界面的依据。
 *   → 若套件自己手写路径，就会重演「测试绿、产品崩」的老问题。
 */

import { parse as parseYaml } from 'yaml'

import type { LoadedScenario } from './manifest-loader.ts'
import type {
  ScenarioInputDecl,
  ScenarioManifest,
  ScenarioOutputDecl,
  Step,
} from './types.ts'

// ─────────────────────────────────────────────────────────────
// 契约的声明形态
// ─────────────────────────────────────────────────────────────

/**
 * ★ 场景包自己声明的「契约」——
 *
 * ★★ 为什么让场景包声明，而不是框架猜：
 *   框架能自动验「声明 ↔ 实际」是否**自洽**，
 *   但验不了「这个场景的产出物**应该**有几个」——
 *   那是场景作者才知道的事。
 *   → 框架负责**自洽性**，场景负责**期望值**。
 */
export interface ScenarioContract {
  /** 契约文件的相对路径约定：`<场景目录>/contract.yaml` */
  expect?: {
    /** 期望的步骤数（不含 foreach body 里的步骤） */
    steps?: number
    /** 期望的产出物（名字 + 类型 + 是否有预览） */
    outputs?: Array<{
      name: string
      kind?: 'json' | 'text' | 'docx'
      /** 是否期望有预览渲染器 */
      preview?: boolean
      /** 是否期望会落盘成文件 */
      file?: boolean
    }>
    /** 期望的输入（名字 + 类型 + 是否必填） */
    inputs?: Array<{
      name: string
      type: 'file' | 'text' | 'enum' | 'dir' | 'files'
      required?: boolean
    }>
    /** 是否期望走 foreach（分块处理） */
    usesForeach?: boolean
    /** 是否期望有业务规则 */
    hasBusinessRules?: boolean
    /** 期望的护栏模式 */
    guardMode?: 'preserve' | 'none' | 'ratio'
  }
}

// ─────────────────────────────────────────────────────────────
// 契约文件的解析
// ─────────────────────────────────────────────────────────────

/**
 * ★★★★ 契约文件里允许出现的键（严格白名单）
 *
 * ★★ 为什么要严格校验：
 *   第四十六轮的教训 —— manifest 拼错键会被**静默忽略**，
 *   场景作者以为配了其实没配 = 空承诺。
 *   契约文件是同一个道理：拼错的键必须**立刻报错**，
 *   而不是「没生效但也没报错」。
 */
const CONTRACT_KEYS = new Set(['expect'])
const EXPECT_KEYS = new Set([
  'steps',
  'outputs',
  'inputs',
  'usesForeach',
  'hasBusinessRules',
  'guardMode',
])
const CONTRACT_OUTPUT_KEYS = new Set(['name', 'kind', 'preview', 'file'])
const CONTRACT_INPUT_KEYS = new Set(['name', 'type', 'required'])

/**
 * 解析契约文件文本 —— 带严格键校验
 *
 * @param raw   contract.yaml 的文本
 * @param path  文件路径（只用于错误提示）
 */
export function parseScenarioContract(raw: string, path: string): ScenarioContract {
  let doc: unknown
  try {
    doc = parseYaml(raw)
  } catch (e) {
    throw new Error(
      `契约文件不是合法的 YAML: ${path}\n  → ${(e as Error).message}`,
    )
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    throw new Error(`契约文件必须是 YAML 对象: ${path}`)
  }

  const d = doc as Record<string, unknown>
  for (const k of Object.keys(d)) {
    if (!CONTRACT_KEYS.has(k)) {
      throw new Error(
        `契约文件里有未知的键「${k}」: ${path}\n` +
        `  → 允许的键：${[...CONTRACT_KEYS].join('、')}\n` +
        `  → 拼错的键会被静默忽略 = 空承诺（第四十六轮的教训）。`,
      )
    }
  }

  const expectRaw = d['expect']
  if (expectRaw === undefined || expectRaw === null) return {}
  if (typeof expectRaw !== 'object' || Array.isArray(expectRaw)) {
    throw new Error(`契约文件的 expect 段必须是对象: ${path}`)
  }

  const e = expectRaw as Record<string, unknown>
  for (const k of Object.keys(e)) {
    if (!EXPECT_KEYS.has(k)) {
      throw new Error(
        `契约文件的 expect 段里有未知的键「${k}」: ${path}\n` +
        `  → 允许的键：${[...EXPECT_KEYS].join('、')}`,
      )
    }
  }

  const out: NonNullable<ScenarioContract['expect']> = {}

  if (e['steps'] !== undefined) {
    if (typeof e['steps'] !== 'number' || !Number.isInteger(e['steps'])) {
      throw new Error(`契约的 steps 必须是整数: ${path}`)
    }
    out.steps = e['steps']
  }

  if (e['outputs'] !== undefined) {
    if (!Array.isArray(e['outputs'])) {
      throw new Error(`契约的 outputs 必须是数组: ${path}`)
    }
    out.outputs = e['outputs'].map((raw2, idx) => {
      if (!raw2 || typeof raw2 !== 'object') {
        throw new Error(`契约的 outputs[${idx}] 必须是对象: ${path}`)
      }
      const o = raw2 as Record<string, unknown>
      for (const k of Object.keys(o)) {
        if (!CONTRACT_OUTPUT_KEYS.has(k)) {
          throw new Error(
            `契约的 outputs[${idx}] 里有未知的键「${k}」: ${path}\n` +
            `  → 允许的键：${[...CONTRACT_OUTPUT_KEYS].join('、')}`,
          )
        }
      }
      if (typeof o['name'] !== 'string' || !o['name']) {
        throw new Error(`契约的 outputs[${idx}] 缺少 name: ${path}`)
      }
      const item: {
        name: string
        kind?: 'json' | 'text' | 'docx'
        preview?: boolean
        file?: boolean
      } = { name: o['name'] }
      if (o['kind'] !== undefined) item.kind = o['kind'] as 'json' | 'text' | 'docx'
      if (o['preview'] !== undefined) item.preview = Boolean(o['preview'])
      if (o['file'] !== undefined) item.file = Boolean(o['file'])
      return item
    })
  }

  if (e['inputs'] !== undefined) {
    if (!Array.isArray(e['inputs'])) {
      throw new Error(`契约的 inputs 必须是数组: ${path}`)
    }
    out.inputs = e['inputs'].map((raw2, idx) => {
      if (!raw2 || typeof raw2 !== 'object') {
        throw new Error(`契约的 inputs[${idx}] 必须是对象: ${path}`)
      }
      const o = raw2 as Record<string, unknown>
      for (const k of Object.keys(o)) {
        if (!CONTRACT_INPUT_KEYS.has(k)) {
          throw new Error(
            `契约的 inputs[${idx}] 里有未知的键「${k}」: ${path}\n` +
            `  → 允许的键：${[...CONTRACT_INPUT_KEYS].join('、')}`,
          )
        }
      }
      if (typeof o['name'] !== 'string' || !o['name']) {
        throw new Error(`契约的 inputs[${idx}] 缺少 name: ${path}`)
      }
      // ★ 第三十五轮：新增 'dir'
      if (!['file', 'text', 'enum', 'dir', 'files'].includes(String(o['type']))) {
        throw new Error(
          `契约的 inputs[${idx}].type 必须是 file/text/enum/dir/files 之一: ${path}`,
        )
      }
      return {
        name: o['name'],
        type: o['type'] as 'file' | 'text' | 'enum' | 'dir' | 'files',
        required: o['required'] === undefined ? undefined : Boolean(o['required']),
      }
    })
  }

  if (e['usesForeach'] !== undefined) out.usesForeach = Boolean(e['usesForeach'])
  if (e['hasBusinessRules'] !== undefined) {
    out.hasBusinessRules = Boolean(e['hasBusinessRules'])
  }
  if (e['guardMode'] !== undefined) {
    const m = String(e['guardMode'])
    if (!['preserve', 'none', 'ratio'].includes(m)) {
      throw new Error(
        `契约的 guardMode 必须是 preserve/none/ratio 之一: ${path}\n` +
        `  → 实际收到：${m}`,
      )
    }
    out.guardMode = m as 'preserve' | 'none' | 'ratio'
  }

  return { expect: out }
}

// ─────────────────────────────────────────────────────────────
// 单条契约检查的结果
// ─────────────────────────────────────────────────────────────

export interface ContractViolation {
  /** 违反了哪条契约（给人看的） */
  rule: string
  /** 具体说明 */
  detail: string
  /** 严重级：error = 必修；warn = 需要看一眼 */
  level: 'error' | 'warn'
  /**
   * ★★★★ 违规的作用域 —— 决定它在哪儿被拦下 ★★★★
   *
   * ★★★ 为什么必须区分：
   *   两类违规的性质完全不同：
   *     - `product`：产品**自己**就该拦下的（界面会出现英文 id、
   *       界面文案出现技术术语、声明了却没人产出）
   *       → **加载期就报错** —— 场景包根本进不来。
   *     - `contract`：只与「场景自己声明的期望值」有关
   *       （步骤数是不是 7 个、护栏是不是 preserve）
   *       → 这是**测试期**的断言 —— 产品运行时不需要知道。
   *
   * ★★ 为什么不能让产品也去拦 `contract` 类：
   *   契约是「作者对测试的承诺」，不是「产品运行的前提」。
   *   → 场景改了一步而契约忘了更新 —— 场景**完全能正常工作**，
   *     却因为契约过期而加载失败 = 用户平白不能用。
   *   → 这就是「守卫越权」：它守的东西越界了。
   */
  scope: 'product' | 'contract'
}

export interface ContractResult {
  scenarioId: string
  violations: ContractViolation[]
  /** 通过的检查项数 */
  passed: number
}

/**
 * ★ 契约检查器 —— 一个**零依赖的纯函数**
 *
 * ★★ 为什么要做成纯函数：
 *   - 它要被套件（Node）与未来的其它宿主共用
 *   - 它不碰文件系统、不碰模型 → **每个场景都能秒级验完**
 *   → 加 10 个场景的契约检查耗时仍然是毫秒级
 */
export class ScenarioContractChecker {
  /**
   * 检查一个场景
   *
   * @param loaded  已加载的场景（走产品那条路径加载）
   * @param contract 场景包自己声明的契约（可为 undefined → 只跑通用项）
   */
  static check(
    loaded: LoadedScenario,
    contract?: ScenarioContract,
  ): ContractResult {
    const violations: ContractViolation[] = []
    let passed = 0

    // ★ 默认 scope = 'contract'（只与场景自己声明的期望值有关 → 测试期断言）
    //   需要在**产品加载期**就拦下的，必须显式写 scope: 'product'
    const err = (rule: string, detail: string, scope: 'product' | 'contract' = 'contract'): void => {
      violations.push({ rule, detail, level: 'error', scope })
    }
    const warn = (rule: string, detail: string, scope: 'product' | 'contract' = 'contract'): void => {
      violations.push({ rule, detail, level: 'warn', scope })
    }
    const ok = (): void => {
      passed++
    }

    const m = loaded.manifest
    const scenarioId = m.id

    // ── ① 声明 ↔ 步骤 ↔ 产出物 三方一致 ──────────────────
    //
    // ★★★ 这是第四十六轮审计的核心结论：
    //   「声明、界面、产物三者必须对得上」。
    //   最致命的一类历史上是 `paper-polish` 的 `outputs[]` 缺 `kind: docx`
    //   → 前端反推出**空串** → 模板把空串当成「成功解析」
    //   → 工具拿到空路径 → **Word 回写链路 100% 不可达**。
    //   而 `e2e_docx` 一直是绿的 —— 它**手动传了路径**。
    //
    // ★★★ 所以这里断言的是「**声明能否真的被兑现**」，
    //   而不是「声明长什么样」——
    //   判据是**形态**（有没有对应步骤产出），不是字段名。
    {
      const declaredOutputs = m.outputs ?? []
      const producedOutputs = collectProducedOutputs(loaded)

      // 声明的产出必须真有步骤产出它
      for (const o of declaredOutputs) {
        const produced = producedOutputs.get(o.name)
        if (!produced) {
          // ★★★ 为什么是 warn 而不是 error（第五十轮实测踩到）：
          //   「死声明」在**加载期**已经硬拦了
          //   （manifest-loader.ts 的「产出名必须与某个步骤的 output 一致」）
          //   → 这里只是**独立的第二道防线**，用来防「绕过加载期」的路径。
          //   → 但它**不该**再拦一次加载 ——
          //     守卫越权（守了不该守的东西）会让无辜的场景进不来。
          //   → 降为 warn：测试套件会报，产品加载不拦。
          warn(
            '声明的产出没有步骤产出（死声明）',
            `outputs[] 声明了「${o.name}」，但没有任何步骤的 output 是「${o.name}」。\n` +
            `  → 声明了却没人生产 = 界面显示「结果已保存到：」但点开是空文件。\n` +
            `  → 产出此文件的步骤：${producedOutputs.size > 0 ? [...producedOutputs.keys()].join('、') : '（无）'}`,
          )
        } else {
          ok()
          // 产出物声明了 file → 必须真有步骤把它**写到文件里**
          if (o.file) {
            const writer = findWriterForOutput(loaded, o.name, produced)
            if (!writer) {
              // ★ 同上：这是**第二道防线**（第一道在加载期的产出名校验）
              //   → 降为 warn，不越权拦加载。
              warn(
                '产出物声明了文件但没有步骤把它写出来',
                `outputs[].name = 「${o.name}」声明了 file: ${o.file}，\n` +
                `  但没有任何写文件步骤消费它的内容。\n` +
                `  → 界面会显示一个文件名，用户点开却是「文件不存在」。\n` +
                `  → 写文件步骤必须把内容参数指向产出「${o.name}」的步骤的输出。`,
              )
            } else {
              ok()
            }
          }
        }
      }

      // 步骤产出但没在 outputs[] 声明 → 界面看不到（不是错，但要提示）
      for (const [name, info] of producedOutputs) {
        if (!declaredOutputs.some((o) => o.name === name)) {
          const isInternal = info.stepIds.some((sid) =>
            isInternalStep(loaded, sid),
          )
          if (!isInternal) {
            warn(
              '步骤产出了但没有在 outputs[] 声明',
              `步骤「${info.stepIds.join('、')}」产出了「${name}」，但 outputs[] 里没有它。\n` +
              `  → 界面不会显示这个产出物（如果这是流程内部中间态，可以忽略）。`,
            )
          }
        }
      }
    }

    // ── ② 输入声明 ↔ 界面入口 ────────────────────────────
    //
    // ★ 第四十二轮起，界面完全由 `inputs[]` 声明驱动 →
    //   只要有 inputs[]，界面就有入口。
    //   但要防「声明了输入，界面却没渲染」（渲染层出 bug）。
    {
      const inputs = m.inputs ?? []
      for (const i of inputs) {
        if (!i.name) {
          err('输入声明缺少 name', 'inputs[] 里有一条没有 name。', 'product')
          continue
        }
        if (i.type === 'file') {
          // 文件类输入必须有 accept（否则用户选了才发现不支持）
          if (!i.accept || i.accept.length === 0) {
            warn(
              '文件输入没有声明 accept',
              `inputs[].name = 「${i.name}」是 file 类型但没有 accept →\n` +
              `  → 用户能选到任何格式，选完才发现不支持。`,
            )
          } else {
            ok()
          }
        }
        if (i.type === 'enum') {
          if (!i.choices || i.choices.length === 0) {
            err(
              '枚举输入没有 choices',
              `inputs[].name = 「${i.name}」是 enum 类型但没有 choices → 界面无法渲染。`,
              'product',
            )
          } else {
            ok()
            const def = i.default
            if (def !== undefined && !i.choices.some((c) => c.value === def)) {
              err(
                '枚举输入的默认值不在 choices 里',
                `inputs[].name = 「${i.name}」的 default: ${def}\n` +
                `  → 不在 choices 的取值里 → 界面会渲染成一个「没有选项」的框。`,
                'product',
              )
            } else {
              ok()
            }
          }
        }
      }
    }

    // ── ③ 步骤 label 全部声明中文名 ──────────────────────
    //
    // ★ 第四十七轮的纪律：步骤的中文名之前硬编码在引擎的 `STEP_LABELS` 表里
    //   → 那张表**已经漏了 12 个步骤** → 界面上直接显示英文 id。
    //   → 现在场景包自己声明，引擎只做兜底。
    //
    // ★★★ 为什么这里是 **warn 而不是 error**（第五十轮实测踩到）：
    //   「label 缺失」是**界面层**的瑕疵，不是**执行层**的障碍 ——
    //   引擎跑流程完全不需要 label，而界面**有兜底**（引擎的 STEP_LABELS 表
    //   → 再退回步骤 id）。
    //   → 之前定为 error，结果**加载期就报错**，
    //     连纯逻辑的测试场景（不需要界面）都被拦住 ——
    //     这就是「守卫越权」：它守的东西越界了。
    //   → 降为 warn：提醒场景作者补上，但**不拦加载**。
    //
    // ★ 这里断言「声明了」，不是「中文」——
    //   断言「必须含中文」会挡住合法的英文场景包。
    //   但要断言「不是步骤 id 本身」——那说明作者忘了写 label。
    for (const s of loaded.steps) {
      if (!s.label) {
        warn(
          '步骤没有声明 label',
          `步骤「${s.id}」没有 label → 界面进度上会显示英文 id。\n` +
          `  → 声明方式：label: 读取简历文件`,
        )
      } else if (s.label === s.id) {
        warn(
          '步骤的 label 就是步骤 id',
          `步骤「${s.id}」的 label 与 id 相同 → 等于没声明。`,
        )
      } else {
        ok()
      }
    }

    // ── ④ 界面文案无技术术语 ──────────────────────────────
    //
    // ★ 第四十九轮的纪律：产品原则写着「不用『模型』『后端』『档位』这类术语」，
    //   而实机截图发现**根本没做到**。
    //   → 这里把那条纪律**自动化**：任何场景的可见文案出现技术术语就变红。
    {
      const visibleText = collectVisibleText(m)
      const banned = findBannedTerms(visibleText)
      if (banned.length > 0) {
        err(
          '界面文案出现技术术语',
          `场景「${scenarioId}」的界面文案里出现了：${banned.join('、')}\n` +
          `  → 判据三问：用户能据此做决定吗 / 能理解吗 / 服务于他当前要做的事吗。\n` +
          `  → 三条都否定就删掉（不是折叠）。`,
          'product',
        )
      } else {
        ok()
      }
    }

    // ── ⑤⑤ 声明的约束不许「恒成立」（第五十轮）★★★★★
    //
    // ★★★★ 这是本轮加的最有价值的一条守卫：
    //   「空承诺」不只表现为「字段没人消费」，
    //   还表现为「**约束存在但恒成立**」——
    //   写了 `backends: [cuda, vulkan, metal, cpu]`（全部四个后端）
    //   → 约束**永远不触发** → 但场景作者以为「我做了限制」。
    //
    // ★★ 判据：**排除列表不能等于全部后端**
    //   （排除全部 = 什么都不排除 = 恒成立）
    {
      const excluded = m.excludeBackends
      if (excluded && excluded.length > 0) {
        const ALL: string[] = ['cuda', 'vulkan', 'metal', 'cpu']
        const uniq = [...new Set(excluded)]
        if (uniq.length >= ALL.length) {
          err(
            '排除列表等于全部后端（约束恒成立）',
            `excludeBackends 列了 ${uniq.join('、')} —— 全部四个后端。\n` +
            `  → 排除全部 = 什么都不排除 = 这条约束**永远不触发**。\n` +
            `  → 而场景作者看到它会以为「我做了限制」。\n` +
            `  → 正确写法：只列真正不能用的（如 excludeBackends: [cpu]）。`,
          )
        } else {
          ok()
        }
      }
    }

    // ── ⑥ 场景包自己声明的期望值 ──────────────────────────
    if (contract?.expect) {
      const e = contract.expect

      if (typeof e.steps === 'number' && e.steps !== loaded.steps.length) {
        err(
          '步骤数与契约不符',
          `契约声明 steps: ${e.steps}，实际 ${loaded.steps.length}。\n` +
          `  → 契约是场景的「期望值声明」，对不上说明场景改过了但契约没更新。`,
        )
      } else if (typeof e.steps === 'number') {
        ok()
      }

      if (e.outputs) {
        for (const want of e.outputs) {
          const got = (m.outputs ?? []).find((o) => o.name === want.name)
          if (!got) {
            err(
              '契约声明的产出物不存在',
              `契约要求产出物「${want.name}」，但 outputs[] 里没有。`,
            )
            continue
          }
          ok()
          if (want.kind && got.kind !== want.kind) {
            err(
              '产出物类型与契约不符',
              `产出物「${want.name}」契约要求 kind: ${want.kind}，实际 ${got.kind ?? '（未声明）'}。`,
            )
          }
          if (want.preview === true && !got.preview) {
            err(
              '产出物缺少预览声明',
              `契约要求「${want.name}」有预览，但 outputs[] 里没有 preview 字段。\n` +
              `  → 界面会显示文件名但看不到内容。`,
            )
          }
          if (want.preview === false && got.preview) {
            err(
              '产出物有多余的预览声明',
              `契约要求「${want.name}」无预览，但 outputs[] 声明了 preview: ${got.preview}。`,
            )
          }
          if (want.file === true && !got.file) {
            err(
              '产出物缺少文件名声明',
              `契约要求「${want.name}」落盘成文件，但 outputs[] 里没有 file 字段。`,
            )
          }
        }
      }

      if (e.inputs) {
        for (const want of e.inputs) {
          const got = (m.inputs ?? []).find((i) => i.name === want.name)
          if (!got) {
            err(
              '契约声明的输入不存在',
              `契约要求输入「${want.name}」，但 inputs[] 里没有。`,
            )
            continue
          }
          ok()
          if (got.type !== want.type) {
            err(
              '输入类型与契约不符',
              `输入「${want.name}」契约要求 type: ${want.type}，实际 ${got.type}。`,
            )
          }
          if (want.required !== undefined && Boolean(got.required) !== want.required) {
            err(
              '输入必填性与契约不符',
              `输入「${want.name}」契约要求 required: ${want.required}，实际 ${got.required ? 'true' : 'false'}。`,
            )
          }
        }
      }

      if (e.usesForeach !== undefined) {
        const hasForeach = loaded.steps.some((s) => s.type === 'foreach')
        if (hasForeach !== e.usesForeach) {
          err(
            '是否使用 foreach 与契约不符',
            `契约声明 usesForeach: ${e.usesForeach}，实际 ${hasForeach}。`,
          )
        } else {
          ok()
        }
      }

      if (e.hasBusinessRules !== undefined) {
        const hasRules = collectBusinessRules(loaded).length > 0
        if (hasRules !== e.hasBusinessRules) {
          err(
            '是否有业务规则与契约不符',
            `契约声明 hasBusinessRules: ${e.hasBusinessRules}，实际 ${hasRules}。`,
          )
        } else {
          ok()
        }
      }

      if (e.guardMode !== undefined) {
        // ★★★ 判据是「**生效**的护栏模式」，不是「manifest 里写了什么」★★★
        //
        //   实测踩到：`paper-polish` 没有显式写 `guard.mode`，
        //   但它**走的就是默认的 preserve**（内容守恒对「润色」是不变式）。
        //   → 早期版本断言「声明的模式」，把「没写」当成「没有」→ **假红**。
        //   → 修法：按**生效值**判定 —— 没声明 = preserve（与引擎一致）。
        const modes = collectEffectiveGuardModes(loaded)
        if (modes.length === 0) {
          // ★★★★ 第五十轮：**没有 foreach** → 压根没有「逐项守恒」这条护栏 ★★★★
          //
          //   ★★★ 为什么不能直接报错（那会误导作者）：
          //     内容守恒护栏住在 **foreach** 里（逐项处理时逐项比对长度），
          //     而这个场景是**单个 LLM 步骤** → 不走那条护栏。
          //   → 契约声明 `guardMode` 在这种场景里是**声明了一个不存在的模式**
          //     = 空承诺（第四十七轮的核心判据）。
          //   → 正确做法：**明确告诉作者「这个场景没有这条护栏」**，
          //     并指出契约里那一行该删掉。
          err(
            '这个场景没有 foreach，所以没有「逐项守恒」这条护栏',
            `契约声明了 guardMode: ${e.guardMode}，但这个场景没有任何 foreach 步骤。\n` +
            `  → 内容守恒护栏只在 **foreach** 里生效（逐项处理时比对长度）。\n` +
            `  → 单个 LLM 步骤的场景**不走**这条护栏 → 没有可声明的模式。\n` +
            `  → 请把 contract.yaml 里的 guardMode 那一行删掉。`,
          )
        } else if (!modes.includes(e.guardMode)) {
          err(
            '护栏模式与契约不符',
            `契约声明 guardMode: ${e.guardMode}，实际生效的模式：${modes.join('、') || '（无）'}。`,
          )
        } else {
          ok()
        }
      }
    }

    return { scenarioId, violations, passed }
  }
}

// ─────────────────────────────────────────────────────────────
// 产品加载期的校验（只跑 product 作用域）
// ─────────────────────────────────────────────────────────────

/**
 * ★★★★★ 加载期校验 —— 读契约文件 + 跑检查 ★★★★★
 *
 * ★★ 契约文件**可选**：
 *   没有契约文件的场景仍然跑通用检查（label、技术术语、死声明）——
 *   契约是**渐进增强**，不是准入门槛。
 *
 * ★★ 契约文件**读不到**也不该让场景加载失败：
 *   契约是测试资产，产品的 bundle 里**根本没有它**
 *   （前端 glob 已显式排除）→ 读不到是正常情况。
 */
export function checkLoadedScenarioContract(
  loaded: LoadedScenario,
  contractRaw?: string | null,
): ContractViolation[] {
  let contract: ScenarioContract | undefined
  if (contractRaw) {
    try {
      contract = parseScenarioContract(contractRaw, 'contract.yaml')
    } catch (e) {
      // ★ 契约文件自己坏了 —— 这是**作者**的问题，但不该让产品场景加载失败
      //   （产品 bundle 里根本没有契约文件，读到的都是开发态的）
      //   → 记一条 contract 类违规，让测试套件去报。
      return [
        {
          rule: '契约文件解析失败',
          detail: (e as Error).message,
          level: 'error',
          scope: 'contract',
        },
      ]
    }
  }
  return ScenarioContractChecker.check(loaded, contract).violations
}

/**
 * ★★★★★ 产品加载期校验 —— 只看 `product` 作用域的违规 ★★★★★
 *
 * ★★★★ 为什么必须有这个「过滤」层：
 *   契约违规分两类：
 *     - `product`：界面会出现英文 id / 界面文案有技术术语 /
 *       声明了却没人产出 → **产品必须自己拦下**
 *     - `contract`：只与「场景自己声明的期望值」有关
 *       （步骤数是不是 7 个、护栏是不是 preserve）
 *       → 那是**作者对测试的承诺**，不是产品运行的前提
 *
 * ★★★ 关键区分（为什么不能让产品也拦 contract 类）：
 *   场景改了一步而契约忘了更新 —— 场景**完全能正常工作**，
 *   却因为契约过期而加载失败 = **用户平白不能用**。
 *   → 这就是「守卫越权」：它守的东西越界了。
 *   → 所以：产品只拦 product 类，contract 类由测试套件拦。
 *
 * @param loaded    已加载的场景
 * @param violations 全部违规（由 check 产出）
 * @returns 面向产品的错误信息；没有 product 类违规时返回 null
 */
export function formatProductViolations(
  loaded: LoadedScenario,
  violations: ContractViolation[],
): string | null {
  const productErrors = violations.filter(
    (v) => v.level === 'error' && v.scope === 'product',
  )
  if (productErrors.length === 0) return null

  return (
    `场景「${loaded.manifest.id}」有 ${productErrors.length} 处问题会让界面出问题：\n` +
    productErrors.map((e) => `  - [${e.rule}] ${e.detail}`).join('\n') +
    `\n  → 这些是**界面层**的问题（英文步骤名、技术术语、死声明），` +
    `\n    场景包必须修好才能被界面使用。`
  )
}

// ─────────────────────────────────────────────────────────────
// 收集辅助
// ─────────────────────────────────────────────────────────────

interface ProducedOutputInfo {
  /** 产出它的步骤 id */
  stepIds: string[]
  /** 产出它的步骤里调用过的工具 */
  writers: Array<{ tool: string; stepId: string }>
}

/**
 * 收集「哪些步骤产出了哪些 output 名」
 *
 * ★ 只认**顶层步骤**的 output —— foreach 的 output 是「循环结果数组」，
 *   属于流程内部中间态（第三十轮踩过的坑）。
 */
function collectProducedOutputs(loaded: LoadedScenario): Map<string, ProducedOutputInfo> {
  const map = new Map<string, ProducedOutputInfo>()
  for (const s of loaded.steps) {
    if (!s.output) continue
    const info = map.get(s.output) ?? { stepIds: [], writers: [] }
    info.stepIds.push(s.id)
    if (s.type === 'script') {
      info.writers.push({ tool: s.tool, stepId: s.id })
    }
    map.set(s.output, info)
  }
  return map
}

/**
 * ★★★★★ 找出「谁把这个产出写成了文件」—— 按**数据流可达性**判定 ★★★★★
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【为什么不能用「同一步骤」判定】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★ 实测踩到：`paper-polish` 的 `polished_paper` 产出**分两步**：
 *
 *   ```yaml
 *   - id: assemble_paper
 *     tool: assemble_paper
 *     output: polished_paper        ← 内容在这里产生
 *   - id: export
 *     tool: write_file
 *     args:
 *       content: "{{steps.assemble_paper.value}}"   ← 文件在这里写出
 *   ```
 *
 *   内容生产者 ≠ 文件写入者。
 *   → 「同一步骤」判据会把 `paper-polish` 判成**死声明**（假红）。
 *   → 而这类假红比假绿更坏：它会逼人把两个步骤合并，
 *     破坏「内容聚合与落盘分离」这个正确的结构。
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【三种「可达」形态 —— 实测踩到三种，一种都不能漏】
 * ═══════════════════════════════════════════════════════════════════
 *
 *   ① **自身即写入者**
 *      ```yaml
 *      - id: export_docx
 *        tool: export_docx          ← 这个工具直接写文件
 *        output: docx_rewritten     ← 且它自己就是产出物
 *      ```
 *      → 它的参数里**不会**引用自己 → 早期版本误判成「没人写它」。
 *
 *   ② **分离式**
 *      内容在 A 产生，文件在 B 写出，B 的参数引用 A。
 *
 *   ③ **传导式**
 *      内容在 A 产生 → 经 B 加工 → 由 C 写出。
 *
 * ★★★★ 判据必须是「**路径可达**」而不是「文本存在」——
 *   这是本项目反复踩过的同一个洞的两种形态：
 *     扫描器查「文本存在」，产品需要的是「**这条路径会走到它**」。
 */
function findWriterForOutput(
  loaded: LoadedScenario,
  outputName: string,
  produced: ProducedOutputInfo,
): { tool: string; stepId: string } | null {
  const writerTools = new Set(['write_file', 'export_docx'])

  for (const s of loaded.steps) {
    if (s.type !== 'script') continue
    if (!writerTools.has(s.tool)) continue

    // ── 形态①：写文件步骤自身就是产出物 ──────────────
    //   （export_docx 这一类：工具直接落盘，output 名就是它的产出）
    if (s.output === outputName) return { tool: s.tool, stepId: s.id }

    // ── 形态②③：写文件步骤消费了产出该名的步骤的输出 ──
    const argsText = JSON.stringify(s.args ?? {})
    const reachable = produced.stepIds.some((producerId) => {
      // ② 直接引用：{{steps.<producerId>.value}}
      if (argsText.includes(`steps.${producerId}`)) return true
      // ③ 直接引用输出名：{{polished_paper}}
      if (argsText.includes(outputName)) return true
      return false
    })
    if (reachable) return { tool: s.tool, stepId: s.id }
  }
  return null
}

/**
 * 这个步骤是不是「流程内部中间态」（有下游引用但不在 outputs[] 里）
 */
function isInternalStep(loaded: LoadedScenario, stepId: string): boolean {
  // 判据：它的产出被别的地方引用了 → 是中间态
  const step = loaded.steps.find((s) => s.id === stepId)
  if (!step?.output) return false
  const outName = step.output
  return loaded.steps.some((s) => {
    if (s.id === stepId) return false
    return referencesOutput(s, outName)
  })
}

/** 这个步骤是否引用了某个 output 名（模板或 foreach items） */
function referencesOutput(step: LoadedStepLike, outName: string): boolean {
  const text = JSON.stringify({
    args: step.type === 'script' ? step.args : undefined,
    user: step.type === 'llm' ? step.user : undefined,
    system: step.type === 'llm' ? step.system : undefined,
    items: step.type === 'foreach' ? step.items : undefined,
  })
  return text.includes(outName)
}

type LoadedStepLike = Step & { resolvedPrompt?: string }

/** 收集所有业务规则 */
function collectBusinessRules(loaded: LoadedScenario): Array<{ id: string }> {
  const rules: Array<{ id: string }> = []
  for (const s of loaded.steps) {
    if (s.type === 'llm' && s.businessRules) {
      for (const r of s.businessRules) rules.push({ id: r.id })
    }
    if (s.type === 'foreach') {
      for (const b of s.body) {
        if (b.type === 'llm' && b.businessRules) {
          for (const r of b.businessRules) rules.push({ id: r.id })
        }
      }
    }
  }
  return rules
}

/**
 * ★★★ 收集所有 foreach 的**生效**护栏模式
 *
 * ★★ 判据是「生效值」而不是「manifest 里写了什么」——
 *   引擎的默认是 `preserve`（见 runner.ts 的 checkItemPreserved），
 *   所以「没写」≠「没有」，而是「preserve」。
 *   → 早期版本按声明判定 → 把默认行为误判成缺失（假红）。
 */
function collectEffectiveGuardModes(loaded: LoadedScenario): string[] {
  const modes: string[] = []
  for (const s of loaded.steps) {
    if (s.type === 'foreach') {
      // ★ 与引擎保持一致：mode 为 undefined 时用默认 preserve
      modes.push(s.guard?.mode ?? 'preserve')
    }
  }
  return modes
}

/**
 * ★★ 收集「用户看得见的文案」
 *
 * ★ 范围：`ui.*` / `inputs[].label|hint` / `outputs[].label`
 *   / `capabilities[].text` / `details`
 *   —— 这些是**界面上给用户看的固定文案**。
 *
 * ★★★ **不含 `inputs[].placeholder`** —— 实测踩到：
 *   `resume-rewrite` 的 placeholder 是「例如：后端开发工程师」，
 *   而「后端」恰好在技术术语黑名单里 → **假红**。
 *   → 但 placeholder 是**用户填的示例**，它本来就该是用户世界里的词
 *     （岗位名、姓名、主题…），技术术语黑名单管不着它。
 *   → 真正的判据是「这段文字是产品说的，还是用户说的」。
 */
function collectVisibleText(m: ScenarioManifest): string {
  const parts: string[] = []
  const ui = m.ui ?? {}
  if (ui.tab) parts.push(ui.tab)
  if (ui.title) parts.push(ui.title)
  if (ui.runLabel) parts.push(ui.runLabel)
  if (ui.intro) parts.push(ui.intro)
  if (ui.detailsTitle) parts.push(ui.detailsTitle)
  if (ui.details) parts.push(ui.details)
  for (const i of m.inputs ?? []) {
    if (i.label) parts.push(i.label)
    if (i.hint) parts.push(i.hint)
    // ★ placeholder 不算 —— 见上方注释
    for (const c of i.choices ?? []) if (c.label) parts.push(c.label)
  }
  for (const o of m.outputs ?? []) {
    if (o.label) parts.push(o.label)
    if (o.previewTitle) parts.push(o.previewTitle)
  }
  for (const c of m.capabilities ?? []) parts.push(c.text)
  return parts.join('\n')
}

/**
 * ★★★ 技术术语黑名单
 *
 * ★★ 判据：这些词**普通用户无法据此做决定**。
 *   注意排除那些「确实是用户要用的词」——
 *   比如「Word 文件」「PDF 文件」是用户熟悉的，
 *   而「token」「档位」「后端」「量化」不是。
 *
 * ★★★★ 为什么这个列表**导出**（第五十轮实测踩到）：
 *   错误码白名单的守卫会扫描源码里所有「全大写字符串字面量」，
 *   把它当作「可能的错误码」——
 *   → `TOKEN` / `Q4_K_M` / `GGUF` 被误判成「新引入的错误码」，
 *     而它们根本不是错误码，是**术语黑名单里的词**。
 *   → 守卫因此变红。
 *   ★★ 修法：导出这个列表，让守卫**显式排除**它 ——
 *     而不是把词改名绕开（那是「让守卫闭嘴」，不是解决问题）。
 *   ★★★ 更一般的教训：**同一个字符串在不同语义下不是同一件事** ——
 *     「TOKEN」在错误码语境是码，在术语黑名单语境是词。
 *     → 两边都要知道对方的存在（唯一真相源的另一种形态）。
 */
export const BANNED_TERMS = [
  'token',
  'Token',
  'TOKEN',
  '档位',
  '后端',
  '量化',
  'q4km',
  'Q4_K_M',
  'gguf',
  'GGUF',
  'llama',
  'Llama',
  'schema',
  'Schema',
  'JSON Schema',
  'manifest',
  'Manifest',
  '上下文窗口',
  '推理引擎',
  'KV cache',
  'embedding',
  'prompt',
  'Prompt',
  'temperature',
  'maxTokens',
  '节点',
  '流水线',
]

/**
 * 在文案里找技术术语
 *
 * ★★★ 为什么要**按词边界**匹配，而不是 `includes`：
 *   「模型」本身是术语，但「模式」不是；
 *   而「节点」在「节点地址」这种语境下也可能是正常词。
 *   → 用正则的词边界，避免误伤。
 */
export function findBannedTerms(text: string): string[] {
  const found = new Set<string>()
  for (const term of BANNED_TERMS) {
    // ★ 英文术语按词边界；中文术语直接包含匹配（中文没有词边界概念）
    const isAscii = /^[\x00-\x7F]+$/.test(term)
    const re = isAscii
      ? new RegExp(`(^|[^A-Za-z0-9_])${escapeRegExp(term)}([^A-Za-z0-9_]|$)`, 'i')
      : new RegExp(escapeRegExp(term))
    if (re.test(text)) found.add(term)
  }
  return [...found]
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}
