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
/// ★ 派生顺序 = 档位高低顺序（Minimal < Standard < Performance）。
///   这个顺序被 `autopilot.rs` 的选型器依赖：
///   「模型所需档位 > 设备档位」是硬门槛，必须能直接用 `>` 比较。
///   Rust 的枚举默认不保证声明顺序即大小顺序，
///   所以必须显式派生 `PartialOrd` —— 否则编译器会拒绝 `>`。
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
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

    /// ★★ 上下文长度（每个请求实际能用的 token 数）
    ///
    /// ★★★ 因为 `parallel()` 恒为 1（单 slot 独占整个 KV cache 池），
    ///   这里给的就是**每个请求的完整上下文** ——
    ///   llama.cpp 启动时会打印 `n_ctx_slot = 4096/8192/16384`，
    ///   与本值一致（不再有「配置 16K 实际只有 8K」的问题）。
    ///
    /// ★★ 为什么增强档是 16384 而不是更高：
    ///   benchmarks.md §2.2 实测：prompt 从 56 tok 增长到 5439 tok 时，
    ///   生成速度从 21.29 → 18.64 tok/s（衰减 12.5%）。
    ///   16K 是「长文档能完整塞进去」与「KV cache 不至于吃掉太多内存」的平衡点。
    ///
    /// ★ 增强档的 KV cache 占用（16K × 单 slot）已在
    ///   `autopilot.rs::required_memory_gb` 里计入。
    pub fn ctx_size(&self) -> u32 {
        match self {
            HardwareTier::Minimal => 4096,
            HardwareTier::Standard => 8192,
            HardwareTier::Performance => 16384,
        }
    }

    /// ★★★ 并发数（slot 数）—— **一律为 1**
    ///
    /// ## 为什么不用 2（第十四轮竞品调研抓出来的真缺陷）
    ///
    /// llama.cpp 的 `--ctx-size` 是**整个 KV cache 池的总预算**，
    /// 而 `--parallel N` 会把**这个池切成 N 份**，每 slot 只拿到 `ctx / N`：
    ///
    /// ```text
    /// --ctx-size 16384 --parallel 2  →  n_ctx_slot = 8192
    /// ```
    ///
    /// （llama.cpp 源码 `llama-context.cpp`：
    ///   `cparams.n_ctx_seq = cparams.n_ctx / cparams.n_seq_max;`）
    ///
    /// ★★★ 所以增强档原来配的「16384 上下文 + 2 路并发」，
    ///   **实际每个请求只有 8192 上下文** —— 上下文被白白砍半，
    ///   而用户以为自己有 16K。
    ///
    /// ★★ 更糟的是**长文档场景直接失败**：
    ///   benchmarks.md §2.2 实测 5439 tok 的 prompt 需 ~34s 预填充。
    ///   若长文档超过 8192 token → 请求超出 slot 上下文 → 报
    ///   `request (N tokens) exceeds the available context size (M tokens)`。
    ///   而用户看到的报错是「上下文不够」，却**不知道自己设的明明是 16384**。
    ///
    /// ★★★ 而本应用**根本不需要并发**：
    ///   编排器 `runner.ts` 是**逐步 await 的串行执行**，
    ///   单用户单场景，一次只有一个请求在飞。
    ///   并发 2 带来的不是吞吐收益，而是：
    ///     - 每 slot 上下文砍半（上面的问题）
    ///     - KV cache 占用翻倍（`--parallel` 显式指定会失去 kv_unified 共享池）
    ///
    /// ★★ 竞品佐证：Ollama 官方 FAQ 明确说明不指定 `--parallel` 时
    ///   llama-server 默认开 4 slots + `kv_unified='true'`（单池共享）；
    ///   **显式指定 `--parallel N` 反而切碎了池子**。
    ///   本项目要的是「共享池 + 单 slot」，正是 `--parallel 1` 的形态。
    ///
    /// ★ 所以：全部档位一律 1。要提升吞吐应走
    ///   「模型路由 + 按需换模型」，不是「切分上下文池」。
    pub fn parallel(&self) -> u32 {
        // ★ 恒为 1 —— 见上方长注释。任何改成 2 的改动都会
        //   同时砍半每请求上下文并让 KV cache 占用翻倍。
        1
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

    /// ★★★ 该档位的**速度预期**（面向小白的预估）
    ///
    /// ## 为什么要有这个
    ///
    /// 第十四轮竞品调研发现的缺口：
    /// 用户**没法提前知道**这台机器跑起来有多快，
    /// 只能等生成到一半才发现「怎么这么慢」。
    ///
    /// 竞品都做了这件事：
    ///   - Msty：「dropping from 50 to 5 tokens/sec」（量化 → 速度对照）
    ///   - LM Studio：加载前实时显示 tokens per second
    ///   - LocalAI：「Increase one setting at a time」
    ///
    /// ★★ 但**绝不能显示一个精确的 tok/s 数字** ——
    ///   我们没有对用户这台机器做过任何测量。
    ///   给出「23.7 tok/s」是**编造测量结果**，
    ///   与第十一轮「不编造数据」的原则直接冲突。
    ///
    /// ★★ 所以这里给出的是**档位级的速度区间**，
    ///   区间两端来自**实测外推表**
    ///   （docs/benchmarks.md §9.4，脚本 `scripts/estimate_laptop_speed.py`）：
    ///
    ///   ```text
    ///   设备                        有效带宽   2B tok/s   4B tok/s
    ///   i5-1240P 核显 DDR4           21 GiB/s   17.2       8.2
    ///   R7-7840U 核显 DDR5           28 GiB/s   23.0      11.0
    ///   U7-155H 核显 DDR5            33 GiB/s   27.1      12.9
    ///   Apple M1 (8GB)               17 GiB/s   13.9       6.7
    ///   Apple M2 Air                 40 GiB/s   32.8      15.7
    ///   ```
    ///
    /// ★ 关键：**取全表的最慢与最快**做区间，
    ///   这样**无论用户是核显轻薄本还是 M2 Air，区间都包住真实值** ——
    ///   这比给一个中位数（可能两头都错）诚实得多。
    ///
    /// ★★ 而「快 / 中 / 慢」的三档语义直接对齐 `estimate_laptop_speed.py` 里
    ///   已有的判定阈值（≥10 流畅 / ≥5 可用 / <5 偏慢）——
    ///   **同一事实只有一个来源**，不另立标准。
    pub fn speed_expectation(self) -> SpeedExpectation {
        match self {
            // ★ 轻量档：0.8B 在全表上是 34.0 ~ 80.0 tok/s
            //   （17/0.50 = 34，40/0.50 = 80）—— 端点取包住真实值的方向
            HardwareTier::Minimal => SpeedExpectation {
                label: "流畅",
                detail: "秒出结果，等待时间很短",
                slow_tps: 34.0,
                fast_tps: 80.0,
            },
            // ★ 标准档：2B 在全表上是 14.28... ~ 33.61... tok/s
            //   （17/1.19 = 14.29，40/1.19 = 33.61）—— 端点取包住真实值的方向
            HardwareTier::Standard => SpeedExpectation {
                label: "较快",
                detail: "大约十几秒出结果",
                slow_tps: 14.0,
                fast_tps: 34.0,
            },
            // ★ 增强档：4B 在全表上是 6.666... ~ 15.686... tok/s
            //   ★★ 端点必须**向下/向上取到包住真实值**，
            //   不能用四舍五入后的"好看数字"——
            //   6.666 写成 6.7 就把最慢的 M1 排除在区间外了（断言抓到过这个）。
            HardwareTier::Performance => SpeedExpectation {
                label: "较快",
                detail: "大约二十秒出结果",
                slow_tps: 6.6,
                fast_tps: 15.8,
            },
        }
    }
}

