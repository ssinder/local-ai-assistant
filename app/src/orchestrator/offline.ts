/**
 * ★★★★★ 离线能力边界 —— 把「数据不出本机」从口号变成代码里的不变量 ★★★★★
 *
 * 【为什么这个模块必须存在】
 *
 * 用户提的原始要求里有一条最硬：
 *   「完全使用本地模型离线使用」
 *
 * ★★ 而「离线」如果只写在文档里，是**无法验证**的承诺。
 *   任何人（包括以后的我们自己）在加一个新功能时，
 *   随手加一句 `fetch('https://api.example.com/...')`，
 *   用户的简历内容就上去了 —— 而且不会有任何报错。
 *
 * ★★ 所以这里把「离线」变成**三条可执行的不变量**：
 *
 *   ① **端点不变量**：所有 LLM 请求的目标必须是**回环地址**。
 *      非回环地址 → 构造 LLMClient 时就抛错，不是运行时才发现。
 *
 *   ② **工具不变量**：`local-only` 场景里不允许出现有网络能力的工具。
 *      场景加载时校验，违规直接拒绝加载。
 *
 *   ③ **代理不变量**：本地请求**绝不能走系统代理**。
 *      这一条最容易被忽略，也最危险 ——
 *      见下面 `PROXY_LEAK` 的说明。
 *
 * 【PROXY_LEAK —— 一个真实存在、且后果严重的泄漏路径】
 *
 *   Rust 侧的 `reqwest` **默认读取环境变量** `HTTP_PROXY` / `HTTPS_PROXY`。
 *   如果用户（或公司 IT）在系统里配了代理，
 *   一条发往 `http://127.0.0.1:8080/v1/chat/completions` 的请求
 *   —— 里面装着用户的**完整简历原文** ——
 *   会被**转发给那台代理服务器**。
 *
 *   这不是理论问题：
 *   - 公司强制代理的办公环境非常普遍；
 *   - Clash / Surge / v2ray 这类工具在开发者机器上极常见；
 *   - 而本项目面向的是**电脑小白**，他们往往就是公司发的机器。
 *
 *   所以：本地请求必须显式 `no_proxy()`。
 *
 * 【诚实边界 —— 我们不承诺做不到的事】
 *
 *   「完全离线」在**推理与数据处理**上是成立的：
 *     - 简历原文、合同原文 → 只在本机内存与本机磁盘
 *     - 模型推理 → 在用户自己的 CPU/GPU 上
 *     - 本应用不采集任何遥测（没有这个代码路径）
 *
 *   但下面这些**确实需要联网**，必须如实告诉用户：
 *     - 首次使用需要下载模型文件（当前是用户手动下载）
 *     - 如果将来做应用内下载/更新，那一步必然联网
 *
 *   把这些说清楚，比笼统宣称「100% 离线」更有价值 ——
 *   后者一旦被打破，用户的信任就没了。
 */

// ★ 共享判定表 —— 与 Rust 侧共用同一份验收基准（第二十轮新增）
import { checkLoopbackVerdictTable } from './loopback-table.ts'

// ─────────────────────────────────────────────────────────────
// 端点判定
// ─────────────────────────────────────────────────────────────

/**
 * ★★★ 判断一个主机名/地址是不是**回环地址**
 *
 * ★ 覆盖范围：
 *   - `127.0.0.0/8` 全部（不是只有 127.0.0.1）——
 *     有人会监听 127.0.0.2，语义上同样是本机
 *   - `localhost`（含大写，含尾点 `localhost.`）
 *   - `::1` / `[::1]`（IPv6 回环）
 *   - `0.0.0.0` **不算**回环 —— 它是「监听所有网卡」，
 *     指向它等于指向本机的某个不确定网卡地址
 */
export function isLoopbackHost(host: string): boolean {
  let h = host.trim().toLowerCase()
  if (!h) return false

  // 去掉 IPv6 的方括号
  if (h.startsWith('[') && h.endsWith(']')) {
    h = h.slice(1, -1)
  }
  // 去掉 FQDN 尾点
  if (h.endsWith('.') && h.length > 1) {
    h = h.slice(0, -1)
  }

  if (h === 'localhost') return true
  if (h === '::1' || h === '0:0:0:0:0:0:0:1') return true

  // IPv4 回环段
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h)
  if (m) {
    const octets = m.slice(1).map((x) => Number(x))
    if (octets.some((n) => n > 255)) return false
    // ★ 前导零不是合法 IP 写法（`127.000.000.001`）——
    //   第二十轮：Rust 侧拒绝、TS 侧放行，是一处真实的口径分裂。
    if (m.slice(1).some((x) => x.length > 1 && x.startsWith('0'))) return false
    return octets[0] === 127
  }

  return false
}

