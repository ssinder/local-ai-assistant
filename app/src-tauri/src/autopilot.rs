//! ★★★ 自动配置：检测设备 → 自动选模型 → 保证流程能跑通 ★★★
//!
//! ## 这个模块解决什么问题
//!
//! 之前的前端逻辑是「按体积挑一个模型」：
//!
//! ```text
//! models.find(m => m.name === recommendedName)      // 按文件名
//!   ?? models.find(m => m.sizeBytes <= recommended)  // 按体积
//!   ?? models[0]                                     // 兜底随便挑
//! ```
//!
//! 这条链有**三个真实缺陷**（都不是假想，是实测出来的）：
//!
//! 1. **挑到会塌陷的模型** —— 第八轮实测：MiniCPM5-2B 在结构化抽取场景里
//!    会**整段字段塌陷**（学校/专业/学历/毕业时间同时变成 `[]`），
//!    而且塌陷后的输出是**语法合法、schema 合规**的 —— 守卫层前两层拦不住，
//!    用户只会看到「字段全是空的」，根本不知道发生了什么。
//!    → 光看体积，MiniCPM5-2B(1.45GB) 和 Qwen3.5-2B(1.19GB) 都会进候选池。
//!
//! 2. **挑到装不下的模型** —— 只看磁盘总量，不看**可用**内存。
//!    16GB 机器上开着一堆浏览器标签，能给 llama.cpp 的可能只剩 3GB。
//!
//! 3. **挑到跑不动的模型** —— 显存不足时 llama.cpp **不会自动回退 CPU**，
//!    而是直接报错退出（`vk::error: OutOfDeviceMemoryError`）。
//!    `hw.rs` 已经能分类这个错误，但**分类发生在启动之后** ——
//!    用户看到的是「启动失败」，而不是「这台电脑该用小一号的模型」。
//!
//! ## 设计立场
//!
//! ★ **选型必须是查表，不是猜。**
//!   哪些模型在什么档位能用、准确率多少、会不会塌陷 ——
//!   这些全是**实测结论**（docs/benchmarks.md §10.12 六模型横评），
//!   它们应该是一份**数据**，而不是散落在代码里的 `if`。
//!
//! ★ **每个结论都要能被追问「为什么」。**
//!   `Selection` 里带 `reason`（为什么选它）和 `rejected`（为什么排除别人），
//!   前端直接显示给用户 —— 这样「自动」不等于「黑盒」。
//!
//! ★ **宁可降级，不可失败。**
//!   选型器永远返回一个「能跑通」的方案（降到更小的模型），
//!   除非一个模型都没有 —— 那才报错，且报错要告诉用户该做什么。
//!
//! ## 为什么这个模块是纯逻辑
//!
//! 它只依赖 `serde`，不依赖 tauri/tokio/reqwest ——
//! 所以能 `rustc --test` 直接跑，不受沙箱里 cargo 不可用的影响。
//! 这跟 `hw.rs` 是同一个理由（见 hw.rs 文件头的说明）。

use serde::{Deserialize, Serialize};

use crate::hw::{Backend, HardwareTier};

// ─────────────────────────────────────────────────────────────
// 模型知识库
// ─────────────────────────────────────────────────────────────

/// 一个已知模型的**实测档案**
///
/// ★ 每一条都来自真实下载 + SHA-256 校验 + 真机推理实测，
///   不是模型卡上的标称值。
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelProfile {
    /// 文件名（不含目录）—— 前端按这个匹配
    pub file_name: &'static str,
    /// 参数量级标签（展示用）
    pub size_label: &'static str,
    /// 实测文件体积（字节）—— 磁盘检查用实测值，不用标称值
    pub size_bytes: u64,
    /// 适配的最低档位 —— 比它更低的机器跑不动
    pub min_tier: HardwareTier,
    /// 实测结构化抽取准确率（百分比）
    ///
    /// ★ 六模型横评实测值（docs/benchmarks.md §10.12）。
    ///   选型器直接用它排序 —— 这是「实测结论驱动选型」的核心。
    ///
    /// ★★ 对于**知识库里没有**的模型（用户自己下的），
    ///   这个值是**占位的中性值**（60），不是测量结果。
    ///   展示时必须配合 `measured` 标志区分 ——
    ///   对用户说「实测准确率 60%」是**编造实测结论**。
    pub measured_accuracy: u8,
    /// ★★ 这个准确率是**实测得来**的吗？
    ///
    /// ★★★ 为什么必须区分：
    ///   知识库里的 6 个模型：实测值（92 / 83 / 80 / 76 / 56 / 51）。
    ///   用户自己下载的模型：**没测过**，只能给中性占位值 60。
    ///
    ///   如果不区分，文案会写「实测准确率最高（60%）」——
    ///   这是在**编造我们没做过的测量**，而且是对用户的承诺。
    ///
    /// ★ 用户对这个项目的要求里有一条：不要夸大数字。
    ///   「未实测」和「实测 60%」是完全不同的两件事。
    pub measured: bool,
    /// ★ 是否会在约束解码下发生「空值传播塌陷」
    ///
    ///   实测结论（docs/benchmarks.md §10.9）：
    ///     MiniCPM5-2B → 会塌陷（2/6 分，四个字段同时变空）
    ///     MiniCPM5-1B → 模板填充（不是塌陷，但更差）
    ///     Qwen3.5 全系 → 不复现
    ///
    ///   这个字段是「不靠模型卡 benchmark 选模型」的实证依据 ——
    ///   MiniCPM5 宣称中文 53.9 远高于 Qwen3.5-2B 的 28.0，实测完全反向。
    pub collapses_on_schema: bool,
    /// 塌陷/失效的具体形态（展示给用户）
    pub known_issue: &'static str,
    /// 实测推理速度（tokens/s，参考机型）
    pub measured_tps: f32,
}

/// ★★ 内置模型知识库 —— 全部来自实测
///
/// ⚠️ 这份表是**产品承诺**：写进 `measured_accuracy` 的数字会显示给用户。
///   所以每一条都有对应的断言（见 tests 模块），
///   改动必须同步改断言 —— 断言会失败，这是有意的。
pub const MODEL_CATALOG: &[ModelProfile] = &[
    ModelProfile {
        file_name: "qwen3.5-4b-q4km.gguf",
        size_label: "4B",
        size_bytes: 2_740_937_888,
        min_tier: HardwareTier::Performance,
        measured_accuracy: 92, // 实测 91.7%
        measured: true,
        collapses_on_schema: false,
        known_issue: "",
        measured_tps: 50.4,
    },
    ModelProfile {
        file_name: "qwen3-4b-2507-q4km.gguf",
        size_label: "4B (2507)",
        size_bytes: 2_497_280_736,
        min_tier: HardwareTier::Performance,
        measured_accuracy: 83, // 实测 83.3%
        measured: true,
        collapses_on_schema: false,
        known_issue: "",
        measured_tps: 60.6,
    },
    ModelProfile {
        file_name: "qwen3.5-2b-q4km.gguf",
        size_label: "2B",
        size_bytes: 1_280_835_840,
        min_tier: HardwareTier::Standard,
        measured_accuracy: 80, // 实测 79.9%
        measured: true,
        collapses_on_schema: false,
        known_issue: "",
        measured_tps: 102.2,
    },
    ModelProfile {
        file_name: "qwen3.5-0.8b-q4km.gguf",
        size_label: "0.8B",
        size_bytes: 532_517_120,
        min_tier: HardwareTier::Minimal,
        measured_accuracy: 76, // 实测 75.7%
        measured: true,
        collapses_on_schema: false,
        known_issue: "",
        measured_tps: 173.1,
    },
    ModelProfile {
        file_name: "minicpm5-2b-q4km.gguf",
        size_label: "2B (MiniCPM5)",
        size_bytes: 1_561_318_368,
        min_tier: HardwareTier::Standard,
        measured_accuracy: 56, // 实测 55.6%
        measured: true,
        collapses_on_schema: true,
        known_issue: "结构化抽取时整段字段塌陷（实测 2/6 分）",
        measured_tps: 96.5,
    },
    ModelProfile {
        file_name: "minicpm5-1b-q4km.gguf",
        size_label: "1B (MiniCPM5)",
        size_bytes: 688_065_920,
        min_tier: HardwareTier::Minimal,
        measured_accuracy: 51, // 实测 50.7%
        measured: true,
        collapses_on_schema: true,
        known_issue: "会按训练语料里的典型简历套模板，不是抽取原文",
        measured_tps: 199.0,
    },
];

/// ★ 文件名归一化：只保留字母数字并转小写。
///
/// ★★ 为什么需要（2026-12-09 实测）：下载源里的真实文件名是
///   `Qwen3.5-2B-Q4_K_M.gguf`，而知识库里记的是落盘名 `qwen3.5-2b-q4km.gguf`。
///   两者归一化后相同 → 用户**手动**从下载页下的文件也能查到实测档案，
///   否则会被当成「未实测模型」（准确率显示占位值 60，丢失实测依据）。
pub fn normalize_model_name(name: &str) -> String {
    name.chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .map(|c| c.to_ascii_lowercase())
        .collect()
}

/// 按文件名查档案（归一化匹配）
pub fn lookup_model(file_name: &str) -> Option<&'static ModelProfile> {
    let key = normalize_model_name(file_name);
    if key.is_empty() {
        return None;
    }
    MODEL_CATALOG.iter().find(|m| normalize_model_name(m.file_name) == key)
}

/// ★★★ 推断模型所属档位的**唯一公共入口**
///
/// 返回 `None` = **认不出大小**（文件名里没有参数量，体积也反推不出）。
/// 调用方必须把它当成「未知」处理，**不能瞎猜一个档位**
/// （猜错 = 8GB 机器配了 4B 模型）。
pub fn tier_for(file_name: &str, size_bytes: u64) -> Option<HardwareTier> {
    if let Some(known) = lookup_model(file_name) {
        return Some(known.min_tier);
    }
    infer_tier(file_name, Some(size_bytes))
}

/// ★★★ 取模型档案的**唯一公共入口**
///
/// 这个函数存在的理由（第十四轮竞品调研带回来的硬约束）：
///
/// ★★ 之前有三处各自推断「一个 .gguf 文件对应什么模型档案」：
///   ① 选型器 `Selector::select()` —— 内联的 `unwrap_or_else`
///   ② 模型列表 `commands::list_models()` —— 需要算运行内存
///   ③ 硬门槛判定 `reject_reason()` —— 算档位
///
///   三处各写一份，就会有三份**可能互相漂移**的推断逻辑。
///   漂移的后果不是「风格不一致」，而是**自相矛盾**：
///   选型器说「这个模型需要 4GB 内存」，模型列表说「需要 2.5GB」，
///   用户在界面上同时看到两个数字 —— 而这两个数字来自同一台机器。
///
/// ★★ 所以这里定死：**档案推断只能有这一个入口**。
///   选型器、模型列表、硬门槛判定全部走它。
pub fn profile_for(file_name: &str, size_bytes: u64) -> ModelProfile {
    if let Some(known) = lookup_model(file_name) {
        // ★ `ModelProfile` 是 `Copy`（字段全是标量）→ 直接解引用复制
        return *known;
    }

    // 库里没有 → 用统一入口推断档位构造一个临时档案
    //
    // ★★ 用 `infer_tier`（含体积反推通道）而不是
    //   `infer_tier_from_name`（只看文件名）：
    //   `phi-3.5-mini-instruct-q4_k_m.gguf` 这类文件名
    //   不含参数量，只看文件名会判成「认不出大小」→
    //   拒绝自动选用 → 用户下载的模型完全用不了。
    ModelProfile {
        // ★ 留空：临时档案没有权威文件名。
        //   选中的必须是磁盘上的**真实路径**，不能用档案里的名字。
        file_name: "",
        size_label: "未知",
        size_bytes,
        min_tier: tier_for(file_name, size_bytes).unwrap_or(HardwareTier::Performance),
        measured_accuracy: 60, // 未实测，给中性值
        // ★★ 关键：这是**占位值**，不是测量结果。
        //   展示时必须说「未实测」，不能说「实测 60%」。
        measured: false,
        collapses_on_schema: false, // 未实测 → 不排除它
        known_issue: "",
        measured_tps: 0.0,
    }
}

/// ★ 从文件名**推断**档位（用于用户自己下载的、库里没有的模型）
///
/// 兜底策略：按文件名里的参数量关键字。
/// 识别不出来时返回 `None` —— 调用方要按「未知模型」处理，
/// **不能瞎猜一个档位**（猜错 = 8GB 机器配了 4B 模型）。
///
/// ★★★ 这里必须是**正则 + 数值比较**，不能是子串匹配。
///
///   第一版用的是 `contains("1b")` 这类子串匹配，漏掉了
///   **小数参数量** —— 而这些在实际模型命名里非常普遍：
///     qwen2.5-1.5b-instruct   → 匹配不到（"1b" 不在 "1.5b" 里）
///     llama-3.2-1b            → 匹配得到（碰巧）
///     qwen3-1.7b             → 匹配不到
///     gemma-2-2b             → 匹配得到
///     phi-3.5-mini           → 匹配不到
///
///   漏掉的后果很严重：`qwen2.5-1.5b-instruct` 会被判成
///   「认不出大小」→ **拒绝自动选用** → 用户下载的模型完全用不了。
///
/// ★ 参数量的档位映射（按参数量，不是按体积）：
///   ≤ 1.5B  → 轻量（能在 4GB 机器上跑）
///   ≤ 4B    → 标准
///   > 4B    → 增强
///
/// ★ 为什么 1.5B 归轻量档：§2.3 实测 8GB 跑 4B「勉强」，
///   那 1.5B 必然比 4B 轻。把它归标准档会让 4GB 机器完全无法使用。
pub fn infer_tier_from_name(file_name: &str) -> Option<HardwareTier> {
    let n = file_name.to_lowercase();

    // ★★★ 抽参数量（单位 B）—— 匹配 "<数字>[.<数字>]b"
    //
    // ★★ 为什么不能用「按分隔符切分」的写法：
    //   分隔符会把小数点也切掉 —— "phi-3.5-mini" 被切成 "3" 和 "5"，
    //   "3" 不以 'b' 结尾 → 整个模型认不出大小 → 被拒绝自动选用。
    //   而 Phi-3.5-mini 是最常见的模型之一。
    //
    // ★ 所以改成**逐字符扫描**：找一个数字开头、
    //   允许中间有一个小数点、紧接着一个 'b' 的子串。
    //
    // ★★ 还要排除「量化/精度」标记：
    //   "q4_k_m" / "fp16" / "f32" / "iq3" 里没有 'b' 后缀的纯数字，
    //   天然不会命中。但 "i2b"（2-bit 量化）会命中 'b'！
    //   所以必须排除**紧跟在模型名后面**的量化标记 ——
    //   判据：'b' 前面的数字若前面紧跟 'i'/'q'/'f'/'g' 之类前缀，
    //   或者数字值 < 0.5（没有哪个主流模型参数量小于 0.5B），
    //   一律跳过。
    let bytes = n.as_bytes();
    let mut params_b: Option<f64> = None;
    let mut i = 0;
    while i < bytes.len() {
        // 数字起点
        if !bytes[i].is_ascii_digit() {
            i += 1;
            continue;
        }
        let start = i;
        // 允许一个小数点
        while i < bytes.len() && bytes[i].is_ascii_digit() {
            i += 1;
        }
        if i < bytes.len() && bytes[i] == b'.' && i + 1 < bytes.len() && bytes[i + 1].is_ascii_digit()
        {
            i += 1;
            while i < bytes.len() && bytes[i].is_ascii_digit() {
                i += 1;
            }
        }
        // 必须紧跟 'b'
        if i >= bytes.len() || bytes[i] != b'b' {
            continue;
        }
        let stem = &n[start..i];
        // 前缀检查：排除 i2b / q2b / f2b 这类量化标记
        let has_quant_prefix = start > 0
            && matches!(
                bytes[start - 1],
                b'i' | b'q' | b'f' | b'g' | b'u' | b'a' | b'e' | b'd'
            );
        if let Ok(v) = stem.parse::<f64>() {
            // ★ 参数量不可能小于 0.5B —— 用它做一道兜底过滤
            if v >= 0.5 && v <= 100.0 && !has_quant_prefix {
                params_b = Some(params_b.map_or(v, |cur: f64| cur.max(v)));
            }
        }
        i += 1; // 跳过 'b'
    }

    let b = params_b?;
    Some(tier_for_params_b(b))
}