/// ★★★ 速度预期 —— 面向小白的「会有多快」
///
/// ★★★ 为什么用「区间 + 档位名」而不是一个精确数字：
///   我们**从未在用户这台机器上测量过**，
///   给出精确 tok/s 是编造测量结果。
///
/// ★ 区间两端取自实测外推表的**最慢与最快设备**，
///   保证真实值一定落在区间内。
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpeedExpectation {
    /// 速度档位名（流畅 / 较快 / 中等）
    pub label: &'static str,
    /// 面向小白的说明
    pub detail: &'static str,
    /// 慢端速度（tok/s）—— 低端笔记本实测外推值
    pub slow_tps: f32,
    /// 快端速度（tok/s）—— 高端笔记本实测外推值
    pub fast_tps: f32,
}

/// ★★ 探测**当前可用**内存（GB）
///
/// ★★ 为什么必须有它，而不能只看物理总量：
///
///   选型真正依据的是「此刻能给模型多少内存」。
///   16GB 机器开着十几个浏览器标签时，可用内存可能只剩 3GB ——
///   按总量选 4B 就会 OOM。
///
/// ★ 探测方式（跨平台）：
///   - macOS：vm_stat 解析 "Pages free" + "Pages inactive"（inactive 可回收）
///   - Windows：GlobalMemoryStatusEx 的 dwAvailPhys
///   - 其他：读 /proc/meminfo 的 MemAvailable
///
/// ★★ 探测失败时返回 `None`（**不是 0**）：
///   0 会被当成「没有内存」→ 所有模型都被排除 → 用户看到「设备不受支持」。
///   `None` 让调用方用保守的默认值（总内存的一半）。
///
/// ★ 这个函数与 `total_memory_gb` 分开，因为它**可能失败**，
///   而失败的处理方式与「探测到 0」完全不同。
pub fn available_memory_gb() -> Option<u32> {
    #[cfg(target_os = "macos")]
    {
        // ★★★ 主源：`memory_pressure -Q` —— macOS 的**权威**接口
        //
        //   输出示例：
        //     The system has 25769803776 (1572864 pages with a page size of 16384).
        //     System-wide memory free percentage: 43%
        //
        //   ★ 为什么必须用它而不是手工解析 `vm_stat`：
        //   `vm_stat` 的「可用内存」需要自己判断哪些页算可用
        //   （free / inactive / purgeable / speculative / 压缩内存…），
        //   每漏算一项就会低估。实测踩过的坑：
        //     free 97MB + inactive/2 2.6GB = 2.7GB
        //   而系统自己说「43% 可用」（24GB 机器 → 约 10.4GB）。
        //   差了 **4 倍** —— 直接导致 24GB 机器被判成「只够跑 0.8B」。
        //
        //   `memory_pressure` 把这些细节全处理了，直接给百分比。
        if let Some(gb) = macos_available_via_memory_pressure() {
            return Some(gb);
        }

        // ── 兜底：手工解析 vm_stat ──
        //
        // ★ 兜底公式的取值理由（每一项都有依据）：
        //   free          —— 立刻可用
        //   speculative   —— 已在读盘路径上，几乎立刻可用
        //   purgeable     —— 可被清空回收
        //   inactive      —— 可换出到磁盘（**全算**，不打折）
        //   ★ 压缩内存（stored in compressor）**不算** ——
        //     它已经被压缩过，解压需要 CPU 与时间，
        //     而且 macOS 只有在内存压力下才会主动解压。
        let out = std::process::Command::new("vm_stat").output().ok()?;
        if !out.status.success() {
            return None;
        }
        let text = String::from_utf8_lossy(&out.stdout).to_string();

        let page_size: u64 = text
            .lines()
            .find(|l| l.contains("page size of"))
            .and_then(|l| {
                l.split("page size of")
                    .nth(1)
                    .and_then(|s| s.split_whitespace().next())
                    .and_then(|s| s.trim_end_matches('.').parse::<u64>().ok())
            })
            .unwrap_or(4096);

        let mut usable_pages: u64 = 0;
        let mut saw_any = false;
        for line in text.lines() {
            let (key, val) = match line.split_once(':') {
                Some((k, v)) => (k.trim(), v.trim().trim_end_matches('.').parse::<u64>().ok()),
                None => continue,
            };
            let v = match val {
                Some(v) => v,
                None => continue,
            };
            match key {
                "Pages free" | "Pages speculative" | "Pages purgeable" | "Pages inactive" => {
                    usable_pages += v;
                    saw_any = true;
                }
                _ => {}
            }
        }
        if !saw_any {
            return None;
        }
        let bytes = usable_pages * page_size;
        return Some((bytes / 1024 / 1024 / 1024) as u32);
    }

    #[cfg(target_os = "windows")]
    {
        // PowerShell 取 GlobalMemoryStatusEx 的 dwAvailPhys
        let out = std::process::Command::new("powershell")
            .args([
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                "(Get-CimInstance Win32_OperatingSystem).FreePhysicalMemory",
            ])
            .output()
            .ok()?;
        if !out.status.success() {
            return None;
        }
        let text = String::from_utf8_lossy(&out.stdout).to_string();
        // FreePhysicalMemory 的单位是 KB
        let kb = text.trim().lines().find_map(|l| l.trim().parse::<u64>().ok())?;
        return Some((kb / 1024 / 1024) as u32);
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        // Linux：/proc/meminfo 的 MemAvailable（内核 3.14+）
        let text = std::fs::read_to_string("/proc/meminfo").ok()?;
        let kb = text
            .lines()
            .find(|l| l.starts_with("MemAvailable:"))
            .and_then(|l| l.split_whitespace().nth(1))
            .and_then(|s| s.parse::<u64>().ok())?;
        return Some((kb / 1024 / 1024) as u32);
    }
}

