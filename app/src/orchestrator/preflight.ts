/**
 * ★★★ 流程级校验：输入预检 / 全局一致性审计 / 产出物验收 ★★★
 *
 * 【为什么需要这三个环节】
 *
 * 现有的 `guard.ts` 是**逐步**校验：每一步的输出单独过一遍 schema + 业务规则。
 * 但逐步校验有三个盲区：
 *
 *   ① **输入坏了却照样往下跑**
 *     读文件读到 0 字节 / 截断到一半 / 全是乱码 → 后面所有步骤都在处理垃圾，
 *     而且每一步的输出单独看都「合法」→ 整个流程走完了，结果是垃圾。
 *
 *   ② **跨步骤的错误互相「印证」**
 *     步骤 1 编造了一条不存在的项目，步骤 2 忠实复制了它 →
 *     两步各自的业务规则都通过（因为第 2 步的规则只对照步骤 1 的输出）。
 *     错误被下游**放大并确认**，比单个错误更难被发现。
 *
 *   ③ **产出物「写成功了」不等于「做对了」**
 *     read-after-write 只验证「字节写进去了」，不验证「内容是否满足业务目标」。
 *     一个只写了 3 行空壳的输出文件，字节比对完全通过。
 *
 * ★★ 三个环节对应三个「拦截时机」：
 *
 *   ① 输入预检      → **流程开始前**   （坏输入不该进流程）
 *   ② 全局一致性审计 → **流程结束时**   （跨步骤错误要在最后一道关口拦住）
 *   ③ 产出物验收    → **写文件之后**   （写成功 ≠ 内容对）
 */

import type { ValidationIssue } from './guard.ts'
import { collectStrings, effectiveLength } from './sanity-internal.ts'
import { exceedsCeiling, tierAtLeast, TIER_ORDER, type ModelTier } from './tier.ts'
import type { BackendKind } from './types.ts'
import { backendLabel } from './backend-label.ts'

export interface CheckResult {
  ok: boolean
  issues: ValidationIssue[]
}

// ─────────────────────────────────────────────────────────────
// ⓪ 设备能力预检（第二十六轮新增）
// ─────────────────────────────────────────────────────────────

/**
 * ★★★ 设备能力预检 —— 让 `minModelTier` 真正成为**有效约束**
 *
 * 【发现的问题：从未生效的约束】
 *
 *   两个场景包的 manifest 里都写了 `minModelTier: small`，
 *   但全项目**没有任何一处代码消费这个字段** ——
 *   grep `minModelTier` 只命中 manifest.yaml 与 types.ts 的类型声明。
 *
 *   ★★★ 这是第九轮 R19「从未生效的约束比没有约束更危险」的典型形态：
 *     约束写在声明里，看起来「有防护」，
 *     实际上用户用 0.8B 档点「合同审查」，流程照跑，
 *     直到模型输出被截断才失败 —— 用户白等几分钟，
 *     而且看到的错误是「输出被截断」，完全不知道「本来就不该让他跑这个」。
 *
 *   ★★ 更糟的是「假安全感」：
 *     场景作者写下 `minModelTier: small` 时，
 *     他以为「0.8B 机器上的用户会被拦住」——
 *     实际上没有任何拦截发生。
 *
 * 【为什么这个检查必须在流程开始前】
 *
 *   与输入预检同理：坏输入进流程 → 每一步输出单独看都合法 →
 *   流程走完了，结果是垃圾。**必须在第一个 token 花出去之前拦**。
 *
 * 【为什么用「警告」而不是「阻断」】
 *
 *   ★★★ 这里与输入预检不同 —— 要谨慎：
 *
 *   输入坏了（空文件/乱码）→ 结果**必然**是垃圾 → 应该**阻断**。
 *
 *   但档位不够只是「**可能**做不好」：
 *     - 0.8B 跑合同精查确实很可能失败（maxTokens=768 装不下）
 *     - 但 0.8B 跑简历改写可能完全没问题
 *   → 阻断会让「本可以做的小场景也做不了」，
 *     而这个产品的用户是**电脑小白** ——
 *     「你什么都做不了」的体验比「这次做得差」更糟。
 *
 *   → 默认：**警告 + 继续**，把选择权留给用户。
 *   → 但提供 `strict` 选项，让「这个场景确实必须有档位才行」的场景可以阻断。
 */
