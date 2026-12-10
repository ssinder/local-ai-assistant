//! llama-server sidecar 生命周期管理
//!
//! 启动参数全部基于本机实测（docs/benchmarks.md）固化，每一条都有理由：
//! - `--api-key`           实测无 key 返回 401，鉴权是必需的
//! - `--cors-origins`      默认是 `*`，必须收窄到应用自身的 origin
//! - `--no-webui`          我们有自己的界面，内置 WebUI 是攻击面
//! - 不加 `--props`        实测 POST /props 返回 501，系统提示无法被运行时篡改
//! - 不加 `--tools`        实测传 tools 时服务端不执行 shell，但开启会引入 exec_shell_command 路径
//! - `--chat-template-file` 剥离思考，23.5s → 0.5s
//! - `--parallel`          默认 4 路并发，8GB 机器必须降到 1

use crate::platform_probe;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use tokio::process::{Child, Command};
// ★ Stdio 仍从 std 导入 —— tokio::process::Stdio 不是公开导出的
use std::process::Stdio;

use serde::Serialize;
use tauri::Manager;
// ★ 引擎启动进度（第三十七轮）—— 复用 Tauri Channel，与下载进度同一机制
use tauri::ipc::Channel;

// ★ 硬件分档与错误分类已抽到 hw.rs —— 那里可以独立编译测试
//   （本文件依赖 tauri/serde/tokio/reqwest，没有完整 Cargo 工程就无法验证）。
//   本文件只保留与 Tauri 生命周期相关的部分。
use crate::hw::{
    classify_start_error, error_hint, port_available, Backend, HardwareTier,
};

/// 引擎启动进度事件。
///
/// ★ 为什么不给百分比：模型加载的真实进度无法从 /health 拿到，
///   编一个百分比会「看着精确实则假」—— 对小白不如老实说阶段 + 已等待秒数。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineStartProgress {
    /// preparing / spawning / loading / ready / failed
    pub phase: String,
    /// 面向小白的一句话
    pub message: String,
    /// 已等待秒数（仅 loading 阶段有意义）
    pub waited_secs: u64,
}

/// 推送进度（Channel 在前端关闭时 send 会失败 —— 吞掉，绝不影响启动本身）。
pub fn emit_progress(ch: Option<&Channel<EngineStartProgress>>, phase: &str, message: &str, waited: u64) {
    if let Some(ch) = ch {
        let _ = ch.send(EngineStartProgress {
            phase: phase.to_string(),
            message: message.to_string(),
            waited_secs: waited,
        });
    }
}

/// sidecar 配置
#[derive(Debug, Clone)]
pub struct SidecarConfig {
    pub model_path: PathBuf,
    pub port: u16,
    pub api_key: String,
    pub tier: HardwareTier,
    /// 计算后端 —— 决定用哪套 llama-server 预编译产物
    pub backend: Backend,
    /// 应用自身的 origin，用于 CORS 收窄
    pub app_origin: String,
    /// 剥离思考的模板路径（None = 用模型内嵌模板）
    ///
    /// ★ Qwen3.5 官方模板默认已关闭思考，通常不需要传；
    /// 仅当用户导入第三方混合思考模型时才需要。
    pub template_path: Option<PathBuf>,
    /// 额外保留的设备内存（MiB），供路由模式 LRU 使用
    pub memory_margin_mb: u64,
}

/// sidecar 状态
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SidecarStatus {
    pub running: bool,
    pub pid: Option<u32>,
    pub port: u16,
    pub model: Option<String>,
    pub tier: HardwareTier,
    pub backend: Backend,
    pub last_error: Option<String>,
    /// 错误分类码 —— 前端据此给出可操作的提示
    ///
    /// 取值：SIDECAR_START_FAILED / GPU_OOM / BACKEND_UNSUPPORTED /
    ///       MODEL_LOAD_FAILED / PORT_CONFLICT
    pub last_error_code: Option<String>,
}

pub struct SidecarManager {
    child: Mutex<Option<Child>>,
    config: Mutex<Option<SidecarConfig>>,
    status: Mutex<SidecarStatus>,
}

    /// ★★★ 构造 llama-server 的启动参数（纯函数，可独立测试）★★★
    ///
    /// ## 为什么要抽成纯函数
    ///
    /// 原来这些参数是直接写在 `start()` 里的 `vec![...]` 字面量。
    /// 后果是：**参数拼错、漏掉、顺序错了都没人发现** ——
    ///
    /// 只有真正把 llama-server 跑起来才知道不对，而那时已经太晚了
    /// （要下载模型、要 60 秒健康检查、要手动点按钮）。
    ///
    /// 抽成纯函数后，`cargo test` 就能断言：
    ///   - `--api-key` 一定在（少了 → 401）
    ///   - `--parallel` 一定跟着档位走（多了 → 8GB 机器 OOM）
    ///   - `--reasoning off` 一定在（少了 → 思考 3907 字、content 为空）
    ///   - `--cors-origins` 一定不是 `*`
    ///
    /// 这就是「让可测成为模块划分的约束」——
    /// 不是「为了写测试而改结构」，而是「改结构让它变得可测」。
    pub fn build_llama_args(cfg: &SidecarConfig) -> Vec<String> {
        let mut args: Vec<String> = vec![        "--model".into(),
            cfg.model_path.to_string_lossy().to_string(),
            "--host".into(),
            "127.0.0.1".into(),
            // ★ 只监听回环，不对外暴露
            "--port".into(),
            cfg.port.to_string(),
            "--ctx-size".into(),
            cfg.tier.ctx_size().to_string(),
            "--parallel".into(),
            cfg.tier.parallel().to_string(),
            "--threads".into(),
            cfg.tier.threads().to_string(),
            "--api-key".into(),
            cfg.api_key.clone(),
            // ★ CORS 默认是 `*`，必须收窄
            "--cors-origins".into(),
            cfg.app_origin.clone(),
            // ★ 禁用内置 WebUI
            "--no-webui".into(),
            "--jinja".into(),
            // ★★★ 关键：必须显式关闭思考
            //
            // llama-server 的 --reasoning 默认是 auto，语义是「从模板探测」，
            // 它会主动把 enable_thinking=true 注入模板，**覆盖** Qwen3.5 官方模板
            // 里「enable_thinking 未定义 → 关闭思考」的默认行为。
            //
            // 实测后果（Qwen3.5-0.8B，无 --reasoning）：
            //   reasoning = 3907 字 / finish_reason = length / content 为空字符串 / JSON 解析失败 / 耗时 5.82s
            // 加 --reasoning off 后：
            //   reasoning = 0 / completion = 334 / JSON 合法 / 耗时 2.27s
            //
            // 若将来要支持「允许思考」的模型，应改为按模型家族选择，而不是删掉这一行。
            "--reasoning".into(),
            "off".into(),
        ];

        // ★ 剥离思考的模板 —— 23.5s → 0.5s
        if let Some(tpl) = &cfg.template_path {
            if tpl.exists() {
                args.push("--chat-template-file".into());
                args.push(tpl.to_string_lossy().to_string());
            }
        }

        // 路由模式：多模型常驻 + LRU 卸载
        if cfg.memory_margin_mb > 0 {
            args.push("--models-memory-margin".into());
            args.push(cfg.memory_margin_mb.to_string());
        }

        args
    }

    /// 取得某个 flag 的下一个参数值
    ///
    /// ★ 只在测试里用 —— 生产代码不需要「读回参数」的能力。
    ///   加 `cfg(test)` 是为了让「这个 helper 只服务于断言」这件事在类型上可见。
    #[cfg(test)]
    fn arg_value<'a>(args: &'a [String], flag: &str) -> Option<&'a str> {
        args.iter()
            .position(|a| a == flag)
            .and_then(|i| args.get(i + 1))
            .map(|s| s.as_str())
    }

    /// 是否存在某个 flag
    #[cfg(test)]
    fn has_flag(args: &[String], flag: &str) -> bool {
        args.iter().any(|a| a == flag)
    }


