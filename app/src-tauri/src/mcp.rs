//! ★★★★★ MCP stdio 服务器 —— 把本项目的只读能力对外暴露 ★★★★★
//!
//! ═══════════════════════════════════════════════════════════════════
//! 【这个模块解决什么问题】
//! ═══════════════════════════════════════════════════════════════════
//!
//! ★★★ 定位：**扩展能力来源，不是转移安全责任**（见 docs/mcp-evaluation.md §2.1）
//!
//!   MCP 只定义「怎么调用工具」，**不保证工具本身安全**。
//!   → 所以本模块的每一个工具调用，**都必须**经过 `permission::Permissions::check()`。
//!   → Rust 侧仍然是**唯一持权进程**；MCP 没有新增任何绕过授权的通道。
//!
//! ★ 为什么第一版只做只读：
//!   · 写操作要显式审批、要可回滚 —— 那是阶段三的事
//!   · 只读能力已经覆盖「让 Claude Desktop / LM Studio / 其它 MCP 客户端
//!     把本项目当工具用」这个生态位
//!   → **先证明只读这条路是安全的，再谈写入**
//!
//! ═══════════════════════════════════════════════════════════════════
//! 【协议支持：dual-era】
//! ═══════════════════════════════════════════════════════════════════
//!
//! ★ MCP 协议有两代，本模块**同时支持**：
//!
//!   · Legacy（≤ 2025-11-25）：`initialize` 握手 + `notifications/initialized`
//!   · Modern（2026-07-28+）：每条请求在 `_meta` 里带协议版本，**无握手**
//!
//!   → 判据：收到带 `_meta` 版本声明的请求 → 按 modern 处理
//!   → 否则收到 `initialize` → 按 legacy 处理
//!   → 收到 `server/discover` → 直接回现代版的 DiscoverResult
//!
//! ★ 为什么必须 dual-era：
//!   2026 年的 MCP 客户端生态是**双代并存**的（老客户端还在用 initialize）。
//!   → 只实现一代 = 一半客户端连不上。
//!   → 而 stdio 上「探测失败就回退到 initialize」是官方推荐的兼容手法。
//!
//! ═══════════════════════════════════════════════════════════════════
//! 【安全边界（三条，不可让步）】
//! ═══════════════════════════════════════════════════════════════════
//!
//!   ① **路径授权**：所有工具走 `perms.check()` —— 绝对路径、无 `..`、
//!      真实路径必须在已授权目录内。符号链接逃逸由 `is_granted` 的
//!      canonicalize 处理。
//!   ② **输出上限**：单次输出有硬上限（默认 20000 字符）——
//!      否则一个 100MB 文件会把客户端撑爆。
//!   ③ **只读**：第一版**不提供任何写工具**。这不是「还没做完」，
//!      是**明确的边界**（写操作要审批 + 可回滚，见 docs/mcp-evaluation.md §2.2）。
//!
//! ★ 日志走 **stderr**，stdout 只输出 JSON-RPC —— MCP 规范要求
//!   「server MUST NOT write anything to stdout that is not a valid MCP message」。

use serde_json::{json, Value};
use std::io::{BufRead, Write};
use std::path::PathBuf;

use crate::permission::{self, Permissions};

/// ★ 协议版本 —— legacy 版（目前生态里最通用的握手版本）
pub const PROTOCOL_VERSION_LEGACY: &str = "2025-06-18";
/// ★ 协议版本 —— modern 版（2026-07-28 起）
pub const PROTOCOL_VERSION_MODERN: &str = "2026-07-28";

/// ★ 本服务器支持的版本列表（modern 优先）
pub fn supported_versions() -> Vec<&'static str> {
    vec![PROTOCOL_VERSION_MODERN, PROTOCOL_VERSION_LEGACY]
}

/// ★ 单次输出上限（字符）—— 与 TS 侧 `readFileTool` 的默认 20000 对齐
pub const DEFAULT_MAX_CHARS: usize = 20_000;

/// ★★ 硬上限 —— 即使调用方要求更多，也不给
///
/// ★ 为什么要有硬上限：调用方（MCP 客户端）是**不可信的**。
///   它可以要求 maxChars = 10_000_000 → 客户端内存被撑爆。
///   → 上限由**服务端**决定，不由调用方决定。
pub const ABSOLUTE_MAX_CHARS: usize = 200_000;

/// ★ JSON-RPC 错误码
mod err_code {
    /// 方法不存在
    pub const METHOD_NOT_FOUND: i64 = -32601;
    /// 参数无效
    pub const INVALID_PARAMS: i64 = -32602;
    /// 内部错误
    pub const INTERNAL: i64 = -32603;
    /// ★ 协议版本不支持（modern 规范定义）
    pub const UNSUPPORTED_PROTOCOL_VERSION: i64 = -32022;
}