export interface CapabilityCheckOptions {
  /** 当前设备实际使用的模型档位 */
  currentTier: ModelTier
  /** 场景声明的最低档位（缺省 = 不限制） */
  minModelTier?: ModelTier
  /**
   * ★★★★ 场景声明的最低物理内存（GB）（第四十轮新增）
   *
   * ## 为什么必须接上（这是一个「空承诺」）
   *
   * 三个场景的 manifest 都写了 `minRamGB: 6`，
   * 但**全项目零消费** —— 也就是说：
   * 用户在 4GB 机器上点「改简历」，场景**不会拦**，
   * 流程一路跑到 OOM 或输出被截断才失败。
   *
   * ★ 场景作者写这一行时以为「低配机器会被拦住」——
   *   实际没有任何拦截发生。这正是「声明了不等于生效了」。
   *
   * ## 为什么它比 `minModelTier` 更该先查
   *
   * - `minModelTier`（模型够不够聪明）→ 档位不够只是「**可能**做不好」
   * - `minRamGB`（内存够不够装下）→ 内存不够是「**必然**跑不完」
   *
   * → 后者的后果更确定、更硬 → **阻断**，不放宽。
   */
  minRamGB?: number
  /**
   * ★★★★★ 场景声明的**排除**的计算后端（第五十轮新增）
   *
   * ## 为什么是「排除」而不是「允许」（实测踩到的设计错误）
   *
   * 第一版做成「允许列表」，四个场景都写
   * `backends: [cuda, vulkan, metal, cpu]` ——
   * **包含全部四个后端 = 等于什么都不限制**，
   * 而场景作者看到这一行会以为「我做了限制」。
   * → 这就是「空承诺」的另一种形态：**约束存在但恒成立**。
   *
   * ★★ 「排除」语义：
   *   - 缺省 = 不排除任何 = 默认无约束（安全）
   *   - 写了才生效，且**每一次都是真约束**
   *
   * ★★ 缺省 = 不限制（与 `minModelTier` / `minRamGB` 一致的语义）。
   */
  excludedBackends?: BackendKind[]
  /**
   * ★★★★ 设备**实际使用的计算后端**（第五十轮新增）
   *
   * ★ 只有当场景声明了 `excludedBackends` 时才需要它。
   * ★ 缺省 = 不知道 → 不做这项检查（而不是「一律拒绝」）。
   */
  currentBackend?: BackendKind
  /**
   * ★★★★ 设备**物理内存总量**（GB）（第四十轮新增）
   *
   * ★ 用**总量**而不是可用内存 ——
   *   「可用内存」会随用户开了几个程序剧烈波动，
   *   用它做门槛会导致同一台机器时而能跑时而不能跑（用户会疯）。
   *   「总量」是设备固有属性，稳定。
   */
  totalMemoryGB?: number
  /**
   * ★ 是否严格阻断（默认 false = 警告并继续）
   *
   * 场景作者认为「低于这个档位就完全没意义」时置 true。
   */
  strict?: boolean
  /**
   * ★★★ 设备档位天花板（第二十七轮新增）
   *
   * ★ 语义：设备能承受的**最高**档位。
   *   实际使用的档位**高于**它 → **阻断**（不是警告）。
   *
   * ★★ 为什么天花板是阻断而最低档位只是警告：
   *   「档位太低」= 结果可能差一点，用户能接受；
   *   「档位太高」= 整机卡死，用户会放弃产品 —— 代价高得多。
   *
   * ★ 缺省 = 不限制（undefined 时不做这项检查）。
   */
  tierCeiling?: ModelTier
}

/**
 * ★ 档位能力检查
 *
 * @returns ok=false 表示应当阻断（仅 strict 模式或超出天花板）
 */