/// ★ 健康检查超时（2026-12-10 真机实测后放宽：60 秒 → 180 秒）
///
/// ★ 为什么 60 秒不够：真机实测「同时跑两个 4B 模型」时，
///   加载到 28 秒还在 Loading model，60 秒就被健康检查超时**杀掉**。
///   而内存紧张时加载本来就会更慢 —— 那是**正常**的，不是失败。
pub const HEALTH_TIMEOUT_SECS: u64 = 180;

/// ★ 在首选端口被占用时，往后找一个空闲端口（最多试 20 个）
///
/// ★★★ 2026-12-10 真机实测：用户自己开着 Ollama / LM Studio 时，
///   固定端口被占 → App **100% 起不来**，只报「端口已被占用」。
///   而换端口对用户完全无感（端点由 Rust 返回，前端按返回的端口连）。
pub fn pick_available_port(preferred: u16) -> Option<u16> {
    if port_available(preferred) {
        return Some(preferred);
    }
    (1..=20u16)
        .map(|d| preferred.saturating_add(d))
        .find(|p| port_available(*p))
}

impl SidecarManager {
    pub fn new() -> Self {
        Self {
            child: Mutex::new(None),
            config: Mutex::new(None),
            status: Mutex::new(SidecarStatus {
                running: false,
                pid: None,
                port: 0,
                model: None,
                tier: HardwareTier::Standard,
                backend: Backend::Cpu,
                last_error: None,
                last_error_code: None,
            }),
        }
    }

    /// sidecar 二进制的完整路径（Tauri 会在打包时放到资源目录）
    fn resolve_binary(app: &tauri::AppHandle) -> Result<PathBuf, String> {
        let resource_dir = app
            .path()
            .resource_dir()
            .map_err(|e| format!("无法定位资源目录: {e}"))?;
        let exe = if cfg!(target_os = "windows") {
            "llama-server.exe"
        } else {
            "llama-server"
        };
        Ok(resource_dir.join("binaries").join(exe))
    }

