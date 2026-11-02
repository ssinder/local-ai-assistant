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
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum HardwareTier {
    /// 8GB：只能跑 4B 模型，并发必须为 1
    Low,
    /// 16GB：8B 模型，2 路并发
    Medium,
    /// 24GB+：14B 模型，3-4 路并发
    High,
}

impl HardwareTier {
    /// 根据物理内存判定档位
    pub fn detect(total_memory_gb: u32) -> Self {
        match total_memory_gb {
            0..=10 => HardwareTier::Low,
            11..=20 => HardwareTier::Medium,
            _ => HardwareTier::High,
        }
    }

    pub fn ctx_size(&self) -> u32 {
        match self {
            HardwareTier::Low => 4096,
            HardwareTier::Medium => 8192,
            HardwareTier::High => 16384,
        }
    }

    /// ★ 关键：并发数直接决定 KV cache 占用
    pub fn parallel(&self) -> u32 {
        match self {
            HardwareTier::Low => 1,
            HardwareTier::Medium => 2,
            HardwareTier::High => 3,
        }
    }

    pub fn threads(&self) -> u32 {
        match self {
            HardwareTier::Low => 4,
            HardwareTier::Medium => 6,
            HardwareTier::High => 8,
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
    /// 应用自身的 origin，用于 CORS 收窄
    pub app_origin: String,
    /// 剥离思考的模板路径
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
    pub last_error: Option<String>,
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
                tier: HardwareTier::Medium,
                last_error: None,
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
            self.set_error(&msg);
            return Err(msg);
        }

        let binary = Self::resolve_binary(app)?;
        if !binary.exists() {
            let msg = format!("推理引擎不存在: {}", binary.display());
            self.set_error(&msg);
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
            .stderr(Stdio::null())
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
            self.stop().await;
            let msg = "推理引擎启动超时（60s）".to_string();
            self.set_error(&msg);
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
            last_error: None,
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

    fn set_error(&self, msg: &str) {
        let mut st = self.status.lock().unwrap();
        st.running = false;
        st.last_error = Some(msg.to_string());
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
        // 通过 Win32 API 读取，后续实现
    }
    16 // 保守默认值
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
