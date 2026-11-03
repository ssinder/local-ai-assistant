//! Tauri invoke 接口 —— 前端能调用的全部能力
//!
//! 【设计原则】
//!
//! ★ **能力最小化**：前端能做的事，只有这里列出来的这些。
//!   没有「执行任意命令」「读任意路径」这类接口 ——
//!   路径读写必须经过 `permission.rs` 的授权检查。
//!
//! ★ **错误要可操作**：每个命令返回的 Err 都必须是
//!   「用户看得懂、知道下一步做什么」的文本。
//!   前端直接把它显示给用户即可，不需要再翻译。
//!
//! ★ **不返回裸字符串给用户**：能结构化的都结构化
//!   （如 `ModelFile` 带 size/sha256/verified 字段），
//!   让前端能显示进度、标记校验状态。

use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::Serialize;
use tauri::State;

use crate::hw::{Backend, HardwareTier};
use crate::permission::Permissions;
use crate::sidecar::{SidecarConfig, SidecarManager, SidecarStatus};

// ─────────────────────────────────────────────────────────────
// 应用状态
// ─────────────────────────────────────────────────────────────

pub struct AppState {
    pub sidecar: SidecarManager,
    pub permissions: Mutex<Permissions>,
}

// ─────────────────────────────────────────────────────────────
// 硬件信息
// ─────────────────────────────────────────────────────────────

/// 硬件画像 —— 前端用它决定推荐哪个模型档位
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HardwareProfile {
    pub total_memory_gb: u32,
    pub tier: HardwareTier,
    pub tier_name: String,
    pub recommended_model_bytes: u64,
    pub recommended_ctx: u32,
    pub recommended_parallel: u32,
    pub backend: Backend,
    /// ★ 磁盘剩余空间（GB）—— 装不下模型时要提前拦
    pub free_disk_gb: u64,
    /// ★ 主推模型文件名 —— 前端据此高亮「推荐」
    pub recommended_model_name: String,
    /// ★ 该档位模型的实测抽取准确率（百分比）
    ///
    ///   用于告诉用户「你这台电脑能做到什么水平」——
    ///   8GB 只能到 80%，16GB 能到 92%。
    ///   **诚实地呈现设备限制，比让用户以为「本地 AI 就这样」更有价值。**
    pub measured_accuracy_percent: u8,
}

/// 探测硬件并给出模型档位建议
#[tauri::command]
pub fn detect_hardware() -> Result<HardwareProfile, String> {
    let mem = crate::sidecar::total_memory_gb();
    let tier = HardwareTier::detect(mem);
    let backend = crate::sidecar::detect_backend();
    let free_disk_gb = free_disk_gb().unwrap_or(0);

    Ok(HardwareProfile {
        total_memory_gb: mem,
        tier,
        tier_name: tier.name().to_string(),
        recommended_model_bytes: tier.model_size_bytes(),
        recommended_ctx: tier.ctx_size(),
        recommended_parallel: tier.parallel(),
        backend,
        free_disk_gb,
        recommended_model_name: tier.recommended_model_name().to_string(),
        measured_accuracy_percent: tier.measured_accuracy_percent(),
    })
}

/// 剩余磁盘空间（GB）
///
/// ★ 返回 `None` 表示「探测失败/未知」，调用方应当**跳过**磁盘检查，
///   而不是当成 0 GB（那会让所有模型都启动不了）。
///   解析逻辑在 `hw::parse_df_available_gb` 里 —— 那里有针对
///   「取错列」的回归测试。
fn free_disk_gb() -> Option<u64> {
    #[cfg(target_os = "macos")]
    let out = std::process::Command::new("df").arg("-g").output();

    #[cfg(target_os = "windows")]
    let out = std::process::Command::new("wmic")
        .args(["logicaldisk", "get", "freespace"])
        .output();

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    let out = std::process::Command::new("df").arg("-g").output();

    let out = out.ok()?;
    if !out.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&out.stdout).to_string();
    crate::hw::parse_df_available_gb(&text)
}

// ─────────────────────────────────────────────────────────────
// 模型文件
// ─────────────────────────────────────────────────────────────

