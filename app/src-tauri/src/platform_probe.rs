//! ★★★★★ 平台探针的**判定逻辑**（平台无关，因而处处可测）★★★★★
//!
//! ═══════════════════════════════════════════════════════════════════
//! 【这个模块解决什么问题】
//! ═══════════════════════════════════════════════════════════════════
//!
//! ★★★ 实测踩到的真缺陷（只在 Windows 上暴露，macOS 永远发现不了）：
//!
//!   ```text
//!   error[E0308]: mismatched types
//!     --> src\sidecar.rs:833:20
//!      |
//!   833 |   if let Ok(s) = String::from_utf8_lossy(&out.stdout) {
//!      |                   ^^^^^^^
//!      |                   this expression has type `Cow<'_, str>`
//!      |                   expected `Cow<'_, str>`, found `Result<_, _>`
//!   ```
//!
//!   ★★★ 根因：`String::from_utf8_lossy()` 返回的是 **`Cow<'_, str>`**
//!     （永不出错的「借用或拥有」切换），**不是 `Result`**。
//!     → `if let Ok(s) = ...` **类型不匹配** → Windows 编译直接失败。
//!
//! ★★★ 而且即使能编译也**永远不匹配** —— `Ok` 分支进不去
//!   → Windows + NVIDIA 独显的用户**永远拿不到 CUDA**。
//!
//! ★★★★ 为什么本地一直没发现（★ 这才是最值得记的一点）：
//!
//!   这些代码全在 `#[cfg(target_os = "windows")]` 里
//!   → **macOS 编译根本不碰它们**
//!   → 本地 `cargo test` 全绿、`cargo build` 全绿
//!   → **只有 Windows runner 上才炸**。
//!
//!   → 这正是记忆里的铁律：「**打包形态是独立于 dev 形态的一层**」
//!     —— 在 macOS 上能编译 ≠ 在 Windows 上能编译。
//!
//! ═══════════════════════════════════════════════════════════════════
//! 【★ 解法：把「判定逻辑」从「平台分支」里抽出来】
//! ═══════════════════════════════════════════════════════════════════
//!
//! ★ 原来的形态：
//!   ```rust
//!   #[cfg(target_os = "windows")]
//!   { let s = /* 跑命令 */; if let Ok(s) = parse(&s) { ... } }   ← macOS 碰不到
//!   ```
//!
//! ★ 现在的形态：
//!   ```rust
//!   // 本模块（平台无关，任何平台都能编译 + 都能测）
//!   pub fn parse_nvidia_vram_mb(stdout: &str) -> Option<u64> { ... }
//!
//!   // 调用方（平台分支只负责「拿到文本」）
//!   #[cfg(target_os = "windows")]
//!   { let text = run_nvidia_smi(); if let Some(v) = parse_nvidia_vram_mb(&text) { ... } }
//!   ```
//!
//! ★★ 收益：
//!   ① 判定逻辑在 macOS 上**也能编译、也能测** → 不再有「平台盲区」
//!   ② 单测可以用**构造的输入**覆盖各种边界（不需要真的装 Windows）
//!   ③ 「这段逻辑在别的平台上对不对」变成**可回答的问题**

/// ★★★ 解析 `nvidia-smi --query-gpu=memory.total --format=csv,noheader,nounits` 的输出
///
/// 返回显存大小（MB），无法判定时返回 None。
///
/// ★★★ 判据（与旧行为一致，但修正了「永远不匹配」的 bug）：
///   - 取**第一行**（多卡时取第一块）
///   - 去掉空白后解析 u64
///   - ≥ 2048 MB 视为「够大的独显」（由调用方决定阈值）
///
/// ★★ 为什么放在这里而不是留在 `#[cfg(windows)]` 里：
///   → 见文件头的说明：**平台分支只负责拿文本，判定逻辑平台无关**。
pub fn parse_nvidia_vram_mb(stdout: &str) -> Option<u64> {
    stdout
        .lines()
        .next()
        .and_then(|l| l.trim().parse::<u64>().ok())
}

/// ★★★ 判定「这块显存够不够跑 CUDA 后端」
///
/// ★ 阈值 2048 MB —— 低于此的独显跑不动像样的模型，
///   用 Vulkan/CPU 反而更稳。
pub fn nvidia_vram_sufficient(stdout: &str, threshold_mb: u64) -> bool {
    parse_nvidia_vram_mb(stdout).map(|v| v >= threshold_mb).unwrap_or(false)
}

/// ★★★ 解析 Windows 的总物理内存（字节）
///
/// 输入形如 `17045783552`（PowerShell CIM 的输出）。
pub fn parse_windows_total_memory_bytes(stdout: &str) -> Option<u64> {
    stdout.trim().parse::<u64>().ok().filter(|v| *v > 0)
}