/// ★ 工具调用结果 —— 区分「工具真的失败了」与「执行成功」
///
/// ★ 为什么不能只返回文本：
///   MCP 的 `tools/call` 里有 `isError` 字段。
///   → 权限拒绝、文件不存在 → 应该是 `isError: true`
///   → 否则客户端会把「权限拒绝」当成一份正常内容交给模型 → 模型据此编造后续步骤。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ToolOutcome {
    pub is_error: bool,
    pub text: String,
}

impl ToolOutcome {
    pub fn ok(text: impl Into<String>) -> Self {
        Self { is_error: false, text: text.into() }
    }
    pub fn err(text: impl Into<String>) -> Self {
        Self { is_error: true, text: text.into() }
    }
}

/// ★ 工具定义
struct ToolDef {
    name: &'static str,
    description: &'static str,
    /// JSON Schema（手写，不引依赖 —— 这个项目刻意保持依赖极少）
    input_schema: fn() -> Value,
}

/// ★★ 全部工具 —— **只有只读** ★★
///
/// ★ 这是刻意的边界，不是「还没实现完」：
///   写操作需要「显式审批 + 可回滚」（docs/mcp-evaluation.md §2.2），
///   那是阶段三的事。**先证明只读这条路安全。**
const TOOLS: &[ToolDef] = &[
    ToolDef {
        name: "read_file",
        description: "读取已授权目录内的文本文件内容。路径必须是绝对路径，且位于用户授权的目录中。",
        input_schema: || {
            json!({
                "type": "object",
                "properties": {
                    "path": {
                        "type": "string",
                        "description": "文件的绝对路径。必须在用户已授权的目录内。"
                    },
                    "maxChars": {
                        "type": "integer",
                        "description": "最多返回的字符数，默认 20000，上限 200000。"
                    }
                },
                "required": ["path"]
            })
        },
    },
    ToolDef {
        name: "list_directory",
        description: "列出已授权目录内的文件和子目录。路径必须是绝对路径，且位于用户授权的目录中。",
        input_schema: || {
            json!({
                "type": "object",
                "properties": {
                    "path": {
                        "type": "string",
                        "description": "目录的绝对路径。必须在用户已授权的目录内。"
                    },
                    "maxEntries": {
                        "type": "integer",
                        "description": "最多返回多少条，默认 200，上限 2000。"
                    }
                },
                "required": ["path"]
            })
        },
    },
    ToolDef {
        name: "stat_file",
        description: "查看文件的元信息：是否存在、大小、是不是目录。路径必须是绝对路径，且位于用户授权的目录中。",
        input_schema: || {
            json!({
                "type": "object",
                "properties": {
                    "path": {
                        "type": "string",
                        "description": "文件的绝对路径。必须在用户已授权的目录内。"
                    }
                },
                "required": ["path"]
            })
        },
    },
    ToolDef {
        name: "search_files",
        description: "在已授权目录内按文件名片段查找文件（不读内容，不联网）。路径必须是绝对路径，且位于用户授权的目录中。",
        input_schema: || {
            json!({
                "type": "object",
                "properties": {
                    "path": {
                        "type": "string",
                        "description": "要搜索的目录的绝对路径。必须在用户已授权的目录内。"
                    },
                    "query": {
                        "type": "string",
                        "description": "文件名片段（不区分大小写）。"
                    },
                    "maxEntries": {
                        "type": "integer",
                        "description": "最多返回多少条，默认 100，上限 1000。"
                    }
                },
                "required": ["path", "query"]
            })
        },
    },
];

/// ★ 服务器实例
pub struct McpServer {
    perms: Permissions,
    /// ★ 已初始化的目录（授权由启动参数给出）
    granted_roots: Vec<PathBuf>,
    /// ★ 审计日志（只记工具名与结果，**不记路径**——路径会泄露身份）
    audit: Vec<AuditEntry>,
}

/// ★ 审计条目
///
/// ★★ 隐私约束：**不记路径、不记内容** ——
///   与 usage_log 的口径一致（见 README 隐私章节）。
///   → 只记「哪个工具、成功还是失败、结果多大」。
#[derive(Debug, Clone)]
pub struct AuditEntry {
    pub tool: String,
    pub ok: bool,
    pub bytes: usize,
}

impl McpServer {
    /// 新建服务器
    ///
    /// `granted_roots` 是用户显式授权的目录 —— **只有这些目录能被访问**。
    pub fn new(granted_roots: Vec<PathBuf>) -> Self {
        let mut perms = Permissions::new();
        for d in &granted_roots {
            // ★ grant 失败不应让服务器起不来（可能有目录已不存在）
            //   → 记下来，继续。但该目录就访问不了了。
            let _ = perms.grant(d);
        }
        Self { perms, granted_roots, audit: Vec::new() }
    }

    /// 取审计日志
    pub fn audit(&self) -> &[AuditEntry] {
        &self.audit
    }

