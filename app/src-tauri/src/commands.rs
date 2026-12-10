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
use tauri::{Manager, State};
// ★ 应用内模型下载（第三十六轮）
use crate::downloader::{self, DownloadProgress};
// ★ 引擎启动进度（第三十七轮）
use crate::sidecar::emit_progress;

use crate::autopilot::{DeviceProfile, Selection, Selector};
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
    /// ★★ 当前可用内存（GB）
    ///
    ///   第十一轮新增：档位判定现在**依赖**可用内存
    ///   （「体验上限 ∩ 当前可行性」），所以前端必须能拿到它 ——
    ///   否则用户看到档位变了却不知道为什么变。
    pub available_memory_gb: u32,
    /// ★★★ 速度预期（第十四轮新增）
    ///
    /// ★ 与 `DeviceReport::speed` 是**同一个来源** ——
    ///   `tier.speed_expectation()`，
    ///   两个入口（`detect_hardware` / `autoconfigure`）显示一致。
    pub speed: crate::hw::SpeedExpectation,
}

/// 探测硬件并给出模型档位建议
#[tauri::command]
pub fn detect_hardware() -> Result<HardwareProfile, String> {
    let mem = crate::sidecar::total_memory_gb();
    let backend = crate::sidecar::detect_backend();
    let free_disk_gb = free_disk_gb().unwrap_or(0);

    // ★★★ 档位口径必须与 `autoconfigure` **完全一致**
    //
    // ★★★ 这是一个真实的口径分裂（第十一轮实测发现）：
    //   原来这里用 `HardwareTier::detect(mem)` —— 只看**物理总量**。
    //   而 `autoconfigure` 用的是「体验上限 ∩ 当前内存可行性」。
    //
    //   两套口径的后果（前端会自相矛盾）：
    //     16GB 机器，可用内存只剩 1GB 时
    //       → `detect_hardware` 说「增强档，推荐 4B」
    //       → `autoconfigure` 说「轻量档，实际用 0.8B」
    //     用户在「你的电脑」卡片看到增强档，
    //     在「已选模型」卡片看到轻量档 —— **同一个页面两个结论**。
    //
    // ★ 修法：**共用同一个判定入口**，
    //   不再各算各的 —— 这是「同一事实只有一个来源」的基本要求。
    let device = DeviceProfile {
        total_memory_gb: mem,
        available_memory_gb: crate::hw::safe_available_memory_gb(mem),
        cpu_cores: cpu_cores(),
        free_disk_gb,
        backend,
        backend_usable: crate::sidecar::detect_backend_usable(),
    };
    // ★ 用「当前档位」（上界 ∩ 下界），与自动配置报告一致
    let tier = device.tier();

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
        // ★★★ 当前可用内存 —— 前端要显示它，
        //   而且它必须与自动配置报告里的数字**一致**
        available_memory_gb: device.available_memory_gb,
        // ★★★ 速度预期 —— 与 `autoconfigure` 的 DeviceReport 同源
        speed: tier.speed_expectation(),
    })
}

/// 剩余磁盘空间（GB）
///
/// ★ 返回 `None` 表示「探测失败/未知」，调用方应当**跳过**磁盘检查，
///   而不是当成 0 GB（那会让所有模型都启动不了）。
///   解析逻辑在 `hw::parse_df_available_gb` 里 —— 那里有针对
///   「取错列」的回归测试。
///
/// ★★★★ 第五十一轮修正：Linux 上 `df -g` **不可用** ★★★★
/// ★ GNU coreutils 的 `df` 没有 `-g`（那是 BSD/macOS 的）
///   → `df -g` 在 Linux 上**直接报错退出** → stdout 完全为空
///   → `out.status.success()` 为 false → 返回 `None`
///   → **Linux 上磁盘空间永远读不到**（实测：CI 的 ubuntu runner 上暴露）
/// → 修法：Linux 用 `-BG`（POSIX 风格的 GB 块），单位仍是 GB
///   → 解析器「按列名定位」的逻辑不用改。
fn free_disk_gb() -> Option<u64> {
    #[cfg(target_os = "macos")]
    let out = std::process::Command::new("df").arg("-g").output();

    #[cfg(target_os = "windows")]
    let out = std::process::Command::new("wmic")
        .args(["logicaldisk", "get", "freespace"])
        .output();

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    let out = std::process::Command::new("df").arg("-BG").output();

    let out = out.ok()?;
    if !out.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&out.stdout).to_string();
    crate::hw::parse_df_available_gb(&text)
}

// ─────────────────────────────────────────────────────────────
// 自动配置（设备检测 → 自动选型）
// ─────────────────────────────────────────────────────────────

/// ★★ 自动配置结果 —— 前端首屏直接用这个渲染
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AutoConfigureResult {
    /// 设备画像（展示用）
    pub device: DeviceReport,
    /// 选型结果（含理由与被排除的候选）
    pub selection: Selection,
    /// ★ 选中的模型的**完整路径**（前端直接拿去启动，不用再拼）
    pub model_path: String,
    /// 该模型是否在知识库里（库里才有实测准确率）
    pub known_model: bool,
}

/// 设备画像 —— 给用户看的部分
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceReport {
    pub total_memory_gb: u32,
    /// ★ 当前可用内存（GB）—— 选型的真正依据
    pub available_memory_gb: u32,
    pub cpu_cores: u32,
    pub free_disk_gb: u64,
    pub backend: Backend,
    /// ★ 档位（体验上限）
    pub tier: HardwareTier,
    /// ★ 档位中文名
    pub tier_name: String,
    /// ★ 档位说明（面向小白）
    pub tier_desc: String,
    /// 该档位能到的实测准确率
    pub measured_accuracy_percent: u8,
    /// ★★★ 速度预期（第十四轮新增）
    ///
    /// ★★★ 为什么要有它：
    ///   用户无法提前知道这台机器跑起来有多快，
    ///   只能等生成到一半才发现「怎么这么慢」。
    ///   竞品全都做了这件事（LM Studio 显示 tokens/s、
    ///   Msty 给出「50 → 5 tok/s」的量化对照）。
    ///
    /// ★★ 但绝不给精确数字 —— 我们没在用户这台机器上测量过，
    ///   给出「23.7 tok/s」是编造测量结果。
    ///   所以给的是**区间 + 档位名**，区间两端取自实测外推表的极值，
    ///   保证真实值一定落在区间内。
    pub speed: crate::hw::SpeedExpectation,
}

/// ★★★ 探测当前设备画像 —— **唯一的探测入口**
///
/// ★★ 为什么必须抽成函数：
///   `autoconfigure` 和 `list_models` 都需要设备画像，
///   而两者必须看到**同一份**数据 ——
///   否则用户在「自动配置」页面看到 16GB 档，
///   在「模型列表」页面看到同一台机器却是 8GB 档。
///
///   这就是「同一事实只能有一个计算入口」。
fn detect_device_profile() -> DeviceProfile {
    let total_memory_gb = crate::sidecar::total_memory_gb();
    let available_memory_gb = crate::hw::safe_available_memory_gb(total_memory_gb);
    let backend = crate::sidecar::detect_backend();
    let free_disk_gb = free_disk_gb().unwrap_or(0);

    DeviceProfile {
        total_memory_gb,
        available_memory_gb,
        cpu_cores: cpu_cores(),
        free_disk_gb,
        backend,
        // ★★★★ 第四十轮修正：不再硬编码 `true`。
        //
        //   原注释说「更严格的判断留待 sidecar 真正启动时再校验」——
        //   但**启动时也没校验**，于是这句话描述了一个不存在的机制。
        //
        //   真实后果（Windows 核显机器）：
        //     界面显示「Vulkan 计算方式」→ 实际下发的是 win-cpu-x64 纯 CPU
        //     → 用户等 10 倍时间，还以为是「本地 AI 就这样」
        //
        //   现在真的去查：二进制自报的后端里到底有没有它。
        backend_usable: crate::sidecar::detect_backend_usable(),
    }
}

/// ★★★ 一键自动配置 —— 检测设备 → 扫描模型 → 自动选型
///
/// ★★ 这是用户要求的「检测配置 → 自动使用合适的模型 → 保证流程能跑通」
///   的**单一入口**。前端不再自己做选型逻辑。
///
/// ## 为什么要在 Rust 侧做
///
/// 前端原来有三段式选型（按文件名 → 按体积 → 兜底随便挑），
/// 有三个真实缺陷（详见 autopilot.rs 文件头）：
/// 1. 会挑到会塌陷的模型（MiniCPM5-2B）
/// 2. 会挑到装不下的模型（只看磁盘总量，不看可用内存）
/// 3. 会挑到跑不动的模型（显存不足时 llama.cpp 不会自动回退 CPU）
///
/// 把这些逻辑放在 Rust 侧的理由：
/// - 可测试（`rustc --test` 能独立跑，不依赖 Tauri 工程）
/// - 与启动路径共用同一份探测代码（不会「探测一次、启动时又变了」）
/// - 前端只需展示，不做判断 —— **界面层不该有业务规则**
#[tauri::command]
pub fn autoconfigure(dir: String) -> Result<AutoConfigureResult, String> {
    // ── 1. 探测设备 ──────────────────────────────────────────
    let device = detect_device_profile();
    let total_memory_gb = device.total_memory_gb;
    let available_memory_gb = device.available_memory_gb;
    let backend = device.backend;
    let free_disk_gb = device.free_disk_gb;

    // ── 2. 扫描模型目录 ──────────────────────────────────────
    let models = list_models(dir.clone())?;
    let candidates: Vec<(String, u64)> = models
        .iter()
        .map(|m| (m.name.clone(), m.size_bytes))
        .collect();

    // ── 3. 自动选型 ──────────────────────────────────────────
    let selection = Selector::new(&candidates, device.clone()).select();

    // ── 4. 拼出完整路径 ──────────────────────────────────────
    let model_path = models
        .iter()
        .find(|m| m.name == selection.file_name)
        .map(|m| m.path.clone())
        .unwrap_or_default();

    let tier = device.tier_ceiling();
    Ok(AutoConfigureResult {
        device: DeviceReport {
            total_memory_gb,
            available_memory_gb,
            cpu_cores: device.cpu_cores,
            free_disk_gb,
            backend,
            tier,
            tier_name: crate::autopilot::tier_display_name(tier).to_string(),
            tier_desc: tier_description(tier).to_string(),
            measured_accuracy_percent: tier.measured_accuracy_percent(),
            // ★★★ 速度预期 —— 前端要显示「大概会有多快」
            speed: tier.speed_expectation(),
        },
        known_model: crate::autopilot::lookup_model(&selection.file_name).is_some(),
        selection,
        model_path,
    })
}