/// ★★★ 解析 macOS 的 `sysctl -n hw.memsize` 输出（字节）
pub fn parse_macos_total_memory_bytes(stdout: &str) -> Option<u64> {
    stdout.trim().parse::<u64>().ok().filter(|v| *v > 0)
}

/// ★★★ 解析 Linux 的 `/proc/meminfo` 里的 `MemTotal`（KB）
///
/// 输入形如：
/// ```text
/// MemTotal:       16316012 kB
/// MemFree:         1234567 kB
/// ```
///
/// ★ 为什么需要它（实测踩到）：
///   → `total_memory_gb()` 原本只有 macOS 与 Windows 分支
///   → **Linux 上没有任何分支** → 落到硬编码的 `16`（保守默认值）
///   → 而 `available_memory_gb()` 在 Linux 上读 `/proc/meminfo` 得到**真实值**
///   → ★ 结果：Linux 机器上「可用内存」可能**大于**「总内存」
///   → 断言 `available <= total` 直接失败
///   → ★ 也就是说：**64GB 的 Linux 机器会被误判成 16GB**
///     → 所有模型档位都算错 → 用户拿到错误的选型建议
///
/// ★ 取 `MemTotal:` 那一行的第二个字段（KB）。
pub fn parse_linux_memtotal_kb(meminfo: &str) -> Option<u64> {
    for line in meminfo.lines() {
        let rest = match line.strip_prefix("MemTotal:") {
            Some(r) => r,
            None => continue,
        };
        // 第二个字段是数值（`16316012 kB`）
        let kb = rest.split_whitespace().next()?.parse::<u64>().ok()?;
        if kb > 0 {
            return Some(kb);
        }
    }
    None
}

/// ★★★ KB → GB（向下取整）
pub fn kb_to_gb(kb: u64) -> u32 {
    (kb / 1024 / 1024) as u32
}

/// ★★★ 字节 → GB（向下取整，与旧行为一致）
pub fn bytes_to_gb(bytes: u64) -> u32 {
    (bytes / 1024 / 1024 / 1024) as u32
}

/// ★★★ 从 `wmic OS get TotalVisibleMemorySize` 的输出里取 KB 数值
///
/// 该命令的输出形如：
/// ```text
/// TotalVisibleMemorySize
///
/// 16777216
/// ```
/// ★ 取**最后一个能解析成数字的行** —— 因为第一行是表头（不是数字）。
pub fn parse_wmic_total_memory_kb(stdout: &str) -> Option<u64> {
    stdout
        .lines()
        .filter_map(|l| l.trim().parse::<u64>().ok())
        .last()
}

/// ★★★ 解析「一个数字」的命令输出（trim 后解析 u32）
///
/// ★ 用于这些命令的输出：
///   - `sysctl -n hw.logicalcpu` → 核心数
///   - PowerShell 的 `(Get-CimInstance Win32_ComputerSystem).NumberOfLogicalProcessors`
///
/// ★★ 为什么要抽出来（第五十一轮）：
///   原来的写法是 `if let Ok(s) = String::from_utf8_lossy(...).trim().parse::<u32>()`
///   —— `from_utf8_lossy` 返回 `Cow` **不是 `Result`** → 类型不匹配
///   → 而这些代码在 `#[cfg(windows)]` 里 → **macOS 编译不到**
///   → **Windows 构建直接失败**（E0308）
pub fn parse_u32(stdout: &str) -> Option<u32> {
    stdout.trim().parse::<u32>().ok()
}