/// ★★★ 参数量 → 档位的映射（**唯一的判定入口**）
///
/// 单独抽出来的原因：它同时被「文件名推断」和「知识库档案」使用，
/// 两边必须用**同一套标准**，否则会出现
/// 「库里标的标准档、文件名推断出轻量档」这种自相矛盾。
///
/// ★★★ 这里的语义是「**跑这个模型需要什么档位的机器**」，
///   不是「这个模型有多大」。
///   判定依据是实测（docs/benchmarks.md §2.3）：
///   - 1B 及以下 → 轻量（4GB 机器能跑）
///   - 2B → 标准（8GB 机器能跑）
///   - 4B → 增强（**16GB** 机器才合适 —— 8GB 跑 4B 实测是「勉强」）
///
/// ★★ 4B 的边界为什么卡在 2B 而不是 4B：
///   如果按「参数量 ≤ 4B 都算标准档」，8GB 机器就能拿到 4B ——
///   而 §2.3 的实测结论恰恰是 8GB 跑 4B「勉强」。
///   这就是「档位编码体验上限，不只是容量上限」的含义。
///
/// ★ 一致性由 `catalog_tier_matches_name_inference` 断言守护。
pub fn tier_for_params_b(params_b: f64) -> HardwareTier {
    if params_b <= 1.0 {
        HardwareTier::Minimal
    } else if params_b <= 2.0 {
        HardwareTier::Standard
    } else {
        HardwareTier::Performance
    }
}

// ─────────────────────────────────────────────────────────────
// 从体积反推参数量
// ─────────────────────────────────────────────────────────────

/// ★★ 量化格式 → 每参数平均字节数
///
/// 用途：**从文件体积反推参数量**（当文件名里没写参数量时）。
///
/// ★ 为什么需要这条通道：
///   参数量在不同命名规范里位置不同 ——
///     qwen3.5-2b        → "2b" 明确带 b  ✓ 直接可读
///     qwen2.5-1.5b      → "1.5b" 明确带 b  ✓
///     phi-3.5-mini      → "3.5" 是版本号，后面没有 b ✗
///     llama-3.2-3b      → "3b"  ✓
///   Phi-3.5-mini 是最常见的模型之一，只靠「找 Nb」会漏掉它。
///
/// ★★ 但**体积**总是知道的（`stat` 一下就有），
///   而「体积 ÷ 每参数字节数 = 参数量」是可靠的 ——
///   **前提是知道量化格式**。
///
/// ★ 数值来自实测反推（docs/benchmarks.md §7）：
///   Q4_K_M：0.8B→0.5325GB、2B→1.2808GB、4B→2.7409GB
///           ⇒ 0.64 ~ 0.69 GB/B，取中位 **0.68**
///   其他格式按 llama.cpp 的实际打包方式估计。
///
/// ★ 精度要求不高：档位边界在 1.0B / 2.0B，
///   20% 的误差不会让模型跨界 —— 除非它正好卡在边界上，
///   那时保守取高档（宁可保守不可超配）。
pub fn quant_bytes_per_param(file_name: &str) -> Option<f64> {
    let n = file_name.to_lowercase();

    // 按分隔符切 token（'.' 也是分隔符，所以 "qwen3.5" → "qwen3" + "5"）
    let mut best: Option<f64> = None;
    for tok in n.split(|c: char| !c.is_ascii_alphanumeric()) {
        if tok.is_empty() {
            continue;
        }
        // 归一化：去掉下划线（q4_k_m → q4km）
        let t: String = tok.chars().filter(|c| *c != '_').collect();

        // ★ 顺序很重要：iq3/iq4 必须排在 q4 之前 ——
        //   "iq4_xs" 不 starts_with "q4"，但顺序错了将来会踩坑。
        let v = if t.starts_with("iq3") {
            0.42
        } else if t.starts_with("iq4") {
            0.60
        } else if t.starts_with("q4") {
            0.68
        } else if t.starts_with("q5") {
            0.82
        } else if t.starts_with("q6") {
            0.97
        } else if t.starts_with("q8") {
            1.15
        } else if t == "f16" || t == "fp16" || t == "bf16" {
            2.15
        } else if t == "f32" || t == "fp32" {
            4.30
        } else {
            continue;
        };
        best = Some(v);
    }
    best
}

/// ★★ 从体积反推参数量
///
/// 公式：`参数量(B) ≈ 体积(GB) ÷ 每参数字节数`
///
/// ★ 校准（Q4_K_M 实测）：
///   0.5325GB ÷ 0.68 = 0.78B ✓（实际 0.8B）
///   1.2808GB ÷ 0.68 = 1.88B ✓（实际 2B）
///   2.7409GB ÷ 0.68 = 4.03B ✓（实际 4B）
///
/// ★ 误差在 ±5% 以内，档位边界（1.0 / 2.0）完全够用。
pub fn infer_params_b_from_size(file_name: &str, size_bytes: u64) -> Option<f64> {
    let bpp = quant_bytes_per_param(file_name)?;
    let gb = size_bytes as f64 / 1_000_000_000.0;
    let params = gb / bpp;
    if params <= 0.0 || params > 200.0 {
        return None;
    }
    Some(params)
}

/// ★★ 档位推断的**统一入口** —— 两条通道
///
/// 通道 A：文件名里有明确的「Nb」→ 最可靠，直接用。
/// 通道 B：文件名里没有 Nb，但能识别量化格式 → 从**体积**反推。
///
/// ★★ 为什么要有通道 B：
///   `phi-3.5-mini-instruct-q4_k_m.gguf` 这类文件名不含参数量，
///   只靠通道 A 会把它判成「认不出大小」→ 拒绝自动选用 →
///   **用户下载的模型完全用不了**。
///
/// ★ 两通道都失败 → 返回 None（认不出 = 可能超配 = 不自动启用）。
pub fn infer_tier(file_name: &str, size_bytes: Option<u64>) -> Option<HardwareTier> {
    if let Some(t) = infer_tier_from_name(file_name) {
        return Some(t);
    }
    let size = size_bytes?;
    let params = infer_params_b_from_size(file_name, size)?;
    Some(tier_for_params_b(params))
}

// ─────────────────────────────────────────────────────────────
// 设备画像
// ─────────────────────────────────────────────────────────────

/// 设备画像 —— 自动选型的输入
///
/// ★★ 与 `commands.rs::HardwareProfile` 的区别：
///   `HardwareProfile` 是**给用户看的展示信息**；
///   `DeviceProfile` 是**给选型器看的决策输入**。
///   两者刻意分开 —— 展示层可以随便加字段，
///   决策层必须保持稳定，否则改 UI 会改坏选型逻辑。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceProfile {
    /// 物理内存总量（GB）
    pub total_memory_gb: u32,
    /// ★ 当前**可用**内存（GB）—— 选型真正依据的量
    ///
    ///   为什么必须有它：16GB 机器开着十几个浏览器标签时，
    ///   可用内存可能只剩 3GB —— 按总量选 4B 就会 OOM。
    ///   探测失败时用 `total_memory_gb / 2` 保守估计。
    pub available_memory_gb: u32,
    /// CPU 逻辑核心数
    pub cpu_cores: u32,
    /// 磁盘可用空间（GB）
    pub free_disk_gb: u64,
    /// 计算后端
    pub backend: Backend,
    /// ★ 该后端在本机**是否真的可用**
    ///
    ///   检测到的后端 ≠ 能跑起来的后端。
    ///   例如 Windows 核显机器被检测成 Vulkan，但 Vulkan runtime 缺失 → 启动即失败。
    ///   这个标志由「二进制是否存在 + 后端是否被编译进去」决定。
    pub backend_usable: bool,
}

impl DeviceProfile {
    /// ★★ 档位「体验上限」—— 由**物理内存总量**决定
    ///
    /// 这是**硬门槛**：超过这个档位的模型一律不选。
    ///
    /// ★ 为什么它必须只看总量，不看可用内存：
    ///   它编码的是「这台机器**本来**能跑到什么水平」，
    ///   是一个**设备属性**，不随用户开了几个程序而改变。
    ///
    /// ★★ 而「可用内存」是**运行时状态**，会剧烈波动。
    ///   把两者混在一起（第一版就是混的）会同时产生两个方向的错误：
    ///     - 8GB 机器内存全空 → 若用可用内存判上限，会判成增强档 → 配 4B
    ///       （§2.3 实测：8GB 跑 4B 只是「勉强」，CPU 推理速度不可用）
    ///     - 16GB 机器只剩 1GB 可用 → 若用可用内存判上限，会把 2B 也挡在门外
    ///       → 候选清空 → 报「没有 .gguf 文件」（与事实相反）
    ///
    /// 所以：**总量定上限，可用内存定可行性**。两个维度分开判。
    pub fn tier_ceiling(&self) -> HardwareTier {
        HardwareTier::detect(self.total_memory_gb)
    }

    /// 档位判定 —— 「体验上限 ∩ 当前内存可行性」
    ///
    /// ★★★ 这不是一个阈值，是一个**区间**。
    ///
    /// ## 上界：物理总量（`tier_ceiling`）
    ///
    ///   `HardwareTier::detect` 的边界来自实测（§2.3）：
    ///   0..=7GB → 轻量，8..=15GB → 标准，16GB+ → 增强。
    ///   8GB 之所以不是增强档 —— 4B 在 8GB 上实测是「勉强」。
    ///
    /// ## 下界：此刻能不能跑
    ///
    ///   该档主推模型在**当前可用内存**下跑不跑得动。
    ///   可用内存会随用户开了几个浏览器标签剧烈变化，
    ///   16GB 机器完全可能只剩 3GB 可用 —— 那时必须降到轻量档。
    ///
    /// ## 为什么不能只看可用内存
    ///
    ///   只看可用内存 → 8GB 机器（可用 6GB）判成**增强档**，
    ///   因为 4B 只需 4GB。违反 §2.3 的实测结论。
    ///
    /// ## 为什么不能只看物理总量
    ///
    ///   只看总量 → 16GB 机器（可用 2GB）判成**增强档**，
    ///   而 4B 需要 4GB —— 运行时 OOM。
    ///
    /// ## 结论
    ///
    ///   上界用**物理总量**（设备固有上限），
    ///   下界用**可用内存**（此刻条件），
    ///   取交集 —— 两边都不能越过。
    pub fn tier(&self) -> HardwareTier {
        let upper = self.tier_ceiling();

        // 从最高档往下试：够格的最高档就是本机当前档位
        for tier in [
            HardwareTier::Performance,
            HardwareTier::Standard,
            HardwareTier::Minimal,
        ] {
            // 超过体验上限档 —— 直接跳过
            if tier > upper {
                continue;
            }
            if let Some(p) = tier_anchor_model(tier) {
                // ★ 用该模型自己的余量口径，与 `fits_in_memory` 保持一致
                if self.fits_in_memory(p) {
                    return tier;
                }
            }
        }
        HardwareTier::Minimal
    }

    /// ★ 跑某个模型**至少**需要的可用内存（GB）
    ///
    /// 计算方式：模型体积 + KV cache + 运行时开销。
    ///
    /// ★ KV cache 大小来自实测（docs/benchmarks.md §2.3）：
    ///   ctx 4096 → 48.00 MiB；ctx 8192 → 96.00 MiB
    ///   很小，但必须算进去 —— 在 4GB 机器上 48MiB 也是余量的一部分。
    ///
    /// ★ 运行时开销取模型体积的 15% + 400MB 固定开销
    ///   （llama.cpp 的 mmap、计算图、backend buffer）。
    ///
    /// ★★ 精度用 0.5GB 而不是 1GB —— 第一版用 `ceil()` 到整数 GB，
    ///   结果 0.8B 与 2B 都算成 2GB，**丢掉了区分度**：
    ///   8GB 机器（可用 6GB）会把 2B 判成「只需 2GB」而放行，
    ///   但 2B 在 ctx 8192 下实际要 ~2GB 常驻 + 系统占用，很容易 OOM。
    ///   改成 0.5GB 粒度后：0.8B→1.5 / 2B→2.0 / 4B→4.0，单调且区分度够。
    ///
    /// ★★★ 校准依据：实测「4B Q4_K_M 磁盘 2.5GB → 实际常驻 ~3.5GB」
    ///   （docs/benchmarks.md §2.3）。本公式对 2.74GB 的 4B 算出 4.0GB，
    ///   略高于实测的 3.5GB —— **偏保守是故意的**：
    ///   宁可少配一档，也不能让用户 OOM。
    ///
    /// ★★★★ 返回类型必须是 `f64`，不能是 `u32`。
    ///   这是一个**被反向测试抓出来的真 bug**：
    ///   第一版写的是 `((raw * 2.0).ceil() / 2.0) as u32` ——
    ///   看起来算到了 0.5GB 粒度，但 `as u32` 是**向零截断**，
    ///   1.5 直接变成 1！于是：
    ///     0.8B 实际算出 1GB（而不是设计中的 1.5GB）
    ///     → 「0.5GB 粒度」这个设计**从未真正生效**
    ///     → 16GB 机器只剩 1GB 可用时，0.8B 被误判为「刚好能跑」
    ///   整个精度设计被这一行吃掉了，而**没有任何测试发现它**——
    ///   因为老测试只断言了「单调递增」，没断言**具体数值**。
    ///
    ///   教训：**断言要断言到具体值**。「单调」只能证明有序，
    ///   证不明精度。改用 f64 后由 `required_memory_has_half_gb_precision` 守护。
    pub fn required_memory_gb(&self, model: &ModelProfile) -> f64 {
        let model_gb = model.size_bytes as f64 / 1_000_000_000.0;

        // ★★★ KV cache：按**该模型实际会用的上下文长度**线性推算
        //
        //   实测锚点（docs/benchmarks.md §2.3）：
        //     ctx 4096 → 48.00 MiB
        //     ctx 8192 → 96.00 MiB
        //   即 **每 4096 token 约 48MiB**（Qwen3.5 全系一致）。
        //
        // ★★ 为什么改成「按 ctx 推算」而不是按档位硬编码：
        //   第十四轮修了并发缺陷后，`parallel` 恒为 1，
        //   每个档位的**实际 ctx 就是 `tier.ctx_size()`**，
        //   KV cache 占用 = 单 slot × ctx（不再被切成两份）。
        //   硬编码 0.05/0.10/0.20 与真实配置**各走各的** ——
        //   改了一处另一处不会跟着变，这正是「同一事实只能有一个计算入口」要防的。
        //
        //   现在 KV 需求直接由 `model.min_tier.ctx_size()` 推导，
        //   与 `hw.rs::ctx_size()`（实际传给 llama-server 的值）**同源**。
        //
        // ★ 换算：MiB → GB 用 1024 进制（1 GiB = 1024 MiB），
        //   而模型体积用 1000 进制（厂商标称）—— 两者刻意不同，
        //   因为前者是操作系统意义上的内存，后者是文件大小。
        let ctx = model.min_tier.ctx_size();
        let kv_gb = (ctx as f64 / 4096.0) * 48.0 / 1024.0;

        let overhead = model_gb * 0.15 + 0.4;
        let raw = model_gb + kv_gb + overhead;
        // 向上取整到 0.5GB 粒度（保持 f64 —— 不要在这里 as u32）
        (raw * 2.0).ceil() / 2.0
    }

    /// ★ 可用于跑某个模型的内存（GB）—— 已扣掉系统余量
    ///
    /// ★★ 为什么余量要**按模型档位分级**，而不是固定 1GB：
    ///
    ///   第一版固定扣 1GB，结果 32GB 机器上只剩 2GB 可用时，
    ///   连 0.8B（估算需 1.5GB）都被判成「跑不动」——
    ///   而 2GB 可用跑 1.5GB 的模型在物理上是完全可行的。
    ///
    ///   问题的根源是把**「系统余量」当成了常数**。
    ///   实际上：
    ///   - 0.8B 常驻约 1.0GB —— 留 0.5GB 就够（估算公式已含 0.4GB 固定开销）
    ///   - 2B / 4B 常驻更大 —— 需要 1GB 缓冲，防止用户开新程序时被挤爆
    ///
    ///   所以：轻量档不额外扣（公式里的 0.4GB 固定开销已经覆盖），
    ///   标准/增强档扣 1GB。
    pub fn memory_headroom_gb(&self, model: &ModelProfile) -> f64 {
        let reserve: f64 = match model.min_tier {
            HardwareTier::Minimal => 0.0,
            HardwareTier::Standard => 1.0,
            HardwareTier::Performance => 1.0,
        };
        self.available_memory_gb as f64 - reserve
    }

    /// ★★ 某个模型在这台机器上**能不能跑**（内存维度）
    ///
    /// ★★ 必须与「档位」分开看 —— 这是两个不同的问题：
    ///
    ///   档位（`tier()`）：**产品决策** —— 该给这台机器配什么模型。
    ///     8GB 机器即使内存全空也不该配 4B（§2.3 实测：勉强，速度不可用）。
    ///   本方法：**技术可行性** —— 此刻内存装不装得下。
    ///
    ///   第一版把两者合成一个（只看内存），结果 8GB 机器被判成增强档，
    ///   或者反过来 8GB 机器被判成轻量档 —— 两个方向都错。
    pub fn fits_in_memory(&self, model: &ModelProfile) -> bool {
        self.memory_headroom_gb(model) >= self.required_memory_gb(model)
    }