/** 端点判定结果 */
export interface EndpointPolicy {
  /** 是否允许访问 */
  allowed: boolean
  /** 判定依据（面向开发者/日志） */
  reason: string
  /** 归一化后的主机部分 */
  host: string
}

/**
 * ★★★ 判定一个 URL 是否是**允许的本地端点**
 *
 * @param url 完整 URL 或裸 host:port
 */
export function classifyEndpoint(url: string): EndpointPolicy {
  const raw = (url ?? '').trim()
  if (!raw) {
    return { allowed: false, reason: '地址为空', host: '' }
  }

  let host = raw
  let scheme = ''

  // 带 scheme 的 URL
  const m = /^[a-z][a-z0-9+.-]*:\/\/(.+)$/i.exec(raw)
  if (m) {
    scheme = raw.slice(0, raw.indexOf('://')).toLowerCase()
    host = m[1]!
    // 去掉 path/query/fragment
    const cut = host.search(/[/?#]/)
    if (cut >= 0) host = host.slice(0, cut)
    // 去掉 userinfo@（`user:pass@host` 形式）——
    // ★ 注意必须用 rsplit：`http://a@b@host` 的真实主机是 `host`。
    const at = host.lastIndexOf('@')
    if (at >= 0) host = host.slice(at + 1)

    // ★★★ 提取主机名 —— 第二十轮重写，与 Rust 版 `is_loopback_url` 逐条对齐
    if (host.startsWith('[')) {
      // IPv6 字面量：方括号内是完整地址，端口在 `]` 之后
      const close = host.indexOf(']')
      if (close < 0) {
        return { allowed: false, reason: 'IPv6 地址的方括号没有闭合', host }
      }
      host = host.slice(0, close + 1)
    } else if ((host.match(/:/g) ?? []).length >= 2) {
      // ★ 裸 IPv6（无方括号）—— 整个 host 就是地址。
      //   `::1` 有 2 个冒号；`::1:8080` 有 3 个。
      //   → **不能**按「最后一个冒号后是端口」切，否则 `::1` 会被切成 `:`。
      //   （此前 TS 侧正是这么切的，导致 `http://::1` 被判成非回环，
      //     而 `http://::1:8080` 被判成回环 —— 自相矛盾。）
    } else {
      // 非 IPv6：最后一个 `:` 之后是端口
      const colon = host.lastIndexOf(':')
      if (colon >= 0) host = host.slice(0, colon)
    }
  } else {
    // 裸 host 或 host:port —— ★ 没有协议头一律不认（与 Rust 版一致）
    return {
      allowed: false,
      reason: '地址缺少协议头（http:// 或 https://）',
      host,
    }
  }

  if (scheme && scheme !== 'http' && scheme !== 'https') {
    return {
      allowed: false,
      reason: `协议「${scheme}」不是本地模型服务用的 http/https`,
      host,
    }
  }

  if (isLoopbackHost(host)) {
    return { allowed: true, reason: '回环地址 —— 本机', host }
  }

  return {
    allowed: false,
    reason: `不是本机地址（${host}）—— 离线模式下禁止访问外网`,
    host,
  }
}

/**
 * ★★★ 断言一个端点是允许的本地端点，否则抛错
 *
 * ★ 抛错而不是返回布尔值：
 *   布尔值容易被调用方忽略掉（`if (!ok) { /* 继续跑 *\/ }`），
 *   而这里要的是**立即中止**。
 */
export function assertLoopbackEndpoint(url: string): void {
  const p = classifyEndpoint(url)
  if (!p.allowed) {
    throw new Error(
      `离线模式禁止访问非本机地址：${url}\n` +
      `  原因：${p.reason}\n` +
      `  → 本应用的模型推理只允许连本机的 llama-server（127.0.0.1 / localhost）。`,
    )
  }
}

/**
 * ★★★★ 自检：TS 侧判定必须与共享判定表逐格一致
 *
 * ★★★ 这是第二十轮的核心防线。
 *   此前 Rust 侧与 TS 侧**注释写着「语义一致」，实现却不一致** ——
 *   而且两边的测试**都是绿的**。
 *   → 因为两边各测各的，没有共享的验收基准。
 *
 * ★ 现在的做法：判定表只有一份（`loopback-table.ts`），
 *   两边各自实现、但**都跑同一张表**。
 *   任何一边改出口径而忘了另一边，测试立刻红。
 *
 * @returns 不一致的条目（空数组 = 全部一致）
 */
export function selfCheckLoopbackVerdictTable(): Array<{
  url: string
  expected: boolean
  actual: boolean
}> {
  return checkLoopbackVerdictTable('TS/offline.ts', (url) => classifyEndpoint(url).allowed)
}

// ─────────────────────────────────────────────────────────────
// 工具网络能力
// ─────────────────────────────────────────────────────────────

/**
 * ★★★ 工具的网络能力等级
 *
 * - `none`：纯本地（读写文件、正则计算…）
 * - `loopback-only`：只能连本机
 * - `network`：能访问外网 —— **在 local-only 场景里禁止出现**
 */
export type ToolNetworkScope = 'none' | 'loopback-only' | 'network'

/**
 * ★★★ 内置工具的网络能力登记表
 *
 * ★ 这是**白名单式**的登记：不在表里的工具一律按 `network` 处理。
 *
 * ★★ 为什么用白名单而不是黑名单：
 *   黑名单（列出「哪些工具能联网」）的问题是新加一个工具时，
 *   开发者忘了加进黑名单 → 工具默认安全 → 泄密。
 *   白名单（列出「哪些工具确定安全」）的问题是新工具需要显式登记 ——
 *   忘了登记 → 默认不安全 → **会被拦住**。
 *
 * ★★ 方向选错，后果就是相反的。这里必须选白名单。
 */
export const TOOL_NETWORK_SCOPE: Record<string, ToolNetworkScope> = {
  read_file: 'none',
  write_file: 'none',
  list_dir: 'none',
  regex_extract: 'none',
  read_json: 'none',
  write_json: 'none',
  // ★ 合同审查工具（第二十一轮新增）—— 纯本地处理，不碰网络
  // ★ 必须显式登记 —— 白名单语义下「忘了登记 = 默认不安全 = 会被拦住」。
  split_contract: 'none',
  scan_contract_rules: 'none',
  collect_flagged_clauses: 'none',
  // ★ 论文润色工具（第二十八轮新增）—— 纯本地处理，不碰网络
  // ★ 必须显式登记 —— 白名单语义下「忘了登记 = 默认不安全 = 会被拦住」。
  split_paper: 'none',
  assemble_paper: 'none',
  // ★ 改动溯源报告（第二十九轮新增）—— 纯本地文本处理，不碰网络
  // ★ 必须显式登记 —— 白名单语义下「忘了登记 = 默认不安全 = 会被拦住」。
  // ★ 这次登记是被真机 e2e **逼出来的**：没登记 → 场景加载直接失败。
  // ★ 这正是白名单语义的价值：新增工具不可能「偷偷联网」。
  build_change_report: 'none',
  // ★ 明确标注：这些工具连本机也是不允许的
  http_get: 'network',
  http_post: 'network',
  download_model: 'network',
  send_email: 'network',
  open_browser: 'network',
}

/** 查一个工具的网络能力（未登记 → 视为 `network`，即最危险） */
export function toolNetworkScope(toolName: string): ToolNetworkScope {
  return TOOL_NETWORK_SCOPE[toolName] ?? 'network'
}

// ─────────────────────────────────────────────────────────────
// 场景级校验
// ─────────────────────────────────────────────────────────────

/** 违规项 */
export interface OfflineViolation {
  stepId: string
  tool: string
  reason: string
}

/** 场景里够格做「离线检查」的最小结构 */
export interface OfflineCheckableScenario {
  id: string
  privacy?: 'local-only' | 'local-with-download'
  steps: Array<{ id: string; type: string; tool?: string }>
}

/**
 * ★★★ 校验一个场景是否真的「离线」
 *
 * ★★★ 规则：
 *   `privacy: local-only` 的场景，**不允许**出现 `network` 级工具。
 *   `privacy: local-with-download` 允许有网络工具（那是它存在的原因）。
 *
 * ★★ 为什么要对**场景**做校验，而不只是对 LLM 端点：
 *   LLM 端点检查只能保证「模型请求不出网」，
 *   但场景里可能有一个 `download_file` 这样的脚本步骤，
 *   它能把用户的简历上传到某个网站 ——
 *   而模型请求完全合规。这条路径是端点检查覆盖不到的。
 */
export function checkScenarioOffline(
  scenario: OfflineCheckableScenario,
): OfflineViolation[] {
  const violations: OfflineViolation[] = []

  // 只有 local-only 才严格；local-with-download 本来就允许下载
  if (scenario.privacy !== 'local-only') return violations

  for (const step of scenario.steps ?? []) {
    if (step.type !== 'script') continue
    const tool = step.tool
    if (!tool) continue

    const scope = toolNetworkScope(tool)
    if (scope === 'network') {
      violations.push({
        stepId: step.id,
        tool,
        reason:
          `场景「${scenario.id}」声明为 local-only（数据不出本机），` +
          `但步骤「${step.id}」使用的工具「${tool}」有外网访问能力。`,
      })
    }
  }

  return violations
}

/**
 * ★★★ 断言场景符合离线声明，否则抛错
 */
export function assertScenarioOffline(
  scenario: OfflineCheckableScenario,
): void {
  const v = checkScenarioOffline(scenario)
  if (v.length > 0) {
    throw new Error(
      `场景「${scenario.id}」的离线声明与实际步骤不符：\n` +
      v.map((x) => `  - 步骤「${x.stepId}」：${x.reason}`).join('\n') +
      `\n  → 要么去掉该步骤，要么把 privacy 改成 local-with-download。`,
    )
  }
}

// ─────────────────────────────────────────────────────────────
// 面向用户的说明
// ─────────────────────────────────────────────────────────────

/**
 * ★★★ 离线能力边界表 —— 面向用户如实说明
 *
 * ★★★ 关键原则：**不夸大**。
 *   只承诺我们**代码层面能保证**的事，
 *   把需要联网的事**单独列出来**。
 *
 * ★★ 竞品的做法（第十四轮调研）：
 *   本地 LLM 应用几乎都在首页写一句「完全离线运行」，
 *   但**从不说明哪些步骤需要联网**。
 *   用户看到的是营销话术，不是边界。
 */
export interface OfflineBoundaryRow {
  /** 功能项 */
  item: string
  /** 是否联网 */
  network: 'never' | 'local-only' | 'yes'
  /** 给用户看的一句话 */
  detail: string
}

/**
 * ★★★ 生成离线能力边界表
 *
 * @param hasModelDownload 当前版本是否内置模型下载功能
 */
export function buildOfflineBoundary(
  hasModelDownload: boolean,
): OfflineBoundaryRow[] {
  const rows: OfflineBoundaryRow[] = [
    {
      item: '简历 / 文档内容',
      network: 'never',
      detail: '只在本机处理，不会被上传到任何服务器',
    },
    {
      item: '模型推理',
      network: 'local-only',
      detail: '在你自己的电脑上运行，连的是本机 127.0.0.1，不经过网络',
    },
    {
      item: '模型文件',
      network: hasModelDownload ? 'yes' : 'never',
      detail: hasModelDownload
        ? '需要联网下载一次（下载后可永久离线使用）'
        : '需要你自己下载模型文件放进「模型」文件夹，之后一直离线',
    },
    {
      item: '使用统计 / 崩溃上报',
      network: 'never',
      detail: '本应用不采集任何统计信息，也不向外发送错误日志',
    },
    {
      item: '结果导出',
      network: 'never',
      detail: '文件保存在你授权的文件夹里',
    },
  ]
  return rows
}

/**
 * ★★★ 隐私承诺文案 —— 一句话版本
 *
 * ★★ 为什么要有「一句话版本」：
 *   边界表是给愿意读的人看的；
 *   首页只放一句话，让不想读的人也能拿到关键信息。
 */
export function buildPrivacyPromise(): string {
  return '你的简历和文档只在这台电脑上处理，不会上传到任何服务器。'
}