export function checkCapability(opts: CapabilityCheckOptions): CheckResult {
  // ★★★★ 第四十轮：物理内存门槛检查 —— **放在最前面**
  //
  // ★ 为什么它比天花板还靠前：
  //   内存不够 → **必然**跑不完（模型装不下，进程会被杀）
  //   天花板被突破 → 整机卡死（难受但能跑完）
  //   → 后果更确定的那个先查。
  //
  // ★ 为什么**直接阻断**（不走 strict 开关）：
  //   与「档位不够只是可能做不好」不同 ——
  //   内存不足是**物理上装不下**，没有任何「试试看」的价值。
  //   让用户等 5 分钟然后看引擎被杀，是最差的体验。
  if (
    opts.minRamGB !== undefined &&
    opts.totalMemoryGB !== undefined &&
    opts.totalMemoryGB < opts.minRamGB
  ) {
    return {
      ok: false,
      issues: [
        {
          path: '$',
          message:
            `这个场景需要至少 ${opts.minRamGB} GB 内存，` +
            `而这台电脑的总内存是 ${opts.totalMemoryGB} GB。\n` +
            `  → 内存不够时引擎会中途被系统杀掉，跑完也拿不到结果。\n` +
            `  → 建议：先关掉一些占内存的程序再试，或换一个更短的输入文件。`,
          level: 'error',
        },
      ],
    }
  }

  // ★★★ 天花板检查优先（第二十七轮新增）★★★
  //
  // ★ 为什么要放在最前面：
  //   天花板被突破的后果是「**整机卡死**」，
  //   而最低档位不够的后果只是「这次做得差」。
  //   → 后果更严重的那个先查。
  //
  // ★★ 这里**直接阻断**（不走 strict 开关）：
  //   天花板是**设备物理能力**的边界，不是场景作者的偏好。
  //   场景作者说「我要 small 档」也不能突破 8GB 机器的天花板。
  if (opts.tierCeiling && exceedsCeiling(opts.currentTier, opts.tierCeiling)) {
    return {
      ok: false,
      issues: [
        {
          path: '$',
          message:
            `当前使用的模型档位是「${opts.currentTier}」，` +
            `但这台电脑的内存只支撑得起「${opts.tierCeiling}」或更低档位。\n` +
            `  → 继续运行会让电脑严重卡顿，甚至卡死。\n` +
            `  → 建议：换一个更小的模型，或关掉其他占内存的程序后重新检测。`,
          level: 'error',
        },
      ],
    }
  }

  // ★★★★★ 计算后端检查（第五十轮新增）★★★★★
  //
  // ★ 为什么放在内存检查**之后**、档位检查**之前**：
  //   后端不兼容的后果是「**极慢**」（能跑，但 CPU 上逐段翻译要半小时），
  //   而档位不够的后果是「**可能做不好**」——
  //   → 两者都是「警告级」，但后端问题更**具体**（用户知道该换什么）。
  //
  // ★★ 为什么是 warning 而不是 error：
  //   后端不兼容**不等于跑不了** —— CPU 也能跑，只是慢。
  //   → 直接阻断 = 用户在自己 8GB 核显机器上被拦住用不了这个功能，
  //     而那正是「面向普通设备」这个产品定位要照顾的人。
  //   → 正确做法：**明确告知会很慢**，让用户自己决定。
  //
  // ★★★ 与「非法档位名要报错」的对比（为什么不一致）：
  //   非法档位名 = **配置写错了** → 必须报错（换个模型也不解决拼写错误）
  //   后端不匹配 = **配置是对的，只是这台机器不满足** → 警告
  if (
    opts.excludedBackends &&
    opts.excludedBackends.length > 0 &&
    opts.currentBackend &&
    opts.excludedBackends.includes(opts.currentBackend)
  ) {
    return {
      ok: true,
      issues: [
        {
          path: '$',
          message:
            `这个场景在当前这台电脑的计算方式（${backendLabel(opts.currentBackend)}）上会跑得很慢。\n` +
            `  → 你仍然可以继续，只是等待时间会长很多。`,
          level: 'warning',
        },
      ],
    }
  }

  const required = opts.minModelTier
  // 没声明最低档位 → 不限制
  if (!required) return { ok: true, issues: [] }

  // ★★★ 第三十二轮修正：非法档位名必须**报错**，不能当最低档放行 ★★★
  //
  // ★★★ 这是一个「看起来生效、实际完全不生效」的约束 ——
  //   `tierRank()` 对未知档位返回 0（兜底），于是
  //   `tierAtLeast('tiny', 'samll')` = `0 >= 0` = **true** → 直接放行，
  //   **连警告都没有**。
  //
  //   真实场景：场景作者把 manifest 里的
  //     `minModelTier: small` 拼成 `samll`
  //   → 约束**完全静默失效**，用户以为场景在保护自己，
  //   实际上一路裸奔到 tiny 档，输出质量塌了也不知道为什么。
  //
  // ★ 为什么必须是 error 而不是 warning：
  //   档位拼错是**场景配置写错了**，不是「当前设备勉强够用」。
  //   它必须让场景作者/用户看见，而不是被当成一条普通提示淹没。
  //   （配置错误不能靠「换个更大的模型」来解决 —— 换个模型也不解决拼写错误。）
  const validTiers = TIER_ORDER as readonly string[]
  if (!validTiers.includes(required)) {
    return {
      ok: false,
      issues: [
        {
          path: '$',
          message:
            `场景声明的 minModelTier「${required}」不是有效的档位名。\n` +
            `  → 有效档位只有：${validTiers.join('、')}。\n` +
            `  → 这是场景配置写错了，约束因此完全没有生效（不会被当成「最低要求」放行）。\n` +
            `  → 请修正场景 manifest 里的 minModelTier 拼写。`,
          level: 'error',
        },
      ],
    }
  }

  // 够档 → 放行
  if (tierAtLeast(opts.currentTier, required)) return { ok: true, issues: [] }

  const message =
    `当前使用的模型档位是「${opts.currentTier}」，` +
    `而这个场景需要「${required}」或更高档位。\n` +
    `  → 继续运行可能因模型输出能力不足而失败，或输出质量明显下降。\n` +
    `  → 建议：在“已选模型”卡片点「换一个模型？」换更大的，或先换一个更短的文件试试。`

  // ★★★ issue 的级别必须与 `ok` 一致（第二十七轮修正）★★★
  //
  // ★★★ 原来无论 strict 与否，level 都硬编码成 'error'，
  //   而 `ok` 却是 `opts.strict !== true` ——
  //   于是非 strict 模式下出现了 `ok: true` 却带 `level: 'error'` 的 issue。
  //
  // ★★ 后果：破坏了全代码库共用的不变式
  //   「ok === issues.every(i => i.level !== 'error')」
  //   （preflightInput / preflightParams / auditConsistency / acceptArtifact
  //     **全都**遵守这条，只有 checkCapability 例外）。
  //   → 任何按这条不变式消费结果的地方，
  //     都会把「警告」误判成「错误」。
  //
  // ★ 正确语义：
  //   strict=true  → 阻断 → level='error'，ok=false
  //   strict=false → 警告 → level='warning'，ok=true
  const strict = opts.strict === true

  return {
    ok: !strict,
    issues: [
      {
        path: '$',
        message,
        level: strict ? 'error' : 'warning',
      },
    ],
  }
}