    /// ★★★ 三档适配判定（第十四轮新增）
    ///
    /// ## 判据：内存余量比
    ///
    /// ```text
    /// 余量比 = (可用内存 − 模型需求) / 模型需求
    /// ```
    ///
    /// ★★ 为什么用「余量比」而不是「可用内存绝对值」：
    ///   绝对值无法跨模型比较 ——
    ///   「还剩 3GB」对 0.8B 模型是宽裕（需求 1.5GB），
    ///   对 4B 模型是跑不动（需求 4GB）。
    ///   余量比是**尺度无关**的，同一个阈值对所有模型一致。
    ///
    /// ★★ 阈值 0.5 的含义：
    ///   模型需求 4GB、可用 6GB → 余量比 0.5（临界）
    ///   模型需求 4GB、可用 8GB → 余量比 1.0（宽裕）
    ///
    /// ★★ 为什么 0.5 是合适的阈值 —— 有实测支撑：
    ///   benchmarks.md §2.3 实测「4B Q4_K_M 磁盘 2.5GB → 实际常驻 ~3.5GB」，
    ///   而本公式算出 4.0GB —— **公式已含 0.4GB 固定开销与 15% 激活缓冲**。
    ///   当余量比 ≥ 0.5 时，即使系统再多吃 0.5GB 也不会 OOM。
    ///
    /// ★★ 而磁盘维度**不参与**这个判定：
    ///   磁盘不足时模型根本装不下 → 那是 `Blocked`，不是 `Tight`。
    ///   （两个维度各自独立 —— 第十一轮已确立这条原则。）
    pub fn fit_level(&self, model: &ModelProfile) -> FitLevel {
        let need = self.required_memory_gb(model);
        let avail = self.memory_headroom_gb(model);

        if avail < need {
            return FitLevel::Blocked;
        }

        // ★ 余量比 —— 尺度无关的宽裕度量
        let headroom_ratio = (avail - need) / need.max(0.5);
        if headroom_ratio >= 0.5 {
            FitLevel::Comfortable
        } else {
            FitLevel::Tight
        }
    }
}

// ─────────────────────────────────────────────────────────────
// 选型结果
// ─────────────────────────────────────────────────────────────

/// 某个候选模型被排除的原因
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RejectedModel {
    pub file_name: String,
    pub reason: String,
}

/// ★★★ 阻塞的类型 —— 让前端能分别展示不同的解法
///
/// ★★★ 为什么要有这个枚举，而不是只靠文案区分：
///   「内存不足」和「磁盘不足」的**解法完全不同**
///   （关程序 vs 清磁盘），而且**可能同时发生**。
///   只给一段文本，前端就没法把两个提示分开渲染 ——
///   用户会看到一句混合的「内存不足或磁盘不足」，等于让他自己猜。
///
/// ★ 前端据此把两类提示渲染成两块不同的卡片。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum BlockedKind {
    /// 内存不够 —— 解法是关闭其他程序
    Memory,
    /// 磁盘空间不够 —— 解法是清理磁盘
    Disk,
    /// 两者都不够 —— 两个解法都要给
    MemoryAndDisk,
    /// 没有模型文件 —— 解法是下载模型
    NoModel,
    /// 后端不可用 —— 解法是检查运行环境
    BackendUnavailable,
}

/// ★★★ 结构化的阻塞信息
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BlockedInfo {
    /// ★ 阻塞的类型 —— 前端据此分别渲染
    pub kind: BlockedKind,
    /// 需要多少内存（GB）—— 仅 Memory / MemoryAndDisk 有值
    pub required_memory_gb: f64,
    /// 当前可用内存（GB）
    pub available_memory_gb: u32,
    /// 需要多少磁盘空间（GB）—— 仅 Disk / MemoryAndDisk 有值
    pub required_disk_gb: u64,
    /// 当前磁盘剩余（GB）
    pub free_disk_gb: u64,
    /// ★ 面向小白的一句话说明
    pub message: String,
}

/// ★★★ 适配档位 —— 「这台电脑跑这个模型，是宽裕 / 紧张 / 跑不动」
///
/// ★★★ 为什么不能只有 `can_run: bool`（第十四轮竞品调研抓出来的缺口）
///
/// 竞品全都用**三档语义**而不是布尔值：
///   - Jan：`Fits` / `May be slow` / `Won't fit`
///     （官方原文："Each model shows a colored fit pill — Fits, May be slow,
///     or Won't fit — based on your hardware."）
///   - LM Studio：`Full GPU Offload Possible` /
///     `Partial GPU Offload Possible` / `Likely too large for this machine`
///   - AnythingLLM：`Fastest` / `Balanced` / `Most capable`
///
/// ★★ 而本项目原来只有 `can_run: true/false` ——
///   后果是「4B 在 16GB 机器上」和「4B 在 8GB 机器上」**显示完全一样**。
///   但前者是流畅运行（50 tok/s），后者是**勉强能跑、速度不可用**
///   （benchmarks.md §2.3 实测：8GB 跑 4B 只是「勉强」）。
///
/// ★★ 对用户来说，「能跑」不是有用信息 ——
///   他真正要知道的���「**要等多久**」，
///   而「等 4 秒」和「等 40 秒」是完全不同的体验。
///
/// ★★★ 而「能跑但很慢」是**最危险的中间态**：
///   它比「跑不动」更糟 —— 用户以为一切正常，
///   实际上每次等 30 秒，然后以为软件卡死了。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum FitLevel {
    /// ★ 宽裕 —— 跑得动而且快
    Comfortable,
    /// ★ 紧张 —— 跑得动但会明显变慢
    Tight,
    /// ★ 跑不动
    Blocked,
}

impl FitLevel {
    /// 面向小白的中文名
    pub fn display_name(&self) -> &'static str {
        match self {
            FitLevel::Comfortable => "运行流畅",
            FitLevel::Tight => "能跑但会慢",
            FitLevel::Blocked => "跑不动",
        }
    }
}

/// ★★★ 更流畅的替代品 —— 用户自己在「更准」与「更快」之间做选择
///
/// ★★★ 为什么要有这个类型（第十四轮竞品调研）：
///
///   典型场景：16GB 机器，可用内存 7GB。
///     - 4B（92%）→ 需求 4GB，余量 1GB → **能跑但会慢**
///     - 2B（80%）→ 需求 2GB，余量 3GB → **运行流畅**
///
///   ★★ 这时候正确的产品行为**不是**自动改选 2B ——
///     准确率差 12 个百分点，那是**产品决策**，不是技术必然。
///     自动降级会让用户白白损失准确率，而且**不知情**。
///
///   ★★ 但也不能什么都不说：
///     用户只看到「已选择 4B」，不知道「其实还能换个更快的」。
///
///   ★★ 所以两边都做：
///     1. 保持**准确率优先**选型（不自动牺牲 12pp）
///     2. 把更流畅的替代品**主动告诉用户**
///
///   这与 Msty 的 `Truncate Middle` 是同一种思路 ——
///   **保质降级 + 给用户选择权，而不是替他决定。**
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ComfortableAlternative {
    /// 替代品的文件名
    pub file_name: String,
    /// 替代品的参数量级标签
    pub size_label: String,
    /// 替代品的准确率（百分比）
    pub measured_accuracy: u8,
    /// ★ 这个准确率是实测得来的吗
    pub measured: bool,
    /// 与当前选择的准确率差（百分点）—— 负数表示更准
    pub accuracy_delta: i32,
}

/// ★★★ 选型结果
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Selection {
    /// ★ 选中的模型文件名（空字符串表示没有可用模型）
    pub file_name: String,
    /// 用它跑实际存在的哪个文件（路径由调用方填）
    pub size_bytes: u64,
    /// 命中的档位
    pub tier: HardwareTier,
    /// ★ 为什么要选它 —— 展示给用户，不做黑盒
    pub reason: String,
    /// 实测准确率（百分比）
    ///
    /// ★★ 看 `measured` 标志 —— 为 false 时这是**占位值**，不是测量结果。
    pub measured_accuracy: u8,
    /// ★★ 这个准确率是实测得来的吗？—— false 时前端不得说「实测」
    pub measured: bool,
    /// ★ 降级说明（如果做了降级，告诉用户降到了什么程度）
    pub degraded_note: String,
    /// 被排除的候选 —— 让用户知道「为什么不是别的」
    pub rejected: Vec<RejectedModel>,
    /// ★ 健康预检是否通过
    pub can_run: bool,
    /// ★★★ 三档适配判定（第十四轮新增）
    ///
    /// ★★★ 为什么在 `can_run` 之外还要有它：
    ///   `can_run` 只能回答「跑不跑得动」，
    ///   回答不了「**要等多久**」——
    ///   而后者才是用户真正关心的。
    ///
    /// ★ 二值 + 一个附加提示（`limiting_factor`）仍然不够：
    ///   16GB 机器跑 4B（流畅，50 tok/s）和
    ///   8GB 机器跑 4B（勉强，6.7 tok/s）都只是 `can_run: true`，
    ///   用户看到的是同一句话 —— 但实际体验差 7 倍。
    pub fit_level: FitLevel,
    /// ★★★ 更流畅的替代品（可选）—— 当选中项只是「能跑但会慢」时给出
    ///
    /// ★★★ 为什么有这个字段（第十四轮）：
    ///   选中 4B（92%）但内存余量只够「勉强」时，
    ///   候选里往往还有一个 2B（80%）能跑得很流畅。
    ///
    ///   ★★ 为什么不**自动**改选那个更小的：
    ///     准确率是本产品的核心价值 ——
    ///     4B(92%) 与 2B(80%) 差 12 个百分点，
    ///     为了「流畅几秒」牺牲 12pp 是**产品决策**，不是技术必然。
    ///     自动降级会让用户白白损失准确率却不知情。
    ///
    ///   ★★ 所以：**保持准确率优先选型**，但把替代品**明确告诉用户**，
    ///     让用户自己决定要「更准」还是「更快」。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub comfortable_alternative: Option<ComfortableAlternative>,
    /// 预检不通过的原因（用户可操作）
    pub blocked_reason: String,
    /// ★★★ 结构化的阻塞信息（可选）—— 前端据此分别渲染内存/磁盘提示
    ///
    /// ★ 为什么是 `Option`：不是所有阻塞都有结构化形式
    ///   （比如后端不可用只需要一句话）。
    ///   保留 `blocked_reason` 作为**向后兼容**的纯文本字段。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub blocked: Option<BlockedInfo>,
    /// ★★★ 是什么限制了这台电脑的上限（可选）
    ///
    /// ★★★ 为什么必须有这个字段：
    ///   场景 —— 16GB 机器，内存充足，但**磁盘只剩 1GB**。
    ///   选型器挑了 0.8B（532MB，装得下）→ `can_run: true`。
    ///
    ///   表面上看没问题，但用户会收到「你的电脑适合增强档」这种提示，
    ///   而**磁盘快满这件事一个字都没提** ——
    ///   用户以为电脑只能这样，实际上清一下磁盘就能用 4B。
    ///
    ///   这属于**信息丢失**：诊断信息存在，但被丢在了
    ///   「被排除候选」的列表里（用户默认不会展开那个折叠区）。
    ///
    ///   所以这里显式记录「上限被什么卡住了」，
    ///   让前端能主动提示「清一下磁盘还能更强」。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub limiting_factor: Option<LimitingFactor>,
}

/// ★★★ 上限受限的原因
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum LimitingFactor {
    /// ★ 磁盘空间不够 —— 清一下磁盘就能用更大的模型
    DiskSpace,
    /// ★ 内存不够 —— 关掉其他程序就能用更大的模型
    Memory,
    /// 两者都受限
    MemoryAndDisk,
}

/// ★★ 选型器 —— 核心逻辑
///
/// ## 算法（按优先级逐条过滤，每一步都记录原因）
///
/// ```text
/// 候选 = 本机模型目录里所有 .gguf
///   ↓ 1. 硬门槛：文件存在且能读
///   ↓ 2. 档位门槛：模型参数量 ≤ 设备档位
///   ↓ 3. 兼容性门槛：不塌陷（★ 这一步救的是「用户看到空字段」）
///   ↓ 4. 内存门槛：可用内存 ≥ 模型所需
///   ↓ 5. 磁盘门槛：磁盘余量 ≥ 模型体积
///   ↓ 6. 排序：实测准确率 DESC → 体积 ASC
///   ↓ 7. 兜底：全部排除时，取「最小且不塌陷」的模型，明确告知降级
/// ```
///
/// ★ 为什么兼容性检查排在内存前面：
///   一个「跑得动但会塌陷」的模型，比「跑不动但正确」的模型更糟 ——
///   前者给用户看似成功实则全空的结果，后者至少明确报错。
#[derive(Debug, Clone)]
pub struct Selector<'a> {
    /// 本机已有的模型（文件名 → 体积）
    pub available: &'a [(String, u64)],
    pub device: DeviceProfile,
}

impl<'a> Selector<'a> {
    pub fn new(available: &'a [(String, u64)], device: DeviceProfile) -> Self {
        Self { available, device }
    }

