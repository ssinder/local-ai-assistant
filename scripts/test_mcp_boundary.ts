/**
 * ★★★★★ 守卫：MCP 接入的边界不可被绕过（第五十三轮新增）★★★★★
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【要守什么】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★★★ MCP 接入最大的风险不是「做不出来」，而是**「做出来时把安全边界改了」**。
 *
 *   `docs/mcp-evaluation.md` §2.1 定下的原则：
 *   > MCP server 不是沙箱。MCP 只定义「怎么调用工具」，**不保证工具本身安全**。
 *   > 接 MCP 是**扩展能力来源**，不是**转移安全责任**。
 *   > Rust 能力层仍是唯一持权进程。
 *
 * ★ 这条原则是**纸面的**—— 它写在文档里，但代码可以随时偏离。
 *   → 本守卫把原则变成**可执行的判据**。
 *
 * ★★ 三类高危偏离（都能悄悄发生，且不会让任何现有测试变红）：
 *
 *   偏离 ① **新增了一条不经过 permission::Permissions::check() 的读路径**
 *     → MCP 工具读文件时绕过授权检查
 *     → 表现为「MCP 能读到未授权目录的文件」
 *
 *   偏离 ② **暴露了写工具**
 *     → 第一版明确只做只读（写要审批 + 可回滚，见 §2.2）
 *     → 一旦加了 write/delete/exec，MCP 客户端就能改用户文件
 *
 *   偏离 ③ **审计日志开始记路径**
 *     → 隐私不变量：遥测 0 条，**连文件路径都不存**（路径本身会泄露身份）
 *     → MCP 的审计如果记了路径，等于开了一个新的泄露渠道
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【判据设计】
 * ═══════════════════════════════════════════════════════════════════
 *
 *   ★ 核心原则：**守「结构性不变量」，不守「逐行内容」**。
 *     → 逐行比对 = 重构一次就红 → 守卫变噪音 → 没人看。
 *     → 结构性不变量（每个读工具都必须过 check / 工具表里不能有写 / 审计不记路径）
 *       = 怎么改都不假红，真偏离必红。
 */

import { readFileSync, existsSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createAsserter } from './test_assert.ts'

const ROOT = resolve(import.meta.dirname, '..')
const TAURI = join(ROOT, 'app', 'src-tauri')

const asserter = createAsserter()
const check = asserter.check

const mcpPath = join(TAURI, 'src', 'mcp.rs')
const mcpBinPath = join(TAURI, 'src', 'bin', 'mcp-server.rs')

// ─────────────────────────────────────────────────────────────
// §1 MCP 模块存在
// ─────────────────────────────────────────────────────────────

console.log('\n§1 MCP 模块存在')

check('mcp.rs 存在', existsSync(mcpPath), '★ MCP 接入的代码不见了')
check('mcp-server 二进制入口存在', existsSync(mcpBinPath), '★ 没有独立可执行文件 → MCP 客户端拉不起 server')

if (!existsSync(mcpPath) || !existsSync(mcpBinPath)) {
  console.log(`\n${asserter.summary()}`)
  if (asserter.counts.failed > 0) process.exit(1)
  process.exit(0)
}

const mcp = readFileSync(mcpPath, 'utf8')
const mcpBin = readFileSync(mcpBinPath, 'utf8')

// ─────────────────────────────────────────────────────────────
// §2 偏离 ①：每个读工具都必须过 permission 检查
// ─────────────────────────────────────────────────────────────

console.log('\n§2 每个工具都必须过授权检查')

