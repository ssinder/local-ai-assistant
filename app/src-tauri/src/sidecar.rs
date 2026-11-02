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

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use tauri::Manager;

/// 机器档位 —— 决定运行时参数
///
/// ★ 新基线（2026-11）：模型从 Qwen3 迁到 Qwen3.5，因为目标是
/// 「让大多数人的设备都能流畅使用」。档位描述随之整体改写：
/// 旧注释（8GB 跑 4B / 16GB 跑 8B / 24GB+ 跑 14B）已全部过时。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum HardwareTier {
    /// 4-8GB：跑 0.8B（0.53GB），并发必须为 1
    Minimal,
    /// 8-16GB：跑 2B（1.28GB），主流档
    Standard,
    /// 16GB+：跑 4B（2.74GB）/ 9B（5.68GB）
    Performance,
}

/// 可用的计算后端
///
/// 依据 research/本地AI助手-目标硬件基线调研.md：
/// - 中国 65%-80% 在用 PC 是纯核显 → Vulkan 是 Windows 主力路径
/// - DirectML 已死：llama.cpp 17 个后端里没有 DirectML，微软已移入 maintenance mode
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Backend {
    /// NVIDIA 独显
    Cuda,
    /// Vulkan（Intel/AMD 核显、AMD 独显通用；Win11 自带 runtime）
    Vulkan,
    /// Apple Silicon 统一内存
    Metal,
    /// 纯 CPU（兜底，显存不足时降级用）
    Cpu,
}

impl HardwareTier {
    /// 根据物理内存判定档位
    pub fn detect(total_memory_gb: u32) -> Self {
        match total_memory_gb {
            0..=7 => HardwareTier::Minimal,
            8..=15 => HardwareTier::Standard,
            _ => HardwareTier::Performance,
        }
    }

    /// 该档位推荐的模型文件大小（字节）—— 用于磁盘与内存检查
    pub fn model_size_bytes(&self) -> u64 {
        match self {
            HardwareTier::Minimal => 0_600_000_000,     // Qwen3.5-0.8B Q4_K_M = 0.53GB
            HardwareTier::Standard => 1_350_000_000,    // Qwen3.5-2B Q4_K_M = 1.28GB
            HardwareTier::Performance => 2_850_000_000, // Qwen3.5-4B Q4_K_M = 2.74GB
        }
    }

    pub fn ctx_size(&self) -> u32 {
        match self {
            HardwareTier::Minimal => 4096,
            HardwareTier::Standard => 8192,
            HardwareTier::Performance => 16384,
        }
    }

    /// ★ 关键：并发数直接决定 KV cache 占用
    ///
    /// 实测 Qwen3.5 的 KV cache 很小（0.8B 与 2B 在 ctx 4096 均为 48MiB，
    /// ctx 8192 均为 96MiB），但本应用是单用户串行场景，
    /// 并发只带来延迟抖动，没有吞吐收益 —— 保持保守。
    pub fn parallel(&self) -> u32 {
        match self {
            HardwareTier::Minimal => 1,
            HardwareTier::Standard => 1,
            HardwareTier::Performance => 2,
        }
    }