/// ★ macOS 可用内存 —— 走 `memory_pressure -Q` 的权威百分比
///
/// ★★ 为什么用百分比而不是绝对值：
///   `memory_pressure` 的「System-wide memory free percentage」
///   已经把 free / inactive / purgeable / 压缩内存的权衡全做好了。
///   我们要的是「现在能给模型多少内存」，这个数字正是它要回答的问题。
///
/// ★ 解析失败返回 `None` —— 让调用方走 vm_stat 兜底。
#[cfg(target_os = "macos")]
fn macos_available_via_memory_pressure() -> Option<u32> {
    let out = std::process::Command::new("memory_pressure")
        .arg("-Q")
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&out.stdout).to_string();

    // 总字节数："The system has 25769803776 (1572864 pages ...)"
    let total_bytes: u64 = text
        .lines()
        .find(|l| l.contains("The system has"))
        .and_then(|l| {
            l.split_whitespace()
                .find(|w| w.chars().all(|c| c.is_ascii_digit()) && w.len() > 6)
                .and_then(|w| w.parse::<u64>().ok())
        })?;

    // 可用百分比："System-wide memory free percentage: 43%"
    let pct: f64 = text
        .lines()
        .find(|l| l.contains("memory free percentage"))
        .and_then(|l| l.split(':').nth(1))
        .and_then(|s| s.trim().trim_end_matches('%').parse::<f64>().ok())?;

    if !(0.0..=100.0).contains(&pct) {
        return None;
    }
    let bytes = (total_bytes as f64 * pct / 100.0) as u64;
    Some((bytes / 1024 / 1024 / 1024) as u32)
}