/// 一个本地模型文件
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelFile {
    pub name: String,
    pub path: String,
    pub size_bytes: u64,
    /// SHA-256（可选，读取大文件耗时长，只在需要时算）
    pub sha256: Option<String>,
    /// 是否通过完整性校验
    pub verified: Option<bool>,
}

/// 扫描模型目录
#[tauri::command]
pub fn list_models(dir: String) -> Result<Vec<ModelFile>, String> {
    let p = Path::new(&dir);
    if !p.is_dir() {
        // 目录不存在不是错误 —— 首次运行时就是这样
        return Ok(Vec::new());
    }
    let mut out = Vec::new();
    let entries = std::fs::read_dir(p).map_err(|e| format!("读取模型目录失败: {e}"))?;
    for e in entries.flatten() {
        let path = e.path();
        if path.extension().and_then(|s| s.to_str()) != Some("gguf") {
            continue;
        }
        let size = e.metadata().map(|m| m.len()).unwrap_or(0);
        out.push(ModelFile {
            name: path.file_name().and_then(|s| s.to_str()).unwrap_or("").to_string(),
            path: path.to_string_lossy().to_string(),
            size_bytes: size,
            sha256: None,
            verified: None,
        });
    }
    out.sort_by(|a, b| a.size_bytes.cmp(&b.size_bytes));
    Ok(out)
}

// ─────────────────────────────────────────────────────────────
// 目录授权
// ─────────────────────────────────────────────────────────────

/// 授权一个目录
#[tauri::command]
pub fn grant_directory(
    state: State<'_, AppState>,
    dir: String,
) -> Result<Vec<String>, String> {
    let mut perms = state.permissions.lock().unwrap();
    perms.grant(Path::new(&dir))?;
    Ok(perms.granted_dirs().iter().map(|p| p.to_string_lossy().to_string()).collect())
}

/// 撤销授权
#[tauri::command]
pub fn revoke_directory(state: State<'_, AppState>, dir: String) -> Result<Vec<String>, String> {
    let mut perms = state.permissions.lock().unwrap();
    perms.revoke(Path::new(&dir));
    Ok(perms.granted_dirs().iter().map(|p| p.to_string_lossy().to_string()).collect())
}

/// 已授权目录列表
#[tauri::command]
pub fn granted_directories(state: State<'_, AppState>) -> Vec<String> {
    let perms = state.permissions.lock().unwrap();
    perms.granted_dirs().iter().map(|p| p.to_string_lossy().to_string()).collect()
}

/// ★ 打开系统目录选择器 —— 返回用户选中的目录
///
/// macOS 用 osascript 调 Finder，Windows 用 PowerShell 调 Shell。
/// 两条路径都是系统原生对话框，用户体验一致。
#[tauri::command]
pub fn pick_directory() -> Result<Option<String>, String> {
    // ★★★ 这里踩过一个 Rust 的经典坑：
    //   `#[cfg]` 平台分支是**编译期**互斥的，但函数体里两个分支都会先被类型检查。
    //   macOS 分支里写 `Ok(Some(text))`（没有 return）会「落」到函数末尾的
    //   `Ok(None)`，于是整个函数体类型变成 `()`，编译报错：
    //     expected `()`, found `Result<Option<String>, _>`
    //
    //   修法：每个平台分支**显式 return**，函数末尾只留兜底。
    #[cfg(target_os = "macos")]
    {
        let script = r#"POSIX path of (choose folder with prompt "选择要授权的文件夹")"#;
        let out = std::process::Command::new("osascript")
            .args(["-e", script])
            .output()
            .map_err(|e| format!("调用系统对话框失败: {e}"))?;
        let text = String::from_utf8_lossy(&out.stdout).trim().to_string();
        // 用户点了「取消」时 osascript 返回非 0
        if !out.status.success() {
            return Ok(None);
        }
        if text.is_empty() {
            return Ok(None);
        }
        return Ok(Some(text));
    }

    #[cfg(target_os = "windows")]
    {
        let script = r#"
Add-Type -AssemblyName System.Windows.Forms;
$d = New-Object System.Windows.Forms.FolderBrowserDialog;
if ($d.ShowDialog() -eq 'OK') { $d.SelectedPath }
"#;
        let out = std::process::Command::new("powershell")
            .args(["-NoProfile", "-NonInteractive", "-Command", script])
            .output()
            .map_err(|e| format!("调用系统对话框失败: {e}"))?;
        let text = String::from_utf8_lossy(&out.stdout).trim().to_string();
        if text.is_empty() {
            return Ok(None);
        }
        return Ok(Some(text));
    }

    #[allow(unreachable_code)]
    Ok(None)
}