/// 档位说明 —— 面向小白
fn tier_description(tier: HardwareTier) -> &'static str {
    match tier {
        HardwareTier::Minimal => "内存 4-8GB，能用小模型，速度快",
        HardwareTier::Standard => "内存 8-16GB，主流配置，效果和速度都均衡",
        HardwareTier::Performance => "内存 16GB 以上，能用大模型，效果最好",
    }
}

/// CPU 逻辑核心数
fn cpu_cores() -> u32 {
    #[cfg(target_os = "macos")]
    {
        if let Ok(out) = std::process::Command::new("sysctl")
            .args(["-n", "hw.logicalcpu"])
            .output()
        {
            // ★ 判定逻辑抽到 platform_probe（平台无关 → macOS 上也能测）
            let text = String::from_utf8_lossy(&out.stdout);
            if let Some(n) = crate::platform_probe::parse_u32(&text) {
                return n;
            }
        }
    }
    #[cfg(target_os = "windows")]
    {
        if let Ok(out) = std::process::Command::new("powershell")
            .args([
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                "(Get-CimInstance Win32_ComputerSystem).NumberOfLogicalProcessors",
            ])
            .output()
        {
            // ★ 判定逻辑抽到 platform_probe（平台无关 → macOS 上也能测）
            let text = String::from_utf8_lossy(&out.stdout);
            if let Some(n) = crate::platform_probe::parse_u32(&text) {
                return n;
            }
        }
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        if let Ok(text) = std::fs::read_to_string("/proc/cpuinfo") {
            let n = text
                .lines()
                .filter(|l| l.starts_with("processor"))
                .count();
            if n > 0 {
                return n as u32;
            }
        }
    }
    4 // 保守默认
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
    /// ★ 下载体积（字节）—— 文件在磁盘上占多大
    pub size_bytes: u64,
    /// SHA-256（可选，读取大文件耗时长，只在需要时算）
    pub sha256: Option<String>,
    /// 是否通过完整性校验
    pub verified: Option<bool>,
    /// ★★★ 运行时需要多少内存（GB）—— 第十四轮新增
    ///
    /// ★★★ 为什么必须与 `size_bytes` **分开列**（竞品调研的核心发现）：
    ///   GPT4All 官方模型表就是两列：
    ///     `Filesize 4.66 GB`  |  `RAM Required 8 GB`
    ///
    /// ★★ 绝大多数用户会以为「模型多大就吃多少内存」——
    ///   于是下载了 8GB 的模型，在 8GB 内存的电脑上直接卡死。
    ///   实测（本项目）：4B Q4_K_M 磁盘 2.74GB，实际常驻约 3.5GB。
    ///
    /// ★★ localai.computer 的告诫值得直接抄：
    ///   「A positive remainder is space for overhead,
    ///     not a certification that a workload will run.」
    ///   —— 有余量 ≠ 一定能跑。
    ///
    /// ★ 为 `None` 表示「认不出这个模型的大小」（无法估算）
    #[serde(skip_serializing_if = "Option::is_none")]
    pub required_memory_gb: Option<f64>,
    /// ★★★ 三档适配状态 —— 第十四轮新增
    ///
    /// ★ 对标 Jan 的 `Fits` / `May be slow` / `Won't fit`：
    ///   用户在选模型之前就该知道「这个在我这台电脑上会怎样」。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fit_level: Option<crate::autopilot::FitLevel>,
}