    /// ★★★ 引擎二进制的候选路径（供能力探测用，不依赖 Tauri AppHandle）
    ///
    /// ## 为什么需要它
    ///
    /// `backend_usable` 必须在「**还没启动引擎**」的时候就能给出来 ——
    /// 用户在「你的电脑」卡片上就该看到真实的后端能力，
    /// 而不是启动失败之后才知道。
    ///
    /// 而 `resolve_binary` 需要 `AppHandle`（拿资源目录），
    /// 在纯函数式的硬件探测路径上拿不到。
    ///
    /// ## 探测顺序
    ///
    /// 1. 开发态：`app/src-tauri/binaries/`（源码树里的 sideload 目录）
    /// 2. 打包态：Tauri 资源目录下的 `binaries/`
    ///
    /// ★ 两个都找不到 → 返回 `None` → 上层按「只有 CPU」保守处理。
    pub fn candidate_binary_paths() -> Vec<PathBuf> {
        let exe_name = if cfg!(target_os = "windows") {
            "llama-server.exe"
        } else {
            "llama-server"
        };

        let mut paths = Vec::new();

        // 1. 源码树（dev 态）：从 CARGO_MANIFEST_DIR 推算
        //    app/src-tauri/ → app/src-tauri/binaries/
        if let Ok(manifest) = std::env::var("CARGO_MANIFEST_DIR") {
            let p = PathBuf::from(&manifest).join("binaries").join(exe_name);
            if p.exists() {
                paths.push(p);
            }
        }

        // 2. ★★★★★ 打包态：Tauri 资源目录下的 `binaries/`（第三十九轮补）★★★★★
        //
        // ★★★★ 为什么必须加（这是**打包形态下的严重缺陷**）★★★：
        //   ① 打包后二进制在 `.app/Contents/Resources/binaries/`
        //      （`tauri.conf.json` 的 `bundle.resources: ["binaries/*"]`）
        //   ② 而上面的路径 1 依赖 `CARGO_MANIFEST_DIR`
        //      → 那是**编译期**环境变量 → 运行时**不存在**
        //   ③ 路径 2 靠 cwd 向上找 → 用户从 `/Applications/xxx.app` 启动时
        //      cwd 是 `/` → **找不到**
        //   → ★★ 结果：`candidate_binary_paths()` 为空
        //     → `backend_usable = false`
        //     → 「当前计算后端不可用」→ **所有模型被拒**
        //     → ★★★ 用户装好 App 后**一个场景都跑不了**
        //     → 而这段函数的注释里明明写着「打包态：Tauri 资源目录」
        //       —— **声明了但没实现**（空承诺）
        //
        // ★ 怎么找到资源目录：`.app` 就在可执行文件旁边
        //   → 从 `std::env::current_exe()` 往上找 `Contents/Resources`
        //   → 不依赖 Tauri AppHandle（这个函数是纯函数式的）
        if let Ok(exe) = std::env::current_exe() {
            // .../本地 AI 助手.app/Contents/MacOS/local-ai-assistant
            // → 往上两级是 Contents/ → 再上一级是 .app/ → Resources/
            let mut dir: Option<&Path> = exe.parent();
            for _ in 0..4 {
                let cur = match dir {
                    Some(d) => d,
                    None => break,
                };
                // macOS: Contents/Resources/binaries；Windows/Linux: 旁边就是 binaries
                for base in [cur.join("Resources"), cur.to_path_buf()] {
                    let p = base.join("binaries").join(exe_name);
                    if p.exists() && !paths.contains(&p) {
                        paths.push(p);
                    }
                }
                dir = cur.parent();
            }
        }

        // 3. 当前工作目录向上找（源码运行时 cwd 通常是 app/ 或 app/src-tauri/）
        if let Ok(cwd) = std::env::current_dir() {
            let mut dir: Option<&Path> = Some(cwd.as_path());
            // 最多向上找 4 层，够覆盖 app/ → app/src-tauri/ 的层级
            for _ in 0..4 {
                let cur = match dir {
                    Some(d) => d,
                    None => break,
                };
                let p = cur.join("binaries").join(exe_name);
                if p.exists() && !paths.contains(&p) {
                    paths.push(p);
                }
                // 命中 src-tauri/binaries 就停
                let p2 = cur.join("src-tauri").join("binaries").join(exe_name);
                if p2.exists() && !paths.contains(&p2) {
                    paths.push(p2);
                }
                dir = cur.parent();
            }
        }

        paths
    }


/// 启动 llama-server
pub async fn start(
    &self,
    app: &tauri::AppHandle,
    cfg: SidecarConfig,
    progress: Option<&Channel<EngineStartProgress>>,
) -> Result<SidecarStatus, String> {
    // 已有实例则先停掉
    self.stop().await;

    emit_progress(progress, "preparing", "正在检查运行环境…", 0);

    // ★ 端口：被占就自动换一个（不再直接失败）
    let mut cfg = cfg;
    match pick_available_port(cfg.port) {
        Some(port) => {
            if port != cfg.port {
                emit_progress(
                    progress,
                    "preparing",
                    &format!("端口 {} 已被占用（可能你开着 Ollama / LM Studio），改用 {}", cfg.port, port),
                    0,
                );
                cfg.port = port;
            }
        }
        None => {
            let msg = format!(
                "端口 {} 及后续 20 个都被占用，请关掉占用端口的程序（常见的是 Ollama / LM Studio）后重试",
                cfg.port
            );
            self.set_error("PORT_CONFLICT", &msg);
            emit_progress(progress, "failed", &msg, 0);
            return Err(msg);
        }
    }

    let binary = Self::resolve_binary(app)?;
    if !binary.exists() {
        let msg = format!("推理引擎不存在: {}", binary.display());
        self.set_error("MODEL_LOAD_FAILED", &msg);
        emit_progress(progress, "failed", &msg, 0);
        return Err(msg);
    }

    let args = build_llama_args(&cfg);

    let mut cmd = Command::new(&binary);
    cmd.args(&args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        // ★ 必须捕获 stderr：Vulkan 显存不足时 llama-server 直接报错退出，
        //   错误原文只在 stderr 里。丢掉它用户只能看到「启动超时」。
        .stderr(Stdio::piped())
        .kill_on_drop(true);

        // macOS: 避免 App Nap 降低推理进程优先级
        #[cfg(target_os = "macos")]
        {
            cmd.env("LLAMA_METAL", "1");
        }

        let child = cmd
            .spawn()
            .map_err(|e| format!("启动推理引擎失败: {e}"))?;
        // ★ tokio::process::Child::id() 返回 Option<u32>（std 版返回 u32）
        let pid = child.id();

        *self.child.lock().unwrap() = Some(child);
        *self.config.lock().unwrap() = Some(cfg.clone());

        // ★★★ 真正耗时的是这里：llama-server 加载 1.28GB 模型到内存，
        //   /health 轮询期间必须让用户看到「还活着」（否则以为卡死）。
        emit_progress(progress, "loading", "正在把模型加载进内存，第一次会慢一些…", 0);

        // 等待健康检查通过 —— 每过一秒推一次已等待时间
        let ok = wait_healthy(
            cfg.port,
            std::time::Duration::from_secs(HEALTH_TIMEOUT_SECS),
            progress,
        )
        .await;
        if !ok {
            // ★ 进程已经退出 → 直接给出退出码与 stderr 尾部，而不是笼统的「超时」
            let (exit_hint, stderr_tail) = self.diagnose_exit().await;
            // ★★★ 2026-12-10：超时后我们会**自己停掉**这个进程 ★★★
            //   原来的文案写「进程仍在运行（健康检查未通过）」——
            //   而进程恰恰是 App 自己杀的，验证人因此被误导。
            self.stop().await;
            let code = classify_start_error(&stderr_tail);
            let hint = error_hint(code);
            let msg = format!(
                "{}\n{}",
                hint,
                match exit_hint {
                    Some(c) => format!("引擎自己退出了（退出码 {c}）\n{stderr_tail}"),
                    None => format!(
                        "启动超过 {HEALTH_TIMEOUT_SECS} 秒仍未就绪，**已停止本次启动**（不是你的其它程序在跑）。\n\
                         常见原因：内存不够（同时开着别的模型）、磁盘慢、模型太大。\n\
                         → 关掉其它占内存的程序再试，或换一个更小的模型。\n{stderr_tail}"
                    ),
                }
            );
            self.set_error(code, &msg);
            emit_progress(progress, "failed", &msg, HEALTH_TIMEOUT_SECS);
            return Err(msg);
        }

        emit_progress(progress, "ready", "引擎已就绪", 0);
        let status = SidecarStatus {
            running: true,
            pid,
            port: cfg.port,
            model: cfg
                .model_path
                .file_name()
                .map(|s| s.to_string_lossy().to_string()),
            tier: cfg.tier,
            backend: cfg.backend,
            last_error: None,
            last_error_code: None,
        };
        *self.status.lock().unwrap() = status.clone();
        Ok(status)
    }

    /// ★★★★ 停止推理引擎
    ///
    /// ★★★ 第二十轮修复：`MutexGuard` **不能跨 `.await` 存活**。
    ///
    ///   原写法：
    ///   ```rust
    ///   if let Some(mut child) = self.child.lock().unwrap().take() {
    ///       let _ = child.kill().await;   // ← guard 活到这里
    ///   }
    ///   ```
    ///   `self.child.lock()` 返回的 `MutexGuard` 在 `if let` 的整个块里都活着，
    ///   而块内有 `.await` → 整个 `Future` 变成 **非 `Send`**。
    ///
    ///   后果（`cargo build --release` 才暴露，`cargo test --lib` **发现不了**）：
    ///   Tauri 的 `generate_handler!` 要求命令的 Future 是 `Send`，
    ///   于是 `start_sidecar` / `stop_sidecar` **编译失败**：
    ///   `MutexGuard<'_, Option<Child>> cannot be sent between threads safely`。
    ///
    ///   → 修法：把 guard 从临时变量里**取出来**，让它在 `.await` 之前就析构。
    ///     `let mut guard = ...; let child = guard.take(); drop(guard);`
    ///     这样 `.await` 时已经没有 guard 存活了。
    ///
    /// ★★ 教训：「`cargo test --lib` 全绿」不等于「能编译」。
    ///   命令函数的 `Send` 约束只有在 `main.rs` 的 handler 注册时才被检查。
    pub async fn stop(&self) {
        // ★ 先取出来，再释放锁，最后才 await
        let child = {
            let mut guard = self.child.lock().unwrap();
            guard.take()
        };

        if let Some(mut child) = child {
            // ★ tokio::process::Child 的 kill/wait 都是 async 的
            let _ = child.kill().await;
            let _ = child.wait().await;
        }

        let mut st = self.status.lock().unwrap();
        st.running = false;
        st.pid = None;
    }

    pub fn status(&self) -> SidecarStatus {
        self.status.lock().unwrap().clone()
    }

    /// ★ 当前的 API Key —— 前端需要它才能调 LLM
    ///
    /// 没有这个就拿不到 key，引擎启动后前端无从连接。
    pub fn api_key(&self) -> String {
        self.config
            .lock()
            .unwrap()
            .as_ref()
            .map(|c| c.api_key.clone())
            .unwrap_or_default()
    }

    fn set_error(&self, code: &str, msg: &str) {
        let mut st = self.status.lock().unwrap();
        st.running = false;
        st.last_error = Some(msg.to_string());
        st.last_error_code = Some(code.to_string());
    }

    /// ★ 诊断启动失败：读子进程 stderr 尾部并分类
    ///
    /// 关键场景：Vulkan 显存不足时 llama.cpp **不会**自动回退 CPU，
    /// 而是直接报错退出。没有这段，用户只能看到「启动超时」这种无法自诊断的信息。
    ///
    /// ★★★★ 第二十轮修复：`MutexGuard` **不能跨 `.await` 存活**。
    ///
    ///   原写法在 `let mut guard = self.child.lock().unwrap();` 之后直接
    ///   `stderr.read(&mut buf).await` —— guard 活过了 await → Future 非 `Send`
    ///   → `start_sidecar` 编译失败。
    ///
    ///   → 修法：把「需要 await 的那部分」在**锁外**完成。
    ///     但 stderr 管道本身在 `Child` 里，必须借出引用…
    ///     → 这里用 `Mutex` 换成能跨 await 的设计代价太大，
    ///       改用**先把 stderr 读出来再 await**的等价写法：
    ///       在锁内把 stderr 的所有权「取出来」（`take()`），锁立刻释放，
    ///       然后在锁外 await 读取。
    async fn diagnose_exit(&self) -> (Option<i32>, String) {
        // ★ 在锁内把 stderr 管道取出来，锁随即释放
        let (exit_code, stderr_pipe) = {
            let mut guard = self.child.lock().unwrap();
            let child = match guard.as_mut() {
                Some(c) => c,
                None => return (None, String::new()),
            };
            // 若进程仍在跑说明只是健康检查没通过，不做退出码判断
            match child.try_wait() {
                Ok(Some(status)) => (status.code(), child.stderr.take()),
                _ => (None, None),
            }
        };

        // ★ 在锁外 await —— 此时已经没有 MutexGuard 存活
        let mut tail = String::new();
        if let Some(mut stderr) = stderr_pipe {
            use tokio::io::AsyncReadExt;
            let mut buf = vec![0u8; 8192];
            if let Ok(n) = stderr.read(&mut buf).await {
                tail = String::from_utf8_lossy(&buf[..n]).to_string();
            }
        }
        (exit_code, tail)
    }

    /// 崩溃自恢复：检测到进程已退出则尝试重启
    pub async fn ensure_alive(&self, app: &tauri::AppHandle) -> Result<SidecarStatus, String> {
        let alive = {
            let mut guard = self.child.lock().unwrap();
            match guard.as_mut() {
                Some(c) => matches!(c.try_wait(), Ok(None)),
                None => false,
            }
        };
        if alive {
            return Ok(self.status());
        }
        // 进程已死 —— 用同样的配置重启
        let cfg = self.config.lock().unwrap().clone();
        match cfg {
            Some(c) => {
                eprintln!("sidecar 已崩溃，尝试重启");
                // ★ 自动重启没有前端在等待进度 —— 传 None
                self.start(app, c, None).await
            }
            None => Err("sidecar 未运行且无配置可重启".into()),
        }
    }
}

/// 健康检查轮询（带进度：每秒推一次「已等待 N 秒」）
async fn wait_healthy(
    port: u16,
    timeout: std::time::Duration,
    progress: Option<&Channel<EngineStartProgress>>,
) -> bool {
    let start = std::time::Instant::now();
    let url = format!("http://127.0.0.1:{port}/health");
    let mut last_reported_sec: u64 = 0;
    while start.elapsed() < timeout {
        if let Ok(client) = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(2))
            .no_proxy() // ★ 本地请求必须绕过代理
            .build()
        {
            if let Ok(resp) = client.get(&url).send().await {
                if resp.status().is_success() {
                    return true;
                }
            }
        }
        // ★ 只在秒数变化时推，避免 500ms 一轮刷屏
        let sec = start.elapsed().as_secs();
        if sec > last_reported_sec {
            last_reported_sec = sec;
            let msg = if sec <= 3 {
                "正在加载模型…".to_string()
            } else if sec <= 12 {
                format!("模型还在加载中（已等待 {sec} 秒）")
            } else {
                format!("加载时间比平时长（已等待 {sec} 秒），请再耐心等一下")
            };
            emit_progress(progress, "loading", &msg, sec);
        }
        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
    }
    false
}