// ─────────────────────────────────────────────────────────────
// 文件读写（走授权检查）
// ─────────────────────────────────────────────────────────────

/// 读文件
#[tauri::command]
pub fn read_authorized_file(
    state: State<'_, AppState>,
    path: String,
    max_chars: Option<usize>,
) -> Result<FileContent, String> {
    let perms = state.permissions.lock().unwrap();
    let (content, truncated) = crate::permission::read_file(
        &perms,
        Path::new(&path),
        max_chars.unwrap_or(20_000),
    )?;
    Ok(FileContent { content, truncated })
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileContent {
    pub content: String,
    pub truncated: bool,
}

/// 写文件
#[tauri::command]
pub fn write_authorized_file(
    state: State<'_, AppState>,
    path: String,
    content: String,
) -> Result<usize, String> {
    let perms = state.permissions.lock().unwrap();
    crate::permission::write_file(&perms, Path::new(&path), &content)
}

// ─────────────────────────────────────────────────────────────
// sidecar 生命周期
// ─────────────────────────────────────────────────────────────

/// 启动推理引擎
#[tauri::command]
pub async fn start_sidecar(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    model_path: String,
    tier: Option<HardwareTier>,
    backend: Option<Backend>,
) -> Result<SidecarStatus, String> {
    let mem = crate::sidecar::total_memory_gb();
    let tier = tier.unwrap_or_else(|| HardwareTier::detect(mem));
    let backend = backend.unwrap_or_else(crate::sidecar::detect_backend);

    let model = PathBuf::from(&model_path);
    if !model.is_file() {
        return Err(format!("模型文件不存在: {model_path}"));
    }

    // ★ 磁盘检查放在启动之前 —— 下载模型时已经占了很多空间，
    //   再不检查 llama-server 加载时会因磁盘不足而失败（错误很难懂）
    //
    // ★★ 只有**真的探测到**空间不足才拦。
    //   探测失败（返回 None）时必须放行 —— 误拦会让所有用户都启动不了。
    let need = tier.model_size_bytes();
    if let Some(free_gb) = free_disk_gb() {
        let free = free_gb.saturating_mul(1_000_000_000);
        if free < need {
            return Err(format!(
                "磁盘空间不足：启动 {tier:?} 档模型至少需要 {} GB，当前只剩 {} GB。\n\
             → 请清理磁盘空间，或改用更小的模型档位。",
                need / 1_000_000_000,
                free / 1_000_000_000
            ));
        }
    }

    let port = crate::hw::find_available_port(8310, 100);
    let api_key = crate::hw::generate_api_key();
    let app_origin = format!("tauri://localhost");

    let cfg = SidecarConfig {
        model_path: model,
        port,
        api_key: api_key.clone(),
        tier,
        backend,
        app_origin,
        template_path: None,
        memory_margin_mb: 512,
    };

    state.sidecar.start(&app, cfg).await
}

/// 停止推理引擎
#[tauri::command]
pub async fn stop_sidecar(state: State<'_, AppState>) -> Result<(), String> {
    state.sidecar.stop().await;
    Ok(())
}

/// 查询状态
#[tauri::command]
pub fn sidecar_status(state: State<'_, AppState>) -> SidecarStatus {
    state.sidecar.status()
}

/// ★ 拿 sidecar 的连接信息（base_url + api_key）供前端调 LLM
#[tauri::command]
pub fn sidecar_endpoint(state: State<'_, AppState>) -> Result<SidecarEndpoint, String> {
    let st = state.sidecar.status();
    if !st.running {
        return Err("推理引擎未运行".to_string());
    }
    Ok(SidecarEndpoint {
        base_url: format!("http://127.0.0.1:{}", st.port),
        api_key: state.sidecar.api_key(),
        port: st.port,
    })
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SidecarEndpoint {
    pub base_url: String,
    pub api_key: String,
    pub port: u16,
}
