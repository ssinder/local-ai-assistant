//! ★★★★★ MCP stdio 服务器 —— 独立可执行文件 ★★★★★
//!
//! ═══════════════════════════════════════════════════════════════════
//! 【为什么要有独立二进制】
//! ═══════════════════════════════════════════════════════════════════
//!
//! ★ MCP 的部署模型是「客户端拉起 server 子进程」：
//!   → Claude Desktop / LM Studio / Cursor 都按这个模型工作
//!   → 所以 server 必须是一个**能单独启动的进程**，不能是 Tauri 应用的一部分
//!
//! ★ 另一个理由：**边界清晰**。
//!   Tauri 应用是 GUI，有窗口、���WebView、跑 sidecar；
//!   MCP server 是无 GUI 的纯 stdio 进程。
//!   → 两者混在一起 → 「谁在监听 stdin」会变模糊 → 安全边界变模糊。
//!
//! ═══════════════════════════════════════════════════════════════════
//! 【授权来源】
//! ═══════════════════════════════════════════════════════════════════
//!
//! ★ 用户通过命令行参数显式给出授权目录：
//!     mcp-server --allow /path/to/dir --allow /path/to/other
//!
//! ★★ 为什么**必须**显式给，不能自动放开：
//!   MCP 客户端（第三方）可以随便调用本 server 的工具。
//!   → 如果 server 默认能读全盘，那等于给所有 MCP 客户端发了全盘读权限。
//!   → 「启动即最小权限」是唯一安全的默认值。
//!
//! ★ 为什么不用 Tauri 应用里的那份授权：
//!   那是**用户在 GUI 里点的选择**，属于 GUI 应用的会话状态。
//!   MCP server 是独立进程，读不到 GUI 的状态 —— 而且不该读。
//!   → 两个进程的授权是**独立的**，这一点必须让用户知道（见 --help）。
//!
//! ═══════════════════════════════════════════════════════════════════
//! 【用法】
//! ═══════════════════════════════════════════════════════════════════
//!
//! ```bash
//! # 只读地暴露一个目录
//! mcp-server --allow ~/Documents/简历
//!
//! # Claude Desktop 配置示例（~/Library/Application Support/Claude/claude_desktop_config.json）
//! {
//!   "mcpServers": {
//!     "local-ai-assistant": {
//!       "command": "/path/to/mcp-server",
//!       "args": ["--allow", "/Users/you/Documents"]
//!     }
//!   }
//! }
//! ```

use std::io::BufReader;
use std::path::PathBuf;

use local_ai_assistant_lib::mcp::{self, McpServer};

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();

    // ★ 只读工具 —— 不提供任何写能力（见 docs/mcp-evaluation.md §2.2）
    if args.iter().any(|a| a == "--help" || a == "-h") {
        print_help();
        return;
    }
    if args.iter().any(|a| a == "--version" || a == "-V") {
        println!("local-ai-assistant-mcp {}", env!("CARGO_PKG_VERSION"));
        return;
    }

    let mut roots: Vec<PathBuf> = Vec::new();
    let mut i = 0usize;
    while i < args.len() {
        match args[i].as_str() {
            "--allow" => {
                i += 1;
                if i >= args.len() {
                    eprintln!("[mcp] --allow 后面要跟目录路径");
                    std::process::exit(2);
                }
                let p = PathBuf::from(&args[i]);
                if !p.is_absolute() {
                    eprintln!("[mcp] 授权目录必须是绝对路径: {}", p.display());
                    std::process::exit(2);
                }
                if !p.is_dir() {
                    eprintln!("[mcp] 授权路径不存在或不是目录: {}", p.display());
                    std::process::exit(2);
                }
                roots.push(p);
            }
            other => {
                eprintln!("[mcp] 未知参数: {other}");
                print_help();
                std::process::exit(2);
            }
        }
        i += 1;
    }

    if roots.is_empty() {
        eprintln!(
            "[mcp] 必须至少给一个 --allow <目录>。\n\
             [mcp] 这是刻意的：MCP server 默认**没有任何**访问权限，\n\
             [mcp] 启动即最小权限 —— 否则等于给所有 MCP 客户端发全盘读权限。"
        );
        print_help();
        std::process::exit(2);
    }

    // ★ 日志走 stderr —— 规范要求 stdout 只能是 JSON-RPC 消息
    eprintln!("[mcp] 本地 AI 助手 MCP server {} 已启动", env!("CARGO_PKG_VERSION"));
    eprintln!("[mcp] 授权目录（{} 个）：", roots.len());
    for r in &roots {
        eprintln!("[mcp]   - {}", r.display());
    }
    eprintln!("[mcp] 只提供只读工具。日志与 stdout 分离，stdout 只输出 JSON-RPC。");

    let mut server = McpServer::new(roots);
    let stdin = std::io::stdin();
    let mut reader = BufReader::new(stdin.lock());
    let stdout = std::io::stdout();
    let mut writer = stdout.lock();

    if let Err(e) = mcp::serve_stdio(&mut server, &mut reader, &mut writer) {
        eprintln!("[mcp] stdio 循环异常退出: {e}");
        std::process::exit(1);
    }
    eprintln!("[mcp] stdin 关闭，退出。");
}

fn print_help() {
    println!(
        r#"本地 AI 助手 · MCP stdio 服务器

用法:
  mcp-server --allow <目录> [--allow <目录> ...]

参数:
  --allow <目录>   授权一个目录（可重复）。必须是绝对路径且已存在。
  --help, -h       显示本帮助
  --version, -V    显示版本

只读能力:
  read_file        读文本文件
  list_directory   列目录
  stat_file        看文件元信息
  search_files     按文件名片段查找

  ★ 第一版**不提供任何写工具**。写操作需要显式审批与可回滚机制。

授权说明:
  ★ 本 server **默认没有任何访问权限**，必须显式 --allow。
  ★ 授权范围与桌面应用里的授权是**独立**的 —— 两边互不影响。
  ★ 所有路径都必须落在 --allow 给出的目录内；
    相对路径、`..` 穿越、符号链接逃逸都会被拒绝。

在 Claude Desktop 里配置（~/Library/Application Support/Claude/claude_desktop_config.json）:
  {{
    "mcpServers": {{
      "local-ai-assistant": {{
        "command": "{bin_path}",
        "args": ["--allow", "/Users/you/Documents"]
      }}
    }}
  }}
"#,
        bin_path = std::env::current_exe()
            .map(|p| p.display().to_string())
            .unwrap_or_else(|_| "/path/to/mcp-server".to_string())
    );
}