/// 读取物理内存（GB）
///
/// ★ Windows 分支此前是空的，导致所有 Windows 机器都落到 16GB 默认值，
///   一律被判成 Standard 档 —— 一台 8GB 机器会被误配 2B 模型 + ctx 8192。
pub fn total_memory_gb() -> u32 {
    #[cfg(target_os = "macos")]
    {
        // sysctl -n hw.memsize
        if let Ok(out) = std::process::Command::new("sysctl")
            .args(["-n", "hw.memsize"])
            .output()
        {
            // ★ 判定逻辑抽到 platform_probe（平台无关 → 可测）
            let text = String::from_utf8_lossy(&out.stdout);
            if let Some(bytes) = platform_probe::parse_macos_total_memory_bytes(&text) {
                return platform_probe::bytes_to_gb(bytes);
            }
        }
    }
    #[cfg(target_os = "windows")]
    {
        // 优先用 PowerShell CIM（免额外依赖，免 wmic 在新版本 Windows 被移除的问题）
        if let Ok(out) = std::process::Command::new("powershell")
            .args([
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                "(Get-CimInstance Win32_ComputerSystem).TotalPhysicalMemory",
            ])
            .output()
        {
            // ★ 判定逻辑抽到 platform_probe（平台无关 → 可测）
            let text = String::from_utf8_lossy(&out.stdout);
            if let Some(bytes) = platform_probe::parse_windows_total_memory_bytes(&text) {
                return platform_probe::bytes_to_gb(bytes);
            }
        }
        // 兜底：wmic（Windows 10 早期版本）
        if let Ok(out) = std::process::Command::new("wmic")
            .args(["OS", "get", "TotalVisibleMemorySize"])
            .output()
        {
            // ★ 判定逻辑抽到 platform_probe（平台无关 → 可测）
            let text = String::from_utf8_lossy(&out.stdout);
            if let Some(kb) = platform_probe::parse_wmic_total_memory_kb(&text) {
                return (kb / 1024 / 1024) as u32;
            }
        }
    }
    // ★★★ Linux：/proc/meminfo 的 MemTotal（实测补上）★★★
    //
    // ★ 之前这里**没有 Linux 分支** → 落到下面的 `16` 保守默认值
    //   → 而 available_memory_gb() 在 Linux 上读 /proc/meminfo 得到**真实值**
    //   → ★ 结果：Linux 机器上「可用内存」可能大于「总内存」
    //   → 断言 available <= total 失败
    //   → ★ 更要紧的是：64GB 的 Linux 机器会被当成 16GB → 选型全错
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        if let Ok(text) = std::fs::read_to_string("/proc/meminfo") {
            if let Some(kb) = platform_probe::parse_linux_memtotal_kb(&text) {
                return platform_probe::kb_to_gb(kb);
            }
        }
    }
    16 // 保守默认值
}

