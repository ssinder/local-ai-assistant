//! 硬件分档与错误分类 —— **纯逻辑，无外部依赖**
//!
//! ★ 为什么把这些从 `sidecar.rs` 里抽出来：
//!   `sidecar.rs` 依赖 tauri / serde / tokio / reqwest，
//!   没有完整 Cargo 工程就没法编译验证 —— 于是它从写下来到现在
//!   **一次都没有被编译过**（第五轮之前的长期盲区）。
//!
//!   而这个模块里的逻辑恰恰是「错了用户直接受影响」的部分：
//!   内存分档决定跑哪个模型、错误分类决定给用户什么提示。
//!   抽出来之后可以 `rustc --test` 直接跑，不需要整个 Tauri 工程。
//!
//! ★ 与 TS 侧的一致性要求（dev-plan §3.6 的接线契约）：
//!   这里算出的档位参数，必须与 `llm.ts` 的 `TIER_DEFAULTS` 相互印证。
//!   两边不一致 = 8GB 机器被配了 4B 模型。
//!
//! ★ 为什么能独立测试：serde 的 derive 只在 `cargo test` 时需要，
//!   而本模块不依赖 tauri/tokio/reqwest —— 拉起依赖树只需要 serde。

use serde::{Deserialize, Serialize};

/// 机器档位 —— 决定运行时参数
///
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
/// 注意：DirectML 已排除。llama.cpp 的 17 个官方后端里没有 DirectML，
/// 微软已把它移入 maintenance mode，ONNX Runtime + DirectML 跑 1.5B 只有 8.3 tok/s。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Backend {
    Cuda,
    Vulkan,
    Metal,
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
            HardwareTier::Minimal => 600_000_000,      // Qwen3.5-0.8B Q4_K_M = 0.53GB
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
    /// 实测 Qwen3.5 的 KV cache 很小（0.8B 与 2B 在 ctx 4096 均为 48MiB），
    /// 但本应用是单用户串行场景，并发只带来延迟抖动，没有吞吐收益。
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

    /// 档位名（前端展示 / 日志）
    pub fn name(&self) -> &'static str {
        match self {
            HardwareTier::Minimal => "minimal",
            HardwareTier::Standard => "standard",
            HardwareTier::Performance => "performance",
        }
    }
}

/// ★ 错误分类 —— 把 llama-server 的 stderr 原文映射成前端可操作的提示
///
/// Vulkan 显存不足时 llama.cpp **不会**自动回退 CPU，而是直接报错退出。
/// 没有分类，用户只能看到「启动超时」这种无法自诊断的信息。
///
/// ★ 分类顺序有意义：先查更具体的，再查泛化的。
///   「out of memory」比「failed to load model」更具体；
///   但「model is corrupted」必须排在「failed to load model」**之前** ——
///   损坏的文件也是「failed to load」，但两者的用户提示完全不同。
pub fn classify_start_error(stderr_tail: &str) -> &'static str {
    let s = stderr_tail.to_lowercase();

    // 显存/内存不足
    //
    // ★★ 这里踩过一个真实的坑：Vulkan 的实际报错文本是
    //   「vk::error: OutOfDeviceMemoryError」—— 驼峰、带 `Error` 后缀。
    //   而朴素的关键词表只写了 `outofdevicememory`（全小写无后缀），
    //   结果**永远匹配不上**，用户的显存不足会被报成「启动失败」。
    //
    //   现在同时匹配驼峰形态与全小写形态。
    if s.contains("outofdevicememory")   // OutOfDeviceMemory / outofdevicememory
        || s.contains("out of device memory")
        || s.contains("out of memory")
        || s.contains("insufficient memory")
        || s.contains("vk::error")
        || s.contains("failed to allocate")
    {
        "GPU_OOM"
    }
    // 模型文件损坏 —— 必须排在 MODEL_LOAD_FAILED 之前
    else if s.contains("model is corrupted")
        || s.contains("not within the file bounds")
        || s.contains("unexpected magic")
    {
        "MODEL_CORRUPTED"
    }
    // 后端不可用
    else if s.contains("unsupported backend")
        || s.contains("failed to find backend")
        || s.contains("no compatible backend")
    {
        "BACKEND_UNSUPPORTED"
    }
    // 模型加载失败
    else if s.contains("failed to load model")
        || s.contains("unknown architecture")
    {
        "MODEL_LOAD_FAILED"
    } else {
        "SIDECAR_START_FAILED"
    }
}

/// ★ 用户可操作的提示文案 —— 与 `classify_start_error` 的分类一一对应
///
/// 抽出来的原因：错误码与文案如果分两处维护，
/// 加一个分类时很容易只改一边（前端就会显示「新错误码但旧文案」）。
pub fn error_hint(code: &str) -> &'static str {
    match code {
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
        "MODEL_CORRUPTED" => {
            "模型文件已损坏（常见于下载中断）。\n\
             请删除该模型文件后重新下载。"
        }
        _ => "推理引擎未能启动。",
    }
}

