# MCP 接入可行性评估

> 结论先行：**值得接，但只接 stdio 只读工具，且必须排在 P0/P1 之后。**
> 本文是决策记录，不含实现代码。调研依据见 [`research/agent-product-landscape-and-improvement-2026-11-18.md`](../research/agent-product-landscape-and-improvement-2026-11-18.md)。

---

## 1. 为什么值得接

MCP（Model Context Protocol）在 2026 年已成为本地工具接入的事实标准：

- 官方支持方包括 Claude、ChatGPT、VS Code、Cursor
- 主要 Agent 框架（LangGraph、CrewAI、LlamaIndex、OpenAI Agents SDK、Microsoft Agent Framework）都以原生或适配方式支持
- **stdio 传输模式**与本项目「本地优先、Rust 持权」的架构天然契合：每个能力域一个独立进程，通过标准输入输出通信

对本项目最直接的价值：

| 场景 | 现在 | 接 MCP 后 |
|---|---|---|
| 用户已有本地文件工具 / 知识库 | 各产品私有协议，接不进来 | 一个 stdio server 即可接入 |
| 场景包想用新工具 | 必须改 Rust 能力层、重新发版 | 加一个 MCP server 进程 |
| 生态互通 | 孤岛 | 能被 Claude Desktop / LM Studio 等当工具用 |

---

## 2. 三个必须守住的边界

### 2.1 MCP server 不是沙箱

MCP 只定义「怎么调用工具」，**不保证工具本身安全**。本项目已有的安全责任一点都不能卸下：

- 路径白名单（目录授权三检查）
- 超时 / 资源配额 / 输出大小上限
- 参数校验
- 审计日志

> 换句话说：接 MCP 是**扩展能力来源**，不是**转移安全责任**。Rust 能力层仍是唯一持权进程。

### 2.2 只读先行，写操作要有显式审批

第一批只接只读工具（读文件 / 列目录 / 查询）。任何会写文件、删文件、发网络请求的工具：

- 必须走现有的 `permission` 机制
- 必须让用户显式批准
- 必须可回滚（或明确告知不可回滚）

### 2.3 不接 A2A

A2A（Agent2Agent）解决的是跨厂商 / 跨组织 agent 协作。单用户桌面场景引入它只有净负担：
- 服务发现、能力协商、分布式状态 → 延迟和失败面都放大
- 官方框架自己都把分布式执行列为 planned

**MCP 接，A2A 不接。**

---

## 3. 分期建议

| 阶段 | 内容 | 前置条件 | 状态 |
|---|---|---|---|
| 阶段一 | 把现有的 `read_file` / `scan_dir` 封装成 stdio MCP server，内部验证 | P0 交付门面完成 | ✅ **已完成**（见 §3.1） |
| 阶段二 | 支持连接**用户自己配置**的只读 MCP server（路径白名单 + 超时 + 输出上限） | `permission.rs` 扩展审计 | 计划中 |
| 阶段三 | 写操作工具 + 显式审批 + 可回滚 | 场景市场隔离（`new Function` → QuickJS/Worker）完成 | 计划中 |

### 3.1 阶段一实现记录（第五十三轮）

**代码位置**

| 文件 | 职责 |
|---|---|
| `app/src-tauri/src/mcp.rs` | MCP 协议层 + 4 个只读工具 + 22 个测试（含 8 条反向验证） |
| `app/src-tauri/src/bin/mcp-server.rs` | 独立可执行文件入口（stdio 循环） |
| `scripts/test_mcp_boundary.ts` | 边界守卫（32 项）—— 防止安全边界被悄悄改掉 |

**暴露的工具（全部只读）**

| 工具 | 作用 | 授权 |
|---|---|---|
| `read_file` | 读文本文件 | `perms.check()` + `permission::read_file()` |
| `list_directory` | 列目录 | `perms.check()` |
| `stat_file` | 看文件元信息 | `perms.check()` |
| `search_files` | 按文件名片段递归查找（深度上限 8） | `perms.check()` |

**关键设计决策**

1. **协议 dual-era** —— MCP 有两代规范并存：
   - Legacy（≤ `2025-11-25`）：`initialize` 握手 + `notifications/initialized`
   - Modern（`2026-07-28`+）：每条请求在 `_meta` 里带协议版本，**无握手**
   → 本实现**同时支持**：收到带 `_meta` 版本声明的请求按 modern 处理，
   收到 `initialize` 按 legacy 处理，收到 `server/discover` 直接回 DiscoverResult。
   → 只实现一代 = 一半客户端连不上。

2. **授权默认最小** —— `mcp-server` **必须**显式 `--allow <目录>`，否则拒绝启动。
   → 理由：MCP 客户端（第三方）可以随便调本 server 的工具。
   → 若默认全盘可读，等于给所有 MCP 客户端发了全盘读权限。
   → 与桌面应用的授权是**两套独立的**（进程隔离，刻意不共享）。

3. **输出上限由服务端决定** —— 调用方可以要求 `maxChars: 10000000`，
   但服务端硬上限 `ABSOLUTE_MAX_CHARS = 200_000`。
   → 调用方不可信 → 资源上限不能由它定。

4. **审计不记路径** —— `AuditEntry` 只有 `tool` / `ok` / `bytes` 三个字段。
   → 与 `usage_log` 口径一致：路径本身会泄露身份。

5. **符号链接按真实路径判定** —— 复用 `Permissions::is_granted` 的 canonicalize 逻辑。
   → 词法路径在授权内、真实路径在授权外的情形会被拒（已配反向测试）。

**验证状态**

| 项 | 状态 |
|---|---|
| `cargo test --lib mcp::` | ✅ 22 项全绿（14 正向 + 8 反向验证） |
| `scripts/test_mcp_boundary.ts` | ✅ 32 项全绿（含 3 条「假守卫探针」） |
| 端到端 stdio 握手 | ✅ 已实测（initialize → tools/list → tools/call → 越权被拒） |
| Claude Desktop 实机联调 | ⬜ **未做** —— 需要在真实客户端里跑一次（见 §5 第 1 条） |

> ★ 越权请求的错误信息**不包含文件内容**，只说明「路径不在已授权的目录内」
> 并列出已授权目录 —— 既可操作，又不回显机密。

---

## 4. 不做的理由要一并记录

调研中看到的「全面 MCP 化」方案不适合本项目：

- ❌ 把整个编排层改成 MCP client-server 架构 —— 会把零依赖的纯逻辑层变成分布式系统
- ❌ 让用户从公共市场随便装 MCP server —— 等于把任意代码执行权限交给陌生人，与「隐私本地」定位冲突
- ❌ 用 MCP 替代现有的目录授权 —— MCP 没有本项目的「路径安全三检查」，不能降级

---

## 5. 验证标准（真到实施时）

1. ⬜ 用 Claude Desktop 或 LM Studio 作为 MCP client 连上本项目的只读 server，完成一次文件读取
2. ✅ 构造一个越权路径请求，确认被 Rust 能力层拒绝（不是被 MCP 层拒绝）
   —— `reverse_unauthorized_dir_is_blocked_with_actionable_message` 已覆盖
3. ✅ 断网状态下全流程可用（MCP stdio 不走网络）
4. ✅ 现有前端测试链 + Rust 测试零回归