/// ★★★★ 探测「本机**实际具备**的后端能力」
///
/// ## 为什么需要这个函数（第四十轮新增）
///
/// `detect_backend()` 回答的是「**这台机器**有什么」，
/// 而产品真正要回答的是「**这台机器 + 我们发下去的二进制**能跑什么」。
///
/// ★★★ 这两者在 Windows 上**会不一致**，而且是一等公民级的缺陷：
///
/// | 来源 | Windows 核显机器 |
/// |---|---|
/// | `detect_backend()` | `Vulkan`（因为没有 nvidia-smi 就走 Vulkan 分支）|
/// | 实际下发的二进制 | `win-cpu-x64`（**纯 CPU**）|
/// | 用户看到的界面 | 「Vulkan 计算方式」|
/// | **实际跑的速度** | **CPU 速度（慢 3–10 倍）**|
///
/// → 代码**声称**用 GPU 加速，**实际**是纯 CPU 推理。
///   这不是「慢一点」，是**对用户撒谎** —— 而且用户无从察觉。
///
/// ## 修复方式（三处配合，缺一不可）
///
/// 1. **产物分发**：setup 脚本按后端下载对应产物
///    （`win-vulkan-x64` / `win-cpu-x64`），见 `scripts/setup_sidecar_binaries.py`。
/// 2. **能力校验**：本函数读取引擎二进制**自报的后端**，
///    与 `detect_backend()` 求交集 —— 只有**两者都支持**的后端才算可用。
/// 3. **如实上报**：`backend_usable` 不再硬编码 `true`。
///
/// ## ★★ 为什么用 `--list-devices` 而不是 `--version`
///
/// ★ 第一版实现用 `--version` 解析 `backends:` 段 ——
///   **实测证明这是错的**：
///
/// ```text
/// $ llama-server --version
/// version: 0.8.0-dev (build 12038, commit a7a490a49)
/// built with AppleClang 21.0.0.21000101 for Darwin arm64
/// ```
///
/// **根本没有 `backends:` 这一段。**
/// （这个假设是从别的工具的输出格式想当然来的，
///   被本项目的测试当场抓出来 —— 如果不写测试，这段代码会一直错下去，
///   而 `backend_usable` 会永远返回 `false`，界面永远显示「后端不可用」。）
///
/// 而 `--list-devices` 是 llama.cpp **官方**的设备列举机制，输出稳定：
///
/// ```text
/// $ llama-server --list-devices
/// Available devices:
///   MTL0: Apple M4 Pro (16384 MiB, 16383 MiB free)
///   BLAS: Accelerate (0 MiB, 0 MiB free)
/// ```
///
/// → 设备名前缀 `MTL` = Metal、`Vulkan` = Vulkan、`CUDA` = CUDA。
///   CPU 永远可用（llama.cpp 必编）。
///
/// ## 降级策略
///
/// 探测失败（文件不存在 / 命令起不来）→ 返回 `None`，
/// 调用方**保守地**当作「不可用」。
/// ★ 宁可少报能力，也不要多报 —— 多报会让用户以为有 GPU 加速。
pub fn probe_actual_backends(binary: &Path) -> Option<Vec<Backend>> {
    if !binary.exists() {
        return None;
    }

    let out = std::process::Command::new(binary)
        .arg("--list-devices")
        .output()
        .ok()?;

    // llama-server 把设备列表打到 stdout 或 stderr，两个都读
    let mut text = String::from_utf8_lossy(&out.stdout).to_string();
    text.push('\n');
    text.push_str(&String::from_utf8_lossy(&out.stderr));

    let upper = text.to_uppercase();

    // ★ 只看「Available devices:」之后的部分 ——
    //   之前的行可能有构建信息，不能拿来判断。
    let devices_section = match upper.find("AVAILABLE DEVICES:") {
        Some(idx) => &upper[idx..],
        // ★ 认不出设备段 → 认为没有 GPU 设备（保守）
        None => return Some(vec![Backend::Cpu]),
    };

    let mut result = Vec::new();
    if devices_section.contains("MTL") || devices_section.contains("METAL") {
        result.push(Backend::Metal);
    }
    if devices_section.contains("VULKAN") {
        result.push(Backend::Vulkan);
    }
    if devices_section.contains("CUDA") {
        result.push(Backend::Cuda);
    }
    // ★ CPU 永远可用（llama.cpp 必编 CPU 后端）
    result.push(Backend::Cpu);
    Some(result)
}