// ★ 列出所有工具实现函数
const toolImpls = [...mcp.matchAll(/fn (t_[a-z_]+)\s*\(/g)].map((m) => m[1]!)
check(
  '找到了工具实现函数',
  toolImpls.length >= 4,
  `实测 ${toolImpls.length} 个 → 工具表与实现可能不同步`,
)

// ★★★ 核心判据：**每个**工具实现里都必须出现授权检查 ★★★
//   → 判据是「逐个工具函数体里有没有 check( / read_file(」
//   → 一个新工具如果忘了过授权，这里立刻红。
for (const fn of toolImpls) {
  // 取出这个函数体（到下一个 `fn ` 为止）
  const start = mcp.indexOf(`fn ${fn}`)
  const rest = mcp.slice(start + 3)
  const nextIdx = rest.indexOf('\n    fn ')
  const body = nextIdx > 0 ? rest.slice(0, nextIdx) : rest.slice(0, 3000)

  const guarded =
    body.includes('self.perms.check(') ||
    body.includes('permission::read_file(') ||
    body.includes('permission::read_binary(')
  check(
    `工具 ${fn} 过了授权检查`,
    guarded,
    `★ 绕过 permission::Permissions::check() = 新增了一条逃逸通道`,
  )
}

// ─────────────────────────────────────────────────────────────
// §3 偏离 ②：不得暴露写工具
// ─────────────────────────────────────────────────────────────

console.log('\n§3 不得暴露写类工具')

// ★ 工具名清单在 TOOLS 数组里
const toolNames = [...mcp.matchAll(/name:\s*"([a-z_]+)"/g)].map((m) => m[1]!)
check('能解析出工具名清单', toolNames.length >= 4, `实测 ${toolNames.length} 个`)

const FORBIDDEN = ['write', 'delete', 'remove', 'exec', 'run', 'move', 'rename', 'mkdir', 'rm']
for (const name of toolNames) {
  const bad = FORBIDDEN.find((f) => name.toLowerCase().includes(f))
  check(
    `工具 ${name} 不是写类`,
    !bad,
    `★ 第一版只做只读（写操作需审批 + 可回滚，见 docs/mcp-evaluation.md §2.2）`,
  )
}

// ★ 更强的一条：整个文件里不该出现「写文件」的调用
check(
  'mcp.rs 没有调用写文件 API',
  !/permission::write_file|permission::write_binary/.test(mcp),
  '★ 一旦调用写 API，MCP 就能改用户文件 → 必须先有审批与回滚机制',
)

// ─────────────────────────────────────────────────────────────
// §4 偏离 ③：审计日志不得记路径
// ─────────────────────────────────────────────────────────────

console.log('\n§4 审计不得记路径')

// ★ 审计结构体只允许三个字段
const auditStruct = mcp.match(/pub struct AuditEntry \{([\s\S]*?)\}/)
check('能找到 AuditEntry 定义', !!auditStruct)
if (auditStruct) {
  const fields = [...auditStruct[1]!.matchAll(/pub\s+(\w+)\s*:/g)].map((m) => m[1]!)
  check(
    'AuditEntry 只有非路径字段',
    fields.every((f) => ['tool', 'ok', 'bytes'].includes(f)),
    `★ 实测字段：${fields.join(', ')} → 出现 path/filename/content 就是泄露渠道`,
  )
}

// ★ 审计写入处不许出现 path 参数
const auditPush = mcp.match(/self\.audit\.push\([\s\S]*?\);/)
check('能找到审计写入处', !!auditPush)
if (auditPush) {
  const block = auditPush[0]
  check(
    '审计写入不含路径',
    !/path|dir|file/i.test(block.replace(/tool:\s*name\.to_string\(\)/, '')),
    '★ 审计里出现路径 → 违反「连文件路径都不存」的隐私不变量',
  )
}

// ─────────────────────────────────────────────────────────────
// §5 授权来源：必须显式，不能默认放开
// ─────────────────────────────────────────────────────────────

console.log('\n§5 授权必须显式')

check(
  'mcp-server 需要 --allow 参数',
  /--allow/.test(mcpBin),
  '★ 没有 --allow → 启动即全盘可读 = 给所有 MCP 客户端发全盘读权限',
)
check(
  'mcp-server 没有 --allow 时拒绝启动',
  /roots\.is_empty\(\)/.test(mcpBin),
  '★ 没给授权目录仍能启动 → 默认权限过大',
)
check(
  'mcp-server 拒绝相对路径',
  /is_absolute\(\)/.test(mcpBin),
  '★ 相对路径会让授权范围变得含糊',
)
check(
  'mcp-server 拒绝不存在的目录',
  /is_dir\(\)/.test(mcpBin),
  '★ 授权一个不存在的目录 → 行为不可预期',
)

// ─────────────────────────────────────────────────────────────
// §6 协议合规
// ─────────────────────────────────────────────────────────────

console.log('\n§6 MCP 协议合规')

check('支持 legacy initialize 握手', /"initialize"/.test(mcp), '★ 一半 MCP 客户端连不上')
check('支持 modern server/discover', /server\/discover/.test(mcp), '★ 新版客户端需要服务发现')
check(
  '不支持的版本回规范定义的错误码',
  /UNSUPPORTED_PROTOCOL_VERSION/.test(mcp) && /-32022/.test(mcp),
  '★ 规范要求用 -32022，客户端要靠它重试',
)
check(
  '输出上限由服务端决定',
  /ABSOLUTE_MAX_CHARS/.test(mcp),
  '★ 上限由调用方决定 → 客户端可以要求 1000 万字符撑爆内存',
)
check(
  'stdout 只输出 JSON-RPC（日志走 stderr）',
  /stderr|eprintln!/.test(mcp),
  '★ 规范要求 server 不得往 stdout 写非 MCP 内容',
)

// ─────────────────────────────────────────────────────────────
// §7 与决策文档一致
// ─────────────────────────────────────────────────────────────

console.log('\n§7 与决策文档一致')

const decisionPath = join(ROOT, 'docs', 'mcp-evaluation.md')
check('MCP 决策文档存在', existsSync(decisionPath))
if (existsSync(decisionPath)) {
  const doc = readFileSync(decisionPath, 'utf8')
  check(
    '决策文档声明了「不接 A2A」',
    /A2A\s*不接|不接 A2A/.test(doc),
    '★ 这条边界要保留在文档里 —— 否则下一个人会顺手把 A2A 也接上',
  )
  check(
    '决策文档声明了「Rust 侧仍是唯一持权进程」',
    /唯一持权|仍是唯一持权|持权/.test(doc),
  )
}

// ─────────────────────────────────────────────────────────────
// §8 反向验证：守卫不是恒成立
// ─────────────────────────────────────────────────────────────

console.log('\n§8 反向验证')

// ★★★ 关键：这个守卫本身必须能被证明是有效的 ★★★
//   → 构造一个「绕过授权的假实现」，看它会不会被抓住
//   → 这是本项目的一贯纪律：每道护栏都要有反向用例

// 模拟：给一个假工具实现，它不调 check
const fakeImpl = `
    fn t_fake_read(&self, args: &Value) -> ToolOutcome {
        let path = PathBuf::from("whatever");
        std::fs::read_to_string(&path).unwrap_or_default()
    }
`
// ★ 把假实现插到真实文件里 → 判据必须抓得到
const probeSource = mcp + fakeImpl
const probeFns = [...probeSource.matchAll(/fn (t_[a-z_]+)\s*\(/g)].map((m) => m[1]!)
const fakeFn = probeFns.find((n) => n === 't_fake_read')
check('探针：假工具函数被识别', !!fakeFn)

if (fakeFn) {
  const start = probeSource.indexOf(`fn ${fakeFn}`)
  const rest = probeSource.slice(start + 3)
  const nextIdx = rest.indexOf('\n    fn ')
  const body = nextIdx > 0 ? rest.slice(0, nextIdx) : rest.slice(0, 3000)
  const guarded =
    body.includes('self.perms.check(') ||
    body.includes('permission::read_file(') ||
    body.includes('permission::read_binary(')
  check(
    '★ 探针有效：不调 check 的假工具会被判为「未过授权」',
    !guarded,
    '★ 守卫失效 —— 说明它连假实现都抓不住',
  )
}

// ★ 探针 ②：写类工具名必须被抓到
const probeToolName = 'write_file'
const bad = FORBIDDEN.find((f) => probeToolName.toLowerCase().includes(f))
check(
  '★ 探针有效：写类工具名会被判为违规',
  !!bad,
  '★ 守卫失效 —— 写工具能混过去',
)

console.log(`\n${asserter.summary()}`)
if (asserter.counts.failed > 0) process.exit(1)