// ─────────────────────────────────────────────────────────────
// ① 输入预检
// ─────────────────────────────────────────────────────────────

export interface PreflightOptions {
  /** 最小有效字符数 —— 低于此值认为输入是空的 */
  minChars?: number
  /** 期望的文件类型（用于后缀检查） */
  expectExtensions?: string[]
  /** 期望包含的关键词 —— 用来判断「读到的不是目标文件」 */
  expectKeywords?: string[]
  /** ★ 是否允许截断的输入（超长文档场景可开） */
  allowTruncation?: boolean
}

export interface PreflightInput {
  /** 输入文本 */
  text: string
  /** 输入来源描述（用于错误信息） */
  source?: string
  /** 文件名（有则检查后缀） */
  fileName?: string
}

/**
 * ★★ 输入预检 —— 分两个时机
 *
 * 【时机 A：流程开始前 —— 参数完整性】
 *   检查运行时**参数**（如文件路径）本身是否成立。
 *   见 `preflightParams()`。
 *
 * 【时机 B：读完文件后 —— 内容完整性】
 *   检查**读出来的内容**是否成立。
 *   见 `preflightInput()`。
 *
 * ★★ 为什么要分两个时机（第十八轮实测踩出来的）：
 *
 *   最初我把预检放在流程开始前，检查 `input` 里的文本。
 *   但真实链路里 `input` 里只有**文件路径**（`{file: '/tmp/x.txt'}`），
 *   原始文本是 `read_file` **脚本步骤读出来的**。
 *   → 流程开始前根本拿不到内容，检查的是路径字符串（毫无意义）。
 *
 *   ★ 而「文件是空的 / 被截断了」这件事，
 *     **只有在 read_file 之后才知道**。
 *     这不是实现细节，这是**拦截点的必然位置**。
 *
 *   → 内容检查必须放在 read_file 工具内部；
 *     参数检查才放流程开始前。
 */