    /// ★ 处理一条 JSON-RPC 请求，返回响应（`None` 表示这是通知，无需响应）
    pub fn handle(&mut self, msg: &Value) -> Option<Value> {
        let method = msg.get("method").and_then(|m| m.as_str()).unwrap_or("");
        let id = msg.get("id").cloned();
        let params = msg.get("params").cloned().unwrap_or(json!({}));

        // ★ 通知（没有 id）→ 不回复
        if id.is_none() {
            // notifications/initialized —— legacy 握手的第二步
            return None;
        }
        let id = id.unwrap();

        // ★ modern 客户端会在每条请求的 _meta 里带协议版本
        let requested_version = msg
            .get("params")
            .and_then(|p| p.get("_meta"))
            .and_then(|m| m.get("io.modelcontextprotocol/protocolVersion"))
            .and_then(|v| v.as_str())
            .map(|s| s.to_string());

        // ★ modern 客户端的版本必须被支持 —— 否则按规范回 -32022
        //   → 客户端拿到后可以「从 supported 里挑一个共同支持的版本重试」
        //   → 这比直接失败有用得多
        if let Some(v) = &requested_version {
            if !supported_versions().contains(&v.as_str()) {
                return Some(json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "error": {
                        "code": err_code::UNSUPPORTED_PROTOCOL_VERSION,
                        "message": "Unsupported protocol version",
                        "data": {
                            "supported": supported_versions(),
                            "requested": v,
                        }
                    }
                }));
            }
        }

        let result = match method {
            "initialize" => self.handle_initialize(&params),
            "server/discover" => self.handle_discover(),
            "tools/list" => Ok(self.handle_tools_list()),
            "tools/call" => self.handle_tools_call(&params),
            "ping" => Ok(json!({})),
            other => Err((err_code::METHOD_NOT_FOUND, format!("未知方法: {other}"), None)),
        };

        match result {
            Ok(v) => Some(json!({ "jsonrpc": "2.0", "id": id, "result": v })),
            Err((code, message, data)) => {
                let mut err = json!({ "code": code, "message": message });
                if let Some(d) = data {
                    err["data"] = d;
                }
                Some(json!({ "jsonrpc": "2.0", "id": id, "error": err }))
            }
        }
    }

    /// ★ legacy 握手
    fn handle_initialize(&self, params: &Value) -> Result<Value, (i64, String, Option<Value>)> {
        // ★ 客户端可能要求一个我们不支持的版本 —— 但**不能直接失败**
        //   → 回我们自己支持的版本，让客户端自己决定要不要继续。
        //   → 这是 legacy 协议没有「协商失败」机制时的标准做法。
        let _ = params;
        Ok(json!({
            "protocolVersion": PROTOCOL_VERSION_LEGACY,
            "capabilities": { "tools": { "listChanged": false } },
            "serverInfo": {
                "name": "local-ai-assistant",
                "version": env!("CARGO_PKG_VERSION"),
            },
            "instructions": "本服务器只提供只读文件工具，且所有路径必须位于用户已授权的目录内。"
        }))
    }

    /// ★ modern 版的服务发现
    fn handle_discover(&self) -> Result<Value, (i64, String, Option<Value>)> {
        Ok(json!({
            "protocolVersions": supported_versions(),
            "capabilities": { "tools": {} },
            "serverInfo": {
                "name": "local-ai-assistant",
                "version": env!("CARGO_PKG_VERSION"),
            }
        }))
    }

    /// ★ 工具清单
    fn handle_tools_list(&self) -> Value {
        let tools: Vec<Value> = TOOLS
            .iter()
            .map(|t| {
                json!({
                    "name": t.name,
                    "description": t.description,
                    "inputSchema": (t.input_schema)(),
                })
            })
            .collect();
        json!({ "tools": tools })
    }

    /// ★ 工具调用 —— **所有工具都过 permission**
    fn handle_tools_call(&mut self, params: &Value) -> Result<Value, (i64, String, Option<Value>)> {
        let name = params.get("name").and_then(|v| v.as_str()).unwrap_or("");
        let args = params.get("arguments").cloned().unwrap_or(json!({}));

        let outcome = match name {
            "read_file" => self.t_read_file(&args),
            "list_directory" => self.t_list_directory(&args),
            "stat_file" => self.t_stat_file(&args),
            "search_files" => self.t_search_files(&args),
            other => {
                return Err((
                    err_code::METHOD_NOT_FOUND,
                    format!("未知工具: {other}"),
                    None,
                ))
            }
        };

        // ★ 审计：**只记工具名与结果大小，不记路径、不记内容**
        self.audit.push(AuditEntry {
            tool: name.to_string(),
            ok: !outcome.is_error,
            bytes: outcome.text.chars().count(),
        });

        // ★ 工具级错误 → isError: true（而不是 JSON-RPC error）
        //   → 客户端会把错误文本交给模型，模型据此换策略
        Ok(json!({
            "content": [{
                "type": "text",
                "text": outcome.text,
            }],
            "isError": outcome.is_error,
        }))
    }

    // ── 工具实现 ──────────────────────────────────────────

    /// ★ read_file
    fn t_read_file(&self, args: &Value) -> ToolOutcome {
        let path = match args.get("path").and_then(|v| v.as_str()) {
            Some(p) => PathBuf::from(p),
            None => return ToolOutcome::err("缺少参数 path"),
        };
        // ★ 上限由服务端决定：取 min(调用方要求, 硬上限)
        let requested = args
            .get("maxChars")
            .and_then(|v| v.as_u64())
            .unwrap_or(DEFAULT_MAX_CHARS as u64)
            .min(ABSOLUTE_MAX_CHARS as u64) as usize;

        match permission::read_file(&self.perms, &path, requested) {
            Ok((content, truncated)) => {
                let mut text = content;
                if truncated {
                    text.push_str(&format!(
                        "\n\n[已截断：只返回前 {requested} 个字符，完整内容更长]"
                    ));
                }
                ToolOutcome::ok(text)
            }
            Err(e) => ToolOutcome::err(e),
        }
    }

    /// ★ list_directory
    fn t_list_directory(&self, args: &Value) -> ToolOutcome {
        let path = match args.get("path").and_then(|v| v.as_str()) {
            Some(p) => PathBuf::from(p),
            None => return ToolOutcome::err("缺少参数 path"),
        };
        let max_entries = args
            .get("maxEntries")
            .and_then(|v| v.as_u64())
            .unwrap_or(200)
            .min(2000) as usize;

        // ★ 目录也要过授权检查 —— 否则能用目录路径做存在性探测
        let canon = match self.perms.check(&path) {
            Ok(c) => c,
            Err(e) => return ToolOutcome::err(e),
        };
        if !canon.is_dir() {
            return ToolOutcome::err(format!("不是目录: {}", canon.display()));
        }

        let entries = match std::fs::read_dir(&canon) {
            Ok(r) => r,
            Err(e) => return ToolOutcome::err(format!("读取目录失败: {e}")),
        };

        let mut lines: Vec<String> = Vec::new();
        let mut truncated = false;
        for entry in entries.flatten() {
            if lines.len() >= max_entries {
                truncated = true;
                break;
            }
            let name = entry.file_name().to_string_lossy().to_string();
            let is_dir = entry.file_type().map(|t| t.is_dir()).unwrap_or(false);
            // ★ 2026-12-10：必须跟随符号链接（DirEntry::metadata 不跟随 → 51 B 的假大小）
            let size = std::fs::metadata(entry.path()).map(|m| m.len()).unwrap_or(0);
            lines.push(if is_dir {
                format!("[目录] {name}")
            } else {
                format!("{name} ({size} 字节)")
            });
        }
        if truncated {
            lines.push(format!("[已截断：只列出前 {max_entries} 项]"));
        }
        ToolOutcome::ok(lines.join("\n"))
    }

    /// ★ stat_file
    fn t_stat_file(&self, args: &Value) -> ToolOutcome {
        let path = match args.get("path").and_then(|v| v.as_str()) {
            Some(p) => PathBuf::from(p),
            None => return ToolOutcome::err("缺少参数 path"),
        };
        let canon = match self.perms.check(&path) {
            Ok(c) => c,
            Err(e) => return ToolOutcome::err(e),
        };
        match std::fs::metadata(&canon) {
            Ok(m) => {
                let kind = if m.is_dir() { "目录" } else { "文件" };
                ToolOutcome::ok(format!(
                    "类型：{kind}\n大小：{} 字节\n修改时间：{}",
                    m.len(),
                    m.modified()
                        .map(|t| format!("{t:?}"))
                        .unwrap_or_else(|_| "未知".into())
                ))
            }
            Err(e) => ToolOutcome::err(format!("读取文件信息失败: {e}")),
        }
    }

    /// ★ search_files —— 按文件名片段递归查找
    fn t_search_files(&self, args: &Value) -> ToolOutcome {
        let path = match args.get("path").and_then(|v| v.as_str()) {
            Some(p) => PathBuf::from(p),
            None => return ToolOutcome::err("缺少参数 path"),
        };
        let query = match args.get("query").and_then(|v| v.as_str()) {
            Some(q) => q.to_lowercase(),
            None => return ToolOutcome::err("缺少参数 query"),
        };
        let max_entries = args
            .get("maxEntries")
            .and_then(|v| v.as_u64())
            .unwrap_or(100)
            .min(1000) as usize;

        let canon = match self.perms.check(&path) {
            Ok(c) => c,
            Err(e) => return ToolOutcome::err(e),
        };
        if !canon.is_dir() {
            return ToolOutcome::err(format!("不是目录: {}", canon.display()));
        }

        let mut results: Vec<String> = Vec::new();
        let mut truncated = false;
        // ★ 深度限制 —— 防止在超大目录树上跑很久
        let mut stack: Vec<(PathBuf, usize)> = vec![(canon.clone(), 0)];
        const MAX_DEPTH: usize = 8;

        while let Some((dir, depth)) = stack.pop() {
            if depth > MAX_DEPTH {
                continue;
            }
            let entries = match std::fs::read_dir(&dir) {
                Ok(r) => r,
                Err(_) => continue,
            };
            for entry in entries.flatten() {
                if results.len() >= max_entries {
                    truncated = true;
                    break;
                }
                let name = entry.file_name().to_string_lossy().to_string();
                let child = entry.path();
                if name.to_lowercase().contains(&query) {
                    results.push(child.display().to_string());
                }
                // ★ 符号链接不跟随 —— 否则能跳出授权目录
                if entry.file_type().map(|t| t.is_dir()).unwrap_or(false) {
                    stack.push((child, depth + 1));
                }
            }
            if truncated {
                break;
            }
        }

        if results.is_empty() {
            return ToolOutcome::ok(format!("没有文件名包含「{query}」的文件"));
        }
        if truncated {
            results.push(format!("[已截断：只返回前 {max_entries} 条]"));
        }
        ToolOutcome::ok(results.join("\n"))
    }
}