/// ★★ 该后端在**当前实际二进制**下能不能用
///
/// ★ 这才是 `backend_usable` 的真实含义 —— 不是「检测到了」，
///   而是「**这个二进制里真的编进去了**」。
pub fn backend_usable_for(binary: &Path, wanted: Backend) -> bool {
    // ★ 二进制压根不存在 → 一律不可用。
    //   「引擎没装」和「引擎能用 CPU」是两件事 ——
    //   说「CPU 可用」会让用户以为至少能跑，实际启动就会失败。
    if !binary.exists() {
        return false;
    }
    match probe_actual_backends(binary) {
        Some(list) => list.contains(&wanted),
        // ★ 探测失败 → 保守：判不可用
        //   （GPU 加速是「有则更好」，误报会让用户以为很快，实际很慢）
        None => false,
    }
}

/// ★★★★ 「本机检测到的后端」在**实际二进制**下是否真的可用
///
/// ★★★ 这是给 `DeviceProfile.backend_usable` 用的**唯一入口**。
///
/// ## 为什么要有这一层间接
///
/// `detect_backend()` 说的是「机器有什么」，
/// `backend_usable_for()` 说的是「某个具体二进制支不支持某后端」——
/// 而**发下去的到底是哪个二进制，取决于打包与 setup 脚本**。
///
/// 这三件事必须求交集才能得到诚实的答案：
/// ```
/// 可用 = 机器支持 ∩ 二进制支持
/// ```
///
/// ## 找不到二进制时
///
/// 找不到 → 保守返回 `false`（除非检测到的就是 CPU）。
/// ★ 理由：找不到引擎二进制，用户马上就会看到「引擎不存在」的报错 ——
///   在那之前告诉他「GPU 可用」毫无意义。
pub fn detect_backend_usable() -> bool {
    let wanted = detect_backend();

    // CPU 永远可用（前提是二进制存在）—— 但如果二进制压根不存在，
    // 那也不能说「可用」。
    let candidates = SidecarManager::candidate_binary_paths();
    if candidates.is_empty() {
        return false;
    }

    // 任一候选二进制支持该后端即算可用
    candidates
        .iter()
        .any(|p| backend_usable_for(p, wanted))
}

/// ★ 检测可用后端
///
/// 依据调研（research/本地AI助手-目标硬件基线调研.md）：
/// - macOS → Metal（统一内存，无显存概念）
/// - Windows + NVIDIA 独显 → CUDA
/// - Windows 无独显 → Vulkan（核显，Win11 自带 runtime，不需要装 CUDA Toolkit）
/// - 其他 → CPU
///
/// 注意：DirectML 已排除。llama.cpp 的 17 个官方后端里没有 DirectML，
/// 微软已把它移入 maintenance mode，ONNX Runtime + DirectML 跑 1.5B 只有 8.3 tok/s。
pub fn detect_backend() -> Backend {
    #[cfg(target_os = "macos")]
    {
        return Backend::Metal;
    }
    #[cfg(target_os = "windows")]
    {
        // NVIDIA 独显优先
        if let Ok(out) = std::process::Command::new("nvidia-smi")
            .args(["--query-gpu=memory.total", "--format=csv,noheader,nounits"])
            .output()
        {
            // ★★★★ 第五十一轮修正：判定逻辑抽到 `platform_probe`（平台无关，可测）★★★★
            //
            //   ★★★ 双重缺陷（都只在 **Windows** 上暴露，因为整段在 `#[cfg(windows)]` 里）：
            //     ① **编译不过** —— `String::from_utf8_lossy()` 返回的是
            //        `Cow<'_, str>`（永不出错的借用/拥有切换），
            //        **不是 `Result`** → `if let Ok(s) = ...` 类型不匹配
            //        → `error[E0308]: mismatched types` → **Windows 构建直接失败**
            //     ② **即使能编译也永远不匹配** —— `Ok` 分支永远进不去
            //        → Windows + NVIDIA 独显的用户**永远拿不到 CUDA**
            //
            //   ★★★ 修法不只是「改对写法」，而是**把判定逻辑挪出平台分支**：
            //     → `platform_probe::nvidia_vram_sufficient()` 是平台无关的纯函数
            //     → **macOS 上也能编译、也能测** → 不再有平台盲区
            //     → 这里只负责「拿到 nvidia-smi 的文本」
            let text = String::from_utf8_lossy(&out.stdout);
            if platform_probe::nvidia_vram_sufficient(&text, 2048) {
                return Backend::Cuda;
            }
        }
        // 核显 / AMD 独显 → Vulkan
        return Backend::Vulkan;
    }
    #[allow(unreachable_code)]
    Backend::Cpu
}

#[allow(dead_code)]
fn _unused(_: HashMap<String, String>, _: &Path) {}

/// 全局互斥锁 —— 保证同一时刻只有一个 llama-server 进程
///
/// 实测：Apple Silicon 统一内存下多个推理进程会争抢显存，
/// Metal 报 Insufficient Memory 且 backend 进入不可恢复的 error state。
/// 因此模型切换必须走 llama-server 的路由模式（--models-dir），
/// 而不是启动/停止多个进程。
static SIDECAR_LOCK: std::sync::OnceLock<tokio::sync::Mutex<()>> = std::sync::OnceLock::new();