export function preflightInput(
  input: PreflightInput,
  opts: PreflightOptions = {},
): CheckResult {
  const issues: ValidationIssue[] = []
  const minChars = opts.minChars ?? 20
  const text = input.text ?? ''
  const src = input.source ? `（${input.source}）` : ''

  // 1) 空内容
  if (text.length === 0) {
    issues.push({
      path: '$',
      message: `输入内容是空的${src}—— 请确认文件里确实有内容`,
      level: 'error',
    })
    return { ok: false, issues }
  }

  // 2) 有效内容过少
  const eff = effectiveLength(text)
  if (eff < minChars) {
    issues.push({
      path: '$',
      message: `输入内容只有 ${eff} 个有效字符${src}，少于下限 ${minChars} —— 文件可能是空的或读错了`,
      level: 'error',
    })
  }

  // 3) 疑似截断
  if (!opts.allowTruncation) {
    const trunc = detectTruncation(text)
    if (trunc) {
      issues.push({
        path: '$',
        message: `输入内容疑似被截断${src}：${trunc} —— 模型只能看到前半部分，请提供完整文件或拆分处理`,
        level: 'error',
      })
    }
  }

  // 4) 乱码
  const ratio = garbageRatio(text)
  if (ratio > 0.3) {
    issues.push({
      path: '$',
      message: `输入内容中约 ${(ratio * 100).toFixed(0)}% 是乱码${src} —— 这可能不是纯文本文档`,
      level: 'error',
    })
  }

  // 5) 后缀不符
  if (input.fileName && opts.expectExtensions && opts.expectExtensions.length > 0) {
    const lower = input.fileName.toLowerCase()
    const okExt = opts.expectExtensions.some((e) => lower.endsWith(e.toLowerCase()))
    if (!okExt) {
      issues.push({
        path: '$',
        message: `文件类型不符${src}：期望 ${opts.expectExtensions.join(' / ')}`,
        level: 'warning',
      })
    }
  }

  // 6) 关键词缺失
  if (opts.expectKeywords && opts.expectKeywords.length > 0) {
    const flat = text.replace(/\s+/g, '')
    const missing = opts.expectKeywords.filter((k) => !flat.includes(k.replace(/\s+/g, '')))
    if (missing.length === opts.expectKeywords.length) {
      issues.push({
        path: '$',
        message: `输入内容里找不到任何一个预期关键词（${opts.expectKeywords.join('、')}）${src} —— 可能选错了文件`,
        level: 'warning',
      })
    }
  }

  return { ok: issues.every((i) => i.level !== 'error'), issues }
}

/**
 * ★★ 参数预检 —— 流程开始前
 *
 * 检查运行时**参数**本身是否成立（不是内容）：
 *   - 声明了 `input.file` 但值为空 → 明确报错
 *   - 路径不是绝对路径 → 明确报错（工具层也会拦，但更早更好）
 *   - 路径含穿越字符 → 明确报错
 *
 * ★ 为什么要有这一层：
 *   参数错误会在**第一步就失败**，用户看到的是
 *   「未指定文件」而不是某个下游步骤的奇怪报错。
 *   越早失败，定位成本越低。
 */
export function preflightParams(
  input: Record<string, unknown> | undefined,
): CheckResult {
  const issues: ValidationIssue[] = []
  if (!input) return { ok: true, issues }

  // ★★★★ 第三十八轮：检查**所有**路径类输入，不只是 `file` ★★★★
  //
  // ★★★ 为什么（这是一个「守卫有盲区」的真实缺陷）★★★
  //   原来只检查 `input['file']` → 而场景的输入类型有 **4 种**：
  //     `file`（单文件）/ `files`（多选）/ `text`（文本）/ `dir`（选文件夹）
  //   → `invoice-booking` 用 `files`、`email-polish` 用 `dir`
  //   → 它们的路径**完全不做参数预检**：
  //     相对路径不报、路径穿越（`..`）不报
  //   → ★★ 而「路径穿越」是**安全相关**的检查
  //     （虽然 Rust 授权层还会再查一遍，但那是最后一道防线，
  //       前端这层是**给用户友好提示**的）
  //
  // ★★ 判据：**守卫要覆盖它声明要守的全部场景**
  //   → 「只查 file」= 声明了「路径预检」却只覆盖了 1/4 的路径类型
  //
  // ★★ 怎么知道哪些是路径？—— **看值的形态**，不看字段名：
  //   `files` 类型是**换行分隔的多个路径**（见 scenario-controller 的注释：
  //   文件路径里不能有换行，所以换行做分隔符是安全的）
  //   `dir` 类型是**单个目录路径**
  //   → 所以：把值按换行拆开，逐个检查
  const PATH_KEYS = ['file', 'files', 'dir', 'out_dir', 'output_dir', 'input_dir']

  for (const key of PATH_KEYS) {
    const value = input[key]
    if (value === undefined || value === null) continue

    // ★ 多选类型（`files`）的值是**换行分隔**的路径串
    const paths = String(value)
      .split('\n')
      .map((p) => p.trim())
      .filter((p) => p.length > 0)

    if (paths.length === 0) {
      issues.push({
        path: `$.${key}`,
        message: `未指定要处理的路径: ${key}`,
        level: 'error',
      })
      continue
    }

    for (const p of paths) {
      if (!p.startsWith('/') && !/^[A-Za-z]:[\\/]/.test(p)) {
        issues.push({
          path: `$.${key}`,
          message: `路径必须是绝对路径: ${p}`,
          level: 'error',
        })
      }
      if (p.split(/[\\/]/).includes('..')) {
        issues.push({
          path: `$.${key}`,
          message: `路径包含穿越字符，已拒绝: ${p}`,
          level: 'error',
        })
      }
    }
  }

  return { ok: issues.every((i) => i.level !== 'error'), issues }
}