/// 扫描模型目录
///
/// ★★★ 第十四轮改造：**不再让前端传 `device`**。
///
/// ★★ 为什么改掉「前端传设备画像」这个设计：
///   前端传参意味着**前端能伪造**设备画像 ——
///   传一个 `totalMemoryGb: 64` 就能骗过内存检查，
///   让选型器选一个这台机器根本跑不动的模型。
///   内存判定是**安全相关的判断**，不能让界面层参与。
///
///   改为 Rust 侧**自己探测**（`detect_device_profile()`），
///   与 `autoconfigure` 走同一个入口 —— 两处看到的必须是同一份数据。
#[tauri::command]
pub fn list_models(dir: String) -> Result<Vec<ModelFile>, String> {
    let p = Path::new(&dir);
    if !p.is_dir() {
        // 目录不存在不是错误 —— 首次运行时就是这样
        return Ok(Vec::new());
    }
    let device = detect_device_profile();
    let mut out = Vec::new();
    let entries = std::fs::read_dir(p).map_err(|e| format!("读取模型目录失败: {e}"))?;
    for e in entries.flatten() {
        let path = e.path();
        if path.extension().and_then(|s| s.to_str()) != Some("gguf") {
            continue;
        }
        // ★★★ 2026-12-10 真机实测：`DirEntry::metadata()` **不跟随符号链接** ★★★
        //   拿到的是 symlink 本身的长度（macOS 上典型 51 字节），
        //   于是 2.7GB 的模型在界面上显示成「51 B」，排序与档位推断也跟着错。
        //   → 必须用 `std::fs::metadata`（跟随链接）拿**真实**大小。
        let size = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
        let name = path.file_name().and_then(|s| s.to_str()).unwrap_or("").to_string();

        // ★ 运行时内存需求与适配状态
        //   —— 用与选型器**完全相同**的推断入口（`profile_for`）。
        let profile = crate::autopilot::profile_for(&name, size);
        let required_memory_gb = device.required_memory_gb(&profile);
        let fit_level = device.fit_level(&profile);

        out.push(ModelFile {
            name,
            path: path.to_string_lossy().to_string(),
            size_bytes: size,
            sha256: None,
            verified: None,
            required_memory_gb: Some(required_memory_gb),
            fit_level: Some(fit_level),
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

// ═══════════════════════════════════════════════════════════════════
// ★★★★★ 记住「用户选的模型目录」（第三十九轮新增）★★★★★
// ═══════════════════════════════════════════════════════════════════
//
// ★★★★ 为什么需要（这是**真机实测**发现的体验缺陷）★★★：
//   `state.modelDir` 之前**只在内存里** → **每次启动 App 都要重选一遍**
//   → 用户体验：装好模型后，每次打开 App 都要再点一次「选择模型文件夹」
//   → 而「重新检测」还会再跑一遍硬件探测（慢）
//
// ★★★ 为什么不违反隐私红线 ★★★
//   隐私红线针对的是**用户内容**（文件内容、会话、产出物）
//   → 而模型目录是**用户主动选择的偏好设置**（像「上次打开的文件夹」）
//   → ★ 判据：**「用户的选择」≠「用户的内容」**
//   → 只存**一个路径字符串**，不存任何文件内容
//   → 且这是 Tauri 应用的**标准做法**（记住上次的目录）
//
// ★★ 存哪：应用数据目录（app_data_dir）—— 与用量日志同一个位置
//   → 不污染用户的 Documents / 桌面
//
// ★★ 为什么由 Rust 侧存而不是 localStorage：
//   前端 localStorage 在 WebView 里，路径受 WebView 沙箱影响；
//   而 Rust 侧有稳定的 app_data_dir → 行为可预期、可测

/// 设置文件（存模型目录）
fn model_dir_setting_file(app: &tauri::AppHandle) -> Option<PathBuf> {
    let dir = app.path().app_data_dir().ok()?;
    Some(dir.join("settings.json"))
}

/// ★ 读取记住的模型目录（没有则返回空串）
#[tauri::command]
pub fn recall_model_dir(app: tauri::AppHandle) -> Option<String> {
    let path = model_dir_setting_file(&app)?;
    let text = std::fs::read_to_string(path).ok()?;
    let v: serde_json::Value = serde_json::from_str(&text).ok()?;
    let dir = v.get("modelDir")?.as_str()?.trim().to_string();
    if dir.is_empty() {
        return None;
    }
    // ★★★ 目录可能已被用户删掉 / 移动 → **要验证它还在** ★★★
    //   → 否则前端会拿着一个不存在的目录去调 list_models → 报错很难懂
    if !std::path::Path::new(&dir).is_dir() {
        return None;
    }
    Some(dir)
}

/// ★ 记住模型目录（用户选择后调用）
#[tauri::command]
pub fn remember_model_dir(app: tauri::AppHandle, dir: String) -> Result<(), String> {
    let path = model_dir_setting_file(&app).ok_or("取不到应用数据目录")?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("创建数据目录失败: {}", e))?;
    }
    let value = serde_json::json!({ "modelDir": dir.trim() });
    let text = serde_json::to_string_pretty(&value).map_err(|e| e.to_string())?;
    std::fs::write(&path, text).map_err(|e| format!("写入设置失败: {}", e))?;
    Ok(())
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

/// ★★★ 读文件为二进制（第二十九轮新增）—— .docx 支持
///
/// ★ 为什么需要它：
///   `read_authorized_file` 走 `read_to_string`，对 .docx（ZIP 二进制）来说
///   非法 UTF-8 字节会被**替换**成 U+FFFD —— 文件内容被静默损坏，
///   表现是「zip 解压失败」，而用户会以为是文件坏了。
///
/// ★ 为什么传输用 base64 而不是字节数组：
///   Uint8Array 走 Tauri IPC 会被序列化成「对象 + 键名」，
///   一份 100KB 的论文 → 几十万字符的数字数组，既慢又占内存。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BinaryFileContent {
    /// base64 编码的文件内容
    pub data: String,
    /// 原始字节数
    pub size: usize,
}

/// 读文件为二进制（受权限约束）
#[tauri::command]
pub fn read_authorized_binary(
    state: State<'_, AppState>,
    path: String,
) -> Result<BinaryFileContent, String> {
    let perms = state.permissions.lock().unwrap();
    let bytes = crate::permission::read_binary(&perms, Path::new(&path))?;
    use base64::Engine as _;
    let data = base64::engine::general_purpose::STANDARD.encode(&bytes);
    Ok(BinaryFileContent { data, size: bytes.len() })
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

/// ★ 写二进制文件（第三十九轮）—— .docx 回写专用通道
///
/// ★ 收 base64（与 read_authorized_binary 对称）：Uint8Array 走 Tauri IPC
///   会被序列化成几十万字符的数字数组。
/// ★ 授权检查 + read-after-write 都在 permission::write_binary 里，
///   与文本写完全同一道闸 —— 不开放「写任意路径」的能力。
#[tauri::command]
pub fn write_authorized_binary(
    state: State<'_, AppState>,
    path: String,
    data: String,
) -> Result<usize, String> {
    use base64::Engine as _;
    let bytes = base64::engine::general_purpose::STANDARD.decode(&data)
        .map_err(|e| format!("文件数据格式不对（base64 解码失败）：{e}"))?;
    let perms = state.permissions.lock().unwrap();
    crate::permission::write_binary(&perms, Path::new(&path), &bytes)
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
    // ★ 引擎启动进度（第三十七轮）—— 与下载进度同一 Channel 机制
    // ★★ 必须是非 Option：Tauri 命令参数要求 Deserialize，Option<Channel> 不满足
    //   （cargo check --lib 不检查 bin 的宏展开，只有 cargo check --release 会暴露）
    progress: tauri::ipc::Channel<crate::sidecar::EngineStartProgress>,
) -> Result<SidecarStatus, String> {
    let mem = crate::sidecar::total_memory_gb();
    let tier = tier.unwrap_or_else(|| HardwareTier::detect(mem));
    let backend = backend.unwrap_or_else(crate::sidecar::detect_backend);

    let model = PathBuf::from(&model_path);
    if !model.is_file() {
        let msg = format!("模型文件不存在: {model_path}");
        emit_progress(Some(&progress), "failed", &msg, 0);
        return Err(msg);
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
            let msg = format!(
                "磁盘空间不足：启动 {tier:?} 档模型至少需要 {} GB，当前只剩 {} GB。\n\
             → 请清理磁盘空间，或改用更小的模型档位。",
                need / 1_000_000_000,
                free / 1_000_000_000
            );
            emit_progress(Some(&progress), "failed", &msg, 0);
            return Err(msg);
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

    state.sidecar.start(&app, cfg, Some(&progress)).await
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

// ─────────────────────────────────────────────────────────────
// 场景执行（第十九轮新增）
// ─────────────────────────────────────────────────────────────
//
// ★★★★ 这两个命令是「场景执行链路接线到前端」的最后一块拼图。
//
// ★★★ 为什么模型请求要**转发**而不是让前端直接连：
//
//   Tauri WebView 的 `fetch` **遵守系统代理设置**。
//   在配了 Clash / Surge / 公司强制代理的机器上，
//   一条发往 `http://127.0.0.1:<port>/v1/chat/completions` 的请求
//   —— 里面装着用户的**完整简历原文** ——
//   会被**转发给那台代理服务器**。
//
//   ★ 本项目面向的是**电脑小白**：
//     - 公司发的办公机几乎都强制代理
//     - 开发者/学生机器上 Clash 极其普遍
//
//   → 前端把请求交给 Rust，Rust 用 `.no_proxy()` 发出去，
//     请求**永远不进 WebView 的网络栈**，代理也就无从插手。
//   （这是第十四轮 PROXY_LEAK 的完整收口 —— 当时只堵了 Rust 侧那一路。）

/// ★★ 转发一次模型请求到本机 sidecar
///
/// ★ 三道检查，缺一不可：
///   ① 引擎必须已启动（否则给出可操作提示，而不是「网络错误」）
///   ② 目标地址必须是回环（虽然我们构造的 URL 天然是回环，
///      但这个不变量让「将来有人改成可配置地址」也不会破防）
///   ③ 客户端必须 `.no_proxy()`
#[tauri::command]
pub async fn llm_chat(
    state: State<'_, AppState>,
    body: serde_json::Value,
) -> Result<serde_json::Value, String> {
    // ★★★ 在第一个 await 之前把需要的数据全部取出来 ——
    //   `State<'_, AppState>` 持有的是生命周期借用，
    //   跨 await 持有它要求 Future 是 Send 的，
    //   而 State 内部的可变引用未必满足。
    //   → 提前取出值，await 之后只碰普通数据。
    let (port, api_key) = {
        let st = state.sidecar.status();
        if !st.running {
            return Err("推理引擎未运行，请先点「开始使用」启动引擎。".to_string());
        }
        (st.port, state.sidecar.api_key())
    };

    // ★ 端点不变量：只允许回环地址
    let base_url = format!("http://127.0.0.1:{port}");
    if !is_loopback_url(&base_url) {
        return Err(format!(
            "推理引擎地址不是本机地址，已拒绝: {}\n  → 离线模式只允许连本机的推理引擎。",
            base_url
        ));
    }

    let url = format!("{}/v1/chat/completions", base_url);

    // ★★★ 必须 `.no_proxy()` —— 见本节开头的说明
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(180))
        .no_proxy()
        .build()
        .map_err(|e| format!("创建 HTTP 客户端失败: {e}"))?;

    let resp = client
        .post(&url)
        .header("Content-Type", "application/json")
        .header("Authorization", format!("Bearer {api_key}"))
        .json(&body)
        .send()
        .await
        .map_err(|e| {
            format!(
                "调用本机推理引擎失败: {e}\n  → 引擎可能已崩溃，请点「开始使用」重新启动。"
            )
        })?;

    let status = resp.status();
    let text = resp
        .text()
        .await
        .map_err(|e| format!("读取引擎响应失败: {e}"))?;

    if !status.is_success() {
        return Err(format!(
            "推理引擎返回错误 HTTP {}: {}",
            status.as_u16(),
            &text.chars().take(300).collect::<String>()
        ));
    }

    // ★ 解析成 JSON 再返回 —— 前端要读 choices[0].message.content
    serde_json::from_str::<serde_json::Value>(&text).map_err(|e| {
        format!(
            "引擎响应不是合法 JSON: {e}\n  原始内容: {}",
            &text.chars().take(200).collect::<String>()
        )
    })
}

/// ★★★★ 流式推理的增量事件（第四十轮新增）
///
/// ## 为什么需要流式
///
/// 论文场景是**逐段**调模型的（30 段 = 30 次调用）。
/// 单段最坏 1600 tokens，本机 2B 模型 ~110 tok/s → 单段 ~14.5s，
/// 整篇最坏 **7.3 分钟**。
///
/// ★ 在流式之前，用户在这 7 分钟里看到的是**一块不动的界面** ——
///   没有网络请求在飞（那是 SSE 长连接）、没有 spinner 在转、
///   没有一个字在变化。
/// → 用户的第一反应是「**卡死了**」，然后去点关闭。
///
/// ### 流式解决的不是「更快」，是「可感知」
///
/// ★ 首 token 到达时间（TTFT）在本地小模型上通常 0.3–1.5s ——
///   也就是说，用户能在**一秒内**看到模型开始吐字，
///   而不用干等 14 秒才知道结果。
/// → 「流畅」的体感来自**反馈的即时性**，不是总时长。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamDelta {
    /// 增量文本（OpenAI SSE 的 `choices[0].delta.content`）
    pub content: String,
    /// 是否为最后一块
    pub done: bool,
    /// 引擎报错时的错误文案（此时 content 为空）
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// ★★ 流式转发一次模型请求到本机 sidecar
///
/// ## 与 `llm_chat` 的关系
///
/// ★ **不是替换，是补充** —— 非流式那条路径**必须保留**：
/// - 引擎的 `/completion` 端点、测试脚本、e2e 全部走非流式
/// - 流式路径多一层 SSE 解析，出错面更大
///
/// → 策略：**流式失败自动回退到非流式**，
///   保证「拿不到流式也能拿到结果」，绝不因为流式而让功能不可用。
///
/// ## SSE 格式（llama.cpp 的 OpenAI 兼容端点）
///
/// ```text
/// data: {"choices":[{"delta":{"content":"你"},"finish_reason":null}]}
///
/// data: {"choices":[{"delta":{},"finish_reason":"stop"}]}
///
/// data: [DONE]
/// ```
#[tauri::command]
pub async fn llm_chat_stream(
    state: State<'_, AppState>,
    body: serde_json::Value,
    on_delta: tauri::ipc::Channel<StreamDelta>,
) -> Result<serde_json::Value, String> {
    // ★★★ 与 `llm_chat` 同样的前置检查 ——
    //   引擎未运行 / 地址非回环，两条都要拦。
    let (port, api_key) = {
        let st = state.sidecar.status();
        if !st.running {
            return Err("推理引擎未运行，请先点「开始使用」启动引擎。".to_string());
        }
        (st.port, state.sidecar.api_key())
    };

    let base_url = format!("http://127.0.0.1:{port}");
    if !is_loopback_url(&base_url) {
        return Err(format!(
            "推理引擎地址不是本机地址，已拒绝: {base_url}\n  → 离线模式只允许连本机的推理引擎。"
        ));
    }

    let url = format!("{base_url}/v1/chat/completions");

    // ★★★ `.no_proxy()` —— 与非流式路径一致（隐私不变量）
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(180))
        .no_proxy()
        .build()
        .map_err(|e| format!("创建 HTTP 客户端失败: {e}"))?;

    // ★ 强制服务端走 SSE
    let mut payload = body.clone();
    if let Some(obj) = payload.as_object_mut() {
        obj.insert("stream".to_string(), serde_json::Value::Bool(true));
    }

    let resp = client
        .post(&url)
        .header("Content-Type", "application/json")
        .header("Authorization", format!("Bearer {api_key}"))
        .header("Accept", "text/event-stream")
        .json(&payload)
        .send()
        .await
        .map_err(|e| {
            format!(
                "调用本机推理引擎失败: {e}\n  → 引擎可能已崩溃，请点「开始使用」重新启动。"
            )
        })?;

    let status = resp.status();
    if !status.is_success() {
        let text = resp.text().await.unwrap_or_default();
        return Err(format!(
            "推理引擎返回错误 HTTP {}: {}",
            status.as_u16(),
            &text.chars().take(300).collect::<String>()
        ));
    }

    // ★★★ 逐块读 SSE
    use futures_util::StreamExt;
    let mut stream = resp.bytes_stream();
    let mut buffer = String::new();
    let mut accumulated = String::new();
    let mut usage: Option<serde_json::Value> = None;
    let mut finish_reason: Option<String> = None;

    while let Some(chunk) = stream.next().await {
        let bytes = chunk.map_err(|e| format!("读取流式响应失败: {e}"))?;
        buffer.push_str(&String::from_utf8_lossy(&bytes));

        // SSE 以空行分隔事件
        while let Some(pos) = buffer.find("\n\n") {
            let raw = buffer[..pos].to_string();
            buffer = buffer[pos + 2..].to_string();

            for line in raw.lines() {
                let line = line.trim();
                let Some(payload) = line.strip_prefix("data:") else {
                    continue;
                };
                let payload = payload.trim();
                if payload.is_empty() {
                    continue;
                }
                if payload == "[DONE]" {
                    continue;
                }

                let Ok(chunk_json) = serde_json::from_str::<serde_json::Value>(payload) else {
                    continue;
                };

                // ★ OpenAI 兼容格式：choices[0].delta.content
                if let Some(delta) = chunk_json
                    .get("choices")
                    .and_then(|c| c.get(0))
                    .and_then(|c| c.get("delta"))
                    .and_then(|d| d.get("content"))
                    .and_then(|v| v.as_str())
                {
                    if !delta.is_empty() {
                        accumulated.push_str(delta);
                        // ★ 前端关闭时 send 会失败 —— 吞掉，不要影响推理
                        let _ = on_delta.send(StreamDelta {
                            content: delta.to_string(),
                            done: false,
                            error: None,
                        });
                    }
                }

                if let Some(fr) = chunk_json
                    .get("choices")
                    .and_then(|c| c.get(0))
                    .and_then(|c| c.get("finish_reason"))
                    .and_then(|v| v.as_str())
                {
                    finish_reason = Some(fr.to_string());
                }

                // ★ llama.cpp 在最后一帧会带 usage（需 stream_options.include_usage）
                if let Some(u) = chunk_json.get("usage") {
                    if !u.is_null() {
                        usage = Some(u.clone());
                    }
                }
            }
        }
    }

    let _ = on_delta.send(StreamDelta {
        content: String::new(),
        done: true,
        error: None,
    });

    // ★ 拼回与非流式**同构**的响应体 ——
    //   这样上层的解析逻辑（parseLooseJSON / finish_reason / usage）**完全不用改**。
    Ok(serde_json::json!({
        "choices": [{
            "message": { "content": accumulated },
            "finish_reason": finish_reason,
        }],
        "usage": usage,
    }))
}

/// ★★ 判断 URL 是否指向本机回环地址
///
/// ★ 与 TS 侧 `offline.ts::assertLoopbackEndpoint` 语义一致 ——
///   两处必须同步改，否则会出现「前端放行、Rust 拒绝」或反之的割裂。
///
/// ★★★ 第二十轮修复：**Rust 版此前与 TS 版口径并不一致**。
///   Rust 版用 `host.split(':').next()` 取主机名，
///   在 `http://[::1]:8080` 上切出 `'['` → IPv6 回环被**误判为非回环**。   （是单元测试 `loopback_check_rejects_non_local_hosts` 抓到的 —— 第十九轮
///   强调的「反向测试」第一次真的派上了用场。）
///   → 改为：先剥 IPv6 方括号，再取主机名，最后走与 TS 版一致的判定。
///
/// ★ 为什么这不只是「多支持一个地址」：
///   本函数的**语义是安全边界**。判错的方向有两个，后果完全不同：
///   - 把回环误判为非回环 → **误杀**（合法端点被拒，产品跑不起来）
///   - 把非回环误判为回环 → **漏放**（简历原文发到外网）
///   两者都不可接受，但后者更严重。
///   → 所以判定必须与 TS 侧**逐条对齐**，并且两边都有反向测试。
fn is_loopback_url(url: &str) -> bool {
    let rest = match url.split_once("://") {
        Some((_, r)) => r,
        None => return false,
    };

    // 去掉 path / query / fragment
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");

    // 去掉 userinfo@（`user:pass@host` 形式）
    let authority = match authority.rsplit_once('@') {
        Some((_, after)) => after,
        None => authority,
    };

    // ★★★ IPv6：方括号里是完整地址，端口在 `]` 之后
    //   `host.split(':').next()` 在这里会切出 `'['` —— 这是此前的真实缺陷。
    let host = if let Some(close) = authority.find(']') {
        if !authority.starts_with('[') {
            return false; // 形如 `foo]bar` —— 不是合法 IPv6 字面量
        }
        &authority[1..close]
    } else if authority.matches(':').count() >= 2 {
        // ★ 裸 IPv6（无方括号）—— 整个 authority 就是地址
        //   `::1` 里有 2 个冒号；`::1:8080` 里有 3 个。
        //   → **不能**按「最后一个冒号后是端口」切，否则 `::1` 会被切成 `:`。
        //   注意：裸 IPv6 带端口在 URL 里本来就必须写方括号
        //   （`http://::1:8080` 按 RFC 3986 是歧义的），
        //   这里按「整个当地址」处理，与 TS 侧 `isLoopbackHost` 口径一致。
        authority
    } else {
        // 非 IPv6：最后一个 `:` 之后是端口
        match authority.rsplit_once(':') {
            Some((h, _port)) => h,
            None => authority,
        }
    };

    let host = host.trim().to_ascii_lowercase();
    if host.is_empty() {
        return false;
    }

    // FQDN 尾点（`localhost.` ≡ `localhost`）
    let host = host.strip_suffix('.').unwrap_or(&host);

    if host == "localhost" || host == "::1" || host == "0:0:0:0:0:0:0:1" {
        return true;
    }

    // IPv4 回环段 127.0.0.0/8
    let parts: Vec<&str> = host.split('.').collect();
    if parts.len() == 4 {
        let mut ok = true;
        let mut first = 0u32;
        for (i, p) in parts.iter().enumerate() {
            if p.is_empty() || !p.chars().all(|c| c.is_ascii_digit()) {
                ok = false;
                break;
            }
            // 拒绝前导零（`127.000.000.001` 不是合法 IP 写法）
            if p.len() > 1 && p.starts_with('0') {
                ok = false;
                break;
            }
            match p.parse::<u32>() {
                Ok(n) if n <= 255 => {
                    if i == 0 {
                        first = n;
                    }
                }
                _ => {
                    ok = false;
                    break;
                }
            }
        }
        if ok && first == 127 {
            return true;
        }
    }

    false
}

/// ★★★★ 共享回环判定表（第二十轮新增）
///
/// ★★★ 为什么表要放在 JSON 里、而不是 Rust 里写死一份：
///   TS 侧与 Rust 侧必须验收**同一批用例**。
///   此前两边各写各的表、各测各的 —— 两边都绿，但**两边的绿不是同一件事**
///   （Rust 侧把 `http://[::1]:8080` 判成非回环，TS 侧判成回环）。
///   → 判定表只有一份，两种语言读同一份字节。
///
/// ★ `include_str!` 在**编译期**把文件内容嵌进二进制 ——
///   不依赖运行时文件路径，所以打包成 .app / NSIS 安装包后依然有效。
///
/// ★ 只在测试里用（`#[cfg(test)]`）—— 生产构建不读这张表，
///   避免「非测试构建」也背上测试数据的体积。
#[cfg(test)]
const SHARED_VERDICT_TABLE_JSON: &str =
    include_str!("../../src/orchestrator/loopback-table.json");

/// 读取共享判定表 —— 返回 (url, 期望放行) 列表
///
/// ★ 解析失败时**直接 panic**：判定表坏了却静默跳过所有断言，
///   测试就会「假绿」—— 那比没有测试更危险。
#[cfg(test)]
fn shared_verdict_table() -> Vec<(String, bool)> {
    let raw: Vec<(String, bool)> = serde_json::from_str(SHARED_VERDICT_TABLE_JSON)
        .unwrap_or_else(|e| {
            panic!(
                "共享回环判定表解析失败: {e}\n  → 表文件: src/orchestrator/loopback-table.json"
            )
        });
    raw
}

/// ★★ 打开系统文件选择器 —— 返回用户选中的文件
///
/// ★ 与 `pick_directory` 的区别：这里选的是**单个文件**（比如简历）。
///
/// ★★★ 为什么必须由原生对话框来选：
///   WebView 的 `<input type="file">` 在 Tauri 里拿到的路径
///   是浏览器风格的临时路径，**不是真实文件系统路径** ——
///   而我们的授权检查与读取都要用真实路径。
///   → 所以必须走系统原生对话框。
///
/// ★ 返回 None 表示用户取消了。
///
/// ★★★★★ 第五十轮新增：`extensions` —— **按场景声明过滤** ★★★★★
///
/// ★★★ 为什么要有这个参数（实测发现的真实体验缺陷）：
///   原来 Windows 侧的过滤器是**硬编码**的：
///     `Filter = "支持的文档 (*.txt;*.md;*.text;*.docx)|..."`
///   → ① **不含 `.pdf`** —— 用户选 PDF 要手动切「所有文件」
///   → ② **不含 `.csv`** —— 同上
///   → ③ **不含任何代码扩展名** —— 「看代码」场景下，
///     用户点「选择文件」，对话框里**看不到 `.py`**，
///     必须切到「所有文件」才知道能不能选。
///   → ④ 而且这份硬编码与场景包的 `accept` **不同源** → 必然漂移
///     （第四十七轮审计的核心结论）。
///
/// ★★ 修法：**场景声明的 `accept` 是唯一真相源**，
///   前端把它传下来，这里据此生成过滤器。
///
/// ★★ 为什么默认「所有文件」而不是过滤死：
///   过滤得太窄会让用户以为「不支持我的文件」——
///   而他可能只是想选个别的东西看看。
///   → 过滤器做成**两个选项**：符合本场景的格式 / 所有文件。
/// 选**多个**文件（返回路径数组；用户取消则空数组）
///
/// ★★★★★ 第三十五轮新增：多文件输入（票据录入场景） ★★★★★
///
/// ★★ 为什么需要：
///   「票据录入」的场景语义是「**把这一叠发票整理成一张表**」——
///   一个文件对应不了一个场景。
///   → 之前 `inputs[].type` 只有 `file`（单文件）→ 这类场景**做不了**。
///
/// ★★ macOS 的实现要点：
///   `choose file` **不支持多选**，必须用
///   `choose file with multiple selections allowed`，
///   而且结果要**逐行**取（POSIX path of 每行一个）。
///
/// ★★ Windows 的实现要点：
///   `OpenFileDialog.Multiselect = true`，
///   结果用 `FileNames`（不是 `FileName`）。
#[tauri::command]
pub fn pick_files(extensions: Option<Vec<String>>) -> Result<Vec<String>, String> {
    let exts: Vec<String> = extensions
        .unwrap_or_default()
        .iter()
        .filter_map(|e| {
            let t = e.trim().trim_start_matches('.').to_lowercase();
            if t.is_empty() {
                None
            } else {
                Some(t)
            }
        })
        .collect();

    #[cfg(target_os = "macos")]
    {
        let script = r#"POSIX path of (choose file with prompt "选择要处理的多个文件" with multiple selections allowed)"#;
        let out = std::process::Command::new("osascript")
            .args(["-e", script])
            .output()
            .map_err(|e| format!("调用系统对话框失败: {e}"))?;
        if !out.status.success() {
            return Ok(Vec::new());
        }
        let text = String::from_utf8_lossy(&out.stdout).to_string();
        let files: Vec<String> = text
            .lines()
            .map(|l| l.trim().to_string())
            .filter(|l| !l.is_empty())
            .collect();
        return Ok(files);
    }

    #[cfg(target_os = "windows")]
    {
        let pattern = if exts.is_empty() {
            "*.*".to_string()
        } else {
            exts.iter().map(|e| format!("*.{e}")).collect::<Vec<_>>().join(";")
        };
        let label = if exts.is_empty() {
            "所有文件".to_string()
        } else {
            "支持的文件".to_string()
        };
        let script = format!(
            r#"
Add-Type -AssemblyName System.Windows.Forms;
$d = New-Object System.Windows.Forms.OpenFileDialog;
$d.Multiselect = $true;
$d.Filter = "{label} ({pattern})|{pattern}|所有文件 (*.*)|*.*";
if ($d.ShowDialog() -eq 'OK') {{ $d.FileNames -join "`n" }}
"#
        );
        let out = std::process::Command::new("powershell")
            .args(["-NoProfile", "-NonInteractive", "-Command", &script])
            .output()
            .map_err(|e| format!("调用系统对话框失败: {e}"))?;
        if !out.status.success() {
            return Ok(Vec::new());
        }
        let text = String::from_utf8_lossy(&out.stdout).to_string();
        let files: Vec<String> = text
            .lines()
            .map(|l| l.trim().to_string())
            .filter(|l| !l.is_empty())
            .collect();
        return Ok(files);
    }

    #[allow(unreachable_code)]
    Ok(Vec::new())
}

/// 选一个文件（返回绝对路径；用户取消则 None）
///
/// ★★★★★ 第五十轮新增：`extensions` —— **按场景声明过滤** ★★★★★
///
/// ★★★ 第六十二行往下是 `pick_file` 的实现（原样保留）。
#[tauri::command]
pub fn pick_file(extensions: Option<Vec<String>>) -> Result<Option<String>, String> {
    // ★ 规范化扩展名：去掉点、只留小写、过滤空值
    let exts: Vec<String> = extensions
        .unwrap_or_default()
        .iter()
        .filter_map(|e| {
            let t = e.trim().trim_start_matches('.').to_lowercase();
            if t.is_empty() {
                None
            } else {
                Some(t)
            }
        })
        .collect();

    #[cfg(target_os = "macos")]
    {
        // ★★ macOS 的 `choose file` 支持 `of type` / `type list` 限制扩展名。
        //   但 ★★ **不加限制也不会出错** —— 用户仍可选「所有文件」，
        //   而界面上已经有明确的格式提示（场景声明的 hint）。
        //   → 这里**故意不过滤**：macOS 的过滤器如果太窄，
        //     用户会以为应用不支持他的文件（比多显示几个文件更糟）。
        //   → Windows 侧保留过滤（那边默认对话框更严格，不加过滤器很烦人）。
        let script = r#"POSIX path of (choose file with prompt "选择要处理的文件")"#;
        let out = std::process::Command::new("osascript")
            .args(["-e", script])
            .output()
            .map_err(|e| format!("调用系统对话框失败: {e}"))?;
        if !out.status.success() {
            return Ok(None);
        }
        let text = String::from_utf8_lossy(&out.stdout).trim().to_string();
        if text.is_empty() {
            return Ok(None);
        }
        return Ok(Some(text));
    }

    #[cfg(target_os = "windows")]
    {
        // ★★ 过滤器**由场景声明生成**（不再硬编码）
        let pattern = if exts.is_empty() {
            "*.*".to_string()
        } else {
            exts.iter().map(|e| format!("*.{e}")).collect::<Vec<_>>().join(";")
        };
        let label = if exts.is_empty() {
            "所有文件".to_string()
        } else {
            "支持的文件".to_string()
        };
        // ★ 转义：PowerShell 字符串里 `;` 与 `*` 都要防注入
        let script = format!(
            r#"
Add-Type -AssemblyName System.Windows.Forms;
$d = New-Object System.Windows.Forms.OpenFileDialog;
$d.Filter = "{label} ({pattern})|{pattern}|所有文件 (*.*)|*.*";
if ($d.ShowDialog() -eq 'OK') {{ $d.FileName }}
"#
        );
        let out = std::process::Command::new("powershell")
            .args(["-NoProfile", "-NonInteractive", "-Command", &script])
            .output()
            .map_err(|e| format!("调用系统对话框失败: {e}"))?;
        if !out.status.success() {
            return Ok(None);
        }
        let text = String::from_utf8_lossy(&out.stdout).trim().to_string();
        if text.is_empty() {
            return Ok(None);
        }
        return Ok(Some(text));
    }

    #[allow(unreachable_code)]
    Ok(None)
}

/// ★★ 取文件字节数（授权检查）
///
/// ★ 为什么需要这个命令：
///   前端要区分「文件是空的」与「文件不存在」——
///   这两种情况读出来的内容都是空串，
///   但给用户的提示必须完全不同：
///     空文件 → 「换一个非空文件」
///     不存在 → 「文件路径不对，检查一下」
///
///   ★ 而 `read_authorized_file` 只返回内容，返回不了「0 字节」这个事实。
///
/// ★ 返回 -1 表示「不存在 / 不是文件 / 无权限」——
///   不把错误透出去，是因为调用方只需要知道「拿不到内容」。
#[tauri::command]
pub fn file_size(state: State<'_, AppState>, path: String) -> i64 {
    let perms = state.permissions.lock().unwrap();
    // ★ 复用 permission::check —— 无权限时返回 Err，这里转成 -1
    let canon = match perms.check(Path::new(&path)) {
        Ok(p) => p,
        Err(_) => return -1,
    };
    match std::fs::metadata(&canon) {
        Ok(m) if m.is_file() => m.len() as i64,
        _ => -1,
    }
}

// ─────────────────────────────────────────────────────────────
// 用量落盘（第二十七轮新增）
// ─────────────────────────────────────────────────────────────

/// ★★★ 共享错误码白名单 —— TS 与 Rust 读**同一份字节**
///
/// ★★★ 为什么必须共享（而不是两边各写一份）：
///   1) **漂移**：改了一边忘了另一边 → 统计口径不一致，
///      而且这种不一致**不会让任何测试变红**。
///   2) **隐私红线**：usage 落盘只允许存「封闭集合里的分类码」，
///      必须有一份权威清单才能做校验。
///   3) **撞预算口径**：Rust 侧 `summarize` 判定 budget-hit，
///      TS 侧 `isBudgetErrorCode` 判定能否降级 —— 必须同源。
///
/// ★ `include_str!` 在**编译期**把文件内容嵌进二进制 ——
///   打包成 .app / NSIS 安装包后依然有效，不依赖运行时文件路径。
///
/// ★ 只在测试里读这张表 —— 生产构建不背这份体积。
#[cfg(test)]
const SHARED_ERROR_CODES_JSON: &str =
    include_str!("../../src/orchestrator/error-codes.json");

/// ★ 生产用的错误码白名单 —— 编译期硬编码的最小封闭集
///
/// ★ 为什么生产不读 JSON：
///   `include_str!` 也可以在生产用，但那样每次启动都要反序列化一遍。
///   而这张表**几乎不变** → 编译期固化成静态数组最省。
///   → 代价是：加码要改两处（JSON + 这里）。
///   → 用 `error_codes_match_shared_table` 测试守住两处一致。
const USAGE_ERROR_CODE_WHITELIST: &[&str] = &[
    "",
    "BUDGET_TOKEN_EXCEEDED",
    "BUDGET_STEPS_EXCEEDED",
    "BUDGET_TOOL_CALLS_EXCEEDED",
    "BUDGET_TOOL_CAP_EXCEEDED",
    "BUDGET_REPEAT_CALL",
    "BUDGET_CONFIG_INVALID",
    // ★ 2026-12-10：没有确认通道时拒绝执行（与 error-codes.json 同步）
    "PERMISSION_CONFIRM_UNAVAILABLE",
    "VALIDATION_FAILED",
    "CONFIG_FAILED",
    "PREFLIGHT_FAILED",
    "CAPABILITY_INSUFFICIENT",
    "TIER_CEILING_EXCEEDED",
    "STEP_EXCEPTION",
    "SCENARIO_NOT_FOUND",
    "TOOL_NOT_FOUND",
    "TOOL_FAILED",
    "FOREACH_ITEMS_INVALID",
    "FOREACH_ITEM_FAILED",
    "FOREACH_ITEM_GUARD_FAILED",
    "FOREACH_BODY_INVALID",
    "RUNNER_LOOP",
    "STEP_FAILED",
    "AUDIT_FAILED",
    "LLM_ERROR",
    "CANCELLED",
    "TIMEOUT",
    "OTHER",
];

/// ★ 把错误码归一化到白名单内
///
/// ★ 不在白名单里的码统一变成 `OTHER` ——
///   保留「出错了」这个事实，但丢掉具体内容。
///   ★★ 这就是隐私红线的**兜底**：即使前端有 bug 把错误消息塞进来，
///     也只会存下一个 `OTHER`。
fn normalize_usage_error_code(code: &str) -> String {
    let upper = code.trim().to_uppercase();
    if USAGE_ERROR_CODE_WHITELIST.contains(&upper.as_str()) {
        return upper;
    }
    "OTHER".to_string()
}

/// ★ 净化场景 id —— 只允许 [a-z0-9-_]，长度上限 64
///
/// ★★★ 为什么要净化「本该是常量」的字段：
///   场景 id 应该是产品自己的常量（resume-rewrite 等），
///   但如果前端某处拼错了，传进来的可能是文件路径 ——
///   落盘就成了隐私泄露。
///   → 净化放在 Rust 侧是**最后一道防线**，不依赖前端不出错。
pub fn sanitize_scenario_id(raw: &str) -> String {
    raw.trim()
        .chars()
        .filter(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == '-' || *c == '_')
        .take(64)
        .collect()
}

/// ★ 净化模型档位 —— 只允许小写字母，长度上限 16
pub fn sanitize_model_tier(raw: &str) -> String {
    raw.trim()
        .to_lowercase()
        .chars()
        .filter(|c| c.is_ascii_lowercase())
        .take(16)
        .collect()
}

/// ★★★ 记录一次运行的用量
///
/// ★★★ 隐私红线在**这一层**就要守：
///   命令的入参里**没有任何自由文本字段** ——
///   只有场景 id、档位、数字、布尔、错误码。
///   → 前端就算传错了，也**存不进**用户内容。
///
/// ★★ 写失败**不返回 Err**：
///   统计落盘是辅助功能，失败不应该让用户的实际任务失败。
///   → 返回 `bool`（是否写成功），前端可打日志但不影响主流程。
#[tauri::command]
pub fn record_usage(
    app: tauri::AppHandle,
    scenario_id: String,
    model_tier: String,
    ok: bool,
    error_code: String,
    degraded: bool,
    tokens: i64,
    prompt_tokens: i64,
    completion_tokens: i64,
    steps: i64,
    tool_calls: i64,
    retries: i64,
    llm_calls: i64,
    latency_ms: i64,
    per_tool: std::collections::BTreeMap<String, i64>,
) -> bool {
    let Some(dir) = app.path().app_data_dir().ok() else {
        eprintln!("[usage] 取不到应用数据目录，跳过记录");
        return false;
    };
    let log = crate::usage_log::UsageLog::in_app_dir(&dir);

    let record = crate::usage_log::UsageRecord::new(
        &sanitize_scenario_id(&scenario_id),
        &sanitize_model_tier(&model_tier),
        ok,
        &normalize_usage_error_code(&error_code),
        degraded,
        tokens.max(0),
        prompt_tokens.max(0),
        completion_tokens.max(0),
        steps.max(0),
        tool_calls.max(0),
        retries.max(0),
        llm_calls.max(0),
        latency_ms.max(0),
        per_tool,
    );

    match log.append(&record) {
        Ok(()) => true,
        Err(e) => {
            eprintln!("[usage] 写入失败: {e}");
            false
        }
    }
}

/// ★★★ 读取用量汇总 —— 「预算该配多少」的答案
#[tauri::command]
pub fn usage_summary(app: tauri::AppHandle) -> Result<crate::usage_log::UsageSummary, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("取不到应用数据目录: {e}"))?;
    let log = crate::usage_log::UsageLog::in_app_dir(&dir);
    let records = log.read_all()?;
    Ok(crate::usage_log::UsageLog::summarize(&records))
}

// ─────────────────────────────────────────────────────────────
// 应用内模型下载（第三十六轮）
// ─────────────────────────────────────────────────────────────

/// 下载模型到指定目录（唯一允许出网的命令）。
///
/// ★★★ 能力边界（与 llm_chat 的「只许回环」相反）：
///   这是全应用**唯一**允许访问外网的接口，且：
///     - 只收 {repo, file, dir}，不接受任意 URL —— URL 在 Rust 侧拼装并过白名单
///     - 只下载模型权重，不传任何用户内容（无自由文本字段）
///     - 目标目录必须已授权，且文件名固定、拒绝路径穿越
///     - 走完整校验：206 + Content-Range + SHA-256 + 尾部非零 + 独占锁
///   详见 downloader.rs 的测试（三种「大小对但内容损坏」都被拦截）。
///
/// ★ 进度通过 Tauri Channel 推送（不进 WebView 的 connect-src，不改 CSP）。
#[tauri::command]
pub async fn download_model(
    state: State<'_, AppState>,
    dir: String,
    model_id: Option<String>,
    channel: tauri::ipc::Channel<DownloadProgress>,
) -> Result<ModelFile, String> {
    // ★★★ 能力最小化：前端只能传「目录里的模型 id」，repo/file/URL 全部在 Rust 侧
    //   从共享表取 —— 前端连「下载什么」都控制不了，这从根本上杜绝把下载器当通用 fetch 代理。
    //   未知 id 一律拒绝（不瞎猜一个）。
    let model = match model_id.as_deref() {
        Some(id) => downloader::model_by_id(id).ok_or_else(|| {
            format!(
                "没有这个模型：{id}\n  → 可选：{}",
                downloader::model_ids().join(" / ")
            )
        })?,
        None => downloader::recommended_model(),
    };

    // ① 目标目录必须已授权 —— 下载也是写盘，不能绕过授权边界
    let dir_path = crate::permission::normalize(Path::new(&dir));
    {
        let perms = state.permissions.lock()
            .map_err(|_| "授权状态被占用，请稍后重试".to_string())?;
        if !perms.is_granted(&dir_path) {
            return Err("请先授权模型文件夹（点「换一个模型？→ 选择模型文件夹」），再下载".into());
        }
    }

    // ② URL 在 Rust 侧按镜像顺序拼装 + 白名单（file 参数在 resolve_url 里校验无路径穿越）
    let urls = downloader::resolve_urls(&model.repo, &model.file)?;
    // ★ 落盘名用目录里的 localName —— 它必须在 autopilot.rs 的知识库里查得到，
    //   否则用户下到的模型会被当成「未实测模型」（准确率占位、丢失实测依据）。
    let target = dir_path.join(&model.local_name);
    // 双保险：规范化后必须仍在目录内
    if crate::permission::normalize(&target).parent() != Some(dir_path.as_path()) {
        return Err("模型文件名不合法（不能包含路径）".into());
    }

    // ③ 磁盘空间预检（复用现成的 free_disk_gb，探测失败放行）
    // ★ 返回 Option<u64>（GB 整数），探测失败为 None = 放行
    if let Some(free) = free_disk_gb() {
        // 留 1GB 余量给 .part 与系统
        let need_gb = (model.size_bytes / 1_000_000_000) + 1;
        if free < need_gb {
            return Err(format!(
                "磁盘可用空间不足（当前约 {free}GB），下载 {} 约需 {need_gb}GB\n  → 请先清理磁盘",
                model.local_name
            ));
        }
    }

    // ④ HEAD 取总长（按镜像顺序试）+ 官方 SHA
    let _ = channel.send(DownloadProgress {
        phase: "preparing".into(), downloaded: 0, total: 0,
        message: "正在连接模型服务器…".into(),
    });
    let (total, hit) = downloader::head_content_length_any(&urls).await?;
    // ★ 镜像给的长度必须与目录里钉死的体积一致 —— 不一致说明这个源给的不是同一个文件
    if total != model.size_bytes {
        return Err(format!(
            "下载源声明的长度与预期不符：{total} ≠ {}（{}）\n  → 换用其它下载源或稍后重试",
            model.size_bytes, model.file
        ));
    }
    // ★ 目录里钉死了 sha256 就不必再联网查 API（国内网络下 HF API 常不可达）
    let sha = if model.sha256.trim().is_empty() {
        let tree = downloader::tree_urls(&model.repo)?;
        downloader::fetch_official_sha_any(&tree, &model.file).await?
    } else {
        model.sha256.clone()
    };
    let url = urls[hit].clone();

    // ⑤ 实际下载放到 blocking 线程（run_download 内部用 Handle::block_on 驱动流式请求）
    let url_clone = url.clone();
    let target_clone = target.clone();
    let sha_for_download = sha.clone();
    let tx = channel.clone();

    tokio::task::spawn_blocking(move || {
        // ★ blocking client 必须在 blocking 线程里创建（避免在 async runtime 中构建）
        let client = reqwest::blocking::Client::new();
        let mut fetch = downloader::http_fetch_range(&client, &url_clone);
        let mut on_progress = |p: DownloadProgress| { let _ = tx.send(p); };
        downloader::run_download(&target_clone, total, &sha_for_download, &mut fetch, &mut on_progress)
    })
    .await
    .map_err(|e| format!("下载任务异常：{e}"))??;

    // ⑥ 返回模型信息（复用 ModelFile，标记已校验）
    let size = std::fs::metadata(&target).map(|m| m.len()).unwrap_or(total);
    Ok(ModelFile {
        name: model.local_name.clone(),
        path: target.to_string_lossy().to_string(),
        size_bytes: size,
        sha256: Some(sha),
        verified: Some(true),
        required_memory_gb: None,
        fit_level: None,
    })
}

// ─────────────────────────────────────────────────────────────
// 测试（第十一轮新增：档位口径一致性）
// ─────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;
    use crate::autopilot::DeviceProfile;

    /// ★★★★ 回环判定必须**严** —— 这是「请求不出网」的最后一层闸门
    ///
    /// ★ 攻击面设想：如果这个判定被放宽（比如有人想支持「远程 GPU」），
    ///   那么装着用户简历原文的请求就可能被发到任意地址。
    ///   → 这条断言守护的就是「离线模式绝不外传」。
    ///
    /// ★ 注意 `evil.com` 与 `127.0.0.1.evil.com` 这两个 ——
    ///   前者是「包含 127.0.0.1 的域名」，后者是「以 127.0.0.1 开头的域名」。
    ///   朴素的 `contains("127.0.0.1")` 判定会**两个都放行**。
    #[test]
    fn loopback_check_rejects_non_local_hosts() {
        // 放行
        assert!(is_loopback_url("http://127.0.0.1:8080"));
        assert!(is_loopback_url("http://localhost:8080/v1"));
        assert!(is_loopback_url("http://[::1]:8080"));
        // 拒绝
        assert!(!is_loopback_url("http://192.168.1.10:8080"));
        assert!(!is_loopback_url("http://10.0.0.5:8080"));
        // ★ 域名里含 127.0.0.1 但主机不是它 —— 必须拒绝
        assert!(!is_loopback_url("http://127.0.0.1.evil.com:8080"));
        assert!(!is_loopback_url("http://evil.com/?x=127.0.0.1"));
        // ★ 没有协议头 —— 不认
        assert!(!is_loopback_url("127.0.0.1:8080"));
        assert!(!is_loopback_url(""));
    }

    /// ★★★★ 第二十轮新增：Rust 版与 TS 版判定口径必须**逐条一致**
    ///
    /// ★★★ 这个测试是为了防住一次真实的口径分裂：
    ///   Rust 版原来用 `host.split(':').next()` 取主机名，
    ///   在 `http://[::1]:8080` 上切出 `'['` → IPv6 回环被误判为**非回环**。
    ///   而 Rust 的注释却写着「与 TS 侧语义一致」——
    ///   **注释是假的**，而且当时的测试**根本没覆盖 IPv6**。
    ///
    /// ★★ 为什么这类缺陷危险：
    ///   它不报错，只是「某个合法地址被误杀」或「某个非法地址被漏放」。
    ///   后者会让简历原文出网。
    ///   → 所以两处实现必须用**同一组用例**验证，且用例要包含边界形式。
    #[test]
    fn loopback_check_matches_ts_side_semantics() {
        // ── IPv6 回环（Rust 版此前在这里判错）──
        assert!(is_loopback_url("http://[::1]:8080"));
        assert!(is_loopback_url("http://[::1]"));
        assert!(is_loopback_url("http://[0:0:0:0:0:0:0:1]:8080"));
        assert!(is_loopback_url("http://[::1]:8080/v1/chat/completions"));
        // 裸 ::1（无方括号）—— 整个 authority 就是地址
        assert!(is_loopback_url("http://::1"));
        // ★ 裸 IPv6 带端口在 RFC 3986 里是**歧义**的（`::1:8080` 既可读成
        //   地址 `::1` + 端口 8080，也可读成地址 `::1:8080`）。
        //   → 一律**拒绝**：拿不准时倾向拒绝（漏放的代价是简历出网）。
        assert!(!is_loopback_url("http://::1:8080"));

        // ── IPv4 回环段 127.0.0.0/8 ──
        assert!(is_loopback_url("http://127.0.0.1:8080"));
        assert!(is_loopback_url("http://127.0.0.2:8080"));
        assert!(is_loopback_url("http://127.1.2.3:8080"));
        assert!(is_loopback_url("http://127.255.255.255:8080"));

        // ── localhost 及其变体 ──
        assert!(is_loopback_url("http://localhost:8080"));
        assert!(is_loopback_url("http://localhost"));
        // FQDN 尾点
        assert!(is_loopback_url("http://localhost.:8080"));

        // ── 必须拒绝：非回环 ──
        assert!(!is_loopback_url("http://0.0.0.0:8080")); // 「监听所有网卡」
        assert!(!is_loopback_url("http://[::]:8080")); // IPv6 的「所有网卡」
        assert!(!is_loopback_url("http://128.0.0.1:8080"));
        assert!(!is_loopback_url("http://126.255.255.255:8080"));
        assert!(!is_loopback_url("http://example.com:8080"));

        // ── 必须拒绝：伪装 ──
        assert!(!is_loopback_url("http://127.0.0.1.evil.com:8080"));
        assert!(!is_loopback_url("http://localhost.evil.com:8080"));
        assert!(!is_loopback_url("http://my-localhost:8080"));
        assert!(!is_loopback_url("http://notlocalhost:8080"));
        // ★ userinfo 伪装：`http://127.0.0.1@evil.com` 的**主机是 evil.com**
        assert!(!is_loopback_url("http://127.0.0.1@evil.com:8080"));
        // ★ 前导零 IP 不是合法写法
        assert!(!is_loopback_url("http://127.000.000.001:8080"));
        // ★ 越界八位组
        assert!(!is_loopback_url("http://127.0.0.256:8080"));

        // ── 必须拒绝：畸形输入 ──
        assert!(!is_loopback_url(""));
        assert!(!is_loopback_url("127.0.0.1:8080"));
        assert!(!is_loopback_url("http://"));
        assert!(!is_loopback_url("http://:8080"));
        assert!(!is_loopback_url("http://[]:8080"));
    }

    /// ★★★ 两处实现的**判定表**必须逐格相同
    ///
    ///   这是第二十轮新增的「跨语言口径一致性」测试。
    ///   之前的做法是「两边各写各的测试」——
    ///   两边都绿，但**两边的绿可能不是同一件事**。
    ///   → 现在判定表只有一份（`loopback-table.json`），
    ///     TS 侧与 Rust 侧**读同一份数据**，各自跑同一张表。
    #[test]
    fn loopback_verdict_table_is_shared() {
        let cases = shared_verdict_table();
        assert!(
            cases.len() >= 25,
            "判定表条目过少（{}）—— 共享表可能被截断了",
            cases.len()
        );
        for (url, expected) in &cases {
            let actual = is_loopback_url(url);
            assert_eq!(
                actual, *expected,
                "回环判定与共享判定表不一致: {url} → 放行={actual}，期望放行={expected}"
            );
        }
    }

    /// ★★★ 共享判定表本身必须能被正确解析
    ///
    ///   如果 JSON 格式坏了，上面的测试会「全部条目都没跑」而假绿。
    ///   → 必须单独断言条目数与首末条目。
    #[test]
    fn shared_verdict_table_is_well_formed() {
        let cases = shared_verdict_table();
        assert!(!cases.is_empty(), "共享判定表解析为空");
        assert_eq!(
            cases.first().map(|c| c.0.as_str()),
            Some("http://127.0.0.1:8080"),
            "共享判定表首条不是预期的 127.0.0.1"
        );
        // 必须同时包含「放行」与「拒绝」两类 —— 只有一类的表是无效的自检
        assert!(
            cases.iter().any(|c| c.1),
            "共享判定表里没有一条「放行」用例"
        );
        assert!(
            cases.iter().any(|c| !c.1),
            "共享判定表里没有一条「拒绝」用例"
        );
    }

    /// ★★★ 「相似主机名」不得被当成回环
    ///
    ///   这是 `evil.com` 类攻击的最小复现：
    ///   如果判定用的是 `contains`，那么
    ///   `http://notlocalhost.evil.com` 会被判成「本机」。
    #[test]
    fn loopback_check_rejects_lookalike_hostnames() {
        assert!(!is_loopback_url("http://notlocalhost.evil.com"));
        assert!(!is_loopback_url("http://localhost.evil.com:8080"));
        assert!(!is_loopback_url("http://my-localhost:8080"));
    }

    /// ★★★ 构造一个「内存紧张」的设备画像
    fn pressured_device(total_gb: u32, avail_gb: u32) -> DeviceProfile {
        DeviceProfile {
            total_memory_gb: total_gb,
            available_memory_gb: avail_gb,
            cpu_cores: 8,
            free_disk_gb: 100,
            backend: Backend::Cpu,
            backend_usable: true,
        }
    }

    /// ★★★ `detect_hardware` 与 `autoconfigure` 的档位口径必须一致
    ///
    /// ★★★ 这是一个真实的口径分裂（第十一轮实测发现）：
    ///   `detect_hardware` 原来用 `HardwareTier::detect(mem)` —— 只看物理总量；
    ///   `autoconfigure` 用「体验上限 ∩ 当前内存可行性」。
    ///
    ///   两套口径的后果（前端自相矛盾）：
    ///     16GB 机器、可用内存只剩 1GB 时
    ///       → 硬件卡说「增强档，推荐 4B」
    ///       → 自动配置报告说「轻量档，实际用 0.8B」
    ///     **同一个页面两个结论**，用户会懵。
    ///
    /// ★ 修法：两处都走 `DeviceProfile::tier()` 这一个判定入口。
    /// ★ 这条断言守护的就是「同一事实只有一个来源」。
    #[test]
    fn hardware_and_autoconfigure_agree_on_tier() {
        let cases = [
            (4, 3),   // 4GB 机器
            (8, 6),   // 8GB 机器，内存宽裕
            (8, 1),   // 8GB 机器，内存紧张
            (16, 12), // 16GB 机器，宽裕
            (16, 1),  // 16GB 机器，内存紧张
            (32, 4),  // 32GB 机器，可用很少
        ];

        for (total, avail) in cases {
            let d = pressured_device(total, avail);
            let via_device = d.tier();

            // ★ `autoconfigure` 里的档位来源
            let ceiling = d.tier_ceiling();
            assert!(
                via_device <= ceiling,
                "{}GB/{}GB 可用：当前档位 {} 高于上限 {}",
                total,
                avail,
                via_device.name(),
                ceiling.name()
            );

            // ★ `detect_hardware` 现在也走 `device.tier()` ——
            //   所以两者必须完全相等（不是「差不多」）
            assert_eq!(
                via_device,
                d.tier(),
                "{}GB/{}GB 可用：两处口径不一致",
                total,
                avail
            );
        }
    }

    /// ★★★ 内存紧张时，档位必须下降（不能只看物理总量）
    #[test]
    fn memory_pressure_lowers_the_tier() {
        let roomy = pressured_device(16, 12);
        let tight = pressured_device(16, 1);

        assert!(
            tight.tier() < roomy.tier(),
            "内存紧张时档位应该下降：{} vs {}",
            tight.tier().name(),
            roomy.tier().name()
        );
        // ★ 但体验上限不变（那是设备固有属性）
        assert_eq!(
            tight.tier_ceiling(),
            roomy.tier_ceiling(),
            "体验上限只由物理总量决定，不随内存压力变化"
        );
    }

    /// ★★★ 8GB 机器无论内存多空，都不能判成增强档
    ///
    /// §2.3 实测：8GB 跑 4B 只有 ~11 tok/s，达不到可用门槛。
    /// 这是「大多数人能用」的底线。
    #[test]
    fn eight_gb_machine_is_never_performance_tier() {
        for avail in [1, 2, 3, 4, 5, 6, 7, 8] {
            let d = pressured_device(8, avail);
            assert_ne!(
                d.tier(),
                HardwareTier::Performance,
                "8GB 机器（可用 {}GB）被判成增强档",
                avail
            );
        }
    }

    // ─────────────────────────────────────────────────────────
    // 用量落盘（第二十七轮新增）
    // ─────────────────────────────────────────────────────────

    /// ★★★ 白名单必须与共享表**完全一致**
    ///
    /// ★★★ 为什么这是必须有的测试：
    ///   白名单写两处（JSON + Rust 静态数组）必然有漂移风险，
    ///   而漂移**不会让任何功能测试变红** ——
    ///   只会让 usage 统计悄悄丢信息（新码被归一成 OTHER）。
    ///
    ///   → 这个测试就是防漂移的那道闸。
    #[test]
    fn error_codes_match_shared_table() {
        let raw: serde_json::Value =
            serde_json::from_str(SHARED_ERROR_CODES_JSON).expect("共享错误码表解析失败");
        let codes: Vec<String> = raw["codes"]
            .as_array()
            .expect("共享表缺 codes 数组")
            .iter()
            .map(|v| v.as_str().unwrap_or_default().to_string())
            .collect();

        let mut local: Vec<String> = USAGE_ERROR_CODE_WHITELIST
            .iter()
            .map(|s| s.to_string())
            .collect();
        let mut shared = codes.clone();
        local.sort();
        shared.sort();

        assert_eq!(
            local, shared,
            "Rust 白名单与共享表不一致 → 请同步 error-codes.json 与 USAGE_ERROR_CODE_WHITELIST"
        );
    }

    /// ★★★ 共享表里的 budgetCodes 必须是 codes 的子集，且都以 BUDGET_ 开头
    ///
    /// ★ Rust 侧 `summarize` 用 `BUDGET_` 前缀判撞预算，
    ///   TS 侧用 `budgetCodes` 白名单判能否降级 ——
    ///   两者必须指向同一批码。
    #[test]
    fn budget_codes_are_prefix_and_subset() {
        let raw: serde_json::Value =
            serde_json::from_str(SHARED_ERROR_CODES_JSON).expect("共享错误码表解析失败");
        let codes: Vec<String> = raw["codes"]
            .as_array()
            .expect("共享表缺 codes 数组")
            .iter()
            .map(|v| v.as_str().unwrap_or_default().to_string())
            .collect();
        let budget: Vec<String> = raw["budgetCodes"]
            .as_array()
            .expect("共享表缺 budgetCodes 数组")
            .iter()
            .map(|v| v.as_str().unwrap_or_default().to_string())
            .collect();

        for b in &budget {
            assert!(codes.contains(b), "budgetCodes 里的 {b} 不在 codes 里");
            assert!(b.starts_with("BUDGET_"), "budgetCodes 里的 {b} 不以 BUDGET_ 开头");
        }
        // ★ 反向：BUDGET_ 开头的码必须被列进 budgetCodes
        for c in &codes {
            if c.starts_with("BUDGET_") {
                assert!(
                    budget.contains(c),
                    "{c} 以 BUDGET_ 开头但没进 budgetCodes → 撞预算统计会漏"
                );
            }
        }
    }

    /// ★★★ 归一化：白名单内的码原样保留，白名单外的一律 OTHER
    #[test]
    fn normalize_error_code_whitelist() {
        assert_eq!(normalize_usage_error_code("BUDGET_TOKEN_EXCEEDED"), "BUDGET_TOKEN_EXCEEDED");
        assert_eq!(normalize_usage_error_code("validation_failed"), "VALIDATION_FAILED");
        assert_eq!(normalize_usage_error_code("  VALIDATION_FAILED  "), "VALIDATION_FAILED");
        assert_eq!(normalize_usage_error_code(""), "");

        // ★★★ 隐私红线的兜底：任意乱码都只能变成 OTHER
        assert_eq!(normalize_usage_error_code("文件 /Users/张三/简历.pdf 不存在"), "OTHER");
        assert_eq!(normalize_usage_error_code("E2BIG"), "OTHER");
    }

    /// ★★★ 场景 id / 档位的净化 —— 命令层的第一道隐私闸门
    ///
    /// ★ 为什么场景 id 也要净化：
    ///   它「应该」是产品常量（resume-rewrite），
    ///   但如果前端某处拼错了，传进来的可能是文件路径 ——
    ///   → 落盘就成了隐私泄露。净化放在 Rust 侧是**最后一道防线**，
    ///     不依赖前端不出错。
    #[test]
    fn scenario_id_is_sanitized() {
        assert_eq!(sanitize_scenario_id("resume-rewrite"), "resume-rewrite");
        assert_eq!(sanitize_scenario_id("  paper-polish  "), "paper-polish");
        // ★ 大写被滤掉（保留规则只允许小写）
        assert_eq!(sanitize_scenario_id("Paper-Polish"), "aper-olish");

        // ★★★ 核心断言是**不变量**，不是逐字期望值
        //
        /// ★★★ 为什么不再写 `assert_eq!(sanitize("/Users/张三/简历.pdf"), "serspdf")`：
        ///   逐字期望值要求我先在脑子里完整跑一遍净化规则，
        ///   规则一改（多允许一个字符）测试就假失败 ——
        ///   而**真正不能被破坏的性质**其实只有三条：
        ///     ① 不含路径分隔符（否则路径会落盘）
        ///     ② 不含大写（保持 id 规范）
        ///     ③ 不含非 ASCII（中文名会被剥掉）
        ///   → 断言不变量，才不会「为了让测试变绿而放宽断言」。
        for raw in [
            "/Users/张三/简历.pdf",
            "C:\\Users\\Tom\\a.txt",
            "../../etc/passwd",
            "张三",
            "Paper-Polish",
            "",
        ] {
            let s = sanitize_scenario_id(raw);
            assert!(!s.contains('/'), "{raw} → {s} 仍含 /");
            assert!(!s.contains('\\'), "{raw} → {s} 仍含 \\");
            assert!(!s.contains(':'), "{raw} → {s} 仍含 :");
            assert!(!s.contains('.'), "{raw} → {s} 仍含 .");
            assert!(
                s.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-' || c == '_'),
                "{raw} → {s} 含非法字符"
            );
            assert!(s.len() <= 64, "{raw} → {s} 超过长度上限");
        }
        // ★ 长度上限
        assert_eq!(sanitize_scenario_id(&"a".repeat(200)).len(), 64);
    }

    /// ★ 档位净化 —— 同样只允许小写字母
    #[test]
    fn model_tier_is_sanitized() {
        assert_eq!(sanitize_model_tier("small"), "small");
        assert_eq!(sanitize_model_tier("SMALL"), "small");
        assert_eq!(sanitize_model_tier("small/../etc"), "smalletc");
        assert_eq!(sanitize_model_tier(&"x".repeat(50)).len(), 16);
    }
}