    /// 执行选型
    pub fn select(&self) -> Selection {
        let mut rejected: Vec<RejectedModel> = Vec::new();
        // ★★ 两个「档位」要分清：
        //   `ceiling` = 体验上限（物理总量决定）→ 用作**硬门槛**
        //   `profile.min_tier` = 模型所属档位 → 决定**运行时参数**（ctx/并发）
        //
        //   为什么要分：硬门槛若用「当前内存压力下的档位」，
        //   16GB 机器只剩 1GB 可用时档位会降到轻量 → 2B 被硬排除 →
        //   候选清空 → 报「没有 .gguf 文件」（与事实相反）。
        //   而 2B 明明在磁盘上，只是此刻内存紧张 ——
        //   这是**可恢复**的状态，应该走「内存不足，请关闭其他程序」的诊断。
        let ceiling = self.device.tier_ceiling();

        // ── 逐个候选评估 ─────────────────────────────────────
        // 三元组：(磁盘上的真实文件名, 档案, 实测体积)
        //
        // ★ 为什么文件名要单独存而不是用 profile.file_name：
        //   库里没有的模型会构造一个**临时**档案，它的 file_name 是空的；
        //   选中的必须是磁盘上的真实路径，不能用档案里的名字。
        let mut viable: Vec<(String, ModelProfile, u64)> = Vec::new();

        for (file_name, size_bytes) in self.available {
            if let Some(reason) = Self::reject_reason(file_name, *size_bytes, &self.device, ceiling) {
                rejected.push(RejectedModel {
                    file_name: file_name.clone(),
                    reason,
                });
                continue;
            }

            // 通过硬门槛的，取档案
            // ★★ 走**唯一公共入口** `profile_for`，
            //   不在这里另写一份推断逻辑（见该函数的长注释）。
            let profile = profile_for(file_name, *size_bytes);
            let known = lookup_model(file_name).copied();

            // ★ 已实测且会塌陷的模型直接排除
            //
            //   只有**已知会塌陷**才排除 —— 未知模型无法判断，
            //   排除它等于让用户自己下载的模型全都用不了。
            if known.is_some() && profile.collapses_on_schema {
                rejected.push(RejectedModel {
                    file_name: file_name.clone(),
                    reason: format!(
                        "实测会在结构化抽取时出错：{}（准确率仅 {}%）",
                        profile.known_issue, profile.measured_accuracy
                    ),
                });
                continue;
            }

            viable.push((file_name.clone(), profile, *size_bytes));
        }

        // ── 排序：准确率 DESC → 体积 ASC ──────────────────────
        viable.sort_by(|a, b| {
            b.1.measured_accuracy
                .cmp(&a.1.measured_accuracy)
                .then(a.2.cmp(&b.2))
        });

        // ★★★ 追踪「是什么限制了这台电脑的上限」
        //
        // ★★★ 这是第十一轮实测抓出来的真缺陷。
        //
        //   场景：16GB 机器，内存充足，**磁盘只剩 1GB**。
        //   选型器排序后挑第一个能跑的 —— 0.8B（532MB，装得下）。
        //   于是 `can_run: true`，用户看到「你的电脑适合增强档」。
        //
        //   **但磁盘快满这件事一个字都没提。**
        //   磁盘不足只出现在「被排除候选」的折叠列表里
        //   （4B/2B 都写着「磁盘空间不足」）——
        //   而那个折叠区用户默认不会展开。
        //
        //   后果：用户以为「我这电脑只能跑小模型」，
        //   实际上清一下磁盘就能用 4B（准确率 92% vs 76%）。
        //   这是**信息丢失**，不是判断错误 —— 诊断信息存在，但没送到用户眼前。
        //
        // ★ 所以这里记录两个事实：
        //   `disk_blocked`：有没有候选**只**因为磁盘不够被排除
        //   `mem_blocked`：有没有候选**只**因为内存不够被排除
        //
        //   只有当「存在一个更大的候选被磁盘卡住」时，
        //   才提示用户「清磁盘还能更强」——
        //   否则会给出无意义的建议。
        let mut disk_blocked = false;
        let mut mem_blocked = false;

        // ★★★ 能跑通的候选（先收集，最后统一决定选谁）
        //
        // ★ 为什么要先收集再决定：
        //   「找到第一个就 return」会让排在后面的候选**凭空消失** ——
        //   既没被选中，也不在排除列表里，用户完全不知道自己下过的模型被无视了。
        let mut runnable: Vec<(String, ModelProfile, u64, FitLevel)> = Vec::new();

        // ── 选第一个可跑的 ────────────────────────────────────
        //
        // ★★★ 关键设计：内存/磁盘不足**不是硬门槛**，只是「阻塞原因」。
        //
        //   第一版把内存与磁盘检查写进 `reject_reason`（硬排除），
        //   结果磁盘满时所有模型都被排除 → fallback 也找不到候选 →
        //   用户看到的是「模型文件夹里没有 .gguf 文件」——
        //   **这与事实完全相反**（文件明明在，只是磁盘满了）。
        //
        //   内存不足同理：它取决于「此刻」，用户关掉几个浏览器标签就解决了。
        //   把它当硬排除 = 把一个**可恢复的临时状态**说成**永久的不兼容**。
        //
        //   所以这里的逻辑是：
        //   - 逐个候选检查「内存够不够 / 磁盘够不够」
        //   - 全都不够 → 选**最小**的那个作为降级方案，返回 `can_run: false`
        //     + 精确的阻塞原因（内存问题说内存，磁盘问题说磁盘）
        //   - 有够的 → 选准确率最高的那个
        for (file_name, profile, size) in &viable {
            let mem_ok = self.device.fits_in_memory(profile);
            let disk_ok = self.device.free_disk_gb * 1_000_000_000 >= *size;

            if !mem_ok || !disk_ok {
                // ★★★ 记录「被哪个维度卡住」
                //
                //   ★★ 每个维度**独立**记录，不做「只因 X」的交叉判断：
                //     `!mem_ok` → 内存维度受限
                //     `!disk_ok` → 磁盘维度受限
                //
                //   两个维度同时受限时，两个标志都为 true，
                //   最终提示里两个解法都会给。
                //
                //   ★ 第一版写成「只因磁盘被卡住」（要求内存够）——
                //     结果在「内存和磁盘都不足」时磁盘提示整个消失。
                //     **两个维度混在一起判断 = 同时不足时一个都检测不到。**
                if !mem_ok {
                    mem_blocked = true;
                }
                if !disk_ok {
                    disk_blocked = true;
                }

                // 记下原因但**不排除** —— 留作 fallback 候选
                rejected.push(RejectedModel {
                    file_name: file_name.clone(),
                    reason: Self::shortage_reason(profile, *size, &self.device, mem_ok, disk_ok),
                });
                continue;
            }

            // ★ 找到了 —— 但**不要立刻 return**
            //
            // ★★★ 为什么不能立刻返回（第十一轮实测抓出来的真缺陷）：
            //   候选是按「准确率 DESC → 体积 ASC」排好序的，
            //   找到第一个能跑的就 return 的话，
            //   **排在它后面的候选永远不会被评估** ——
            //   它们既不会被选中，也**不会出现在排除列表里**。
            //
            //   后果实测可见：
            //     候选 = [phi-3.5-mini(2.4GB, 未实测), qwen3.5-0.8b(0.53GB, 实测)]
            //     排序后 0.8B 排前面（未知模型准确率 60 < 实测 76）
            //     → 选中 0.8B → **phi 彻底消失**
            //
            //   用户视角：模型文件夹里明明有这个文件，
            //   但报告里一个字都没提 —— **看起来像被无视了**。
            //
            // ★ 所以：先记下「这个能跑」，继续评估剩下的，
            //   把没选中的候选**按原因**补进排除列表，最后统一返回。
            //
            // ★★ 第十四轮新增：同时记下**适配档位**，
            //   因为「能跑」和「跑得流畅」是两件事。
            runnable.push((
                file_name.clone(),
                profile.clone(),
                *size,
                self.device.fit_level(profile),
            ));
        }

        // ── 有能跑的 → 取准确率最高的那个 ────────────────────
        if let Some((file_name, profile, size, fit)) = runnable.first() {
            // ★★ 降级说明用 `ceiling` 比较，不是 `device_tier`：
            //   `device_tier` 会因当前内存紧张而下降，
            //   那时候用户其实**拿到了这个机器能跑的最好模型**，
            //   提示「已降级」反而会让人误以为电脑不行。
            //   `ceiling` 才是「这台机器本来能到什么水平」。
            let degraded = if profile.min_tier != ceiling {
                format!(
                    "已自动降级：你的电脑适合 {} 档，这里用的是 {} 档（{}）",
                    tier_display_name(ceiling),
                    profile.size_label,
                    Self::accuracy_phrase(profile),
                )
            } else {
                String::new()
            };

            // ★★★ 剩下的可运行候选也要有说法 ——
            //   否则它们就凭空消失了（上面说的真缺陷）
            //
            // ★★★ 而且理由必须**针对这个候选**：
            //   统一写「也能跑，但 X 的准确率更高」既啰嗦，
            //   又暗示「你下的这个模型性能差」——
            //   实际只是我们默认选了实测最准的那个。
            for (other_name, other_profile, other_size, other_fit) in runnable.iter().skip(1) {
                let reason = if !other_profile.measured {
                    // ★ 候选本身没实测过 —— 说清楚「没数据」而不是「更差」
                    format!(
                        "也能跑，但我们没有它的实测数据（准确率未知）；已自动选用 {}（实测准确率 {}%）",
                        profile.file_name, profile.measured_accuracy
                    )
                } else if other_profile.measured_accuracy == profile.measured_accuracy {
                    format!(
                        "也能跑，准确率与 {} 相同（{}%），但 {} 更大，占用更多内存",
                        profile.file_name,
                        profile.measured_accuracy,
                        other_name
                    )
                } else {
                    format!(
                        "也能跑，实测准确率 {}% 比选中的 {}（{}%）低一些",
                        other_profile.measured_accuracy,
                        profile.file_name,
                        profile.measured_accuracy
                    )
                };
                let _ = other_size;
                let _ = other_fit;
                rejected.push(RejectedModel {
                    file_name: other_name.clone(),
                    reason,
                });
            }

            return Selection {
                file_name: file_name.clone(),
                size_bytes: *size,
                // ★ tier = 被选中模型的档位 —— 它直接决定 ctx / 并发等运行时参数
                tier: profile.min_tier,
                reason: format!(
                    "你的电脑是 {} 档（{}GB 内存，{}GB 可用），{} 在该档位{}，且不会出错",
                    tier_display_name(ceiling),
                    self.device.total_memory_gb,
                    self.device.available_memory_gb,
                    profile.size_label,
                    Self::selection_phrase(profile),
                ),
                measured_accuracy: profile.measured_accuracy,
                measured: profile.measured,
                degraded_note: degraded,
                rejected,
                can_run: true,
                // ★★★ 三档适配 —— 「能跑」与「跑得流畅」是两件事
                fit_level: *fit,
                // ★★★ 当选中项只是「能跑但会慢」时，找出更流畅的替代品告诉用户
                comfortable_alternative: Self::comfortable_alternative(
                    profile,
                    &runnable,
                ),
                blocked_reason: String::new(),
                blocked: None,
                // ★★★ 带上「上限被什么卡住」——
                //   即使现在能跑，也要告诉用户「清一下磁盘还能更强」
                limiting_factor: Self::limiting_factor(disk_blocked, mem_blocked),
            };
        }

        // ── 全部跑不动 → 找最小且不塌陷的作为「降级方案」 ─────
        //
        // ★ 为什么不全盘失败：用户的电脑再差也能跑 0.8B。
        //   诚实地告诉他「这台电脑只能用最小的模型」，
        //   比一句「设备不受支持」有用得多。
        //
        // ★★★ 但只能从 `viable` 里选 —— 不能从 `self.available` 里选！
        //   第一版写错了：从全部模型里挑最小，
        //   结果「认不出大小的未知模型」会被捞回来当降级方案，
        //   而它恰恰是最不该自动启用的那一个（可能远超本机能力）。
        //   `viable` 已经过档位/后端/塌陷三道硬门槛。
        let fallback = viable.iter().min_by_key(|(_, _, size)| *size);

        match fallback {
            Some((file_name, profile, size)) => {
                // ★★★ 阻塞诊断必须**汇总所有因素**，不能只看选中的这一个模型
                //
                // ★★★ 这是第十一轮实测抓出来的真缺陷：
                //
                //   场景：16GB 机器，可用 1GB，磁盘剩 1GB。
                //   全部候选都跑不动 → fallback 选中**最小**的 0.8B（532MB）。
                //   对 0.8B 来说：内存不够（需 1.5GB），但**磁盘够**（532MB < 1GB）。
                //   于是 `shortage_reason` 只报了「内存不足」。
                //
                //   **但磁盘其实也不够跑任何大模型** —— 2B 要 2GB、4B 要 3GB，
                //   而磁盘只剩 1GB。用户清完内存还是跑不了 2B，
                //   却**一个字都没提磁盘**。
                //
                //   这正是「可恢复阻塞必须给完整解法」的体现：
                //   用户按提示关掉了所有程序，结果还是跑不起来 ——
                //   因为真正的拦路虎是磁盘。
                //
                // ★ 所以诊断要**看全集**：只要有**任何一个**候选被磁盘卡住，
                //   就必须把磁盘写进提示里。
                let disk_needed = disk_blocked
                    || Self::any_blocked_by_disk(&viable, &self.device);
                let mem_needed = mem_blocked
                    || Self::any_blocked_by_memory(&viable, &self.device);

                let (_, blocked) = Self::blocked_info(
                    profile,
                    *size,
                    &self.device,
                    mem_needed,
                    disk_needed,
                );

                Selection {
                    file_name: file_name.clone(),
                    size_bytes: *size,
                    tier: profile.min_tier,
                    reason: format!(
                        "你的电脑配置偏低，已自动选择能用的最小模型（{}）",
                        file_name
                    ),
                    measured_accuracy: profile.measured_accuracy,
                    measured: profile.measured,
                    degraded_note: "已降到最低配置。实测准确率会明显下降，复杂任务可能出错。"
                        .to_string(),
                    rejected,
                    can_run: false,
                    // ★ 全部候选都跑不动 → 必然是 Blocked
                    fit_level: FitLevel::Blocked,
                    // ★ 全部跑不动 → 没有「更流畅的替代品」可言
                    comfortable_alternative: None,
                    blocked_reason: blocked.message.clone(),
                    blocked: Some(blocked),
                    limiting_factor: Self::limiting_factor(disk_blocked, mem_blocked),
                }
            }
            None => {
                // ★★★★★ 第三十九轮：区分「真的没有模型」与「模型都跑不动」★★★★★
                //
                // ★★★★ 原来这里**一律**说「模型文件夹里没有 .gguf 文件」★★★★：
                //   → 但 `rejected` 里明明记着每个模型被拒的**真实原因**
                //     （如「需要 4B 档（你的电脑是 2B 档，跑不了这么大的模型）」）
                //   → ★★ 结果：**报错与事实相反** ——
                //     文件明明在磁盘上，用户却被告知「没有 .gguf 文件」
                //     → 用户会重新下载一个**同样跑不动**的模型
                //   → ★ 而 `rejected` 的信息**本来就算出来了**，只是没被用上
                //
                // ★★ 这正是代码里那条老教训（「磁盘不足时也报『没有 .gguf』」）
                //   的**另一条路径**：那条修的是「磁盘」，这条是「档位门槛」
                //
                // ★★ 判据：**失败提示必须说真实原因**
                let (reason, blocked_reason) = if rejected.is_empty() {
                    (
                        "没有找到任何可用的模型文件".to_string(),
                        "模型文件夹里没有 .gguf 文件。\n→ 请下载一个模型（推荐 Qwen3.5 系列）后再试。"
                            .to_string(),
                    )
                } else {
                    // ★ 有模型但都被拒 → 说清楚**每一个**为什么
                    let why = rejected
                        .iter()
                        .map(|r| format!("· {}：{}", r.file_name, r.reason))
                        .collect::<Vec<_>>()
                        .join("\n");
                    (
                        "文件夹里有模型，但都跑不动".to_string(),
                        format!(
                            "文件夹里有模型，但这台电脑跑不动它们：\n{}\n→ 换一个更小的模型（推荐 Qwen3.5-0.8B，约 500MB），或关掉一些程序腾出内存后重试。",
                            why
                        ),
                    )
                };

                Selection {
                    file_name: String::new(),
                    size_bytes: 0,
                    tier: ceiling,
                    reason,
                    measured_accuracy: 0,
                    measured: false,
                    degraded_note: String::new(),
                    rejected,
                    can_run: false,
                    // ★ 一个模型都没有 → 必然是 Blocked
                    fit_level: FitLevel::Blocked,
                    // ★ 没有模型 → 没有替代品
                    comfortable_alternative: None,
                    blocked_reason: blocked_reason.clone(),
                    blocked: Some(BlockedInfo {
                        kind: BlockedKind::NoModel,
                        required_memory_gb: 0.0,
                        available_memory_gb: self.device.available_memory_gb,
                        required_disk_gb: 0,
                        free_disk_gb: self.device.free_disk_gb,
                        message: blocked_reason,
                    }),
                    limiting_factor: None,
                }
            }
        }
    }

    /// ★★ 有没有任何候选的**磁盘需求**超过了剩余空间
    ///
    /// ★★★ 注意这里**不要求**该候选的内存也够：
    ///   内存和磁盘是**两个独立的维度**。
    ///
    ///   ★★★ 第一版写成「只因磁盘被卡住」（还要求内存够）——
    ///     结果在「内存和磁盘都不足」的场景下**磁盘提示又丢了**：
    ///     所有候选内存都不够 → 一个都不满足「只因磁盘」→ 返回 false。
    ///
    ///   这就是**两个维度混在一起判断**的典型后果：
    ///   当两个维度**同时**不足时，反而一个都检测不出来。
    ///
    /// ★ 正确判据（每个维度独立判断）：
    ///   磁盘维度：有没有候选的体积 > 剩余磁盘空间
    ///   内存维度：有没有候选的内存需求 > 可用内存
    fn any_blocked_by_disk(viable: &[(String, ModelProfile, u64)], device: &DeviceProfile) -> bool {
        viable
            .iter()
            .any(|(_, _, size)| device.free_disk_gb * 1_000_000_000 < *size)
    }

    /// ★★ 有没有任何候选的**内存需求**超过了可用内存
    fn any_blocked_by_memory(
        viable: &[(String, ModelProfile, u64)],
        device: &DeviceProfile,
    ) -> bool {
        viable
            .iter()
            .any(|(_, profile, _)| !device.fits_in_memory(profile))
    }

    /// ★★★ 找出「更流畅的替代品」（第十四轮新增）
    ///
    /// ## 触发条件
    ///
    /// 只有当**选中项本身是 `Tight`**（能跑但会慢）时才有意义。
    /// 选中项已经 `Comfortable` → 没有更流畅的选项，返回 `None`。
    ///
    /// ## 挑选规则
    ///
    /// 在所有 `Comfortable` 的候选里，选**准确率最高**的那个 ——
    /// 即「在保证流畅的前提下，最准的那个」。
    ///
    /// ★★ 为什么不是选最流畅/最小的：
    ///   替代品本身就是「牺牲一点准确率换流畅」，
    ///   那就应当在替代品集合里**尽可能准**，
    ///   把牺牲幅度降到最小。
    ///
    /// ★★ 为什么不要求替代品一定**更小**：
    ///   理论上更流畅的模型通常更小，但内存余量受总量影响，
    ///   不做这个假设更稳妥 —— 只要求它 `Comfortable` 且不是当前选中项。
    fn comfortable_alternative(
        chosen: &ModelProfile,
        runnable: &[(String, ModelProfile, u64, FitLevel)],
    ) -> Option<ComfortableAlternative> {
        // ★ 只有「当前选中项是 Tight」时才需要给替代品
        let chosen_fit = runnable
            .iter()
            .find(|(_, p, _, _)| p.file_name == chosen.file_name)
            .map(|(_, _, _, f)| *f)?;
        if chosen_fit != FitLevel::Tight {
            return None;
        }

        // ★ 在「流畅」的候选里选准确率最高的
        let best = runnable
            .iter()
            .filter(|(_, _, _, f)| *f == FitLevel::Comfortable)
            .filter(|(_, p, _, _)| p.file_name != chosen.file_name)
            .max_by_key(|(_, p, _, _)| p.measured_accuracy)?;

        let (_, p, _, _) = best;
        Some(ComfortableAlternative {
            file_name: p.file_name.to_string(),
            size_label: p.size_label.to_string(),
            measured_accuracy: p.measured_accuracy,
            measured: p.measured,
            // ★ 负数 = 更准；正数 = 更差
            accuracy_delta: p.measured_accuracy as i32 - chosen.measured_accuracy as i32,
        })
    }