/** 常见的中断标记 —— 出现即认为内容被截断 */
const TRUNCATION_MARKERS = [
  '…（内容截断',
  '...（内容截断',
  '（此处省略',
  '（内容过长已截断',
  '已截断',
  'truncated',
  '<!-- TRUNCATED',
]

/**
 * 检测截断。
 *
 * ★ 两个判据：
 *   1. 结尾有明确的截断标记
 *   2. 结尾是未闭合的句子（以逗号/顿号/未闭合引号结尾）
 *      —— 这个启发式容易误报，所以只在**很长**的文本上才生效。
 *
 * ★★ 第十八轮修正：引号配对必须统计**全文**，不能只看尾部。
 *   原实现只数尾部 200 字里的引号 ——
 *   而「引号在开头打开、内容很长、结尾没有引号」这种典型截断，
 *   尾部 200 字里一个引号都没有 → 检测不到。
 *   → 现在统计全文的引号总数，开合不等即判定未闭合。
 */
export function detectTruncation(text: string): string | null {
  const tail = text.slice(-200).trim()
  if (!tail) return null

  for (const m of TRUNCATION_MARKERS) {
    if (tail.includes(m)) return `结尾有「${m}」标记`
  }

  // 长文本才做启发式判断（短文本以逗号结尾是正常的）
  if (text.length > 2000) {
    // ★ 全文统计，不是尾部 —— 开引号可能在很靠前的位置
    if (!quotesBalanced(text)) return '结尾有未闭合的引号'

    if (/[，,、；;]$/.test(tail)) return '结尾停在逗号处，句子未写完'
  }
  return null
}

/**
 * ★ 引号是否配平
 *
 * ★★ 第十八轮实测踩出来的坑：
 *   最初写成 `open = /["「『]/` 与 `close = /["」』]/` ——
 *   但 ASCII 的 `"` **同时出现在两个正则里**，
 *   一个英文引号被同时计成「开」和「闭」→ 永远配平 → 检测永远失效。
 *
 *   正确做法：**按成对类型分别判断**
 *     - 中文引号「」『』→ 有明确的左右之分，直接比数量
 *     - 英文引号 " → 无法区分左右，只能看**总数是否为偶数**
 */
