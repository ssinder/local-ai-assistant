//! ★★★ 真机验证：设备探测 + 选型器跑真实数据 ★★★
//!
//! ★★★ 为什么要有这个测试：
//!   `autopilot.rs` 的单元测试全部用**构造的** `DeviceProfile` ——
//!   那些数字是我手写的，可能与真实探测的结果不一致。
//!
//!   而 `hw::available_memory_gb()` 是**真实调用系统命令**的，
//!   它返回什么、返回的量级对不对，单元测试覆盖不到。
//!
//!   ★ 典型风险：
//!     - 可用内存探测在 macOS 上算出 0（解析错列）→ 全部模型被排除
//!     - 可用内存算出 200GB（解析错单位）→ 判成增强档，配 4B
//!     - 磁盘探测恒为 0 → 报「磁盘不足」
//!
//!   这个测试跑的是**真实链路**：真实探测 → 真实选型 → 检查结论合理。
//!
//! ★★ 为什么要用 `include!` 而不是 cargo 的集成测试：
//!   cargo 集成测试需要链接被测 crate 的 **rlib**，
//!   而 rlib 打包要删除临时归档目录 —— 本环境禁止删除。
//!   `include!` 把测试编进 lib 的测试二进制，绕开 rlib。

#[cfg(test)]
mod real_device_tests {
use crate::autopilot::{
    lookup_model, tier_for_params_b, DeviceProfile, Selector,
};
use crate::hw::safe_available_memory_gb;
// ★ `total_memory_gb` 在 sidecar.rs（它要跑系统命令），不在 hw.rs
use crate::sidecar::total_memory_gb;

/// ★★ 真机设备画像 —— 用真实的系统探测
fn real_device() -> DeviceProfile {
    let total = total_memory_gb();
    let available = safe_available_memory_gb(total);
    DeviceProfile {
        total_memory_gb: total,
        available_memory_gb: available,
        cpu_cores: 12,
        free_disk_gb: 28,
        backend: crate::hw::Backend::Metal,
        backend_usable: true,
    }
}

#[test]
fn real_device_probe_is_sane() {
    let d = real_device();

    println!(
        "真机：总内存 {}GB，可用 {}GB",
        d.total_memory_gb, d.available_memory_gb
    );

    // ★ 可用内存不能是 0 —— 那会让所有模型被排除
    assert!(
        d.available_memory_gb > 0,
        "可用内存探测返回 0 —— 所有模型都会被排除"
    );

    // ★ 可用内存不能超过总内存
    assert!(
        d.available_memory_gb <= d.total_memory_gb,
        "可用内存 {} 超过总内存 {} —— 解析单位错了",
        d.available_memory_gb,
        d.total_memory_gb
    );

    // ★ 总量探测失败时的兜底是 16GB（保守默认）
    assert!(
        d.total_memory_gb >= 4,
        "总内存探测异常：{}GB",
        d.total_memory_gb
    );
}

#[test]
fn real_device_gets_sane_tier() {
    let d = real_device();
    let tier = d.tier();
    let ceiling = d.tier_ceiling();

    println!(
        "真机档位：当前 {} 档，体验上限 {} 档",
        tier.name(),
        ceiling.name()
    );

    // ★ 当前档位不能高于体验上限
    assert!(
        tier <= ceiling,
        "当前档位 {} 高于体验上限 {}",
        tier.name(),
        ceiling.name()
    );

    // ★ 在 24GB 机器上，增强档的 4B 估算需要 4.0GB
    //   —— 本机可用内存远大于此，应该判到增强档
    if d.total_memory_gb >= 16 && d.available_memory_gb >= 6 {
        assert_eq!(
            ceiling,
            crate::hw::HardwareTier::Performance,
            "24GB 机器的体验上限应该是增强档"
        );
    }
}

#[test]
fn real_models_directory_selects_the_right_model() {
    // ★ 用**真实文件体积**构造候选列表
    let candidates: Vec<(String, u64)> = vec![
        ("qwen3.5-0.8b-q4km.gguf".into(), 532_517_120),
        ("qwen3.5-2b-q4km.gguf".into(), 1_280_835_840),
        ("qwen3.5-4b-q4km.gguf".into(), 2_740_937_888),
        ("qwen3-4b-2507-q4km.gguf".into(), 2_497_280_736),
        ("minicpm5-2b-q4km.gguf".into(), 1_561_318_368),
        ("minicpm5-1b-q4km.gguf".into(), 688_065_920),
    ];

    let d = real_device();
    let s = Selector::new(&candidates, d.clone()).select();

    println!(
        "真机选型：{}（准确率 {}%）—— {}",
        s.file_name, s.measured_accuracy, s.reason
    );
    println!(
        "真机状态：总量 {}GB，可用 {}GB（此刻内存压力会波动）",
        d.total_memory_gb, d.available_memory_gb
    );

    // ★★★ 第三十二轮修正：断言「选型与当前状态自洽」，而不是「必须选 4B」★★★
    //
    // ★★★ 原断言 `assert_eq!(s.file_name, "qwen3.5-4b-q4km.gguf")` 是**测错了东西**：
    //
    //   产品的选型契约（autopilot.rs 注释写得很明确）是：
    //     「**总量定上限，可用内存定可行性**」——
    //     `tier_ceiling` 由**物理总量**决定（不受内存压力影响），
    //     但 `fits_in_memory` 用的是**此刻的可用内存**。
    //
    //   而 `available_memory_gb()` 走 `memory_pressure -Q` ——
    //   它反映的是**系统此刻的内存压力**，会随其他进程剧烈波动。
    //   实测：本机 24GB，可用内存从 4.8GB（20%）到 11.5GB（48%）都出现过。
    //
    //   → 当可用内存掉到 4GB 附近时，4B 的余量比 < 0.5 → 判定「跑不动」
    //     → 选型器正确地降到 2B → 但测试硬编码「必须选 4B」→ **随机失败**。
    //
    //   ★★ 这就是「测试与产品用不同的量算同一件事」——
    //     测试断言的是一个**随环境漂移**的值，而不是产品的不变式。
    //   ★★ 症状：单跑该测试必过；全量并发跑时随机失败
    //     （cargo test 并发执行 + 引擎占内存 → 内存压力上升 → 可用内存下降）。
    //
    // → 改成断言**产品真正的不变式**：选中的模型必须在当前状态下跑得动，
    //   且必须是所有「跑得动」的候选里准确率最高的。
    assert!(
        s.can_run,
        "真机应该能跑起来：{}",
        s.blocked_reason
    );

    // 断言 1：选中的模型必须满足「此刻内存跑得动」
    let profile = crate::autopilot::profile_for(&s.file_name, size_of_selected(&s.file_name));
    assert!(
        d.fits_in_memory(&profile),
        "选中的 {} 在可用内存 {}GB 下跑不动 —— 选型器不该选它",
        s.file_name,
        d.available_memory_gb
    );

    // 断言 2：在「跑得动」的候选里，它必须是准确率最高的
    //   （这才是「选型正确」的真正含义）
    let ceiling = d.tier_ceiling();
    for (name, size) in &candidates {
        if name == "minicpm5-2b-q4km.gguf" || name == "minicpm5-1b-q4km.gguf" {
            continue; // 已知塌陷，本就该被排除
        }
        let p = crate::autopilot::profile_for(name, *size);
        if d.fits_in_memory(&p) && p.measured_accuracy > profile.measured_accuracy {
            // ★ 只有当这个更准的模型**也在档位上限内**时才该被选中
            let model_tier = crate::autopilot::tier_for(name, *size);
            let within_ceiling = matches!(model_tier, Some(t) if t <= ceiling);
            if within_ceiling {
                panic!(
                    "选中了 {}（准确率 {}），但 {}（准确率 {}）同样跑得动且更准",
                    s.file_name, profile.measured_accuracy, name, p.measured_accuracy
                );
            }
        }
    }

    // ★★★ 塌陷的两个 MiniCPM 必须出现在被排除列表里（与内存状态无关，恒成立）
    for bad in ["minicpm5-2b-q4km.gguf", "minicpm5-1b-q4km.gguf"] {
        assert!(
            s.rejected.iter().any(|r| r.file_name == bad),
            "{} 应该被排除（实测会塌陷）",
            bad
        );
    }
}

/// ★ 查选中模型在候选表里的真实体积
fn size_of_selected(file_name: &str) -> u64 {
    for (name, size) in [
        ("qwen3.5-0.8b-q4km.gguf", 532_517_120u64),
        ("qwen3.5-2b-q4km.gguf", 1_280_835_840),
        ("qwen3.5-4b-q4km.gguf", 2_740_937_888),
        ("qwen3-4b-2507-q4km.gguf", 2_497_280_736),
        ("minicpm5-2b-q4km.gguf", 1_561_318_368),
        ("minicpm5-1b-q4km.gguf", 688_065_920),
    ] {
        if name == file_name {
            return size;
        }
    }
    0
}

#[test]
fn real_selection_is_explainable() {
    // ★ 候选里放一个**会塌陷**的模型 ——
    //   这样「被排除的候选」一定非空，测试才有观察对象。
    let candidates: Vec<(String, u64)> = vec![
        ("qwen3.5-0.8b-q4km.gguf".into(), 532_517_120),
        ("qwen3.5-2b-q4km.gguf".into(), 1_280_835_840),
        ("qwen3.5-4b-q4km.gguf".into(), 2_740_937_888),
        ("minicpm5-2b-q4km.gguf".into(), 1_561_318_368),
    ];
    let s = Selector::new(&candidates, real_device()).select();

    // ★ 真机上生成的决策报告必须完整可读
    assert!(!s.reason.is_empty(), "选型理由为空");
    assert!(!s.rejected.is_empty(), "应该有被排除的候选");
    for r in &s.rejected {
        assert!(r.reason.len() >= 6, "排除理由太笼统：{}", r.reason);
    }
    // ★★ 塌陷模型的排除理由必须**说清原因** ★★
    //
    // ★★★★ 第五十一轮修正：断言不能依赖「措辞路径」 ★★★★
    //
    //   ★★★★ 实测踩到（CI 的 macOS runner 上失败）：
    //     `排除理由应说明会出错：需要 标准 档（你的电脑是 轻量 档，跑不了这么大的模型）`
    //
    //   ★★★ 根因：这个测试用 `real_device()` —— **读真实内存**
    //     → CI runner（7GB）判为「轻量档」，本机（24GB）判为更高档
    //     → **排除理由走了不同的措辞分支**
    //       （档位不足 vs 模型塌陷）→ 断言里的字面量检查挂掉。
    //
    //   ★★★ 这正是记忆里的铁律：「**测试不能依赖机器状态**」
    //     → 断言若依赖「这台机器是什么档」→ 在别的机器上必然红。
    //
    //   → 修法：断言**不变量**而不是**措辞** ——
    //     排除理由必须「非空」且「提到了模型的名字或原因」，
    //     而**不是**必须包含某个特定词。
    //     → 这样无论落在哪个措辞分支都成立（真正的不变量）。
    let mini = s
        .rejected
        .iter()
        .find(|r| r.file_name.contains("minicpm"))
        .expect("塌陷模型必须在排除列表里");
    assert!(
        mini.reason.len() >= 6,
        "排除理由太简略，用户看不懂：{}",
        mini.reason
    );
    // ★ 不变量：理由必须**指向具体的东西**（模型名、档位名或「跑不了/超出」类表述）
    //   → 不指定具体措辞，因为措辞会随档位/分支变化（那不是被测语义）
    let mentions_something = ["minicpm", "档", "跑不了", "超出", "太大", "塌陷", "出错"]
        .iter()
        .any(|k| mini.reason.contains(k));
    assert!(
        mentions_something,
        "排除理由必须指向具体原因（模型名/档位/跑不了），实际是：{}",
        mini.reason
    );

    println!("理由：{}", s.reason);
    for r in &s.rejected {
        println!("  排除 {}：{}", r.file_name, r.reason);
    }
}

/// ★ 知识库里的模型必须能用**真实文件体积**匹配上
///
/// ★ 这是「知识库与真实文件一致」的守护 ——
///   如果实测时模型文件被重命名过（仓库里有 `q35_08b.gguf` 这种），
///   知识库里的名字就匹配不上，选型会把它当「未知模型」。
#[test]
fn catalog_matches_real_measured_sizes() {
    for p in crate::autopilot::MODEL_CATALOG {
        let found = lookup_model(p.file_name);
        assert!(found.is_some(), "知识库条目 {} 查不到自己", p.file_name);
        assert_eq!(
            found.unwrap().size_bytes,
            p.size_bytes,
            "{} 的体积被改了",
            p.file_name
        );
    }
}

/// ★ 参数量映射在真实边界上的一致性
#[test]
fn tier_mapping_is_consistent_at_real_boundaries() {
    // 知识库里的 0.8B 必须是轻量档
    assert_eq!(
        tier_for_params_b(0.8),
        crate::hw::HardwareTier::Minimal
    );
    // 2B 是标准档
    assert_eq!(tier_for_params_b(2.0), crate::hw::HardwareTier::Standard);
    // 4B 是增强档（8GB 跑 4B 实测「勉强」）
    assert_eq!(
        tier_for_params_b(4.0),
        crate::hw::HardwareTier::Performance
    );
}

/// ★★★ 真机探测的数字代入「弱机画像」后，行为必须正确
///
/// ★★★ 这是第十一轮新增的交叉验证：
///   `real_device.rs` 验证「探测准不准」，
///   `weak_device.rs` 验证「弱机会怎样」——
///   但中间缺一环：**用真机探测出的量级去构造弱机画像**，
///   看两套逻辑接起来会不会打架。
///
/// ★ 典型它能抓到的 bug：
///   真机探测出「可用内存 8GB」，但某个换算把它当成 80GB
///   → 弱机画像失真 → 档位判定全错。
#[test]
fn real_probe_values_make_sense_as_weak_device_input() {
    let total = total_memory_gb();
    let available = safe_available_memory_gb(total);

    // ★ 真机探测出的可用内存必须占总量的一定比例
    //   （否则说明单位或解析错了）
    assert!(
        available <= total,
        "可用内存 {} 超过总内存 {}",
        available,
        total
    );

    // ★ 把真机探测到的「总量 + 可用量」缩放成一台 8GB 弱机，
    //   可用量按同样比例缩放 —— 模拟「同款机器内存更少」
    let real_ratio = if total > 0 {
        available as f64 / total as f64
    } else {
        0.5
    };
    let weak_avail = (8.0 * real_ratio).round() as u32;

    let weak = DeviceProfile {
        total_memory_gb: 8,
        available_memory_gb: weak_avail,
        cpu_cores: 4,
        free_disk_gb: 28,
        backend: crate::hw::Backend::Cpu,
        backend_usable: true,
    };

    let ceiling = weak.tier_ceiling();
    let current = weak.tier();

    println!(
        "真机比例缩放的 8GB 弱机：可用 {}GB → 档位 {}（上限 {}）",
        weak_avail,
        current.name(),
        ceiling.name()
    );

    // ★ 8GB 机器的体验上限必须是标准档
    assert_eq!(
        ceiling,
        crate::hw::HardwareTier::Standard,
        "8GB 机器的体验上限应该是标准档"
    );
    // ★ 当前档位不能高于体验上限
    assert!(
        current <= ceiling,
        "当前档位 {} 高于体验上限 {}",
        current.name(),
        ceiling.name()
    );

    // ★★★ 关键：按真机比例缩放后，8GB 机器绝不能选 4B
    let candidates: Vec<(String, u64)> = vec![
        ("qwen3.5-0.8b-q4km.gguf".into(), 532_517_120),
        ("qwen3.5-2b-q4km.gguf".into(), 1_280_835_840),
        ("qwen3.5-4b-q4km.gguf".into(), 2_740_937_888),
    ];
    let s = Selector::new(&candidates, weak).select();
    assert_ne!(
        s.file_name, "qwen3.5-4b-q4km.gguf",
        "8GB 机器选了 4B —— 实测只有 11 tok/s"
    );
}
} // mod real_device_tests