pub fn sidecar_lock() -> &'static tokio::sync::Mutex<()> {
    SIDECAR_LOCK.get_or_init(|| tokio::sync::Mutex::new(()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cfg_for(tier: HardwareTier) -> SidecarConfig {
        SidecarConfig {
            model_path: PathBuf::from("/tmp/model.gguf"),
            port: 8310,
            api_key: "test-key".into(),
            tier,
            backend: Backend::Cpu,
            app_origin: "tauri://localhost".into(),
            template_path: None,
            memory_margin_mb: 512,
        }
    }

    // ── 启动参数 ─────────────────────────────────────────────
    //
    // ★ 这一组测试的价值：把「实测得出的结论」变成断言。
    //   之前这些参数是硬编码的字面量，没有任何东西守着它们 ——
    //   有人重构时删掉 --api-key 或 --reasoning off，测试全绿，
    //   但用户会遇到 401 或「回答为空」。

    /// ★ 鉴权必须有 —— 实测无 key 返回 401
    #[test]
    fn always_passes_api_key() {
        let args = build_llama_args(&cfg_for(HardwareTier::Standard));
        assert_eq!(arg_value(&args, "--api-key"), Some("test-key"));
    }

    /// ★ CORS 必须收窄 —— llama-server 默认是 `*`
    #[test]
    fn cors_is_never_wildcard() {
        let args = build_llama_args(&cfg_for(HardwareTier::Standard));
        let cors = arg_value(&args, "--cors-origins").unwrap();
        assert_ne!(cors, "*", "CORS 不能是通配符");
        assert_eq!(cors, "tauri://localhost");
    }

    /// ★★★ 思考必须关闭 —— 这是实测踩过的最痛的坑
    ///   不加 --reasoning off：reasoning 3907 字 / content 为空 / 耗时 5.82s
    #[test]
    fn reasoning_is_always_off() {
        let args = build_llama_args(&cfg_for(HardwareTier::Standard));
        assert_eq!(arg_value(&args, "--reasoning"), Some("off"));
    }

    /// ★ 内置 WebUI 是攻击面 —— 必须禁用
    #[test]
    fn webui_is_disabled() {
        let args = build_llama_args(&cfg_for(HardwareTier::Standard));
        assert!(has_flag(&args, "--no-webui"));
    }

    /// ★ 只监听回环地址
    #[test]
    fn binds_loopback_only() {
        let args = build_llama_args(&cfg_for(HardwareTier::Standard));
        assert_eq!(arg_value(&args, "--host"), Some("127.0.0.1"));
    }

    /// ★★★★ 并发数必须**恒为 1** —— 不是「跟着档位走」
    ///
    /// ## 这条断言的来历（第十四轮）
    ///
    /// 第一版写的是「并发跟着档位走」：
    ///   Minimal=1, Standard=1, **Performance=2**
    ///
    /// 看起来合理（高性能机器多开一路），但**在 llama.cpp 上是错的**：
    /// `--ctx-size` 是**整个 KV cache 池的总预算**，
    /// `--parallel N` 把它切成 N 份，每 slot 只拿到 `ctx / N`：
    ///
    /// ```text
    /// --ctx-size 16384 --parallel 2  →  n_ctx_slot = 8192
    /// ```
    ///
    /// ★★ 后果：增强档用户以为有 16K 上下文，实际只有 8K。
    ///   长文档超过 8192 token 直接失败，报错说「上下文不够」，
    ///   而用户明明配的是 16384 —— **这个错误无法自解释**。
    ///
    /// ★★ 而本应用是**单用户串行**编排（runner.ts 逐步 await），
    ///   并发 2 换不来任何吞吐，只换来上下文砍半 + KV cache 占用翻倍。
    ///
    /// ★ 所以现在全部档位一律 1，ctx 给足。
    ///   这条断言就是防止有人改回 2 —— 它守护的是一个**真实缺陷**，
    ///   不是风格偏好。
    #[test]
    fn parallel_is_always_one() {
        for tier in [
            HardwareTier::Minimal,
            HardwareTier::Standard,
            HardwareTier::Performance,
        ] {
            let args = build_llama_args(&cfg_for(tier));
            assert_eq!(
                arg_value(&args, "--parallel"),
                Some("1"),
                "{tier:?} 的并发必须是 1 —— \
                 --parallel N 会把 --ctx-size 切成 ctx/N，每请求上下文只剩一半"
            );
        }
    }

    /// ctx 必须跟着档位走
    #[test]
    fn ctx_follows_tier() {
        for (tier, want) in [
            (HardwareTier::Minimal, "4096"),
            (HardwareTier::Standard, "8192"),
            (HardwareTier::Performance, "16384"),
        ] {
            let args = build_llama_args(&cfg_for(tier));
            assert_eq!(arg_value(&args, "--ctx-size"), Some(want));
        }
    }

    /// ★ 刻意不加的参数 —— 加了就有安全/稳定性风险
    #[test]
    fn dangerous_flags_are_absent() {
        let args = build_llama_args(&cfg_for(HardwareTier::Standard));
        // --tools 会开启 exec_shell_command，绕过沙箱
        assert!(!has_flag(&args, "--tools"));
        // --props 允许运行时改全局参数
        assert!(!has_flag(&args, "--props"));
    }

    /// 模型路径必须原样传给 llama-server
    #[test]
    fn model_path_is_passed_through() {
        let mut c = cfg_for(HardwareTier::Standard);
        c.model_path = PathBuf::from("/models/qwen3.5-2b-q4km.gguf");
        let args = build_llama_args(&c);
        assert_eq!(
            arg_value(&args, "--model"),
            Some("/models/qwen3.5-2b-q4km.gguf")
        );
    }

    /// 模板文件不存在时不应传 --chat-template-file（传了会启动失败）
    #[test]
    fn missing_template_is_skipped() {
        let mut c = cfg_for(HardwareTier::Standard);
        c.template_path = Some(PathBuf::from("/nonexistent/template.jinja"));
        let args = build_llama_args(&c);
        assert!(!has_flag(&args, "--chat-template-file"));
    }

    /// LRU 内存余量在开启时要传
    #[test]
    fn memory_margin_is_passed_when_enabled() {
        let args = build_llama_args(&cfg_for(HardwareTier::Standard));
        assert_eq!(arg_value(&args, "--models-memory-margin"), Some("512"));

        let mut c = cfg_for(HardwareTier::Standard);
        c.memory_margin_mb = 0;
        let args2 = build_llama_args(&c);
        assert!(!has_flag(&args2, "--models-memory-margin"));
    }

    // ══════════════════════════════════════════════════════════
    // ★★★★ 第四十轮：后端能力探测（Windows 撒谎缺陷）
    // ══════════════════════════════════════════════════════════

    /// ★★ 解析 llama.cpp `--list-devices` 的设备列表
    ///
    /// 真实输出格式（实测 macOS arm64 / b12038）：
    /// ```text
    /// Available devices:
    ///   MTL0: Apple M4 Pro (16384 MiB, 16383 MiB free)
    ///   BLAS: Accelerate (0 MiB, 0 MiB free)
    /// ```
    #[test]
    fn parses_devices_from_list_devices_output() {
        let exe = write_fake_version_exe(
            "Available devices:\n  MTL0: Apple M4 Pro (16384 MiB, 16383 MiB free)\n  BLAS: Accelerate (0 MiB, 0 MiB free)\n",
        );
        let backends = probe_actual_backends(&exe).expect("应能解析");
        assert!(backends.contains(&Backend::Metal));
        assert!(backends.contains(&Backend::Cpu));
        assert!(!backends.contains(&Backend::Vulkan));
    }

    /// ★★ Vulkan 产物（Windows 核显）必须被认出来
    #[test]
    fn pick_available_port_skips_occupied_one() {
        // ★ 占住一个端口，断言会往后找而不是直接失败
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let taken = listener.local_addr().unwrap().port();
        let picked = pick_available_port(taken).expect("应能找到后续空闲端口");
        assert_ne!(picked, taken, "被占的端口不能被选中");
        assert!(picked > taken && picked <= taken.saturating_add(20));
    }

    #[test]
    fn pick_available_port_prefers_the_requested_one() {
        // ★ 先找一个空闲端口，然后断言「首选可用时原样返回」
        let probe = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let free = probe.local_addr().unwrap().port();
        drop(probe);
        assert_eq!(pick_available_port(free), Some(free));
    }

    #[test]
    fn health_timeout_is_generous_but_finite() {
        // ★ 60 秒是真机实测不够的（两个 4B 同时跑，28 秒还在 Loading）
        assert!(HEALTH_TIMEOUT_SECS >= 120, "超时不能太短");
        assert!(HEALTH_TIMEOUT_SECS <= 600, "超时也不能无限");
    }

    #[test]
    fn detects_vulkan_backend() {
        let exe = write_fake_version_exe(
            "Available devices:\n  Vulkan0: NVIDIA GeForce RTX 3060 (12288 MiB, 12000 MiB free)\n",
        );
        let backends = probe_actual_backends(&exe).expect("应能解析");
        assert!(backends.contains(&Backend::Vulkan));
        assert!(!backends.contains(&Backend::Metal));
    }

    /// ★★★★ 核心不变式：**纯 CPU 产物绝不能被当成 Vulkan 可用**
    ///
    /// 这是第四十轮缺陷的直接回归测试。
    /// 原来 `backend_usable` 硬编码 `true`，
    /// 于是「检测到 Vulkan + 实际是 CPU 产物」会静默通过。
    #[test]
    fn cpu_binary_is_not_usable_as_vulkan() {
        let exe = write_fake_version_exe(
            "Available devices:\n  CPU: 12 threads\n",
        );
        assert!(!backend_usable_for(&exe, Backend::Vulkan));
        assert!(!backend_usable_for(&exe, Backend::Metal));
        assert!(backend_usable_for(&exe, Backend::Cpu));
    }

    /// ★★ 反向：Vulkan 产物**应该**被当成 Vulkan 可用
    ///
    /// ★ 与上一条成对 —— 只测「CPU 不是 Vulkan」会漏掉
    /// 「判定函数一律返回 false」这种过度保守的错误实现。
    #[test]
    fn vulkan_binary_is_usable_as_vulkan() {
        let exe = write_fake_version_exe(
            "Available devices:\n  Vulkan0: Intel UHD Graphics (2048 MiB, 2000 MiB free)\n",
        );
        assert!(backend_usable_for(&exe, Backend::Vulkan));
    }

    /// ★★ 认不出设备段时保守降级为 CPU（而不是空列表）
    #[test]
    fn unknown_device_output_falls_back_to_cpu() {
        let exe = write_fake_version_exe("some totally unrelated output\n");
        let backends = probe_actual_backends(&exe).expect("应能解析");
        assert_eq!(backends, vec![Backend::Cpu]);
    }

    /// ★★ 二进制不存在时，探测失败 → 一律不可用
    #[test]
    fn missing_binary_is_not_gpu_usable() {
        let missing = PathBuf::from("/nonexistent/llama-server");
        assert!(!backend_usable_for(&missing, Backend::Vulkan));
        assert!(!backend_usable_for(&missing, Backend::Metal));
        // ★ CPU 也判不可用 —— 因为连二进制都没有
        //   （保守：引擎根本没装，谈不上「CPU 可用」）
        assert!(!backend_usable_for(&missing, Backend::Cpu));
    }

    /// ★★ 写一个只输出指定文本的假可执行文件
    ///
    /// 用 shell 脚本而不是二进制 —— 跨平台且足够表达「--list-devices 的输出」。
    /// ★ 只在 unix 上生效；Windows CI 跳过（`cfg(unix)`）。
    #[cfg(unix)]
    fn write_fake_version_exe(output: &str) -> PathBuf {
        use std::io::Write;
        let dir = std::env::temp_dir().join(format!(
            "laa-fake-ver-{}-{:?}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("llama-server");
        let mut f = std::fs::File::create(&path).unwrap();
        // 用单引号包住 payload，避免内容里的引号/反引号破坏脚本
        write!(f, "#!/bin/sh\ncat <<'LAA_EOF'\n{}\nLAA_EOF\n", output).unwrap();
        drop(f);
        use std::os::unix::fs::PermissionsExt;
        let mut perms = std::fs::metadata(&path).unwrap().permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&path, perms).unwrap();
        path
    }
}