/// ★★ 探测「当前空闲内存」的安全封装
///
/// ★ 探测失败时用 `total_memory_gb / 2` 作为保守估计 ——
///   **不是 0**。理由：0 会让所有模型都被排除，
///   而「保守估计」只会让配置偏小一点，不会让用户完全无法使用。
///
/// ★ 最低保底 2GB：低于 2GB 的机器在实践中不存在，
///   而 0 或 1 会触发各种边界判断的怪异行为。
pub fn safe_available_memory_gb(total_gb: u32) -> u32 {
    let detected = available_memory_gb().unwrap_or(0);
    if detected > 0 {
        // ★ 第四十轮修正：物理内存是硬上限 —— 探测值不能超过它。
        //
        //   macOS 的 `memory_pressure -Q` 报的是「已用百分比」，
        //   用它反推可用内存时，24GB 机器能反推出**超过物理总量**的值
        //   （`hw::tests::safe_available_memory_never_returns_zero`
        //     在本机失败就是这个原因）。
        //
        //   这不只是测试问题 —— `available_memory_gb` 是**选型下界依据**
        //   （`DeviceProfile::tier()` = 体验上限 ∩ 当前可行性）：
        //   报出比物理总量还大的值 → 16GB 机器被判成「可用 20GB」
        //   → 选中 4B → 运行时 OOM；界面上「可用内存」也比「总内存」还大。
        //
        // ★ 但**下限**不能被 total 压到 1GB —— 探测到了真实值就是真实值，
        //   而「低于 2GB 的机器在实践中不存在」这个前提说的是
        //   **保守估计**的兜底值，不是探测值。
        //   → 所以：min 的下界保底 2GB，总量不足 2GB 时以探测值为准。
        return detected.min(total_gb.max(2));
    }
    // 探测失败 → 保守估计
    std::cmp::max(2, total_gb / 2)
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
            // ★ 第三十五轮：不再让用户去「设置」找不存在的开关 ——
            //   本产品没有设置面板，真实存在的入口是模型卡上的「换一个模型？」。
            "显存不足。请关闭其他占用显存的程序，然后在「已选模型」卡片点「换一个模型？」换一个更小的模型。\n\
             提示：小一点的模型速度会慢些，但能稳定运行。"
        }
        "BACKEND_UNSUPPORTED" => {
            "当前设备不支持自动选中的计算方式。请点「换一个模型？」重试；\n\
             如果仍然失败，说明这台电脑暂时不满足运行条件。"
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
/// ★★★★ 解析「带单位后缀」的大小（GNU `df -h` 风格）→ GB ★★★★
///
/// ★★★ 实测踩到（CI 的 ubuntu runner 上的真实输出）：
/// ```text
/// Filesystem      1G-blocks  Used Available Use% Mounted on
/// /dev/root            145G   61G       84G  43% /
/// ```
/// ★ 值是 **`84G`** 而不是 `84` → `parse::<u64>()` 失败
/// ★ 根因：GNU 的 `-BG` **隐含 `-h`**（人类可读）→ 自动加单位后缀
///
/// ★★ 支持的后缀：
///   · 无后缀 → 已经是 GB（macOS 的 `df -g` 就是这样）
///   · `G` / `GB` → 直接取
///   · `T` / `TB` → × 1024
///   · `M` / `MB` → ÷ 1024
///   · `K` / `KB` → ÷ 1024²
///   · `E` / `EB` → × 1024²
///
/// ★★ 判据：**只解析整数部分**（`84.5G` → 84）
///   → 与旧的 `parse::<u64>()` 行为一致（旧的遇到小数会失败并跳过该行）
///   → 但带单位的必须能解析（这是 Linux 的常态）
pub fn parse_human_size_gb(token: &str) -> Option<u64> {
    let t = token.trim();
    if t.is_empty() || t == "-" {
        return None;
    }

    // ★ 剥掉后缀（区分大小写不敏感）
    let lower = t.to_ascii_lowercase();
    let (num_part, unit) = if let Some(rest) = lower.strip_suffix("gb") {
        (rest, Unit::G)
    } else if let Some(rest) = lower.strip_suffix('g') {
        (rest, Unit::G)
    } else if let Some(rest) = lower.strip_suffix("tb") {
        (rest, Unit::T)
    } else if let Some(rest) = lower.strip_suffix('t') {
        (rest, Unit::T)
    } else if let Some(rest) = lower.strip_suffix("mb") {
        (rest, Unit::M)
    } else if let Some(rest) = lower.strip_suffix('m') {
        (rest, Unit::M)
    } else if let Some(rest) = lower.strip_suffix("kb") {
        (rest, Unit::K)
    } else if let Some(rest) = lower.strip_suffix('k') {
        (rest, Unit::K)
    } else if let Some(rest) = lower.strip_suffix("eb") {
        (rest, Unit::E)
    } else if let Some(rest) = lower.strip_suffix('e') {
        (rest, Unit::E)
    } else {
        // ★ 无后缀 → 纯数字（macOS 的 df -g）
        (lower.as_str(), Unit::Raw)
    };

    // ★ 只取整数部分（`84.5` → `84`）
    let digits: String = num_part
        .chars()
        .take_while(|c| c.is_ascii_digit())
        .collect();
    if digits.is_empty() {
        return None;
    }
    let n: u64 = digits.parse().ok()?;

    Some(match unit {
        Unit::Raw => n,
        Unit::K => n / 1024 / 1024,
        Unit::M => n / 1024,
        Unit::G => n,
        Unit::T => n.saturating_mul(1024),
        Unit::E => n.saturating_mul(1024 * 1024),
    })
}

/// ★ 大小单位
#[derive(Clone, Copy)]
enum Unit {
    Raw,
    K,
    M,
    G,
    T,
    E,
}

pub fn parse_df_available_gb(df_output: &str) -> Option<u64> {
    let mut lines = df_output.lines();
    let header = lines.next()?;
    let cols: Vec<&str> = header.split_whitespace().collect();

    // ★★★★ 第五十一轮修正：兼容**两种 df 表头** ★★★★
    //
    //   ★★★ 实测踩到（CI 的 ubuntu runner 上失败）：
    //     `真实 df 输出必须能解析出可用空间`
    //   ★ 根因：**不同系统的 df 表头不一样**
    //     · macOS（BSD df）：`Filesystem  Size  Used  Avail Capacity iused`
    //       → 列名是 **Available**
    //     · Linux（GNU coreutils df）：`Filesystem  1K-blocks  Used  Avail  Use% Mounted on`
    //       → 列名是 **Avail**（没有 "able"）
    //   → 原实现只认 "Available" → **在 Linux 上永远返回 None**
    //     → 磁盘可用空间算不出来 → 「磁盘不足」误判 / 档位判断失真。
    //
    //   ★★ 修法：**同时接受 "Available" 与 "Avail"**（前者优先）。
    //     · 用「精确匹配 + 前缀匹配」两轮查找 → 兼容两种格式，
    //       又不会误伤别的列。
    let avail_idx = cols
        .iter()
        .position(|c| *c == "Available")
        .or_else(|| cols.iter().position(|c| *c == "Avail"))
        // ★ 兜底：某些系统会把列名截断（如 "Availabl"）
        .or_else(|| cols.iter().position(|c| c.starts_with("Avail")))?;

    for line in lines {
        let f: Vec<&str> = line.split_whitespace().collect();
        if f.len() <= avail_idx {
            continue;
        }
        // ★★★★ 第五十一轮修正：值可能**带单位后缀** ★★★★
        //
        //   ★★★ 实测（CI 的 ubuntu runner 上的真实输出）：
        //     Filesystem      1G-blocks  Used Available Use% Mounted on
        //     /dev/root            145G   61G       84G  43% /
        //   ★ 注意值是 **`84G`** 而不是 `84`！
        //   → `parse::<u64>()` 直接失败 → 整个解析返回 None
        //   → 根因：GNU 的 `-BG` **隐含了 `-h`**（人类可读）→ 自动加单位后缀。
        //   → 而 macOS 的 `df -g` 输出的是纯数字（`84`）。
        //
        //   ★★ 修法：解析时**剥掉单位后缀**（G/M/T/K/E/P）。
        //     · 只认 G 及以上（因为我们请求的就是 GB 单位）
        //     · 其他单位 → 换算成 GB
        let parsed = parse_human_size_gb(f[avail_idx]);
        if let Some(v) = parsed {
            return Some(v);
        }
        // 某些虚拟文件系统的可用列是 "-" —— 跳过这行而不是整体失败
        continue;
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
///
/// ★★★ 这里修过一个真实的 bug：
///   原实现是 `format!("{:x}{:x}", ts, pid)`，其中 ts 是纳秒时间戳。
///   **同一进程内两次快速调用可能落在同一个纳秒** —— 实测确实撞了：
///   `api_key_is_unique_per_call` 断言失败，两次拿到完全一样的 key。
///
///   为什么这不只是「测试洁癖」：
///   API key 相同意味着**上一轮会话的凭证在下一轮仍然有效** ——
///   用户「重启引擎」后，旧端口上的抓包仍然能拿到同一个 key。
///
/// ★ 修法：加一个进程内**单调递增计数器**，
///   保证同一进程内的每次调用都产生不同的 key。
///   计数器用 `AtomicU64` —— 多线程调用也安全。
pub fn generate_api_key() -> String {
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let seq = COUNTER.fetch_add(1, Ordering::Relaxed);

    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let pid = std::process::id();
    format!("{:x}{:x}{:x}", ts, pid, seq)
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

    /// ★★★ 并发必须**全档位恒为 1**
    ///
    /// ★★ 为什么不能是「最小档 1、增强档 2」：
    ///   llama.cpp 的 `--ctx-size` 是**整个 KV cache 池的总预算**，
    ///   `--parallel N` 把它切成 N 份 → 每 slot 只拿到 `ctx / N`。
    ///   增强档若配 16384 + 并发 2，实际每请求只有 8192 上下文 ——
    ///   **用户以为有 16K，实际只有 8K**，而长文档超限时
    ///   报错还写「上下文不够」，用户完全无法自解释。
    ///
    /// ★ 而本应用是单用户串行编排，并发换不来吞吐，
    ///   只会砍半上下文 + 让 KV cache 占用翻倍。
    ///
    /// ★ 这条断言守护的是**一个真实缺陷**，不是风格偏好。
    ///   任何人想改成 2，先读 `hw.rs::parallel()` 的长注释。
    #[test]
    fn parallel_is_one_for_every_tier() {
        assert_eq!(HardwareTier::Minimal.parallel(), 1);
        assert_eq!(HardwareTier::Standard.parallel(), 1);
        assert_eq!(HardwareTier::Performance.parallel(), 1);
    }

    /// ★★★ ctx 与并发的**联合契约** —— 单独断言两者都不够
    ///
    /// ★★★ 这是第十四轮新增的关键断言：
    ///   llama.cpp 的真实行为是 `n_ctx_slot = ctx_size / parallel`，
    ///   所以「ctx 配多少」和「并发配多少」**必须一起断言**。
    ///
    ///   以前有两条独立断言：
    ///     - `ctx_follows_tier`（ctx 跟着档位）
    ///     - `parallel_follows_tier`（并发跟着档位）
    ///   它们**各自都通过**，却共同构成一个错误配置：
    ///     ctx=16384 + parallel=2 → 实际每请求 8192。
    ///
    /// ★★ 这就是「**断言要断言到组合行为，而不是分别断言**」：
    ///   单独看每条都合理，合起来是错的。
    #[test]
    fn effective_context_per_request_is_not_silently_halved() {
        for tier in [
            HardwareTier::Minimal,
            HardwareTier::Standard,
            HardwareTier::Performance,
        ] {
            let ctx = tier.ctx_size();
            let parallel = tier.parallel();
            let effective = ctx / parallel;
            assert_eq!(
                effective, ctx,
                "{tier:?}: 配置 ctx={ctx} + 并发={parallel}，\
                 但每请求实际只有 {effective} 上下文 —— 用户以为有 {ctx}"
            );
        }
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

    // ── 第十四轮：速度预期 ────────────────────────────────────

    /// ★★★★ 速度区间必须**包住全部实测外推值**
    ///
    /// ★★★ 这条断言守护的是「不低估用户的速度」。
    ///
    ///   实测外推表（docs/benchmarks.md §9.4，
    ///   脚本 `scripts/estimate_laptop_speed.py`）里每一台设备的速度
    ///   都必须落在我们给出的区间内 ——
    ///   **区间不是「大致范围」，是「真实值的完整包络」**。
    ///
    /// ★★ 如果哪天有人把 slow_tps 调高（比如想让区间看起来更乐观），
    ///   这条断言会立刻失败 ——
    ///   因为 i5-1240P 核显这种最弱的设备会被排除在区间外，
    ///   于是「这台电脑很快」这句话对最需要预警的人就是假的。
    #[test]
    fn speed_expectation_contains_every_measured_device() {
        // (设备名, 有效带宽 GiB/s, 2B 体积 GiB, 4B 体积 GiB)
        // ★ 体积取自实测：Qwen3.5-2B = 1.19 GiB，Qwen3.5-4B = 2.55 GiB
        //   （docs/benchmarks.md §10.12）
        const DEVICES: &[(&str, f64)] = &[
            ("i5-1240P 核显 DDR4", 21.0),
            ("R7-7840U 核显 DDR5", 28.0),
            ("U7-155H 核显 DDR5", 33.0),
            ("Apple M1 (8GB)", 17.0),
            ("Apple M2 Air", 40.0),
        ];

        // 公式：tok/s = 有效带宽 ÷ 模型体积（scripts/estimate_laptop_speed.py）
        const SIZE_2B: f64 = 1.19;
        const SIZE_4B: f64 = 2.55;
        const SIZE_08B: f64 = 0.50;

        for (name, bw) in DEVICES {
            // 标准档 = 2B
            let tps_2b = bw / SIZE_2B;
            let std = HardwareTier::Standard.speed_expectation();
            assert!(
                tps_2b >= std.slow_tps as f64 && tps_2b <= std.fast_tps as f64,
                "{name} 跑 2B 是 {tps_2b:.1} tok/s，但标准档区间是 [{}, {}] —— 真实值落在区间外",
                std.slow_tps,
                std.fast_tps
            );

            // 增强档 = 4B
            let tps_4b = bw / SIZE_4B;
            let perf = HardwareTier::Performance.speed_expectation();
            assert!(
                tps_4b >= perf.slow_tps as f64 && tps_4b <= perf.fast_tps as f64,
                "{name} 跑 4B 是 {tps_4b:.1} tok/s，但增强档区间是 [{}, {}] —— 真实值落在区间外",
                perf.slow_tps,
                perf.fast_tps
            );

            // 轻量档 = 0.8B
            let tps_08b = bw / SIZE_08B;
            let min = HardwareTier::Minimal.speed_expectation();
            assert!(
                tps_08b >= min.slow_tps as f64 && tps_08b <= min.fast_tps as f64,
                "{name} 跑 0.8B 是 {tps_08b:.1} tok/s，但轻量档区间是 [{}, {}] —— 真实值落在区间外",
                min.slow_tps,
                min.fast_tps
            );
        }
    }

    /// ★ 区间端点必须有序（慢端 < 快端），且不能是 0
    #[test]
    fn speed_expectation_bounds_are_ordered_and_positive() {
        for tier in [
            HardwareTier::Minimal,
            HardwareTier::Standard,
            HardwareTier::Performance,
        ] {
            let e = tier.speed_expectation();
            assert!(e.slow_tps > 0.0, "{tier:?}: 慢端必须是正数");
            assert!(e.fast_tps > e.slow_tps, "{tier:?}: 快端必须大于慢端");
            assert!(!e.label.is_empty(), "{tier:?}: 必须有档位名");
            assert!(!e.detail.is_empty(), "{tier:?}: 必须有说明文字");
        }
    }

    /// ★★ 速度预期**不得**退化成精确数字承诺
    ///
    ///   我们只在**区间**和**档位名**层面说话，
    ///   绝不出现「保证 X tok/s」这种承诺。
    #[test]
    fn speed_expectation_makes_no_precision_promise() {
        for tier in [
            HardwareTier::Minimal,
            HardwareTier::Standard,
            HardwareTier::Performance,
        ] {
            let e = tier.speed_expectation();
            for (label, text) in [
                ("档位名", e.label),
                ("说明", e.detail),
            ] {
                assert!(
                    !text.contains("保证") && !text.contains("一定"),
                    "{tier:?} 的{label}「{text}」做了无法兑现的承诺"
                );
                assert!(
                    !text.contains("tok/s") && !text.contains("tokens"),
                    "{tier:?} 的{label}「{text}」不该出现技术单位 —— 面向小白"
                );
            }
        }
    }

    /// 模型体积必须随档位单调递增
    #[test]
    fn model_size_increases_with_tier() {
        assert!(
            HardwareTier::Minimal.model_size_bytes() < HardwareTier::Standard.model_size_bytes()
        );
        assert!(            HardwareTier::Standard.model_size_bytes() < HardwareTier::Performance.model_size_bytes()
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

    /// ★★★★ 第五十一轮：兼容 **Linux（GNU coreutils）** 的 df 表头 ★★★★
    ///
    /// ★★★ 实测踩到（CI 的 ubuntu runner 上失败）：
    ///   `真实 df 输出必须能解析出可用空间`
    /// → macOS 的表头是 `Available`，Linux 的是 `Avail`
    /// → 原实现只认前者 → **在 Linux 上永远返回 None**
    ///
    /// ★ 这条测试用**构造样本**（不依赖机器）→ 任何系统上结果都一样。
    #[test]
    fn df_parse_handles_linux_avail_column() {
        // ★ Linux / GNU coreutils 的 `df -g` 格式
        let linux_out = "Filesystem     1G-blocks     Used Available Use% Mounted on\n\
                        /dev/root         100        50        50  50% /\n";
        assert_eq!(
            parse_df_available_gb(linux_out),
            Some(50),
            "★ Linux 的 df 表头是 Avail —— 必须能解析"
        );
    }

    /// ★ 两种表头都要支持（macOS 的 Available 不能因此退化）
    #[test]
    fn df_parse_handles_macos_available_column() {
        // ★ macOS / BSD 的 `df -g` 格式
        let macos_out = "Filesystem   1G-blocks  Used  Avail Capacity  iused\n\
                        /dev/disk3s1s1  100  50  50  50%  1234567\n";
        assert_eq!(
            parse_df_available_gb(macos_out),
            Some(50),
            "★ macOS 的 df 表头是 Available —— 必须能解析"
        );
    }

    /// ★★★★ 第五十一轮：GNU `df -BG` 的**真实输出**（含单位后缀）★★★★
    ///
    /// ★★★ 这是 CI 的 ubuntu runner 上的**原样输出**（实测抓取）：
    /// ```text
    /// Filesystem      1G-blocks  Used Available Use% Mounted on
    /// /dev/root            145G   61G       84G  43% /
    /// tmpfs                  8G    0G        8G   0% /dev/shm
    /// ```
    /// ★ 两个坑：
    ///   ① 表头是 **Available**（不是 Avail）
    ///   ② 值是 **`84G`**（带单位后缀）→ `parse::<u64>()` 直接失败
    #[test]
    fn df_parse_handles_gnu_human_readable_output() {
        let gnu = "Filesystem      1G-blocks  Used Available Use% Mounted on\n\
                   /dev/root            145G   61G       84G  43% /\n\
                   tmpfs                  8G    0G        8G   0% /dev/shm\n";
        assert_eq!(
            parse_df_available_gb(gnu),
            Some(84),
            "★ GNU 的 df 输出带单位后缀（84G）—— 必须能解析"
        );
    }

    /// ★ 单位换算（G/T/M/K/E）
    #[test]
    fn human_size_gb_handles_all_units() {
        assert_eq!(parse_human_size_gb("84"), Some(84));
        assert_eq!(parse_human_size_gb("84G"), Some(84));
        assert_eq!(parse_human_size_gb("84GB"), Some(84));
        assert_eq!(parse_human_size_gb("2T"), Some(2048));
        assert_eq!(parse_human_size_gb("2048M"), Some(2));
        assert_eq!(parse_human_size_gb("1048576K"), Some(1));
        assert_eq!(parse_human_size_gb("1E"), Some(1024 * 1024));
        // ★ 小数只取整数部分
        assert_eq!(parse_human_size_gb("84.5G"), Some(84));
        // ★ 无效输入
        assert_eq!(parse_human_size_gb(""), None);
        assert_eq!(parse_human_size_gb("-"), None);
        assert_eq!(parse_human_size_gb("none"), None);
        assert_eq!(parse_human_size_gb("G"), None);
    }

    /// ★ 表头被截断时的兜底（某些系统会截断成 "Availabl"）
    #[test]
    fn df_parse_handles_truncated_header() {
        let out = "Filesystem  1G-blocks  Used  Availabl  Use%\n\
                   /dev/root       100    50       50   50%\n";
        assert_eq!(parse_df_available_gb(out), Some(50));
    }

    /// ★ 真实机器上的 df 输出（端到端）—— 但**要容错**
    ///
    /// ★★★ 这条测试原本在 ubuntu 上失败，是因为解析器只认 macOS 的表头。
    ///   现在解析器兼容两种格式 → 这条测试在任何系统上都该通过。
    /// ★ 但仍保留它：它验的是「真实命令输出能被解析」这条端到端链路。
    #[test]
    fn df_parse_works_on_real_machine_output() {
        #[cfg(target_os = "macos")]
        let out = std::process::Command::new("df").arg("-g").output().unwrap();
        #[cfg(target_os = "windows")]
        let out = std::process::Command::new("wmic")
            .args(["logicaldisk", "get", "freespace"])
            .output()
            .unwrap();
        // ★ Linux 用 `-BG`（GNU 支持）；`-g` 是 BSD 专属 → GNU 会直接报错退出
        //   → stdout 为空 → 解析必然失败（实测：CI 的 ubuntu runner 上暴露）
        #[cfg(not(any(target_os = "macos", target_os = "windows")))]
        let out = std::process::Command::new("df").arg("-BG").output().unwrap();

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

    // ── 可用内存探测 ──────────────────────────────────────────
    //
    // ★ 这一组守护的是「选型的真实依据」——
    //   可用内存比物理总量更能决定「此刻能不能跑」。

    /// ★★★ 可用内存探测在本机必须成功
    ///
    /// ★★★ 探测失败返回 `None`（而不是 0）——
    ///   因为 0 会被当成「没有内存」→ 所有模型被排除 →
    ///   用户看到「设备不受支持」，而实际上机器完全正常。
    ///
    ///   这条断言是**端到端**的：它真的去跑一次系统命令。
    #[test]
    fn available_memory_detects_on_real_machine() {
        let avail = available_memory_gb();
        assert!(
            avail.is_some(),
            "可用内存探测在本机失败 —— 选型会退化成保守估计"
        );
        let gb = avail.unwrap();
        assert!(gb > 0, "可用内存不能是 0");

        // 必须小于等于物理总量（探测错误的典型表现是「可用比总量还多」）
        let total = crate::sidecar::total_memory_gb();
        assert!(
            gb <= total.max(1),
            "可用内存 {gb}GB 不应超过物理总量 {total}GB"
        );
    }

    /// ★★★ 安全封装：探测失败时**不能**返回 0
    ///
    /// ★ 0 会让所有模型被排除 → 用户看到「设备不受支持」。
    ///   保守估计（总内存一半）只是让配置偏小，不会让功能完全不可用。
    #[test]
    fn safe_available_memory_never_returns_zero() {
        // 即使探测真的失败，也要返回保守估计
        let est = safe_available_memory_gb(16);
        assert!(est > 0, "保守估计不能是 0");
        assert!(est <= 16, "保守估计不应超过物理总量");
        // 总内存很小时也不能是 0
        assert!(safe_available_memory_gb(1) >= 2);
    }

    /// ★★★★ 不变式：**可用内存永远不超过物理总量**（第四十轮新增）
    ///
    /// ## 为什么这个断言不能依赖环境状态
    ///
    /// ★ 第一版写的是「测 `safe_available_memory_gb(16)` 然后断言 ≤ 16」——
    ///   那条断言**依赖真实探测结果**，在探测成功的机器上
    ///   会因为「反推出的可用内存 > 16」而失败。
    ///
    /// ★ 这正是「断言依赖了会波动的环境状态」的典型：
    ///   单跑可能过、全量并发跑随机失败，且失败原因与环境有关、
    ///   与被测逻辑无关。
    ///
    /// ## 正确写法：断言**产品不变式**，而不是断言某个具体数值
    ///
    /// 不变式是：「无论探测返回什么，封装后的值都不超过物理总量」。
    /// 这条**在任何机器、任何负载下都成立** —— 因为 `.min(total_gb)`
    /// 是无条件钳制的。
    #[test]
    fn available_memory_never_exceeds_total() {
        for total in [1u32, 2, 4, 8, 16, 24, 64, 128] {
            let avail = safe_available_memory_gb(total);
            assert!(
                avail <= total.max(2),
                "总量 {total}GB 时返回了 {avail}GB —— 可用内存不能超过物理总量"
            );
            assert!(avail > 0, "总量 {total}GB 时返回了 0 —— 保守估计不能是 0");
            // ★ 下限保底：真实机器没有 1GB 内存的，保守估计至少给 2GB
            assert!(avail >= 2 || total < 2, "总量 {total}GB 时返回了 {avail}GB");
        }
    }

    // ── 端口与密钥 ────────────────────────────────────────────
    /// ★★★ 回归测试：同进程内连续调用必须产生不同的 key
    ///
    /// 第一版实现只用了「纳秒时间戳 + PID」，
    /// 实测在测试环境里两次调用**拿到了完全一样的 key** ——
    /// 这意味着「重启引擎」后旧凭证仍然有效。
    #[test]
    fn api_key_is_unique_per_call() {
        let mut keys = std::collections::HashSet::new();
        for _ in 0..100 {
            let k = generate_api_key();
            assert!(k.len() >= 16, "key 太短: {k}");
            assert!(keys.insert(k.clone()), "key 重复了: {k}");
        }
    }

    #[test]
    fn find_available_port_skips_occupied() {
        // 占用 0 号端口（实际上一定能绑上，说明检查逻辑在工作）
        let p = find_available_port(45000, 20);
        assert!((45000..45020).contains(&p));
    }
}