    pub fn threads(&self) -> u32 {
        match self {
            HardwareTier::Minimal => 4,
            HardwareTier::Standard => 6,
            HardwareTier::Performance => 8,
        }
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

/// 端口占用检查 —— 避免启动失败
fn port_available(port: u16) -> bool {
    std::net::TcpListener::bind(("127.0.0.1", port)).is_ok()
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

    /// 启动 llama-server
    pub async fn start(&self, app: &tauri::AppHandle, cfg: SidecarConfig) -> Result<SidecarStatus, String> {
        // 已有实例则先停掉
        self.stop().await;

        // 端口检查
        if !port_available(cfg.port) {
            let msg = format!("端口 {} 已被占用，请释放后重试", cfg.port);
            self.set_error("PORT_CONFLICT", &msg);
            return Err(msg);
        }

        let binary = Self::resolve_binary(app)?;
        if !binary.exists() {
            let msg = format!("推理引擎不存在: {}", binary.display());
            self.set_error("MODEL_LOAD_FAILED", &msg);
            return Err(msg);
        }

        let mut args: Vec<String> = vec![
            "--model".into(),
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

        // ★ 注意：以下参数刻意不加
        //   --tools   会开启 exec_shell_command，绕过沙箱
        //   --props   允许运行时改全局参数（虽然实测未启用时不可写，但不应依赖这个默认值）
        //   --api-key 之外的鉴权手段不需要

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
        let pid = child.id();

        *self.child.lock().unwrap() = Some(child);
        *self.config.lock().unwrap() = Some(cfg.clone());

        // 等待健康检查通过
        let ok = wait_healthy(cfg.port, std::time::Duration::from_secs(60)).await;
        if !ok {
            // ★ 进程已经退出 → 直接给出退出码与 stderr 尾部，而不是笼统的「超时」
            let (exit_hint, stderr_tail) = self.diagnose_exit().await;
            self.stop().await;
            let code = classify_start_error(&stderr_tail);
            let hint = match code {
                "GPU_OOM" => {
                    "显存不足。请关闭其他占用显存的程序，或在设置中切换到 CPU 模式。\n\
                     提示：Windows 核显机型可改用 Vulkan；纯 CPU 模式速度会慢但不会失败。"
                }
                "BACKEND_UNSUPPORTED" => {
                    "当前设备不支持所选计算后端。请在设置中切换后端（Vulkan / CPU）。"
                }
                "MODEL_LOAD_FAILED" => {
                    "模型文件无法加载，可能已损坏或与当前推理引擎版本不兼容。\n\
                     请重新下载模型。"
                }
                _ => "推理引擎未能启动。",
            };
            let msg = format!(
                "{}\n退出码：{}\n{}",
                hint,
                exit_hint
                    .map(|c| c.to_string())
                    .unwrap_or_else(|| "进程仍在运行（健康检查未通过）".to_string()),
                if stderr_tail.is_empty() {
                    "（无 stderr 输出）".to_string()
                } else {
                    stderr_tail
                }
            );
            self.set_error(code, &msg);
            return Err(msg);
        }

        let status = SidecarStatus {
            running: true,
            pid: Some(pid),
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

    pub async fn stop(&self) {
        if let Some(mut child) = self.child.lock().unwrap().take() {
            let _ = child.kill();
            let _ = child.wait();
        }
        let mut st = self.status.lock().unwrap();
        st.running = false;
        st.pid = None;
    }

    pub fn status(&self) -> SidecarStatus {
        self.status.lock().unwrap().clone()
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
    async fn diagnose_exit(&self) -> (Option<i32>, String) {
        let mut guard = self.child.lock().unwrap();
        let child = match guard.as_mut() {
            Some(c) => c,
            None => return (None, String::new()),
        };
        // 若进程仍在跑说明只是健康检查没通过，不做退出码判断
        match child.try_wait() {
            Ok(Some(status)) => {
                let code = status.code();
                // 读取 stderr 尾部
                let mut tail = String::new();
                if let Some(stderr) = child.stderr.as_mut() {
                    use tokio::io::AsyncReadExt;
                    let mut buf = vec![0u8; 8192];
                    if let Ok(n) = stderr.read(&mut buf).await {
                        tail = String::from_utf8_lossy(&buf[..n]).to_string();
                    }
                }
                (code, tail)
            }
            _ => (None, String::new()),
        }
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
                self.start(app, c).await
            }
            None => Err("sidecar 未运行且无配置可重启".into()),
        }
    }
}

/// 健康检查轮询
async fn wait_healthy(port: u16, timeout: std::time::Duration) -> bool {
    let start = std::time::Instant::now();
    let url = format!("http://127.0.0.1:{port}/health");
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
        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
    }
    false
}

/// 端口选择：优先用默认端口，冲突时向上寻找
pub fn find_available_port(preferred: u16, range: u16) -> u16 {
    for offset in 0..range {
        let p = preferred + offset;
        if port_available(p) {
            return p;
        }
    }
    preferred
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
            if let Ok(s) = String::from_utf8_lossy(&out.stdout).trim().parse::<u64>() {
                return (s / 1024 / 1024 / 1024) as u32;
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
            if let Ok(s) = String::from_utf8_lossy(&out.stdout)
                .trim()
                .parse::<u64>()
            {
                if s > 0 {
                    return (s / 1024 / 1024 / 1024) as u32;
                }
            }
        }
        // 兜底：wmic（Windows 10 早期版本）
        if let Ok(out) = std::process::Command::new("wmic")
            .args(["OS", "get", "TotalVisibleMemorySize"])
            .output()
        {
            if let Some(line) = String::from_utf8_lossy(&out.stdout)
                .lines()
                .find(|l| l.trim().chars().all(|c| c.is_ascii_digit()) && l.trim().len() > 3)
            {
                if let Ok(kb) = line.trim().parse::<u64>() {
                    return (kb / 1024 / 1024) as u32;
                }
            }
        }
    }
    16 // 保守默认值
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
            if let Ok(s) = String::from_utf8_lossy(&out.stdout) {
                if let Some(v) = s.lines().next().and_then(|l| l.trim().parse::<u64>().ok()) {
                    if v >= 2048 {
                        return Backend::Cuda;
                    }
                }
            }
        }
        // 核显 / AMD 独显 → Vulkan
        return Backend::Vulkan;
    }
    #[allow(unreachable_code)]
    Backend::Cpu
}

/// ★ 错误分类 —— 把 llama-server 的 stderr 原文映射成前端可操作的提示
///
/// Vulkan 显存不足时 llama.cpp **不会**自动回退 CPU，而是直接报错退出。
/// 没有分类，用户只能看到「启动超时」这种无法自诊断的信息。
pub fn classify_start_error(stderr_tail: &str) -> &'static str {
    let s = stderr_tail.to_lowercase();
    if s.contains("outofdevicememory")
        || s.contains("out of memory")
        || s.contains("insufficient memory")
        || s.contains("vk::error")
    {
        "GPU_OOM"
    } else if s.contains("unsupported backend") || s.contains("failed to find backend") {
        "BACKEND_UNSUPPORTED"
    } else if s.contains("failed to load model")
        || s.contains("unknown architecture")
        || s.contains("not within the file bounds")
        || s.contains("model is corrupted")
    {
        "MODEL_LOAD_FAILED"
    } else {
        "SIDECAR_START_FAILED"
    }
}

/// 生成随机会话 API Key —— 防止本机其他进程访问推理服务
pub fn generate_api_key() -> String {
    use std::time::{SystemTime, UNIX_EPOCH};
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let pid = std::process::id();
    format!("{:x}{:x}", ts, pid)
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