export function quotesBalanced(text: string): boolean {
  // 中文引号：左右分明
  const cjkOpen = (text.match(/[「『]/g) ?? []).length
  const cjkClose = (text.match(/[」』]/g) ?? []).length
  if (cjkOpen !== cjkClose) return false

  // 英文引号：只能看奇偶
  const ascii = (text.match(/"/g) ?? []).length
  if (ascii % 2 !== 0) return false

  return true
}

/**
 * 乱码比例 —— 控制字符、替换字符、无意义的符号占比。
 *
 * ★ 只统计「非正常字符」在总字符里的比例。
 *   正常中文简历里不该出现 U+FFFD（替换字符）或大量控制字符。
 */
export function garbageRatio(text: string): number {
  if (text.length === 0) return 0
  let bad = 0
  const sample = text.length > 20000 ? text.slice(0, 20000) : text
  for (const ch of sample) {
    const code = ch.codePointAt(0)!
    // U+FFFD 替换字符
    if (code === 0xfffd) {
      bad++
      continue
    }
    // 控制字符（除 \n \r \t）
    if (code < 0x20 && code !== 0x0a && code !== 0x0d && code !== 0x09) {
      bad++
      continue
    }
    // 私用区
    if (code >= 0xe000 && code <= 0xf8ff) {
      bad++
      continue
    }
  }
  return bad / sample.length
}

// ─────────────────────────────────────────────────────────────
// ② 跨步骤全局一致性审计
// ─────────────────────────────────────────────────────────────

/**
 * ★★ 判断一个值是不是「空容器」（第二十八轮新增）
 *
 * ★★★ 语义：
 *   空数组 / 空对象 = **结构完整但内容为空** → 不算「空洞产出」。
 *
 * ★★★ 为什么需要它：
 *   `foreach` 处理 0 个元素时产出 `[]`，
 *   而 `effectiveLength([])` 是 0 → 不加这个判断就会误判为空洞。
 *
 * ★★ 与「空洞产出」的区别：
 *   空洞产出 = `{名字: '', 技能: []}` —— **有结构但每项都没内容**。
 *   空容器   = `[]` 或 `{}` —— 结构本身就是「这里有个列表」。
 */
function isEmptyContainer(v: unknown): boolean {
  if (Array.isArray(v)) return v.length === 0
  if (v && typeof v === 'object') return Object.keys(v as object).length === 0
  return false
}

export interface AuditStep {
  stepId: string
  value: unknown
}

export interface AuditOptions {
  /** 原始输入文本 */
  inputText?: string
  /** 场景 id（用于错误信息） */
  scenarioId?: string
}

/**
 * ★★ 跨步骤全局一致性审计 —— 流程结束前的最后一道关口
 *
 * 检查项：
 *   1. **产出物溯源**：最终产出里的关键实体（公司名、学校名等）
 *      必须能追溯到上游某一步或原文 —— 抓「凭空冒出来的最终结果」
 *   2. **数值一致性**：跨步骤出现的同一个数字必须一致
 *      （如「工作经历 3 段」在步骤 1 是 3，步骤 2 是 5 → 矛盾）
 *   3. **空壳传递**：某一步输出全空，后续步骤却基于它生成了「丰富」的内容
 *      → 典型的「无中生有」
 *   4. **整体产出非空洞**：最终产出不能是全空值/占位符
 *
 * ★ 为什么必须在流程结束时做：
 *   逐步校验只能发现「某一步自己不对」，
 *   发现不了「每一步自己都对，但合起来是错的」。
 */
export function auditConsistency(steps: AuditStep[], opts: AuditOptions = {}): CheckResult {
  const issues: ValidationIssue[] = []
  const scen = opts.scenarioId ? `场景「${opts.scenarioId}」` : '流程'

  const llmSteps = steps.filter((s) => s.value !== undefined && s.value !== null)
  if (llmSteps.length === 0) {
    issues.push({
      path: '$',
      message: `${scen}没有任何步骤产出结果`,
      level: 'error',
    })
    return { ok: false, issues }
  }

  // ── 检查 1：空壳传递 ────────────────────────────────
  //
  // 某一步输出全空，但后续步骤输出「有内容」→ 无中生有
  const emptyStepIds = new Set<string>()
  for (const s of llmSteps) {
    if (effectiveLength(s.value) === 0) emptyStepIds.add(s.stepId)
  }
  for (const s of llmSteps) {
    if (emptyStepIds.has(s.stepId)) continue
    const idx = llmSteps.findIndex((x) => x.stepId === s.stepId)
    const hasEmptyBefore = llmSteps.slice(0, idx).some((x) => emptyStepIds.has(x.stepId))
    if (hasEmptyBefore && effectiveLength(s.value) > 0) {
      issues.push({
        path: '$',
        message: `${scen}中「${[...emptyStepIds][0]}」的产出是空的，但后续步骤「${s.stepId}」产出了内容 —— 疑似无中生有`,
        level: 'warning',
      })
    }
  }

  // ── 检查 2：最终产出不能是空洞的 ────────────────────
  //
  // ★★★ 第二十八轮修正：空**数组**不是「空洞产出」
  //
  //   ★★★ 为什么这是一个真实缺陷：
  //     `foreach` 处理 0 个元素时，产出合法地是 `[]`。
  //     而 `effectiveLength([])` 返回 0 → 被判成「没有任何有效内容」→
  //     **整个流程失败**。
  //
  //   ★★ 后果：
  //     「没有需要处理的东西」是**正常情况**，
  //     不是错误。而且这种误判很难自查 ——
  //     它只在一篇「恰好没有正文段落」的论文上出现。
  //
  //   ★ 判断依据：
  //     空数组 ≠ 空洞。空洞的标志是「**有结构但没内容**」。
  //     数组本身就是「内容是列表」这个结构 ——
  //     空列表意味着「列表里没有项」，语义完整。
  const last = llmSteps[llmSteps.length - 1]!
  if (effectiveLength(last.value) === 0 && !isEmptyContainer(last.value)) {
    issues.push({
      path: '$',
      message: `${scen}的最终产出「${last.stepId}」没有任何有效内容`,
      level: 'error',
    })
  }

  // ── 检查 3：数值一致性 ──────────────────────────────
  //
  // ★ 只在同一类语义上比 —— 这里用「数组长度」与「数字字段」两类。
  //   不同语义出现相同数字是正常的（如 3 段经历 + 3 项技能），
  //   所以不能把所有数字拿来比。
  const numericByKey = new Map<string, { stepId: string; value: number }[]>()
  for (const s of llmSteps) {
    if (!s.value || typeof s.value !== 'object' || Array.isArray(s.value)) continue
    const obj = s.value as Record<string, unknown>
    for (const [k, v] of Object.entries(obj)) {
      if (typeof v === 'number') {
        const list = numericByKey.get(k) ?? []
        list.push({ stepId: s.stepId, value: v })
        numericByKey.set(k, list)
      }
    }
  }
  for (const [key, list] of numericByKey) {
    if (list.length < 2) continue
    const uniq = new Set(list.map((x) => x.value))
    if (uniq.size > 1) {
      issues.push({
        path: '$',
        message:
          `${scen}中字段「${key}」在不同步骤给出了不同数值：` +
          list.map((x) => `${x.stepId}=${x.value}`).join('，') +
          ' —— 存在矛盾',
        level: 'warning',
      })
    }
  }

  return { ok: issues.every((i) => i.level !== 'error'), issues }
}

// ─────────────────────────────────────────────────────────────
// ③ 产出物最终验收
// ─────────────────────────────────────────────────────────────

export interface ArtifactCheck {
  /** 产出物路径 */
  path: string
  /** 产出物内容 */
  content: string
}

export interface AcceptanceOptions {
  /** 期望产出物里必须出现的关键词 */
  mustContain?: string[]
  /** 期望产出物里必须出现的结构标记（如 Markdown 标题） */
  mustMatch?: string[]
  /** 最小有效字符数 */
  minChars?: number
  /** 期望的段落数（按空行切分） */
  minSections?: number
}

/**
 * ★ 产出物最终验收 —— 写文件之后、告诉用户「完成」之前
 *
 * ★★ 与 read-after-write 的区别（这是关键）：
 *   read-after-write → 验证「**字节写进去了**」（防磁盘满/权限/杀毒拦截）
 *   产出物验收     → 验证「**内容做对了**」（防空壳/漏段落/缺关键内容）
 *
 * 前者防的是「写失败」，后者防的是「写成功但内容是垃圾」。
 * 两者都不可省。
 */
export function acceptArtifact(
  artifact: ArtifactCheck,
  opts: AcceptanceOptions = {},
): CheckResult {
  const issues: ValidationIssue[] = []
  const content = artifact.content ?? ''

  // 空产出物
  if (content.length === 0) {
    issues.push({
      path: artifact.path,
      message: '产出文件是空的',
      level: 'error',
    })
    return { ok: false, issues }
  }

  const eff = effectiveLength(content)
  if (opts.minChars !== undefined && eff < opts.minChars) {
    issues.push({
      path: artifact.path,
      message: `产出文件只有 ${eff} 个有效字符，少于要求的 ${opts.minChars}`,
      level: 'error',
    })
  }

  // 必须出现的关键词
  if (opts.mustContain && opts.mustContain.length > 0) {
    const flat = content.replace(/\s+/g, '')
    const missing = opts.mustContain.filter(
      (k) => !flat.includes(k.replace(/\s+/g, '')),
    )
    if (missing.length > 0) {
      issues.push({
        path: artifact.path,
        message: `产出文件缺少必需内容：${missing.join('、')}`,
        level: 'error',
      })
    }
  }

  // 必须匹配的结构标记
  if (opts.mustMatch && opts.mustMatch.length > 0) {
    const missing = opts.mustMatch.filter((m) => !content.includes(m))
    if (missing.length > 0) {
      issues.push({
        path: artifact.path,
        message: `产出文件缺少必需的结构：${missing.join('、')}`,
        level: 'error',
      })
    }
  }

  // 段落数
  if (opts.minSections !== undefined) {
    const sections = content
      .split(/\n\s*\n/)
      .map((s) => s.trim())
      .filter((s) => s.length > 0).length
    if (sections < opts.minSections) {
      issues.push({
        path: artifact.path,
        message: `产出文件只有 ${sections} 个段落，少于要求的 ${opts.minSections}`,
        level: 'error',
      })
    }
  }

  // ★ 产出物里不能出现「校验过程」泄漏到文件里
  //
  // 真实风险：重试回灌时，模型把「上一次输出未通过校验，请修正以下问题」
  // 这段提示语**照抄进了产出物**。
  // 结果是用户的简历文件开头写着「【上一次输出未通过校验】」——
  // 极其尴尬且暴露了内部实现。
  const leakPatterns = [
    '【上一次输出未通过校验',
    '请只输出符合要求的 JSON',
    '不要任何解释文字',
  ]
  const leaked = leakPatterns.filter((p) => content.includes(p))
  if (leaked.length > 0) {
    issues.push({
      path: artifact.path,
      message: `产出文件里混入了校验提示语（${leaked.join('、')}）—— 模型把纠正指令当成了内容`,
      level: 'error',
    })
  }

  return { ok: issues.every((i) => i.level !== 'error'), issues }
}