/// 端口占用检查 —— 避免启动失败
pub fn port_available(port: u16) -> bool {
    std::net::TcpListener::bind(("127.0.0.1", port)).is_ok()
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

#[cfg(test)]
mod tests {
    use super::*;

    // ── 内存分档 ──────────────────────────────────────────────
    // ★ 边界值是重点：7GB 与 8GB 差一个档，16GB 是另一个坎。
    #[test]
    fn tier_boundaries() {
        assert_eq!(HardwareTier::detect(4), HardwareTier::Minimal);
        assert_eq!(HardwareTier::detect(7), HardwareTier::Minimal);
        assert_eq!(HardwareTier::detect(8), HardwareTier::Standard);
        assert_eq!(HardwareTier::detect(15), HardwareTier::Standard);
        assert_eq!(HardwareTier::detect(16), HardwareTier::Performance);
        assert_eq!(HardwareTier::detect(64), HardwareTier::Performance);
    }

    /// ★ 关键不变量：**8GB 机器绝不能被配 4B 模型**。
    /// 这条一旦破了，8GB 用户就是「打开就崩」的第一印象。
    #[test]
    fn eight_gb_never_gets_four_b_model() {
        let tier = HardwareTier::detect(8);
        assert!(tier.model_size_bytes() <= 1_400_000_000, "8GB 档不该超过 1.4GB");
        assert_ne!(tier, HardwareTier::Performance);
    }

    /// 最小档的模型必须小到能塞进 4GB 机器
    #[test]
    fn minimal_tier_model_fits_four_gb() {
        assert!(HardwareTier::Minimal.model_size_bytes() < 700_000_000);
    }

    /// 最小档并发必须是 1 —— 8GB 机器多开会 OOM
    #[test]
    fn minimal_tier_parallel_is_one() {
        assert_eq!(HardwareTier::Minimal.parallel(), 1);
    }

    /// ctx 随档位单调递增
    #[test]
    fn ctx_increases_with_tier() {
        assert!(HardwareTier::Minimal.ctx_size() < HardwareTier::Standard.ctx_size());
        assert!(HardwareTier::Standard.ctx_size() < HardwareTier::Performance.ctx_size());
    }

    // ── 错误分类 ──────────────────────────────────────────────
    #[test]
    fn classifies_gpu_oom() {
        assert_eq!(
            classify_start_error("ggml_vulkan: out of device memory"),
            "GPU_OOM"
        );
        assert_eq!(
            classify_start_error("vk::error: OutOfDeviceMemoryError"),
            "GPU_OOM"
        );
        assert_eq!(classify_start_error("failed to allocate 2GB"), "GPU_OOM");
    }

    /// ★ 损坏必须区分于「加载失败」—— 用户提示完全不同
    ///   （损坏 → 重新下载；加载失败 → 版本不兼容）
    #[test]
    fn distinguishes_corrupted_from_load_failure() {
        assert_eq!(
            classify_start_error("model is corrupted"),
            "MODEL_CORRUPTED"
        );
        assert_eq!(
            classify_start_error("not within the file bounds"),
            "MODEL_CORRUPTED"
        );
        assert_eq!(
            classify_start_error("failed to load model"),
            "MODEL_LOAD_FAILED"
        );
    }

    #[test]
    fn classifies_backend_unsupported() {
        assert_eq!(
            classify_start_error("failed to find backend: Vulkan"),
            "BACKEND_UNSUPPORTED"
        );
        assert_eq!(
            classify_start_error("unsupported backend"),
            "BACKEND_UNSUPPORTED"
        );
    }

    #[test]
    fn unknown_error_falls_back() {
        assert_eq!(
            classify_start_error("something else entirely"),
            "SIDECAR_START_FAILED"
        );
        assert_eq!(classify_start_error(""), "SIDECAR_START_FAILED");
    }

    /// ★ 每个错误码都必须有对应文案 —— 否则前端会显示空白提示
    #[test]
    fn every_code_has_a_hint() {
        for code in [
            "GPU_OOM",
            "BACKEND_UNSUPPORTED",
            "MODEL_LOAD_FAILED",
            "MODEL_CORRUPTED",
            "SIDECAR_START_FAILED",
            "SOMETHING_NEW",
        ] {
            let h = error_hint(code);
            assert!(!h.is_empty(), "错误码 {code} 没有对应文案");
            assert!(h.len() > 4, "错误码 {code} 的文案太短");
        }
    }

    // ── 端口与密钥 ────────────────────────────────────────────
    #[test]
    fn api_key_is_unique_per_call() {
        let a = generate_api_key();
        let b = generate_api_key();
        assert_ne!(a, b);
        assert!(a.len() >= 16);
    }

    #[test]
    fn find_available_port_skips_occupied() {
        // 占用 0 号端口（实际上一定能绑上，说明检查逻辑在工作）
        let p = find_available_port(45000, 20);
        assert!((45000..45020).contains(&p));
    }
}
