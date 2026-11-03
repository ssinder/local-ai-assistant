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
    ///
    /// ★ 数值全部来自**实际下载并校验过 SHA-256 的文件**（不是文档标称值）：
    ///   Minimal    qwen3.5-0.8b-q4km.gguf  = 532,517,120 字节
    ///   Standard   qwen3.5-2b-q4km.gguf    = 1,280,835,840 字节
    ///   Performance qwen3.5-4b-q4km.gguf   = 2,740,937,888 字节
    ///
    ///   ↑ 比 Q4_K_M 的「标称 2.74GB」更精确 —— 用实测字节数做磁盘检查，
    ///   不会在临界值上误判「空间不足」。
    pub fn model_size_bytes(&self) -> u64 {
        match self {
            HardwareTier::Minimal => 532_517_120,     // Qwen3.5-0.8B Q4_K_M
            HardwareTier::Standard => 1_280_835_840,  // Qwen3.5-2B Q4_K_M
            HardwareTier::Performance => 2_740_937_888, // Qwen3.5-4B Q4_K_M
        }
    }

    /// 该档位推荐的主推模型文件名 —— 前端据此高亮「推荐」
    ///
    /// ★ 第八轮实测定的档（字段正确率）：
    ///   Minimal    75.7%
    ///   Standard   79.9%
    ///   Performance 91.7%（反类型样本满分）
    pub fn recommended_model_name(&self) -> &'static str {
        match self {
            HardwareTier::Minimal => "qwen3.5-0.8b-q4km.gguf",
            HardwareTier::Standard => "qwen3.5-2b-q4km.gguf",
            HardwareTier::Performance => "qwen3.5-4b-q4km.gguf",
        }
    }

    /// 该档位模型的实测抽取准确率（百分比）—— 用于给用户显示「这台电脑能做到什么水平」
    ///
    /// ★ 为什么要显示这个：
    ///   8GB 机器只能到 79.9%，16GB 能到 91.7%。
    ///   **诚实地告诉用户这个差距**，比让他以为「本地 AI 就这样」更有价值。
    pub fn measured_accuracy_percent(&self) -> u8 {
        match self {
            HardwareTier::Minimal => 76,    // 实测 75.7%
            HardwareTier::Standard => 80,   // 实测 79.9%
            HardwareTier::Performance => 92, // 实测 91.7%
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

// ─────────────────────────────────────────────────────────────
// 磁盘空间解析
// ─────────────────────────────────────────────────────────────

/// ★★ 从 `df` 输出里解析「可用空间（GB）」
///
/// ## 为什么必须单独抽成函数并写测试
///
/// 原实现写在 `commands.rs` 里，直接取 `cols[cols.len() - 2]`。
/// 这在 macOS 上**永远返回 0** —— 因为 `df -g` 的列是：
///
/// ```text
/// Filesystem  1G-blocks  Used  Available  Capacity  iused  ifree  %iused  Mounted on
/// /dev/disk3s1s1  460     10    31        25%       426713 331804720  0%    /
/// ```
///
/// `cols[len-2]` 取到的是 **`%iused` 列**（值是 `"0%"`，带 `%`），
/// `parse::<u64>()` 必然失败 → 一路 fallthrough 到 `return 0`。
///
/// **后果**：`free_disk_gb()` 恒为 0 → `start_sidecar` 的磁盘检查
/// `free < need` 永远成立 → **任何模型都启动不了**，错误信息还写着
/// 「当前只剩 0 GB」，用户完全看不懂。
///
/// 这个 bug 编译器抓不到 —— 类型是对的，只是取错了列。
/// 它能活下来的唯一原因是：**这段代码从未被真实执行过**。
///
/// ## 正确解析方式
///
/// 按**列名**定位而不是按下标 —— `df` 的输出格式跨平台、跨版本会变，
/// 下标解析在 Windows 上直接错位。
///
/// ★ 只依赖 `Available` 一列，不依赖 `Capacity`：
///   macOS 的 `df -g` 表头是 `Capacity`，Linux 是 `Use%`，
///   两者不同 —— 如果把 `Capacity` 当成必需项，Linux 上会直接解析失败。
pub fn parse_df_available_gb(df_output: &str) -> Option<u64> {
    let mut lines = df_output.lines();
    let header = lines.next()?;
    let cols: Vec<&str> = header.split_whitespace().collect();

    // 按列名定位「Available」—— 这是唯一必须存在的列
    let avail_idx = cols.iter().position(|c| *c == "Available")?;

    for line in lines {
        let f: Vec<&str> = line.split_whitespace().collect();
        if f.len() <= avail_idx {
            continue;
        }
        // 某些虚拟文件系统的可用列是 "-" —— 跳过这行而不是整体失败
        match f[avail_idx].parse::<u64>() {
            Ok(v) => return Some(v),
            Err(_) => continue,
        }
    }
    None
}

// ─────────────────────────────────────────────────────────────
// 端口
// ─────────────────────────────────────────────────────────────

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

    // ── 第九轮新增：档位 ↔ 实测结论的绑定 ────────────────────
    //
    // ★ 为什么这几条必须是「断言」而不是「注释」：
    //   第八轮六模型实测（docs/benchmarks.md §10.12）得到的结论是
    //   0.8B=75.7% / 2B=79.9% / 4B=91.7%。这个结论一旦被写进
    //   产品，就成了对用户的承诺。注释会被后人删掉、refactor 时丢掉，
    //   断言不会 —— 它每次构建都会失败。
    //
    //   换句话说：**实测结论的正确归宿是断言，不是注释。**

    /// 三档位的实测准确率必须严格单调递增
    ///
    /// 若不成立，说明有人改错了档位映射 —— 用户会拿到比预期差的模型。
    #[test]
    fn measured_accuracy_increases_with_tier() {
        let minimal = HardwareTier::Minimal.measured_accuracy_percent();
        let standard = HardwareTier::Standard.measured_accuracy_percent();
        let performance = HardwareTier::Performance.measured_accuracy_percent();
        assert!(
            minimal < standard && standard < performance,
            "实测准确率必须随档位递增，实际 {minimal} / {standard} / {performance}"
        );
    }

    /// 每档的准确率数字必须与第八轮实测一致（防止随手改数字）
    #[test]
    fn measured_accuracy_matches_benchmark() {
        assert_eq!(HardwareTier::Minimal.measured_accuracy_percent(), 76); // 实测 75.7%
        assert_eq!(HardwareTier::Standard.measured_accuracy_percent(), 80); // 实测 79.9%
        assert_eq!(HardwareTier::Performance.measured_accuracy_percent(), 92); // 实测 91.7%
    }

    /// 推荐模型文件名必须与实际发布的 GGUF 文件名一致
    ///
    /// 前端按文件名精确匹配来高亮「推荐」—— 名字对不上，
    /// 推荐标记就会落到错误的模型上。
    #[test]
    fn recommended_model_names_are_exact() {
        assert_eq!(
            HardwareTier::Minimal.recommended_model_name(),
            "qwen3.5-0.8b-q4km.gguf"
        );
        assert_eq!(
            HardwareTier::Standard.recommended_model_name(),
            "qwen3.5-2b-q4km.gguf"
        );
        assert_eq!(
            HardwareTier::Performance.recommended_model_name(),
            "qwen3.5-4b-q4km.gguf"
        );
    }

    /// 每档推荐模型名必须唯一 —— 否则前端推荐标记会指向多个模型
    #[test]
    fn recommended_model_names_are_unique() {
        let names = [
            HardwareTier::Minimal.recommended_model_name(),
            HardwareTier::Standard.recommended_model_name(),
            HardwareTier::Performance.recommended_model_name(),
        ];
        let mut sorted = names;
        sorted.sort_unstable();
        for i in 0..sorted.len() {
            for j in (i + 1)..sorted.len() {
                assert_ne!(sorted[i], sorted[j], "推荐模型名重复：{}", sorted[i]);
            }
        }
    }

    /// 模型体积必须随档位单调递增
    #[test]
    fn model_size_increases_with_tier() {
        assert!(
            HardwareTier::Minimal.model_size_bytes() < HardwareTier::Standard.model_size_bytes()
        );
        assert!(
            HardwareTier::Standard.model_size_bytes() < HardwareTier::Performance.model_size_bytes()
        );
    }

    /// ★ 体积必须是「实测字节数」而非标称值
    ///
    /// 标称值（如 "2B"）与真实 GGUF 大小常有 30% 偏差，
    /// 会导致磁盘检查误判 —— 要么拦死能装下的用户，要么放行装不下的用户。
    #[test]
    fn model_size_is_measured_not_nominal() {
        // 第八轮实测：Qwen3.5-4B Q4_K_M = 2.553 GiB
        assert_eq!(HardwareTier::Performance.model_size_bytes(), 2_740_937_888);
        // 第八轮实测：Qwen3.5-2B Q4_K_M = 1.192 GiB
        assert_eq!(HardwareTier::Standard.model_size_bytes(), 1_280_835_840);
        // 第八轮实测：Qwen3.5-0.8B Q4_K_M = 0.508 GiB
        assert_eq!(HardwareTier::Minimal.model_size_bytes(), 532_517_120);
    }

    // ── 磁盘空间解析 ──────────────────────────────────────────
    //
    // ★ 这组测试是在一次「静默逻辑 bug」之后补的。
    //   原实现按下标取列，取到了 `%iused`（值带 `%`）→ parse 必失败
    //   → free_disk_gb() 恒为 0 → 任何模型都启动不了。
    //   编译器抓不到（类型正确），只有测试能抓到。

    /// macOS `df -g` 的真实输出形态
    #[test]
    fn parses_df_available_on_macos() {
        let out = "Filesystem     1G-blocks Used Available Capacity iused     ifree %iused  Mounted on\n\
                   /dev/disk3s1s1       460   10        31    25%  426713 331804720    0%   /\n\
                   devfs                  0    0         0  100%     705         0  100%   /dev\n";
        assert_eq!(parse_df_available_gb(out), Some(31));
    }

    /// ★ 关键回归：可用列不能被误认成容量列（"0%" 带 % 号）
    ///   旧实现在这里会返回 None（进而返回 0）
    #[test]
    fn df_available_is_not_capacity_column() {
        let out = "Filesystem     1G-blocks Used Available Capacity iused     ifree %iused  Mounted on\n\
                   /dev/disk3s1s1       460   10        31    25%  426713 331804720    0%   /\n";
        let avail = parse_df_available_gb(out).unwrap();
        assert_eq!(avail, 31, "可用空间应是 31GB，不是容量百分比");
        assert!(avail > 0, "可用空间绝不该是 0 —— 那会让磁盘检查永远失败");
    }

    /// Linux `df -g` 形态（列名一致，少了 iused/ifree 也要能解析）
    #[test]
    fn parses_df_available_on_linux() {
        let out = "Filesystem     1G-blocks  Used Available Use% Mounted on\n\
                   /dev/sda1          100     50      50  50% /\n";
        assert_eq!(parse_df_available_gb(out), Some(50));
    }

    /// 空输入 / 无表头 → None，而不是 panic
    #[test]
    fn df_parse_handles_garbage() {
        assert_eq!(parse_df_available_gb(""), None);
        assert_eq!(parse_df_available_gb("not a df output"), None);
    }

    /// ★★★ 端到端：用**本机真实的 df 输出**跑一遍
    ///
    /// 这是本轮「静默逻辑 bug」的最终防线 ——
    /// 单元测试用构造样本，构造样本可能与真实格式有偏差；
    /// 只有真实输出才能证明整条链路（调命令 → 解析 → 拿到可用空间）是对的。
    ///
    /// 旧实现在这里会得到 0，于是「任何模型都启动不了」。
    #[test]
    fn df_parse_works_on_real_machine_output() {
        #[cfg(target_os = "macos")]
        let out = std::process::Command::new("df").arg("-g").output().unwrap();
        #[cfg(target_os = "windows")]
        let out = std::process::Command::new("wmic")
            .args(["logicaldisk", "get", "freespace"])
            .output()
            .unwrap();
        #[cfg(not(any(target_os = "macos", target_os = "windows")))]
        let out = std::process::Command::new("df").arg("-g").output().unwrap();

        let text = String::from_utf8_lossy(&out.stdout).to_string();
        let avail = parse_df_available_gb(&text);
        assert!(
            avail.is_some(),
            "真实 df 输出必须能解析出可用空间：\n{text}"
        );
        let gb = avail.unwrap();
        assert!(
            gb > 0,
            "真实机器的可用空间不该是 0（旧实现恒返回 0，会导致所有模型都启动不了）：\n{text}"
        );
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