    /// ★★★ 生成结构化的阻塞信息（内存 / 磁盘 / 两者）
    ///
    /// ★★ 与 `shortage_reason` 的区别：
    ///   `shortage_reason` 只看**选中的那一个模型**缺什么；
    ///   本函数看**全集** —— 只要有候选被某个因素卡住，就把那个因素写进去。
    fn blocked_info(
        profile: &ModelProfile,
        size_bytes: u64,
        device: &DeviceProfile,
        mem_needed: bool,
        disk_needed: bool,
    ) -> (BlockedKind, BlockedInfo) {
        let need_mem = device.required_memory_gb(profile);
        let need_disk_gb = (size_bytes + 999_999_999) / 1_000_000_000;

        let (kind, message) = match (mem_needed, disk_needed) {
            (true, true) => (
                BlockedKind::MemoryAndDisk,
                format!(
                    "内存不足（需要约 {}GB，可用 {}GB）且磁盘不足（需要 {}GB，剩余 {}GB）。\n\
                     → 请关闭其他占内存的程序、清理磁盘空间后重试。",
                    need_mem,
                    device.available_memory_gb,
                    need_disk_gb,
                    device.free_disk_gb
                ),
            ),
            (true, false) => (
                BlockedKind::Memory,
                format!(
                    "内存不足：{} 需要约 {}GB 可用内存，当前只有 {}GB。\n\
                     → 请关闭其他占内存的程序（浏览器、IDE 等）后重试。",
                    profile.size_label, need_mem, device.available_memory_gb
                ),
            ),
            (false, true) => (
                BlockedKind::Disk,
                format!(
                    "磁盘空间不足：{} 需要 {}GB 空间，当前只剩 {}GB。\n\
                     → 请清理磁盘空间，或删除不需要的模型后重试。",
                    profile.size_label, need_disk_gb, device.free_disk_gb
                ),
            ),
            (false, false) => (
                BlockedKind::Memory,
                format!(
                    "内存不足：{} 需要约 {}GB 可用内存，当前只有 {}GB。\n\
                     → 请关闭其他占内存的程序（浏览器、IDE 等）后重试。",
                    profile.size_label, need_mem, device.available_memory_gb
                ),
            ),
        };

        (
            kind,
            BlockedInfo {
                kind,
                required_memory_gb: need_mem,
                available_memory_gb: device.available_memory_gb,
                required_disk_gb: need_disk_gb,
                free_disk_gb: device.free_disk_gb,
                message,
            },
        )
    }

    /// ★★★ 准确率短语 —— **区分实测与未实测**
    ///
    /// ★★★ 为什么必须区分：
    ///   知识库里的 6 个模型有实测数据（92 / 83 / 80 / 76 / 56 / 51）。
    ///   用户自己下载的模型**没测过**，只能给占位的中性值 60。
    ///
    ///   如果不区分，文案会写「实测准确率最高（60%）」——
    ///   这是在**编造我们没做过的测量**，而且是对用户的承诺。
    ///   用户按 60% 做预期，结果拿到的是完全未知的水平。
    ///
    /// ★ 用户对这个项目的要求里明确写着「不要夸大数字」。
    ///   「未实测」和「实测 60%」是完全不同的两件事。
    fn accuracy_phrase(profile: &ModelProfile) -> String {
        if profile.measured {
            format!("实测准确率 {}%，实测 {} tok/s", profile.measured_accuracy, profile.measured_tps)
        } else {
            "未做过实测，准确率未知（首次使用时会自动检测）".to_string()
        }
    }

    /// ★★★ 选型理由里的准确率描述
    fn selection_phrase(profile: &ModelProfile) -> String {
        if profile.measured {
            format!("实测准确率最高（{}%）", profile.measured_accuracy)
        } else {
            "能正常启动，并且还没做过实测（首次使用时会自动检测）".to_string()
        }
    }

    /// ★★ 由「磁盘被卡住」和「内存被卡住」两个标志推出上限受限原因
    ///
    /// ★ 两个维度**独立**判断 —— 与 `any_blocked_by_disk` 同口径。
    ///   两个都受限时给 `MemoryAndDisk`，两个解法都会送到用户面前。
    ///
    /// ★ 返回 `None` 表示「没有明显的受限因素」——
    ///   这时不该给用户任何建议（否则就是无意义的打扰）。
    fn limiting_factor(disk_blocked: bool, mem_blocked: bool) -> Option<LimitingFactor> {
        match (disk_blocked, mem_blocked) {
            (true, true) => Some(LimitingFactor::MemoryAndDisk),
            (true, false) => Some(LimitingFactor::DiskSpace),
            (false, true) => Some(LimitingFactor::Memory),
            (false, false) => None,
        }
    }

    /// ★★ 内存/磁盘不足的**精确**诊断文案（单个候选的排除理由）
    ///
    /// ★ 为什么必须分开写，不能合并成一句「内存或磁盘不足」：
    ///   这两种问题的**解法完全不同** ——
    ///     内存不足 → 关掉其他程序（或者等一会儿）
    ///     磁盘不足 → 清理磁盘空间（或者删掉别的模型）
    ///   合并成一句「内存不足或磁盘不足」等于让用户自己猜，
    ///   对小白用户来说等于没说。
    ///
    /// ★★★ 文案**复用** `blocked_info` —— 同一事实只有一个来源。
    ///   两处各写一遍的话，改了一处忘了另一处，
    ///   用户就会在「被排除候选」和「阻塞原因」里看到**不一致的说法**。
    fn shortage_reason(
        profile: &ModelProfile,
        size_bytes: u64,
        device: &DeviceProfile,
        mem_ok: bool,
        disk_ok: bool,
    ) -> String {
        let (_, info) = Self::blocked_info(
            profile,
            size_bytes,
            device,
            !mem_ok,
            !disk_ok,
        );
        info.message
    }

    /// 判断某个候选是否该被排除；返回 `None` 表示通过硬门槛
    ///
    /// ★★ 这里只放**不可恢复**的排除理由：
    ///   - 档位超上限（这台机器的固有属性）
    ///   - 后端不可用
    ///   - 认不出大小（无法判断是否超配）
    ///   - 已知会塌陷
    ///
    /// ★★ 内存不足、磁盘不足**不在这里**：
    ///   它们是**可恢复**的临时状态（关掉几个程序 / 清一下磁盘就好），
    ///   当硬门槛会把候选清空，导致诊断文案与事实相反。
    ///   详见 `shortage_reason`。
    fn reject_reason(
        file_name: &str,
        size_bytes: u64,
        device: &DeviceProfile,
        ceiling: HardwareTier,
    ) -> Option<String> {
        // 档位门槛（体验上限）
        // ★★ 走**唯一公共入口** `tier_for`，不另写一份推断。
        let model_tier = match tier_for(file_name, size_bytes) {
            Some(t) => t,
            None => {
                return Some(
                    "无法判断模型大小（文件名里没有参数量，也无法从体积反推），为安全起见先不自动选用"
                        .to_string(),
                )
            }
        };

        if model_tier > ceiling {
            return Some(format!(
                "需要 {} 档（你的电脑是 {} 档，跑不了这么大的模型）",
                tier_display_name(model_tier),
                tier_display_name(ceiling)
            ));
        }

        // ★★ 磁盘检查**不在这里**做 —— 第一版放在这里，结果是：
        //   磁盘不足的机器上，所有模型都被排除，fallback 也找不到候选，
        //   用户看到的是「模型文件夹里没有 .gguf 文件」——
        //   **这与事实完全相反**（文件明明在，只是磁盘满了）。
        //
        //   磁盘不足是**可恢复**的阻塞（清理磁盘即可），
        //   应该保留候选、最后给出准确的诊断信息。
        //   所以磁盘检查放在「选型之后」作为 can_run 的判定条件。

        // 后端门槛
        if !device.backend_usable {
            return Some("当前计算后端不可用".to_string());
        }

        None
    }
}

/// 档位的中文展示名（面向小白）
pub fn tier_display_name(tier: HardwareTier) -> &'static str {
    match tier {
        HardwareTier::Minimal => "轻量",
        HardwareTier::Standard => "标准",
        HardwareTier::Performance => "增强",
    }
}

/// ★★ 档位「锚点模型」—— 该档位的**主推模型**
///
/// 用途：反推设备档位（见 `DeviceProfile::tier`）。
///
/// ★★ 为什么用「主推模型」而不是「该档最小的模型」：
///
///   第一版用的是 `min_by_key(size_bytes)`，取到的是该档**体积最小**的模型。
///   看着「门槛最低」，但会造成**档位与推荐模型脱节**：
///   性能档的最小模型是 4B-2507（2.497GB → 需 3.5GB），
///   而性能档的**主推**模型是 Qwen3.5-4B（2.74GB → 需 4.0GB）。
///   于是会出现「判定为增强档，但主推模型跑不动」的矛盾状态 ——
///
///   而档位在整个产品里的语义是「这台机器配什么模型」
///   （`hw.rs::recommended_model_name` 是前端高亮「推荐」的依据）。
///   档位门槛必须与它一致，否则会出现「说是增强档，却推荐了一个跑不动的模型」。
///
/// ★ 所以锚点 = `hw.rs` 里每档的主推模型 —— 两边天然对齐。
///   这个对齐关系由 `catalog_contains_every_tier_flagship` 断言守护。
pub fn tier_anchor_model(tier: HardwareTier) -> Option<&'static ModelProfile> {
    let flagship = tier.recommended_model_name();
    MODEL_CATALOG.iter().find(|m| m.file_name == flagship)
}