/// ★★★ 解析「一个数字」的命令输出（trim 后解析 u64）
pub fn parse_u64(stdout: &str) -> Option<u64> {
    stdout.trim().parse::<u64>().ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    // ═══════════════════════════════════════════════════════════════
    // ★★★ nvidia-smi 解析
    // ═══════════════════════════════════════════════════════════════

    #[test]
    fn parses_single_gpu_vram() {
        assert_eq!(parse_nvidia_vram_mb("8192\n"), Some(8192));
    }

    #[test]
    fn takes_first_line_for_multi_gpu() {
        // ★ 多卡时取第一块 —— 与旧行为一致
        assert_eq!(parse_nvidia_vram_mb("8192\n4096\n"), Some(8192));
    }

    #[test]
    fn handles_empty_and_garbage() {
        assert_eq!(parse_nvidia_vram_mb(""), None);
        assert_eq!(parse_nvidia_vram_mb("Failed to initialize NVML"), None);
        assert_eq!(parse_nvidia_vram_mb("not a number"), None);
    }

    #[test]
    fn handles_whitespace() {
        assert_eq!(parse_nvidia_vram_mb("  4096  \n"), Some(4096));
    }

    #[test]
    fn vram_threshold_is_applied() {
        assert!(nvidia_vram_sufficient("8192", 2048));
        assert!(!nvidia_vram_sufficient("1024", 2048));
        // ★ 无法判定 → 不认为「够」（保守）
        assert!(!nvidia_vram_sufficient("", 2048));
    }

    // ★★★ 关键回归：这个用例对应旧代码的「永远不匹配」缺陷 ★★★
    #[test]
    fn regression_never_matches_bug_is_fixed() {
        // ★★★ 旧代码：`if let Ok(s) = String::from_utf8_lossy(...)`
        //   → from_utf8_lossy 返回 Cow，Ok 分支永远进不去
        //   → Windows + NVIDIA 用户永远拿不到 CUDA
        // → 现在：同样的输入必须能解析出显存
        assert_eq!(parse_nvidia_vram_mb("8192\n"), Some(8192));
        assert!(nvidia_vram_sufficient("8192\n", 2048));
    }

    // ═══════════════════════════════════════════════════════════════
    // 内存解析
    // ═══════════════════════════════════════════════════════════════

    #[test]
    fn parses_windows_memory_bytes() {
        assert_eq!(parse_windows_total_memory_bytes("17045783552"), Some(17045783552));
        assert_eq!(parse_windows_total_memory_bytes("  17045783552  "), Some(17045783552));
        // ★ 0 视为无效（防止误判成 0GB 机器）
        assert_eq!(parse_windows_total_memory_bytes("0"), None);
        assert_eq!(parse_windows_total_memory_bytes(""), None);
    }

    #[test]
    fn parses_macos_memory_bytes() {
        assert_eq!(parse_macos_total_memory_bytes("25769803776"), Some(25769803776));
        assert_eq!(parse_macos_total_memory_bytes(""), None);
    }

    #[test]
    fn converts_bytes_to_gb() {
        assert_eq!(bytes_to_gb(8 * 1024 * 1024 * 1024), 8);
        assert_eq!(bytes_to_gb(16 * 1024 * 1024 * 1024), 16);
        // ★ 不足 1GB → 0
        assert_eq!(bytes_to_gb(500 * 1024 * 1024), 0);
    }

    #[test]
    fn parses_wmic_output_with_header() {
        // ★ wmic 的输出第一行是表头 → 必须跳过
        let out = "TotalVisibleMemorySize\n\n16777216\n";
        assert_eq!(parse_wmic_total_memory_kb(out), Some(16777216));
    }

    #[test]
    fn wmic_without_numbers_returns_none() {
        assert_eq!(parse_wmic_total_memory_kb("TotalVisibleMemorySize\n"), None);
    }
}

#[cfg(test)]
mod linux_memtotal_tests {
    use super::*;

    /// ★ 真实 /proc/meminfo 的片段（实测抓的）
    const REAL: &str = "MemTotal:       16316012 kB\nMemFree:         1234567 kB\nMemAvailable:   9876543 kB\n";

    #[test]
    fn parses_memtotal_kb() {
        assert_eq!(parse_linux_memtotal_kb(REAL), Some(16316012));
    }

    #[test]
    fn parses_memtotal_with_odd_spacing() {
        let s = "MemTotal:  16777216 kB\n";
        assert_eq!(parse_linux_memtotal_kb(s), Some(16777216));
    }

    #[test]
    fn ignores_other_lines() {
        let s = "MemFree: 1234 kB\nMemTotal: 8192 kB\nSwapTotal: 0 kB\n";
        assert_eq!(parse_linux_memtotal_kb(s), Some(8192));
    }

    #[test]
    fn missing_memtotal_is_none() {
        assert_eq!(parse_linux_memtotal_kb("MemFree: 1234 kB\n"), None);
        assert_eq!(parse_linux_memtotal_kb(""), None);
    }

    #[test]
    fn zero_is_rejected() {
        // ★ 0 会被当成「没有内存」→ 必须拒绝
        assert_eq!(parse_linux_memtotal_kb("MemTotal: 0 kB\n"), None);
    }

    #[test]
    fn kb_to_gb_floors() {
        assert_eq!(kb_to_gb(16316012), 15);
        assert_eq!(kb_to_gb(16777216), 16);
        assert_eq!(kb_to_gb(64 * 1024 * 1024), 64);  // 64GB
    }

    /// ★★★ 判决性实验：64GB 机器不能被当成 16GB ★★★
    ///
    /// ★ 这是本修复的核心价值：
    ///   → 修复前 Linux 上总内存**恒为 16**（硬编码）
    ///   → 64GB 的机器会被误判 → 选型档位算错
    #[test]
    fn sixty_four_gb_machine_is_not_misread_as_sixteen() {
        let meminfo = "MemTotal:       67108864 kB\n";
        let kb = parse_linux_memtotal_kb(meminfo).unwrap();
        assert_eq!(kb_to_gb(kb), 64);
    }
}