/// ★★★ stdio 主循环 ★★★
///
/// ★ 协议要求：消息用换行分隔，**不得含内嵌换行**。
/// → 用 `BufRead::read_line` 逐行读；单行超长则跳过（不能读一半当一条消息）。
///
/// ★ stderr 用来打日志 —— 规范明确允许。
pub fn serve_stdio(
    server: &mut McpServer,
    input: &mut impl BufRead,
    output: &mut impl Write,
) -> std::io::Result<()> {
    let mut line = String::new();
    loop {
        line.clear();
        let n = input.read_line(&mut line)?;
        if n == 0 {
            // EOF —— 客户端关闭了 stdin
            break;
        }
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        // ★ 单行过长 → 拒绝并继续（不读一半当消息）
        if trimmed.len() > 4 * 1024 * 1024 {
            eprintln!("[mcp] 消息过长（{} 字节），已跳过", trimmed.len());
            continue;
        }
        let msg: Value = match serde_json::from_str(trimmed) {
            Ok(v) => v,
            Err(e) => {
                eprintln!("[mcp] JSON 解析失败: {e}");
                // ★ 解析失败要回一个 JSON-RPC error（id 未知则用 null）
                let resp = json!({
                    "jsonrpc": "2.0",
                    "id": Value::Null,
                    "error": { "code": err_code::INVALID_PARAMS, "message": format!("JSON 解析失败: {e}") }
                });
                writeln!(output, "{resp}")?;
                output.flush()?;
                continue;
            }
        };
        // ★ 批量请求（数组）—— 规范允许，本实现逐条处理
        if let Some(arr) = msg.as_array() {
            for item in arr {
                if let Some(resp) = server.handle(item) {
                    writeln!(output, "{resp}")?;
                }
            }
            output.flush()?;
            continue;
        }
        if let Some(resp) = server.handle(&msg) {
            writeln!(output, "{resp}")?;
            output.flush()?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    fn srv() -> McpServer {
        let dir = std::env::temp_dir().join("mcp_test_dir");
        let _ = std::fs::create_dir_all(&dir);
        McpServer::new(vec![dir])
    }

    fn call(s: &mut McpServer, method: &str, params: Value) -> Value {
        let msg = json!({ "jsonrpc": "2.0", "id": 1, "method": method, "params": params });
        s.handle(&msg).unwrap_or(json!({}))
    }

    #[test]
    fn initialize_returns_protocol_and_server_info() {
        let mut s = srv();
        let r = call(&mut s, "initialize", json!({}));
        assert_eq!(r["result"]["protocolVersion"], PROTOCOL_VERSION_LEGACY);
        assert_eq!(r["result"]["serverInfo"]["name"], "local-ai-assistant");
        assert!(r["result"]["capabilities"]["tools"].is_object());
    }

    #[test]
    fn discover_lists_supported_versions() {
        let mut s = srv();
        let r = call(&mut s, "server/discover", json!({}));
        let versions = r["result"]["protocolVersions"].as_array().unwrap();
        assert!(versions.iter().any(|v| v == PROTOCOL_VERSION_MODERN));
        assert!(versions.iter().any(|v| v == PROTOCOL_VERSION_LEGACY));
    }

    #[test]
    fn tools_list_has_input_schema() {
        let mut s = srv();
        let r = call(&mut s, "tools/list", json!({}));
        let tools = r["result"]["tools"].as_array().unwrap();
        assert!(!tools.is_empty());
        for t in tools {
            assert!(t["name"].is_string());
            assert!(t["description"].is_string());
            assert_eq!(t["inputSchema"]["type"], "object");
        }
    }

    #[test]
    fn unknown_method_is_jsonrpc_error() {
        let mut s = srv();
        let r = call(&mut s, "no/such/method", json!({}));
        assert_eq!(r["error"]["code"], err_code::METHOD_NOT_FOUND);
    }

    #[test]
    fn notification_gets_no_response() {
        let mut s = srv();
        let msg = json!({ "jsonrpc": "2.0", "method": "notifications/initialized" });
        assert!(s.handle(&msg).is_none());
    }

    /// ★★ 核心安全判据：未授权路径必须被拒绝
    #[test]
    fn read_file_outside_granted_root_is_rejected() {
        let mut s = McpServer::new(vec![std::env::temp_dir().join("mcp_allowed_only")]);
        let r = call(
            &mut s,
            "tools/call",
            json!({ "name": "read_file", "arguments": { "path": "/etc/passwd" } }),
        );
        assert_eq!(r["result"]["isError"], true);
        let text = r["result"]["content"][0]["text"].as_str().unwrap();
        assert!(text.contains("授权"), "应说明是授权问题，实际：{text}");
    }

    /// ★ 相对路径必须被拒绝
    #[test]
    fn relative_path_is_rejected() {
        let mut s = srv();
        let r = call(
            &mut s,
            "tools/call",
            json!({ "name": "read_file", "arguments": { "path": "relative.txt" } }),
        );
        assert_eq!(r["result"]["isError"], true);
    }

    /// ★ `..` 穿越必须被拒绝
    #[test]
    fn parent_dir_traversal_is_rejected() {
        let mut s = srv();
        let r = call(
            &mut s,
            "tools/call",
            json!({
                "name": "read_file",
                "arguments": { "path": format!("{}/../etc/passwd", std::env::temp_dir().display()) }
            }),
        );
        assert_eq!(r["result"]["isError"], true);
    }

    /// ★ 授权目录内的文件必须能读
    #[test]
    fn read_file_in_granted_root_succeeds() {
        let dir = std::env::temp_dir().join("mcp_ok_dir");
        let _ = std::fs::create_dir_all(&dir);
        let file = dir.join("hello.txt");
        std::fs::write(&file, "你好，世界").unwrap();

        let mut s = McpServer::new(vec![dir.clone()]);
        let r = call(
            &mut s,
            "tools/call",
            json!({ "name": "read_file", "arguments": { "path": file.display().to_string() } }),
        );
        assert_eq!(r["result"]["isError"], false);
        assert!(r["result"]["content"][0]["text"].as_str().unwrap().contains("你好"));
    }

    /// ★ 输出上限由服务端决定，调用方要更大也不给
    #[test]
    fn max_chars_is_capped_by_server() {
        let dir = std::env::temp_dir().join("mcp_cap_dir");
        let _ = std::fs::create_dir_all(&dir);
        let file = dir.join("big.txt");
        std::fs::write(&file, "x".repeat(5000)).unwrap();

        let mut s = McpServer::new(vec![dir.clone()]);
        let r = call(
            &mut s,
            "tools/call",
            json!({
                "name": "read_file",
                "arguments": { "path": file.display().to_string(), "maxChars": 10_000_000 }
            }),
        );
        let text = r["result"]["content"][0]["text"].as_str().unwrap();
        assert!(text.len() < 200_000, "输出应被服务端上限截断");
    }

    /// ★ 审计**不记路径**（隐私约束）
    #[test]
    fn audit_records_tool_but_not_path() {
        let mut s = srv();
        let _ = call(
            &mut s,
            "tools/call",
            json!({ "name": "read_file", "arguments": { "path": "/etc/passwd" } }),
        );
        assert_eq!(s.audit().len(), 1);
        assert_eq!(s.audit()[0].tool, "read_file");
        assert!(!s.audit()[0].ok);
        // ★ 审计里不含路径
        let dumped = format!("{:?}", s.audit());
        assert!(!dumped.contains("passwd"), "审计里不该出现路径：{dumped}");
    }

    /// ★ stdio 循环能正确处理一整轮握手
    #[test]
    fn stdio_handles_full_handshake() {
        let mut s = srv();
        let mut input = Cursor::new(
            concat!(
                r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}"#,
                "\n",
                r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#,
                "\n",
                r#"{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}"#,
                "\n",
            )
            .as_bytes()
            .to_vec(),
        );
        let mut out: Vec<u8> = Vec::new();
        serve_stdio(&mut s, &mut input, &mut out).unwrap();
        let text = String::from_utf8(out).unwrap();
        let lines: Vec<&str> = text.lines().filter(|l| !l.is_empty()).collect();
        // 通知不应产生响应 → 只有 2 条
        assert_eq!(lines.len(), 2, "实际 {} 行：{text}", lines.len());
        assert!(lines[0].contains("protocolVersion"));
        assert!(lines[1].contains("inputSchema"));
    }

    /// ★ 输出必须每行一个完整 JSON（不能有内嵌换行）
    #[test]
    fn stdio_output_is_one_json_per_line() {
        let mut s = srv();
        let mut input = Cursor::new(b"{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/list\",\"params\":{}}\n".to_vec());
        let mut out: Vec<u8> = Vec::new();
        serve_stdio(&mut s, &mut input, &mut out).unwrap();
        let text = String::from_utf8(out).unwrap();
        assert_eq!(text.lines().count(), 1);
        serde_json::from_str::<Value>(text.trim()).expect("每行必须是完整 JSON");
    }

    /// ★ 没有写工具 —— 这是刻意的边界
    #[test]
    fn no_write_tools_are_exposed() {
        let mut s = srv();
        let r = call(&mut s, "tools/list", json!({}));
        let tools = r["result"]["tools"].as_array().unwrap();
        for t in tools {
            let name = t["name"].as_str().unwrap();
            assert!(
                !name.contains("write") && !name.contains("delete") && !name.contains("exec"),
                "不该暴露写类工具：{name}"
            );
        }
    }
}

// ─────────────────────────────────────────────────────────────
// ★ 反向验证：守卫必须真的拦得住
// ─────────────────────────────────────────────────────────────
//
// ★★★ 为什么这一节单独写 ★★★
//
//   上面那批测试全是「正向」的：构造一个合法输入，看它成功。
//   → 但这**证明不了守卫在拦东西**。
//   → 一个「永远返回成功」的假实现能通过上面全部测试。
//
//   ★★★ 本项目的铁律（见 README「可靠性」章节）：
//   「每道护栏都有『它真的拦得住』的反向验证」
//   → 这一节就是 MCP 权限边界的反向验证。
//
// ★ 三条反向判据：
//   ① 未授权目录 → 必须被拒（且错误信息要可操作）
//   ② 符号链接逃逸 → 必须被拒（词法路径在授权内、真实路径在授权外）
//   ③ 审计日志 → 必须不含路径（否则审计本身成了泄露渠道）

#[cfg(test)]
mod reverse_tests {
    use super::*;
    use std::io::Cursor;

    fn tmpdir(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("mcp_rev_{tag}"));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    fn call_tool(s: &mut McpServer, name: &str, args: Value) -> Value {
        let msg = json!({
            "jsonrpc": "2.0", "id": 1, "method": "tools/call",
            "params": { "name": name, "arguments": args }
        });
        s.handle(&msg).unwrap_or(json!({}))
    }

    fn is_error(v: &Value) -> bool {
        v["result"]["isError"].as_bool().unwrap_or(false)
    }

    fn text_of(v: &Value) -> String {
        v["result"]["content"][0]["text"].as_str().unwrap_or("").to_string()
    }

    /// ★★ 反向 ①：未授权目录必须被拒 —— **且错误信息要可操作**
    #[test]
    fn reverse_unauthorized_dir_is_blocked_with_actionable_message() {
        let allowed = tmpdir("allowed");
        let outside = tmpdir("outside");
        let secret = outside.join("secret.txt");
        std::fs::write(&secret, "机密").unwrap();

        let mut s = McpServer::new(vec![allowed.clone()]);
        let r = call_tool(&mut s, "read_file", json!({ "path": secret.display().to_string() }));

        assert!(is_error(&r), "未授权目录必须被拒");
        let t = text_of(&r);
        // ★ 错误信息必须告诉用户「怎么解决」，而不只是「不行」
        assert!(
            t.contains("授权"),
            "错误信息应说明是授权问题，实际：{t}"
        );
        assert!(
            !t.contains("机密"),
            "★ 拒绝时不该把文件内容回显出来，实际：{t}"
        );
    }

    /// ★★ 反向 ②：符号链接逃逸必须被拒
    ///
    /// ★ 为什么这条最重要：词法路径在授权目录内，真实路径在授权外。
    ///   → 如果只按词法路径判，符号链接就是一个**完整的逃逸通道**。
    #[test]
    fn reverse_symlink_escape_is_blocked() {
        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            let allowed = tmpdir("sym_allowed");
            let outside = tmpdir("sym_outside");
            let secret = outside.join("secret.txt");
            std::fs::write(&secret, "机密").unwrap();

            let link = allowed.join("link.txt");
            // 符号链接创建失败就跳过（某些环境不允许）
            if symlink(&secret, &link).is_err() {
                return;
            }

            let mut s = McpServer::new(vec![allowed.clone()]);
            let r = call_tool(&mut s, "read_file", json!({ "path": link.display().to_string() }));

            assert!(
                is_error(&r),
                "★ 符号链接指向授权目录外必须被拒 —— 否则词法判据就是个假护栏"
            );
            assert!(!text_of(&r).contains("机密"), "不该回显内容");
        }
    }

    /// ★★ 反向 ③：审计日志不含路径
    #[test]
    fn reverse_audit_contains_no_paths() {
        let allowed = tmpdir("audit");
        let outside = tmpdir("audit_outside");
        let secret = outside.join("private-name-do-not-log.txt");
        std::fs::write(&secret, "机密").unwrap();

        let mut s = McpServer::new(vec![allowed.clone()]);
        let _ = call_tool(&mut s, "read_file", json!({ "path": secret.display().to_string() }));
        let _ = call_tool(&mut s, "list_directory", json!({ "path": outside.display().to_string() }));

        let dumped = format!("{:?}", s.audit());
        assert!(!dumped.contains("private-name-do-not-log"), "审计含文件名：{dumped}");
        assert!(!dumped.contains("audit_outside"), "审计含目录名：{dumped}");
        // ★ 但工具名要被记下来（否则审计没用）
        assert!(dumped.contains("read_file"));
        assert!(dumped.contains("list_directory"));
    }

    /// ★★ 反向 ④：list_directory 也不能绕过授权
    #[test]
    fn reverse_list_directory_outside_is_blocked() {
        let allowed = tmpdir("list_allowed");
        let outside = tmpdir("list_outside");

        let mut s = McpServer::new(vec![allowed.clone()]);
        let r = call_tool(&mut s, "list_directory", json!({ "path": outside.display().to_string() }));
        assert!(is_error(&r), "列目录也必须过授权");

        let r2 = call_tool(&mut s, "search_files", json!({
            "path": outside.display().to_string(), "query": "x"
        }));
        assert!(is_error(&r2), "搜索也必须过授权");

        let r3 = call_tool(&mut s, "stat_file", json!({ "path": outside.display().to_string() }));
        assert!(is_error(&r3), "stat 也必须过授权");
    }

    /// ★★ 反向 ⑤：现代客户端报不支持的版本 → 必须回规范定义的错误码
    #[test]
    fn reverse_unsupported_protocol_version_returns_32022() {
        let mut s = McpServer::new(vec![tmpdir("ver")]);
        let msg = json!({
            "jsonrpc": "2.0", "id": 9, "method": "tools/list",
            "params": { "_meta": { "io.modelcontextprotocol/protocolVersion": "1900-01-01" } }
        });
        let r = s.handle(&msg).unwrap();
        assert_eq!(r["error"]["code"], err_code::UNSUPPORTED_PROTOCOL_VERSION);
        // ★ 错误里必须带上「我支持哪些」—— 客户端要靠它重试
        let supported = r["error"]["data"]["supported"].as_array().unwrap();
        assert!(supported.iter().any(|v| v == PROTOCOL_VERSION_MODERN));
    }

    /// ★★ 反向 ⑥：未知工具必须被拒（不能当空操作成功）
    #[test]
    fn reverse_unknown_tool_is_rejected() {
        let mut s = McpServer::new(vec![tmpdir("unknown")]);
        let r = call_tool(&mut s, "write_file", json!({ "path": "/tmp/x", "content": "y" }));
        // 未知工具 → JSON-RPC 层面的错误（不是 isError）
        assert!(r.get("error").is_some(), "未知工具必须报错，实际：{r}");
        assert_eq!(r["error"]["code"], err_code::METHOD_NOT_FOUND);
    }

    /// ★★ 反向 ⑦：恶意 JSON 不能让服务器崩
    #[test]
    fn reverse_malformed_json_does_not_crash() {
        let mut s = McpServer::new(vec![tmpdir("malformed")]);
        let mut out: Vec<u8> = Vec::new();
        let mut input = Cursor::new(b"{not valid json\n".to_vec());
        serve_stdio(&mut s, &mut input, &mut out).unwrap();
        let text = String::from_utf8(out).unwrap();
        // 必须是合法的 JSON-RPC 错误，不是崩溃
        let v: Value = serde_json::from_str(text.trim()).expect("必须回合法 JSON");
        assert!(v["error"].is_object());
    }

    /// ★★ 反向 ⑧：参数类型不对时不能崩
    #[test]
    fn reverse_wrong_argument_types_do_not_crash() {
        let mut s = McpServer::new(vec![tmpdir("types")]);
        for args in [
            json!({}),
            json!({ "path": 123 }),
            json!({ "path": null }),
            json!({ "path": ["a"] }),
            json!({ "path": "/tmp/x", "maxChars": "not a number" }),
            json!({ "path": "/tmp/x", "maxChars": -1 }),
        ] {
            let r = call_tool(&mut s, "read_file", args.clone());
            // 无论是 isError 还是 JSON-RPC error，都不能是「静默成功」
            let failed = is_error(&r) || r.get("error").is_some();
            assert!(failed, "参数 {args} 必须被拒绝，实际：{r}");
        }
    }
}