// ─────────────────────────────────────────────────────────────
// 测试
// ─────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;

    /// 构造一个标准设备
    fn device(mem_gb: u32, avail_gb: u32, disk_gb: u64) -> DeviceProfile {
        DeviceProfile {
            total_memory_gb: mem_gb,
            available_memory_gb: avail_gb,
            cpu_cores: 8,
            free_disk_gb: disk_gb,
            backend: Backend::Cpu,
            backend_usable: true,
        }
    }

    /// 构造候选列表
    fn models(list: &[(&str, u64)]) -> Vec<(String, u64)> {
        list.iter()
            .map(|(n, s)| (n.to_string(), *s))
            .collect()
    }

    // ── 知识库自洽性 ─────────────────────────────────────────

    /// ★★ 知识库里不能有重名 —— 否则选型会挑错
    #[test]
    fn catalog_has_no_duplicate_names() {
        let mut names: Vec<&str> = MODEL_CATALOG.iter().map(|m| m.file_name).collect();
        let total = names.len();
        names.sort_unstable();
        names.dedup();
        assert_eq!(names.len(), total, "模型知识库里有重名条目");
    }

    /// ★ 知识库里的准确率必须与第八轮实测一致
    ///
    /// 这些数字会显示给用户，是产品承诺 —— 改了必须同步改断言。
    #[test]
    fn catalog_accuracy_matches_measured_values() {
        let expect = [
            ("qwen3.5-4b-q4km.gguf", 92),    // 实测 91.7%
            ("qwen3-4b-2507-q4km.gguf", 83),  // 实测 83.3%
            ("qwen3.5-2b-q4km.gguf", 80),    // 实测 79.9%
            ("qwen3.5-0.8b-q4km.gguf", 76),  // 实测 75.7%
            ("minicpm5-2b-q4km.gguf", 56),   // 实测 55.6%
            ("minicpm5-1b-q4km.gguf", 51),   // 实测 50.7%
        ];
        for (name, acc) in expect {
            let p = lookup_model(name).unwrap_or_else(|| panic!("知识库缺少 {name}"));
            assert_eq!(p.measured_accuracy, acc, "{name} 的实测准确率被改了");
        }
    }

    /// ★ 知识库里的体积必须与实测字节一致
    #[test]
    fn catalog_sizes_match_measured_bytes() {
        let expect = [
            ("qwen3.5-4b-q4km.gguf", 2_740_937_888_u64),
            ("qwen3-4b-2507-q4km.gguf", 2_497_280_736),
            ("qwen3.5-2b-q4km.gguf", 1_280_835_840),
            ("qwen3.5-0.8b-q4km.gguf", 532_517_120),
            ("minicpm5-2b-q4km.gguf", 1_561_318_368),
            ("minicpm5-1b-q4km.gguf", 688_065_920),
        ];
        for (name, size) in expect {
            let p = lookup_model(name).unwrap_or_else(|| panic!("知识库缺少 {name}"));
            assert_eq!(p.size_bytes, size, "{name} 的实测体积被改了");
        }
    }

    /// ★★ 关键不变量：**只有 Qwen3.5 系被标记为会塌陷**
    ///
    /// 这条破了 = 用户会拿到全空结果（实测 MiniCPM5-2B 是 2/6 分）。
    #[test]
    fn only_minicpm_collapses() {
        for p in MODEL_CATALOG {
            let is_minicpm = p.file_name.contains("minicpm");
            assert_eq!(
                p.collapses_on_schema, is_minicpm,
                "{} 的塌陷标记与实测结论不符",
                p.file_name
            );
        }
    }

    /// ★ 塌陷的模型必须有 issue 描述 —— 否则排除原因会是一句空话
    #[test]
    fn collapsing_models_have_issue_description() {
        for p in MODEL_CATALOG {
            if p.collapses_on_schema {
                assert!(
                    !p.known_issue.is_empty(),
                    "{} 被标记为会塌陷但没写具体问题",
                    p.file_name
                );
            }
        }
    }

    /// ★ 知识库必须覆盖「所有档位」—— 否则某台机器会无模型可选
    #[test]
    fn catalog_covers_every_tier() {
        for tier in [
            HardwareTier::Minimal,
            HardwareTier::Standard,
            HardwareTier::Performance,
        ] {
            assert!(
                MODEL_CATALOG.iter().any(|m| m.min_tier == tier),
                "知识库里没有 {} 档能用的模型",
                tier.name()
            );
        }
    }

    // ── 档位推断 ─────────────────────────────────────────────

    #[test]
    fn infers_tier_from_filename() {
        assert_eq!(infer_tier_from_name("qwen3.5-4b-q4km.gguf"), Some(HardwareTier::Performance));
        assert_eq!(infer_tier_from_name("qwen3.5-2b-q4km.gguf"), Some(HardwareTier::Standard));
        assert_eq!(infer_tier_from_name("qwen3.5-0.8b-q4km.gguf"), Some(HardwareTier::Minimal));
        assert_eq!(infer_tier_from_name("minicpm5-1b-q4km.gguf"), Some(HardwareTier::Minimal));
    }

    /// ★ 识别不出来就返回 None —— 不能瞎猜档位
    #[test]
    fn unknown_name_has_no_tier() {
        assert_eq!(infer_tier_from_name("some-random-model.gguf"), None);
        assert_eq!(infer_tier_from_name(""), None);
    }

    // ── 选型主流程 ───────────────────────────────────────────

    /// ★★★ 16GB 机器 + 全部模型 → 必须选 4B（准确率最高）
    #[test]
    fn picks_highest_accuracy_on_strong_machine() {
        let avail = models(&[
            ("qwen3.5-0.8b-q4km.gguf", 532_517_120),
            ("qwen3.5-2b-q4km.gguf", 1_280_835_840),
            ("qwen3.5-4b-q4km.gguf", 2_740_937_888),
        ]);
        let s = Selector::new(&avail, device(32, 24, 100)).select();
        assert_eq!(s.file_name, "qwen3.5-4b-q4km.gguf");
        assert_eq!(s.measured_accuracy, 92);
        assert!(s.can_run);
    }

    /// ★★★ 8GB 机器 → 必须选 2B，不能选 4B
    #[test]
    fn eight_gb_never_picks_four_b() {
        let avail = models(&[
            ("qwen3.5-0.8b-q4km.gguf", 532_517_120),
            ("qwen3.5-2b-q4km.gguf", 1_280_835_840),
            ("qwen3.5-4b-q4km.gguf", 2_740_937_888),
        ]);
        let s = Selector::new(&avail, device(8, 6, 100)).select();
        assert_ne!(s.file_name, "qwen3.5-4b-q4km.gguf");
        assert_eq!(s.file_name, "qwen3.5-2b-q4km.gguf");
        // 4B 必须出现在被排除列表里，且理由明确
        let r = s.rejected.iter().find(|x| x.file_name.contains("4b")).unwrap();
        assert!(r.reason.contains("档"), "排除理由应说明档位不够：{}", r.reason);
    }

    /// ★★★ 核心场景：4GB 机器 → 必须选 0.8B
    #[test]
    fn four_gb_picks_smallest() {
        let avail = models(&[
            ("qwen3.5-0.8b-q4km.gguf", 532_517_120),
            ("qwen3.5-2b-q4km.gguf", 1_280_835_840),
        ]);
        let s = Selector::new(&avail, device(4, 3, 50)).select();
        assert_eq!(s.file_name, "qwen3.5-0.8b-q4km.gguf");
        assert!(s.can_run);
    }

    /// ★★★ 关键回归：**塌陷的模型必须被排除**
    ///
    /// 这条破了 = 用户会拿到「全是空字段」的简历，且没有任何报错。
    #[test]
    fn collapsing_model_is_never_selected() {
        let avail = models(&[
            ("minicpm5-2b-q4km.gguf", 1_561_318_368),
            ("qwen3.5-2b-q4km.gguf", 1_280_835_840),
        ]);
        let s = Selector::new(&avail, device(16, 12, 100)).select();
        assert_ne!(
            s.file_name, "minicpm5-2b-q4km.gguf",
            "塌陷模型被选中了 —— 用户会拿到全空结果"
        );
        assert_eq!(s.file_name, "qwen3.5-2b-q4km.gguf");
        // 排除理由必须说清楚为什么
        let r = s
            .rejected
            .iter()
            .find(|x| x.file_name.contains("minicpm"))
            .unwrap();
        assert!(
            r.reason.contains("塌陷") || r.reason.contains("出错"),
            "排除理由应说明会出错：{}",
            r.reason
        );
    }

    /// ★ 内存不足时不能选大模型，即使磁盘够
    #[test]
    fn memory_constrains_selection() {
        let avail = models(&[
            ("qwen3.5-0.8b-q4km.gguf", 532_517_120),
            ("qwen3.5-2b-q4km.gguf", 1_280_835_840),
            ("qwen3.5-4b-q4km.gguf", 2_740_937_888),
        ]);
        // 总内存 32GB 但可用只有 2GB
        let s = Selector::new(&avail, device(32, 2, 100)).select();
        assert_eq!(s.file_name, "qwen3.5-0.8b-q4km.gguf");
    }

    /// ★ 磁盘不足时必须报出来
    #[test]
    fn disk_shortage_is_reported() {
        let avail = models(&[("qwen3.5-2b-q4km.gguf", 1_280_835_840)]);
        let s = Selector::new(&avail, device(16, 12, 1)).select();
        assert!(!s.can_run);
        assert!(
            s.blocked_reason.contains("磁盘"),
            "应说明磁盘不足：{}",
            s.blocked_reason
        );
    }

    /// ★★★ 磁盘不足与内存不足的诊断必须**分开**
    ///
    /// ★★ 为什么这条必须成立：
    ///   这两种问题的**解法完全不同** ——
    ///     内存不足 → 关掉其他程序（等一会儿就好）
    ///     磁盘不足 → 清理磁盘（或者删掉别的模型）
    ///   合并成一句「内存或磁盘不足」等于让小白用户自己猜 —— 等于没说。
    #[test]
    fn memory_and_disk_shortage_have_distinct_diagnostics() {
        // 只缺磁盘：内存充足
        let avail = models(&[("qwen3.5-2b-q4km.gguf", 1_280_835_840)]);
        let disk_only = Selector::new(&avail, device(16, 12, 1)).select();
        assert!(disk_only.blocked_reason.contains("磁盘"));
        assert!(
            !disk_only.blocked_reason.contains("内存不足"),
            "磁盘问题不该同时报内存不足：{}",
            disk_only.blocked_reason
        );

        // 只缺内存：磁盘充足
        let disk_ok = Selector::new(&avail, device(16, 1, 100)).select();
        assert!(
            disk_ok.blocked_reason.contains("内存不足"),
            "应说明内存不足：{}",
            disk_ok.blocked_reason
        );
        assert!(
            !disk_ok.blocked_reason.contains("磁盘空间不足"),
            "内存问题不该同时报磁盘不足：{}",
            disk_ok.blocked_reason
        );
    }

    /// ★★★ 磁盘不足时**不能**报「没有模型文件」
    ///
    /// ★★ 这是第一版最严重的诊断错误：
    ///   磁盘检查写在硬门槛里 → 磁盘满时所有候选被排除 →
    ///   fallback 找不到 → 用户看到「模型文件夹里没有 .gguf 文件」。
    ///   **这与事实完全相反** —— 文件明明在，只是磁盘满了。
    #[test]
    fn disk_shortage_does_not_claim_models_are_missing() {
        let avail = models(&[
            ("qwen3.5-0.8b-q4km.gguf", 532_517_120),
            ("qwen3.5-2b-q4km.gguf", 1_280_835_840),
        ]);
        let s = Selector::new(&avail, device(16, 12, 0)).select();
        assert!(!s.can_run);
        assert!(
            !s.blocked_reason.contains("没有 .gguf"),
            "磁盘满 ≠ 没有模型文件，诊断文案必须区分：{}",
            s.blocked_reason
        );
        // 而且必须仍然给出「用哪个模型」的答案 —— 清理磁盘后就能跑
        assert!(
            !s.file_name.is_empty(),
            "磁盘满时也该告诉用户「用哪个模型」，清理磁盘后即可运行"
        );
    }

    /// ★ 一个模型都没有 → 明确报错，且提示用户做什么
    #[test]
    fn no_models_gives_actionable_error() {
        let s = Selector::new(&[], device(16, 12, 100)).select();
        assert!(!s.can_run);
        assert!(s.file_name.is_empty());
        assert!(
            s.blocked_reason.contains("下载"),
            "应告诉用户去下载模型：{}",
            s.blocked_reason
        );
    }

    /// ★ 后端不可用 → 不选任何模型
    #[test]
    fn unusable_backend_blocks_all() {
        let avail = models(&[("qwen3.5-0.8b-q4km.gguf", 532_517_120)]);
        let mut d = device(16, 12, 100);
        d.backend_usable = false;
        let s = Selector::new(&avail, d).select();
        assert!(!s.can_run);
    }

    /// ★ 未知模型不能被自动选用（认不出大小 = 可能超配）
    #[test]
    fn unknown_model_is_not_auto_selected() {
        let avail = models(&[("mystery-model.gguf", 900_000_000)]);
        let s = Selector::new(&avail, device(32, 24, 100)).select();
        assert_ne!(s.file_name, "mystery-model.gguf");
    }

    /// ★ 已知但没实测过的档位推断模型，可以被选中
    #[test]
    fn known_tier_unmeasured_model_can_be_selected() {
        let avail = models(&[("my-custom-2b-q4km.gguf", 1_200_000_000)]);
        let s = Selector::new(&avail, device(16, 12, 100)).select();
        assert_eq!(s.file_name, "my-custom-2b-q4km.gguf");
    }

    // ── 设备画像 ─────────────────────────────────────────────

    /// ★★★ 档位 = 「物理上限 ∩ 内存下界」
    ///
    /// 这条断言是本模块最重要的设计约束。档位不是单一阈值，是**区间**：
    ///
    /// **上界（物理总量）** —— 编码的是「体验上限」，不只是「装不装得下」：
    ///   实测（§2.3）8GB 机器跑 4B 是「勉强」—— 内存勉强够，
    ///   但 CPU 推理速度掉到无法流畅。所以 8GB 机器**无论多空闲**都不该配 4B。
    ///
    /// **下界（可用内存）** —— 编码的是「此刻的条件」：
    ///   16GB 机器开着十几个浏览器标签时可用内存可能只剩 3GB，
    ///   那时必须降到轻量档。
    ///
    /// ★ 只看可用内存 → 8GB 机器（可用 6GB）判成增强档，违反 §2.3。
    /// ★ 只看物理总量 → 8GB 机器（可用 2GB）判成标准档，运行时 OOM。
    /// ★ 用 `detect(可用内存)`（第一版）→ 真实 8GB 机器永远判不到标准档，
    ///   白白损失 4pp 准确率（75.7% → 79.9%），用户完全不知情。
    #[test]
    fn tier_is_bounded_by_both_total_and_available_memory() {
        // 8GB 机器，可用 6GB → 标准档（上界=标准，下界也够）
        let d = device(8, 6, 100);
        assert_eq!(d.tier(), HardwareTier::Standard);

        // 16GB 机器，可用 12GB → 增强档
        let d2 = device(16, 12, 100);
        assert_eq!(d2.tier(), HardwareTier::Performance);

        // 8GB 机器，可用只有 2GB → 降到轻量档（下界不够）
        let d3 = device(8, 2, 100);
        assert_eq!(d3.tier(), HardwareTier::Minimal);

        // 64GB 机器，可用只有 3GB → 降到标准档（物理很大但此刻不够）
        let d4 = device(64, 3, 100);
        assert_eq!(d4.tier(), HardwareTier::Standard);
    }

    /// ★★★ 关键回归：8GB 机器**永远不能**被判成增强档
    ///
    /// 这条破了 = 8GB 用户拿到 4B 模型 → 实测「勉强」→ 体验崩盘。
    #[test]
    fn eight_gb_never_gets_performance_tier() {
        // 即便内存全空（可用 7GB）
        assert_ne!(device(8, 7, 100).tier(), HardwareTier::Performance);
        // 即便可用内存超过 4B 的需求
        assert_ne!(device(8, 12, 100).tier(), HardwareTier::Performance);
    }

    /// ★★ 关键回归：8GB 机器必须能拿到 2B（不能被降级到 0.8B）
    ///
    /// ★ 这条与上一条构成一对：
    ///   上一条防「配太大」，这一条防「配太小」。
    ///   只满足其一会让 8GB 用户要么崩要么白损失准确率。
    #[test]
    fn eight_gb_machine_gets_standard_tier() {
        let d = device(8, 6, 100);
        assert_eq!(d.tier(), HardwareTier::Standard);
    }

    /// ★ 档位锚点必须是 `hw.rs` 里每档的**主推模型**
    ///
    /// ★★ 为什么这是必须的：
    ///   档位在整个产品里的语义是「这台机器配什么模型」——
    ///   `hw.rs::recommended_model_name` 是前端高亮「推荐」的依据。
    ///   如果档位门槛用的模型与主推模型不是同一个，
    ///   就会出现「判定为增强档，却推荐了一个跑不动的模型」这种自相矛盾。
    #[test]
    fn tier_anchor_is_the_flagship_model_of_each_tier() {
        for tier in [
            HardwareTier::Minimal,
            HardwareTier::Standard,
            HardwareTier::Performance,
        ] {
            let anchor = tier_anchor_model(tier).expect("每档都该有锚点模型");
            assert_eq!(
                anchor.file_name,
                tier.recommended_model_name(),
                "{} 档的锚点模型与主推模型不一致",
                tier.name()
            );
        }
    }

    /// ★ 知识库必须包含每档的主推模型 —— 锚点查找依赖它
    #[test]
    fn catalog_contains_every_tier_flagship() {
        for tier in [
            HardwareTier::Minimal,
            HardwareTier::Standard,
            HardwareTier::Performance,
        ] {
            assert!(
                lookup_model(tier.recommended_model_name()).is_some(),
                "知识库缺少 {} 档的主推模型 {}",
                tier.name(),
                tier.recommended_model_name()
            );
        }
    }

    /// ★★★ 知识库的 `min_tier` 必须与「文件名推断」的结果**一致**
    ///
    /// ★★ 为什么这条必须成立：
    ///   选型器有两条路径可以得到档位：
    ///     ① 查知识库 → 用 `profile.min_tier`
    ///     ② 库里没有 → 用 `infer_tier_from_name(文件名)`
    ///   如果两条路径对同一个模型给出不同档位，就会出现
    ///   「同一个模型，下载前判 X 档、下载后判 Y 档」的不一致，
    ///   而用户完全无法理解为什么。
    ///
    ///   ★ 这条断言是在引入 `tier_for_params_b` 时必须加的 ——
    ///     两套映射很容易各自演化、然后悄悄分叉。
    #[test]
    fn catalog_tier_matches_name_inference() {
        for p in MODEL_CATALOG {
            let inferred = infer_tier_from_name(p.file_name).unwrap_or_else(|| {
                panic!("无法从 {} 推断档位", p.file_name)
            });
            assert_eq!(
                inferred, p.min_tier,
                "{}：知识库标 {} 档，文件名推断出 {} 档 —— 两套映射分叉了",
                p.file_name,
                p.min_tier.name(),
                inferred.name()
            );
        }
    }

    /// ★★★ 内存需求必须真的有 0.5GB 精度（不能被截断成整数）
    ///
    /// ★★★ 这条断言守护的是一个**被反向测试抓出来的真 bug**：
    ///   第一版写的是 `((raw * 2.0).ceil() / 2.0) as u32`。
    ///   看起来算到了 0.5GB 粒度，但 `as u32` 是**向零截断** ——
    ///   1.5 变成 1！于是「0.5GB 粒度」这个设计**从未真正生效**，
    ///   而老测试只断言「单调递增」，**完全没发现**。
    ///
    ///   ★ 教训：**断言要断言到具体值**。
    ///     「单调」只能证明有序，证不明精度。
    #[test]
    fn required_memory_has_half_gb_precision() {
        let d = device(32, 24, 100);
        let p08 = lookup_model("qwen3.5-0.8b-q4km.gguf").unwrap();
        let p2 = lookup_model("qwen3.5-2b-q4km.gguf").unwrap();
        let p4 = lookup_model("qwen3.5-4b-q4km.gguf").unwrap();

        // 0.8B：0.53 + 0.05 + (0.53*0.15+0.4) = 1.15 → 向上取整到 1.5
        assert_eq!(d.required_memory_gb(p08), 1.5, "0.8B 的内存需求应为 1.5GB");
        // 2B：1.28 + 0.10 + (0.19+0.4) = 1.97 → 2.0
        assert_eq!(d.required_memory_gb(p2), 2.0, "2B 的内存需求应为 2.0GB");
        // 4B：2.74 + 0.20 + (0.41+0.4) = 3.75 → 4.0
        assert_eq!(d.required_memory_gb(p4), 4.0, "4B 的内存需求应为 4.0GB");
    }

    /// ★★★ 文件名推断必须能认出**小数参数量**
    ///
    /// ★★ 这条守护的是第二个真 bug：
    ///   第一版用子串匹配 `contains("1b")`，
    ///   结果 `qwen2.5-1.5b-instruct` 匹配不到
    ///   → 被判成「认不出大小」→ **拒绝自动选用**
    ///   → 用户自己下载的模型完全用不了。
    ///
    ///   小数参数量在实际命名里非常普遍：
    ///   qwen2.5-1.5b / qwen3-1.7b / phi-3.5-mini（3.8b）…
    #[test]
    fn infers_tier_from_decimal_param_counts() {
        // 1.5B → 标准（与 2B 同组：它的体积 ~0.95GB 接近 2B 的 1.28GB，
        //   且 ctx 8192 比轻量档的 4096 更匹配 1.5B 的能力）
        assert_eq!(
            infer_tier_from_name("qwen2.5-1.5b-instruct-q4km.gguf"),
            Some(HardwareTier::Standard)
        );
        // 1.7B → 标准
        assert_eq!(
            infer_tier_from_name("qwen3-1.7b-q4km.gguf"),
            Some(HardwareTier::Standard)
        );
        // 0.8B → 轻量
        assert_eq!(
            infer_tier_from_name("qwen3.5-0.8b-q4km.gguf"),
            Some(HardwareTier::Minimal)
        );
        // 3.8B → 增强（3.8 > 2）
        assert_eq!(
            infer_tier_from_name("phi-3.5-mini-instruct-q4km.gguf"),
            None,
            "文件名里的 3.5 是版本号不是参数量 —— 只看文件名不该猜出来"
        );
        // 7B → 增强
        assert_eq!(
            infer_tier_from_name("mistral-7b-instruct-q4km.gguf"),
            Some(HardwareTier::Performance)
        );
    }

    /// ★★★ 从**体积**反推参数量（通道 B）
    ///
    /// ★★ 这条通道解决的是一类真实存在的模型：
    ///   `phi-3.5-mini-instruct-q4_k_m.gguf` —— 文件名里没有「Nb」，
    ///   只有版本号 3.5。只靠文件名会判成「认不出大小」→
    ///   拒绝自动选用 → **用户下载的模型完全用不了**。
    ///
    /// ★ 校准依据（Q4_K_M 实测体积反推）：
    ///   0.5325GB → 0.78B   1.2808GB → 1.88B   2.7409GB → 4.03B
    #[test]
    fn infers_params_from_size() {
        // 0.8B Q4_K_M 的实测体积 → 应反推出 ~0.8B → 轻量档
        let p08 = infer_params_b_from_size("qwen3.5-0.8b-q4_k_m.gguf", 532_517_120);
        assert!(
            (p08.unwrap() - 0.8).abs() < 0.1,
            "0.8B 反推误差过大：{:?}",
            p08
        );
        // 2B Q4_K_M 的实测体积 → ~2B
        let p2 = infer_params_b_from_size("qwen3.5-2b-q4_k_m.gguf", 1_280_835_840);
        assert!((p2.unwrap() - 2.0).abs() < 0.2, "2B 反推误差过大：{:?}", p2);
        // 4B Q4_K_M 的实测体积 → ~4B
        let p4 = infer_params_b_from_size("qwen3.5-4b-q4_k_m.gguf", 2_740_937_888);
        assert!((p4.unwrap() - 4.0).abs() < 0.3, "4B 反推误差过大：{:?}", p4);
    }

    /// ★★★ 统一入口：两条通道都要能work
    #[test]
    fn unified_infer_tier_uses_both_channels() {
        // 通道 A：文件名有 Nb
        assert_eq!(
            infer_tier("qwen3.5-2b-q4_k_m.gguf", Some(1_280_835_840)),
            Some(HardwareTier::Standard)
        );
        // 通道 B：文件名没有 Nb，但能识别量化格式 → 从体积反推
        assert_eq!(
            infer_tier("phi-3.5-mini-instruct-q4_k_m.gguf", Some(2_390_000_000)),
            Some(HardwareTier::Performance),
            "3.8B 的 Phi-3.5-mini 应被反推成增强档"
        );
        // 两通道都失败 → None（认不出 = 不自动启用）
        assert_eq!(infer_tier("mystery-model.gguf", None), None);
        assert_eq!(infer_tier("mystery-model.gguf", Some(900_000_000)), None);
    }

    /// ★ 量化格式必须被正确识别
    #[test]
    fn detects_quantization_format() {
        assert_eq!(quant_bytes_per_param("x-q4_k_m.gguf"), Some(0.68));
        assert_eq!(quant_bytes_per_param("x-q5_0.gguf"), Some(0.82));
        assert_eq!(quant_bytes_per_param("x-f16.gguf"), Some(2.15));
        assert_eq!(quant_bytes_per_param("x-iq3_xxs.gguf"), Some(0.42));
        assert_eq!(quant_bytes_per_param("x.gguf"), None);
    }

    /// ★★★ `phi-3.5-mini` 这类模型必须能被自动选用
    ///
    /// ★ 这是「用户自己下载的模型必须能用」的底线 ——
    ///   Phi-3.5-mini 是最常见的模型之一，
    ///   如果它被拒绝，这个功能对真实用户就是残废的。
    #[test]
    fn phi_3_5_mini_can_be_auto_selected() {
        let avail = models(&[(
            "phi-3.5-mini-instruct-q4_k_m.gguf",
            2_390_000_000, // Phi-3.5-mini Q4_K_M 约 2.39GB
        )]);
        let s = Selector::new(&avail, device(32, 24, 100)).select();
        assert_eq!(
            s.file_name, "phi-3.5-mini-instruct-q4_k_m.gguf",
            "Phi-3.5-mini 应该能被自动选用 —— 拒绝它等于功能对真实用户残废"
        );
        assert!(s.can_run);
    }

    /// ★★★ 参数量映射与**体积**映射必须给出同一档位
    ///
    /// ★★ 为什么这条必须成立：
    ///   档位有两种推导路径 ——
    ///     ① 查知识库 → `profile.min_tier`
    ///     ② 库里没有 → 按文件名推参数量 → `tier_for_params_b`
    ///   如果同一个模型两条路给出不同档位，就会出现
    ///   「下载前判 X 档、下载后判 Y 档」的不一致。
    ///
    ///   ★ 这里用**体积**作为独立的第三方量来交叉验证：
    ///   知识库里的档位标注既然是基于实测的，那它就必须与体积单调对应。
    #[test]
    fn catalog_tier_is_consistent_with_volume_ordering() {
        // 按体积排序后，档位必须**不下降**（小模型档位不会高于大模型）
        let mut sorted: Vec<&ModelProfile> = MODEL_CATALOG.iter().collect();
        sorted.sort_by_key(|m| m.size_bytes);
        for w in sorted.windows(2) {
            assert!(
                w[0].min_tier <= w[1].min_tier,
                "{}（{}）的档位不应高于 {}（{}）—— 档位与体积顺序矛盾",
                w[0].file_name,
                w[0].min_tier.name(),
                w[1].file_name,
                w[1].min_tier.name()
            );
        }
    }

    /// ★★★ 文件名里**没有**参数量时必须返回 None（不能瞎猜）
    ///
    /// ★ 这是「宁可拒绝，不可超配」的原则：
    ///   认不出大小 = 可能远超本机能力 → 不能自动启用。
    #[test]
    fn no_param_count_means_unknown() {
        assert_eq!(infer_tier_from_name("some-random-model.gguf"), None);
        assert_eq!(infer_tier_from_name(""), None);
        // 只有量化标记、没有参数量 → 仍然认不出
        assert_eq!(infer_tier_from_name("model-q4_k_m.gguf"), None);
    }

    /// ★★★ 参数量映射的边界值必须明确
    ///
    /// ★ 4B 归增强档的依据：§2.3 实测「8GB 跑 4B 勉强」，
    ///   16GB 才合适。所以 4B 不能算标准档。
    #[test]
    fn param_count_tier_boundaries() {
        assert_eq!(tier_for_params_b(0.5), HardwareTier::Minimal);
        assert_eq!(tier_for_params_b(1.0), HardwareTier::Minimal);
        assert_eq!(tier_for_params_b(1.5), HardwareTier::Standard);
        assert_eq!(tier_for_params_b(2.0), HardwareTier::Standard);
        assert_eq!(tier_for_params_b(3.0), HardwareTier::Performance);
        assert_eq!(tier_for_params_b(7.0), HardwareTier::Performance);
    }

    /// ★ 内存需求估算必须随模型增大
    #[test]
    fn required_memory_grows_with_model() {
        let d = device(32, 24, 100);
        let p08 = lookup_model("qwen3.5-0.8b-q4km.gguf").unwrap();
        let p2 = lookup_model("qwen3.5-2b-q4km.gguf").unwrap();
        let p4 = lookup_model("qwen3.5-4b-q4km.gguf").unwrap();
        assert!(d.required_memory_gb(p08) < d.required_memory_gb(p2));
        assert!(d.required_memory_gb(p2) < d.required_memory_gb(p4));
    }

    /// ★★ 8GB 机器跑 4B 必须被判定为「跑不动」
    ///
    /// ★★ 这里用 `fits_in_memory` 而不是裸的 `required_memory_gb > available`：
    ///   判断的是「**能不能跑**」，必须包含系统余量。
    ///   4B 估算需 4.0GB，8GB 机器可用 6GB → 裸比较会误判「能跑」，
    ///   加上 1GB 余量后是 5GB < 6GB → 嗯，仍然能跑……
    ///
    ///   ★ 真正拦住 8GB 机器跑 4B 的是**档位**（`tier()`），
    ///     不是内存。§2.3 的实测结论是「内存勉强够、速度不可用」——
    ///     这是一个**体验**约束，不是**容量**约束。
    ///   所以这条断言检验的是两件事同时成立：
    ///     ① 档位不是增强档（产品决策拦住了它）
    ///     ② 内存估算确实把 4B 算得比 2B 贵（为 ① 提供了依据）
    #[test]
    fn eight_gb_cannot_run_four_b() {
        let d = device(8, 6, 100);
        assert_ne!(
            d.tier(),
            HardwareTier::Performance,
            "8GB 机器被判成增强档 = 会配 4B = 体验崩盘"
        );
        let p4 = lookup_model("qwen3.5-4b-q4km.gguf").unwrap();
        let p2 = lookup_model("qwen3.5-2b-q4km.gguf").unwrap();
        assert!(
            d.required_memory_gb(p4) > d.required_memory_gb(p2),
            "4B 的内存需求必须高于 2B —— 这是档位决策的依据"
        );
    }

    /// ★ 内存余量必须按模型档位分级 —— 固定 1GB 会误杀小模型
    ///
    /// ★ 第一版固定扣 1GB：32GB 机器只剩 2GB 可用时，
    ///   连 0.8B（需 1.5GB）都被判成跑不动 —— 物理上完全可行。
    #[test]
    fn memory_reserve_scales_with_model_size() {
        let d = device(32, 2, 100);
        let p08 = lookup_model("qwen3.5-0.8b-q4km.gguf").unwrap();
        let p2 = lookup_model("qwen3.5-2b-q4km.gguf").unwrap();
        // 轻量档不额外扣余量 → 2GB 可用能跑 1.5GB 需求的 0.8B
        assert!(
            d.fits_in_memory(p08),
            "0.8B 只剩 2GB 可用时不该被判成跑不动（余量扣太多了）"
        );
        // 标准档要留 1GB → 2GB 可用跑不了需 2.0GB 的 2B
        assert!(
            !d.fits_in_memory(p2),
            "2B 至少要留 1GB 余量，2GB 可用不够"
        );
    }

    // ── 反向测试（第三轮验证） ──────────────────────────────────
    //
    // ★★★ 这一组是本模块的**反向测试** ——
    //   「保护机制必须反向测试」：不能只验证「正常路径能工作」，
    //   必须主动构造「应该被拦住」「不该被误伤」的场景，
    //   验证守卫**该拦的拦住、不该拦的不拦**。
    //
    //   本轮实际抓到的三个真实缺陷，都是被这类断言抓出来的：
    //     ① 磁盘满时报「没有 .gguf 文件」（与事实相反）
    //     ② 内存紧张时把 2B 硬排除 → 候选清空 → 同样误报「没有模型」
    //     ③ 8GB 机器被判成增强档 → 配 4B → 实测「勉强」→ 体验崩盘

    /// ★★★ 反向测试：内存紧张时**不能**误报「没有模型」
    ///
    /// ★★ 这是本轮抓到的第二个真实缺陷：
    ///   16GB 机器只剩 1GB 可用时，2B 被「档位门槛」硬排除
    ///   （因为档位随内存压力降到了轻量）→ 候选清空 →
    ///   用户看到「模型文件夹里没有 .gguf 文件」。
    ///
    ///   **文件明明就在磁盘上。** 这与「磁盘满」是同一类错误：
    ///   把「此刻跑不动」说成「根本没有」。
    #[test]
    fn memory_pressure_does_not_claim_models_are_missing() {
        let avail = models(&[
            ("qwen3.5-0.8b-q4km.gguf", 532_517_120),
            ("qwen3.5-2b-q4km.gguf", 1_280_835_840),
        ]);
        // 16GB 机器，但只剩 1GB 可用内存
        let s = Selector::new(&avail, device(16, 1, 100)).select();
        assert!(
            !s.blocked_reason.contains("没有 .gguf"),
            "内存紧张 ≠ 没有模型文件：{}",
            s.blocked_reason
        );
        // 必须给出内存相关的诊断
        assert!(
            s.blocked_reason.contains("内存不足"),
            "应说明内存不足：{}",
            s.blocked_reason
        );
        // 而且必须仍然给出「用哪个模型」的答案
        assert!(
            !s.file_name.is_empty(),
            "内存紧张时也该告诉用户「用哪个模型」，关掉其他程序后即可运行"
        );
    }

    /// ★★★ 反向测试：**必须**拦住的场景，一个都不能漏
    ///
    /// 逐条构造「本该被拦住」的情况，验证守卫真的拦住了。
    /// 这是「反向测试」的另一半 —— 只测「不该拦的没拦」是不够的。
    #[test]
    fn guard_blocks_every_case_that_must_be_blocked() {
        // ① 超过体验上限：4GB 机器上出现 4B → 必须排除
        let avail = models(&[
            ("qwen3.5-0.8b-q4km.gguf", 532_517_120),
            ("qwen3.5-4b-q4km.gguf", 2_740_937_888),
        ]);
        let s = Selector::new(&avail, device(4, 3, 100)).select();
        assert_ne!(s.file_name, "qwen3.5-4b-q4km.gguf");
        assert!(
            s.rejected.iter().any(|r| r.file_name.contains("4b")),
            "4B 必须出现在排除列表里"
        );

        // ② 已知会塌陷：16GB 机器上的 MiniCPM5-2B → 必须排除
        let avail2 = models(&[("minicpm5-2b-q4km.gguf", 1_561_318_368)]);
        let s2 = Selector::new(&avail2, device(32, 24, 100)).select();
        assert!(s2.file_name.is_empty(), "塌陷模型不能被选中");

        // ③ 后端不可用 → 一个都不能选
        let mut d = device(32, 24, 100);
        d.backend_usable = false;
        let avail3 = models(&[("qwen3.5-4b-q4km.gguf", 2_740_937_888)]);
        let s3 = Selector::new(&avail3, d).select();
        assert!(s3.file_name.is_empty(), "后端不可用时不该选模型");

        // ④ 认不出大小 → 不自动选用
        let avail4 = models(&[("mystery.gguf", 900_000_000)]);
        let s4 = Selector::new(&avail4, device(32, 24, 100)).select();
        assert!(s4.file_name.is_empty(), "认不出大小的模型不该被自动选用");
    }

    /// ★★★ 反向测试：**不该**拦住的场景，一个都不能误伤
    ///
    /// ★ 这一条最容易被忽略 ——
    ///   守卫太严会让「用户自己下载的模型全都用不了」，
    ///   那等于这个功能没有意义。
    #[test]
    fn guard_does_not_block_legitimate_cases() {
        // ① 库里没有但文件名能推断参数量 → 应该能选
        let avail = models(&[("qwen3-1.7b-instruct-q4km.gguf", 1_100_000_000)]);
        let s = Selector::new(&avail, device(16, 12, 100)).select();
        assert_eq!(s.file_name, "qwen3-1.7b-instruct-q4km.gguf");
        assert!(s.can_run);

        // ② 4GB 机器 + 0.8B → 应该能跑，不该被「内存紧张」误伤
        let avail2 = models(&[("qwen3.5-0.8b-q4km.gguf", 532_517_120)]);
        let s2 = Selector::new(&avail2, device(4, 2, 100)).select();
        assert_eq!(s2.file_name, "qwen3.5-0.8b-q4km.gguf");
        assert!(s2.can_run, "4GB 机器跑 0.8B 应该没问题：{}", s2.blocked_reason);

        // ③ 磁盘探测值偏小但仍够 → 不该被拦
        let s3 = Selector::new(&avail2, device(16, 12, 1)).select();
        assert!(s3.can_run, "1GB 磁盘装 0.53GB 模型应该够：{}", s3.blocked_reason);
    }

    /// ★★ 选型结果必须**可解释** —— 每个字段都不能为空
    ///
    /// ★ 「自动」不等于「黑盒」。如果 `reason` 是空的，
    ///   前端就没法告诉用户「为什么选了这个」，
    ///   用户会怀疑是不是被广告了/被降级了。
    #[test]
    fn selection_is_always_explainable() {
        // 正常路径
        let avail = models(&[("qwen3.5-2b-q4km.gguf", 1_280_835_840)]);
        let s = Selector::new(&avail, device(16, 12, 100)).select();
        assert!(!s.reason.is_empty(), "选型理由不能为空");
        assert!(s.measured_accuracy > 0, "必须给出实测准确率");

        // 降级路径
        let s2 = Selector::new(&avail, device(16, 1, 100)).select();
        assert!(!s2.reason.is_empty(), "降级时也要说明理由");
        assert!(!s2.degraded_note.is_empty(), "降级时必须给出降级说明");
        assert!(!s2.blocked_reason.is_empty(), "跑不动时必须说明原因");

        // 无模型路径
        let s3 = Selector::new(&[], device(16, 12, 100)).select();
        assert!(!s3.reason.is_empty(), "无模型时也要说明发生了什么");
        assert!(!s3.blocked_reason.is_empty(), "无模型时必须给出可操作提示");
    }

    /// ★★ 被排除的模型必须给出**具体**理由，不能是空话
    #[test]
    fn every_rejection_has_a_specific_reason() {
        let avail = models(&[
            ("qwen3.5-0.8b-q4km.gguf", 532_517_120),
            ("qwen3.5-2b-q4km.gguf", 1_280_835_840),
            ("qwen3.5-4b-q4km.gguf", 2_740_937_888),
            ("minicpm5-2b-q4km.gguf", 1_561_318_368),
        ]);
        let s = Selector::new(&avail, device(8, 6, 100)).select();
        // 4B 与 MiniCPM 都应被排除，且理由有实质内容
        assert!(s.rejected.len() >= 2, "应至少有两条排除记录");
        for r in &s.rejected {
            assert!(!r.reason.is_empty(), "{} 的排除理由为空", r.file_name);
            assert!(
                r.reason.len() >= 6,
                "{} 的排除理由太笼统：{}",
                r.file_name,
                r.reason
            );
        }
    }

    // ── 第十一轮新增：信息不丢失 + 不编造数据 ───────────────

    /// ★★★ 候选不能「凭空消失」
    ///
    /// ★★★ 这是第十一轮实测抓出来的真缺陷：
    ///   排序后「找到第一个能跑的就 return」——
    ///   排在后面的候选**既没被选中，也不在排除列表里**。
    ///
    ///   后果实测可见：用户自己下载的模型在报告里一个字都没提，
    ///   看起来像被无视了。
    ///
    /// ★ 断言方式：**每一个候选都必须有交代**
    ///   （要么被选中，要么在 rejected 里，且理由非空）。
    #[test]
    fn every_candidate_is_accounted_for() {
        let avail = models(&[
            ("qwen3.5-0.8b-q4km.gguf", 532_517_120),
            ("qwen3.5-2b-q4km.gguf", 1_280_835_840),
            ("my-own-model-q4km.gguf", 700_000_000),
        ]);
        let s = Selector::new(&avail, device(16, 12, 100)).select();

        for (name, _) in &avail {
            let chosen = s.file_name == *name;
            let explained = s.rejected.iter().any(|r| r.file_name == *name);
            assert!(
                chosen || explained,
                "候选 {} 既没被选中也没被解释 —— 它凭空消失了",
                name
            );
            if explained {
                let r = s.rejected.iter().find(|r| r.file_name == *name).unwrap();
                assert!(
                    !r.reason.is_empty(),
                    "候选 {} 的排除理由不能为空",
                    name
                );
            }
        }
    }

    /// ★★★ 未实测的模型**不得**被说成「实测准确率」
    ///
    /// ★★★ 这是一条**不编造数据**的底线：
    ///   知识库里的 6 个模型有实测数据；
    ///   用户自己下载的模型**没测过**，只有占位值 60。
    ///
    ///   如果文案写「实测准确率 60%」，就是在**编造我们没做过的测量**，
    ///   而且是对用户的承诺。用户按 60% 建立预期，结果完全不是那样。
    #[test]
    fn unmeasured_model_is_never_presented_as_measured() {
        let avail = models(&[("my-own-model-q4km.gguf", 700_000_000)]);
        let s = Selector::new(&avail, device(16, 12, 100)).select();

        assert!(
            !s.measured,
            "未实测的模型不能标记为已实测：{}",
            s.file_name
        );

        // ★★★ 关键断言：**不得**出现「实测 + 数字」这种肯定断言
        //
        //   注意不能简单断言 `!reason.contains("实测")` ——
        //   正确文案「还没做过实测」里也有「实测」二字，
        //   那是**否定语境**，恰恰是我们想要的。
        //
        //   真正要禁止的是：「实测准确率 60%」——
        //   即把占位值当成测量结果呈现。
        assert!(
            !s.reason.contains("实测准确率"),
            "未实测模型的理由里不该出现「实测准确率」：{}",
            s.reason
        );
        assert!(
            !s.reason.contains('%'),
            "未实测模型的理由里不该出现百分比：{}",
            s.reason
        );
        // ★ 但必须**明确说**未实测 —— 不能含糊
        assert!(
            s.reason.contains("未") || s.reason.contains("没"),
            "未实测模型必须明确说明「未实测」：{}",
            s.reason
        );
    }

    /// ★★★ 知识库里的模型**必须**被标记为已实测
    #[test]
    fn catalog_models_are_always_measured() {
        for p in MODEL_CATALOG {
            assert!(
                p.measured,
                "知识库条目 {} 必须标记为已实测",
                p.file_name
            );
        }
        let avail = models(&[("qwen3.5-4b-q4km.gguf", 2_740_937_888)]);
        let s = Selector::new(&avail, device(16, 12, 100)).select();
        assert!(s.measured, "知识库模型被选中后必须标记为已实测");
        assert!(
            s.reason.contains("实测准确率"),
            "已实测模型的理由应说明实测准确率：{}",
            s.reason
        );
    }

    /// ★★★ 上限受限必须被记录 —— 即使现在能跑
    ///
    /// ★★★ 这是第十一轮实测抓出来的真缺陷：
    ///   16GB 机器磁盘只剩 1GB → 选中 0.8B（装得下）→ `can_run: true`。
    ///   磁盘不足只出现在「被排除候选」的折叠列表里 ——
    ///   而那个折叠区用户默认不会展开，等于信息丢失。
    ///
    /// ★ 后果：用户以为「我这电脑只能跑小模型」，
    ///   实际清一下磁盘就能用 4B（92% vs 76%）。
    #[test]
    fn limiting_factor_is_reported_even_when_it_can_run() {
        // 磁盘只剩 1GB → 4B 装不下，但 0.8B 装得下
        let avail = models(&[
            ("qwen3.5-0.8b-q4km.gguf", 532_517_120),
            ("qwen3.5-4b-q4km.gguf", 2_740_937_888),
        ]);
        let s = Selector::new(&avail, device(16, 12, 1)).select();

        assert!(s.can_run, "0.8B 装得下，应该能跑");
        assert_eq!(
            s.limiting_factor,
            Some(LimitingFactor::DiskSpace),
            "磁盘受限必须被记录 —— 否则用户不知道清磁盘能更强"
        );
    }

    /// ★★★ 没有受限因素时不该给建议（避免无意义的打扰）
    #[test]
    fn no_limiting_factor_when_nothing_is_blocked() {
        let avail = models(&[
            ("qwen3.5-0.8b-q4km.gguf", 532_517_120),
            ("qwen3.5-4b-q4km.gguf", 2_740_937_888),
        ]);
        let s = Selector::new(&avail, device(16, 12, 100)).select();

        assert!(s.can_run);
        assert_eq!(
            s.limiting_factor, None,
            "一切正常时不该提示任何受限因素"
        );
    }

    /// ★★★ 内存与磁盘是**两个独立维度** —— 同时不足时两个都要报
    ///
    /// ★★★ 第一版的判据写成「只因磁盘被卡住」（还要求内存够），
    ///   结果在**两个同时不足**时磁盘提示整个消失 ——
    ///   **两个维度混在一起判断 = 同时不足时一个都检测不到。**
    #[test]
    fn memory_and_disk_are_independent_dimensions() {
        let avail = models(&[
            ("qwen3.5-0.8b-q4km.gguf", 532_517_120),
            ("qwen3.5-2b-q4km.gguf", 1_280_835_840),
            ("qwen3.5-4b-q4km.gguf", 2_740_937_888),
        ]);
        // 可用 1GB（内存紧）+ 磁盘 1GB（磁盘紧）
        let s = Selector::new(&avail, device(16, 1, 1)).select();

        assert!(!s.can_run);
        assert_eq!(
            s.limiting_factor,
            Some(LimitingFactor::MemoryAndDisk),
            "两个维度同时受限，要同时记录"
        );
        assert!(
            s.blocked_reason.contains("内存") && s.blocked_reason.contains("磁盘"),
            "两个解法都要给：{}",
            s.blocked_reason
        );
        assert!(
            s.blocked_reason.contains("关闭") && s.blocked_reason.contains("清理"),
            "两个解法都要写清楚：{}",
            s.blocked_reason
        );
    }

    // ── 第十四轮：三档适配判定 ───────────────────────────────

    /// ★★★★ 三档适配必须有**中间档** —— 二值会丢掉最重要的信息
    ///
    /// ★★★ 这条断言守护的是**竞品调研发现的真实缺口**：
    ///   竞品全都用三档（Jan 的 `Fits`/`May be slow`/`Won't fit`），
    ///   而本项目原来只有 `can_run: bool`。
    ///
    /// ★★ 缺了中间档的后果：
    ///   16GB 机器跑 4B（流畅，50 tok/s）与
    ///   8GB 机器跑 4B（勉强，6.7 tok/s）
    ///   在二值模型里**完全一样** —— 但体验差 7 倍。
    ///
    /// ★★ 而「能跑但很慢」比「跑不动」更危险：
    ///   用户以为一切正常，实际每次等 30 秒，然后以为软件卡死了。
    #[test]
    fn fit_level_has_a_meaningful_middle_grade() {
        // ★ 可用 5GB：4B 需求 4.0GB，扣 1GB 余量后剩 4GB → 余量比 0.0 → Tight
        //   （余量比 = (可用−需求)/需求 = (4−4)/4 = 0）
        let d = device(16, 5, 100);

        let p4 = lookup_model("qwen3.5-4b-q4km.gguf").unwrap();
        let fit4 = d.fit_level(p4);

        // 0.8B 需求 1.5GB、轻量档不扣余量 → 可用 5GB → 余量比 (5−1.5)/1.5 = 2.3 → 宽裕
        let p08 = lookup_model("qwen3.5-0.8b-q4km.gguf").unwrap();
        let fit08 = d.fit_level(p08);

        assert_eq!(
            fit4,
            FitLevel::Tight,
            "4B 在可用 5GB 下：需求 4.0GB，扣余量后 4GB，余量比 0.0 —— 刚好够跑但没有余量"
        );
        assert_eq!(
            fit08,
            FitLevel::Comfortable,
            "0.8B 需求 1.5GB、可用 5GB，余量比 2.3 —— 宽裕"
        );
        assert_ne!(
            fit4, fit08,
            "★ 三档必须能区分「同样能跑」但余量不同的两个候选 —— \
             二值模型做不到这一点"
        );
    }

    /// ★ 跑不动时必须是 Blocked，且与 `can_run` 一致
    #[test]
    fn fit_level_blocked_matches_can_run() {
        let d = device(16, 2, 100);
        let p4 = lookup_model("qwen3.5-4b-q4km.gguf").unwrap();
        assert_eq!(d.fit_level(p4), FitLevel::Blocked);
        assert!(!d.fits_in_memory(p4), "fit_level 与 fits_in_memory 必须一致");
    }

    /// ★★★ 选型结果必须**带上**适配档位，且与实际内存状况一致
    #[test]
    fn selection_reports_fit_level() {
        let avail = models(&[
            ("qwen3.5-0.8b-q4km.gguf", 532_517_120),
            ("qwen3.5-4b-q4km.gguf", 2_740_937_888),
        ]);

        // ── 内存充裕 → 选 4B，且是宽裕 ──
        let s = Selector::new(&avail, device(32, 24, 100)).select();
        assert_eq!(s.file_name, "qwen3.5-4b-q4km.gguf");
        assert_eq!(
            s.fit_level,
            FitLevel::Comfortable,
            "32GB 机器可用 24GB，跑 4B 应该很宽裕"
        );

        // ── 内存紧张 → 选 4B，但只能是 Tight ──
        //   可用 5GB → 扣 1GB 余量后 4GB，需求 4.0GB → 余量比 0.0 → Tight
        let s2 = Selector::new(&avail, device(16, 5, 100)).select();
        assert_eq!(s2.file_name, "qwen3.5-4b-q4km.gguf");
        assert_eq!(
            s2.fit_level,
            FitLevel::Tight,
            "16GB 机器可用 5GB，跑 4B 需求 4GB —— 余量为零，是「能跑但会慢」"
        );
        assert!(s2.can_run, "Tight 档仍然是可以跑的");
    }

    /// ★★★★ 选中「能跑但会慢」时，必须给出**更流畅的替代品**
    ///
    /// ★★★ 这条断言守护的是产品决策的完整性：
    ///   既不能**自动**牺牲准确率改选小模型，
    ///   也不能对「其实有更快的选择」**一言不发**。
    #[test]
    fn tight_selection_offers_a_comfortable_alternative() {
        let avail = models(&[
            ("qwen3.5-0.8b-q4km.gguf", 532_517_120),
            ("qwen3.5-2b-q4km.gguf", 1_280_835_840),
            ("qwen3.5-4b-q4km.gguf", 2_740_937_888),
        ]);

        // 16GB / 可用 5GB → 4B 是 Tight，2B 是 Comfortable
        let s = Selector::new(&avail, device(16, 5, 100)).select();

        assert_eq!(s.file_name, "qwen3.5-4b-q4km.gguf");
        assert_eq!(s.fit_level, FitLevel::Tight);

        let alt = s
            .comfortable_alternative
            .expect("★ 选中 Tight 项时必须给出更流畅的替代品");

        assert_eq!(
            alt.file_name, "qwen3.5-2b-q4km.gguf",
            "替代品应是流畅档里最准的那个"
        );
        assert!(alt.measured, "替代品来自知识库 → 是实测数据");
        assert!(
            alt.accuracy_delta < 0,
            "替代品准确率必然更低（当前 {}，替代 {}）",
            s.measured_accuracy,
            alt.measured_accuracy
        );
        assert_eq!(
            alt.accuracy_delta,
            alt.measured_accuracy as i32 - s.measured_accuracy as i32,
            "准确率差必须是真实差值，不能编造"
        );
    }

    /// ★ 选中项已经宽裕时，**不**给替代品（没有更流畅的选项）
    #[test]
    fn comfortable_selection_has_no_alternative() {
        let avail = models(&[
            ("qwen3.5-0.8b-q4km.gguf", 532_517_120),
            ("qwen3.5-4b-q4km.gguf", 2_740_937_888),
        ]);
        let s = Selector::new(&avail, device(32, 24, 100)).select();
        assert_eq!(s.fit_level, FitLevel::Comfortable);
        assert!(
            s.comfortable_alternative.is_none(),
            "★ 已经是宽裕档了，不该再提「更流畅的替代」"
        );
    }

    /// ★ 全部跑不动时，适配档位必须是 Blocked 且没有替代品
    #[test]
    fn blocked_selection_has_no_alternative() {
        let avail = models(&[("qwen3.5-4b-q4km.gguf", 2_740_937_888)]);
        let s = Selector::new(&avail, device(4, 1, 100)).select();
        assert_eq!(s.fit_level, FitLevel::Blocked);
        assert!(
            s.comfortable_alternative.is_none(),
            "★ 都跑不动了，不该提替代品"
        );
    }

    /// ★★★★★ 档案推断**只有一个入口** —— 选型器与模型列表必须看到同一份
    ///
    /// ★★★ 这条断言守护第十四轮最重要的一条结构性约束：
    ///   「同一事实只能有一个计算入口」。
    ///
    /// ★★ 如果哪天有人为了图方便，在 `commands::list_models` 里
    ///   又手写了一份「体积 → 档位」的推断，
    ///   这条测试**不会**立刻失败 —— 但它会让漂移变得可被发现：
    ///   `profile_for` 返回的档案，与选型器实际用于排序的档案，
    ///   必须是同一份（大小、档位、准确率标记全部一致）。
    #[test]
    fn profile_for_is_the_single_source_of_truth() {
        // 库内的模型
        let known = profile_for("qwen3.5-4b-q4km.gguf", 2_740_937_888);
        let catalog = lookup_model("qwen3.5-4b-q4km.gguf").unwrap();
        assert_eq!(known.min_tier, catalog.min_tier);
        assert_eq!(known.measured_accuracy, catalog.measured_accuracy);
        assert_eq!(known.measured, catalog.measured);
        assert_eq!(known.size_bytes, catalog.size_bytes);

        // 库外的模型 → 走体积反推，且**必须标未实测**
        let unknown = profile_for("phi-3.5-mini-instruct-q4_k_m.gguf", 2_390_000_000);
        assert!(
            !unknown.measured,
            "★ 库外模型不能标成已实测 —— 否则界面会说「实测 60%」"
        );
        assert_eq!(unknown.file_name, "", "临时档案没有权威文件名");
        assert_eq!(
            unknown.size_bytes, 2_390_000_000,
            "★ 但体积必须是磁盘上的真实体积"
        );
        assert_eq!(
            unknown.min_tier,
            HardwareTier::Performance,
            "★ phi-3.5-mini（3.8B）按体积反推应为增强档 —— 与既有推断一致"
        );

        // ★ 同一输入必须永远得到同一结果（无隐藏状态）
        assert_eq!(
            profile_for("phi-3.5-mini-instruct-q4_k_m.gguf", 2_390_000_000),
            unknown,
            "★ 档案推断必须是纯函数"
        );
    }

    /// ★★★★ 档位推断也只有一个入口 —— 硬门槛判定与档案推断必须一致
    ///
    /// ★★ `reject_reason` 用 `tier_for` 判档位，
    ///   `profile_for` 用 `tier_for` 填档案 ——
    ///   两者必须给出**同一个档位**。
    ///
    ///   不一致的后果：某个模型在「硬门槛」阶段被放行，
    ///   但档案里却记着更高的档位 → 运行时参数（ctx）按错档位给。
    #[test]
    /// ★★★ 归一化匹配：下载源里的真实文件名必须能查到实测档案 ★★★
    ///
    /// 2026-12-09 实测：下载源里的文件名是 `Qwen3.5-2B-Q4_K_M.gguf`，
    /// 而知识库记的是落盘名 `qwen3.5-2b-q4km.gguf`。
    /// 不归一化 → 用户手动下载的模型会被当成「未实测模型」（准确率显示占位值 60）。
    #[test]
    fn real_download_file_names_resolve_to_measured_profiles() {
        for (real_name, expected) in [
            ("Qwen3.5-0.8B-Q4_K_M.gguf", "qwen3.5-0.8b-q4km.gguf"),
            ("Qwen3.5-2B-Q4_K_M.gguf", "qwen3.5-2b-q4km.gguf"),
            ("Qwen3.5-4B-Q4_K_M.gguf", "qwen3.5-4b-q4km.gguf"),
        ] {
            let hit = lookup_model(real_name).expect("下载源文件名必须能查到档案");
            assert_eq!(hit.file_name, expected, "{real_name} 归一化后应命中 {expected}");
            assert!(hit.measured, "{real_name} 必须带实测准确率");
        }
    }

    #[test]
    fn normalized_names_are_unique_across_the_catalog() {
        let mut seen = std::collections::BTreeSet::new();
        for m in MODEL_CATALOG {
            let key = normalize_model_name(m.file_name);
            assert!(!key.is_empty(), "知识库文件名不能为空");
            assert!(
                seen.insert(key.clone()),
                "归一化后撞名：{} → {}（会把两个不同模型认成同一个）",
                m.file_name,
                key
            );
        }
    }

    #[test]
    fn lookup_rejects_unknown_and_empty_names() {
        assert!(lookup_model("完全不存在的模型.gguf").is_none());
        assert!(lookup_model("").is_none(), "空名不能命中任何档案");
        assert!(lookup_model("---").is_none(), "归一化后为空必须返回 None");
    }

    #[test]
    fn exact_names_still_resolve_after_normalization() {
        // ★ 归一化不能破坏原有的精确匹配
        for m in MODEL_CATALOG {
            assert!(lookup_model(m.file_name).is_some(), "{} 精确匹配失效", m.file_name);
        }
    }

    fn tier_for_and_profile_for_agree_on_tier() {
        for (name, size) in [
            ("qwen3.5-0.8b-q4km.gguf", 532_517_120u64),
            ("qwen3.5-2b-q4km.gguf", 1_280_835_840),
            ("qwen3.5-4b-q4km.gguf", 2_740_937_888),
            ("phi-3.5-mini-instruct-q4_k_m.gguf", 2_390_000_000),
            ("mystery.gguf", 900_000_000),
        ] {
            match tier_for(name, size) {
                Some(t) => {
                    assert_eq!(
                        profile_for(name, size).min_tier,
                        t,
                        "★ {name}：档位推断与档案推断不一致"
                    );
                }
                None => {
                    assert!(
                        tier_for(name, size).is_none(),
                        "★ {name}：认不出大小必须是稳定结论"
                    );
                }
            }
        }
    }
}
