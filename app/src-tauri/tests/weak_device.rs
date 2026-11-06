//! ★★★★ 弱机场景实测 —— 「配置检测 → 自动选型 → 保证流程运行」的端到端验收
//!
//! ★★★ 这个文件为什么存在：
//!   `autopilot.rs` 的单元测试覆盖了「每个函数对不对」，
//!   `real_device.rs` 覆盖了「本机探测准不准」，
//!   但**没有任何测试覆盖「一台弱机器从头到尾会发生什么」**。
//!
//!   而弱机恰恰是这个产品的主战场 ——
//!   用户的原话是「需要让大多数人的设备都能流畅使用」。
//!   大多数人的设备就是 8GB 内存的轻薄本。
//!
//! ★★ 所以这里做的是**场景级验收**，而不是函数级验证：
//!   构造完整的设备画像 → 跑真实选型器 → 打印**面向小白的中文报告**
//!   → 逐条断言「用户看到的话是不是对的」。
//!
//! ★★★ 验收标准不是「选出了某个模型」，而是：
//!   **小白用户看完这句话，知道下一步该干什么。**
//!
//! ## 为什么用 `include!` 而不是 cargo 集成测试
//!
//!   cargo 集成测试要链接被测 crate 的 rlib，
//!   而 rlib 打包需要删除临时归档目录 —— 本环境禁止删除。
//!   `include!` 把测试编进 lib 的测试二进制，绕开 rlib。

#[cfg(test)]
mod weak_device_tests {
    use crate::autopilot::{tier_display_name, DeviceProfile, Selector};
    use crate::hw::HardwareTier;

    // ── 工具 ────────────────────────────────────────────────

    /// 构造一个弱机设备画像
    fn weak_device(total_gb: u32, avail_gb: u32, disk_gb: u64) -> DeviceProfile {
        DeviceProfile {
            total_memory_gb: total_gb,
            available_memory_gb: avail_gb,
            cpu_cores: 4,
            free_disk_gb: disk_gb,
            backend: crate::hw::Backend::Cpu,
            backend_usable: true,
        }
    }

    /// ★ 用户实际会有的模型集合（六个实测模型的全量）
    fn full_model_set() -> Vec<(String, u64)> {
        vec![
            ("qwen3.5-4b-q4km.gguf".into(), 2_740_937_888),
            ("qwen3-4b-2507-q4km.gguf".into(), 2_497_280_736),
            ("qwen3.5-2b-q4km.gguf".into(), 1_280_835_840),
            ("qwen3.5-0.8b-q4km.gguf".into(), 532_517_120),
            ("minicpm5-2b-q4km.gguf".into(), 1_561_318_368),
            ("minicpm5-1b-q4km.gguf".into(), 688_065_920),
        ]
    }

    /// ★★★ 打印一份完整的「小白决策报告」
    ///
    /// ★ 为什么要打印？—— 因为这份报告就是**用户看到的东西**。
    ///   测试断言的是「报告里的结论对不对」，
    ///   而人眼能看出「这句话读起来像不像人话」——
    ///   这是自动化断言做不到的部分。
    fn print_report(title: &str, device: &DeviceProfile) -> crate::autopilot::Selection {
        print_report_with(title, device, &full_model_set())
    }

    /// ★ 打印报告，但允许指定候选集（用于空目录等特殊场景）
    fn print_report_with(
        title: &str,
        device: &DeviceProfile,
        avail: &[(String, u64)],
    ) -> crate::autopilot::Selection {
        let s = Selector::new(avail, device.clone()).select();

        println!("\n╔══════════════════════════════════════════════════");
        println!("║ 场景：{}", title);
        println!(
            "╠══════════════════════════════════════════════════\n║ 设备：{}GB 内存 / {}GB 可用 / {}GB 磁盘剩余 / {} 核",
            device.total_memory_gb,
            device.available_memory_gb,
            device.free_disk_gb,
            device.cpu_cores
        );
        println!(
            "║ 档位：体验上限 {} 档 / 当前 {} 档",
            tier_display_name(device.tier_ceiling()),
            tier_display_name(device.tier())
        );
        println!("╠══════════════════════════════════════════════════");
        if s.can_run {
            println!("║ ✅ 能跑：{}", s.file_name);
        } else {
            println!("║ ⚠️  不能直接跑：{}", s.file_name);
        }
        println!("║ 理由：{}", s.reason);
        if !s.degraded_note.is_empty() {
            println!("║ 降级：{}", s.degraded_note);
        }
        if !s.blocked_reason.is_empty() {
            for line in s.blocked_reason.lines() {
                println!("║ 阻塞：{}", line);
            }
        }
        println!("╠══════════════════════════════════════════════════");
        for r in &s.rejected {
            println!("║   排除 {}：{}", r.file_name, r.reason);
        }
        println!("╚══════════════════════════════════════════════════");

        s
    }

    // ── 场景 1：8GB 轻薄本（本产品的主战场） ───────────────

    /// ★★★ 8GB 机器**绝不能**选 4B
    ///
    /// §2.3 实测：8GB 跑 4B 只有 ~11 tok/s，达不到任何可用门槛。
    /// 这是整个产品「大多数人能用」的底线。
    #[test]
    fn scenario_8gb_never_picks_4b() {
        for avail in [3, 4, 5, 6, 7] {
            let s = print_report(
                &format!("8GB 轻薄本（可用 {}GB）", avail),
                &weak_device(8, avail, 50),
            );
            assert_ne!(
                s.file_name, "qwen3.5-4b-q4km.gguf",
                "8GB 机器选了 4B —— 实测只有 11 tok/s"
            );
            assert_ne!(
                s.file_name, "qwen3-4b-2507-q4km.gguf",
                "8GB 机器选了 4B(2507) —— 同上"
            );
        }
    }

    /// ★★★ 8GB 机器在内存宽裕时应该拿到**标准档**（2B）
    ///
    /// ★★ 为什么这条重要：
    ///   8GB 机器实际可用内存只有 5~6GB（Windows 尤其）。
    ///   如果判成轻量档 → 只给 0.8B（准确率 75.7%），
    ///   白白损失 4pp 准确率（79.9% vs 75.7%）。
    ///   这就是「档位判定要用区间而不是单值」的直接收益。
    #[test]
    fn scenario_8gb_gets_standard_tier_when_memory_allows() {
        // 可用 6GB → 2B 需要 2.0GB，余量 6-1=5GB → 装得下
        let d = weak_device(8, 6, 50);
        assert_eq!(d.tier(), HardwareTier::Standard, "8GB 机器应判标准档");
        assert_eq!(d.tier_ceiling(), HardwareTier::Standard);

        let s = print_report("8GB 轻薄本（可用 6GB，内存宽裕）", &d);
        assert_eq!(
            s.file_name, "qwen3.5-2b-q4km.gguf",
            "8GB 机器应选 2B（准确率 79.9%）"
        );
        assert!(s.can_run);
        assert_eq!(s.measured_accuracy, 80);
    }

    /// ★★★ 8GB 机器内存紧张时降到轻量档，但**必须明确告诉用户**
    ///
    /// ★★ 注意这里的可用内存取值：
    ///   0.8B 的估算需求是 1.5GB（体积 0.53 + KV 0.05 + 开销 0.48 ≈ 1.06 → 向上取整到 0.5 粒度 = 1.5）。
    ///   所以**可用 1GB 时连 0.8B 都跑不动** —— 这是物理事实，
    ///   不是 bug。可用 2GB 时 0.8B 才装得下（轻量档不额外扣余量）。
    #[test]
    fn scenario_8gb_under_memory_pressure_degrades_gracefully() {
        // 可用 2GB → 2B 装不下（需 2.0GB，余量 2-1=1GB）→ 降到 0.8B
        let d = weak_device(8, 2, 50);
        assert_eq!(d.tier(), HardwareTier::Minimal, "内存紧张应降到轻量档");

        let s = print_report("8GB 轻薄本（可用 2GB，内存紧张）", &d);
        assert_eq!(s.file_name, "qwen3.5-0.8b-q4km.gguf");
        assert!(
            s.can_run,
            "0.8B 在 2GB 可用下应该跑得动，实际 blocked: {}",
            s.blocked_reason
        );
    }

    /// ★★★ 连最小的模型都跑不动时（可用 1GB），必须**如实说不行**
    ///
    /// ★★★ 这条不能靠「降级到最小」蒙混过关：
    ///   0.8B 需要 1.5GB，可用只有 1GB —— 物理上装不下。
    ///   此时正确行为是 `can_run: false` + 明确的内存提示，
    ///   而不是假装能跑（用户点「开始」后才崩）。
    #[test]
    fn scenario_8gb_with_1gb_available_reports_blocked_not_fake_ok() {
        let d = weak_device(8, 1, 50);
        let s = print_report("8GB 轻薄本（可用 1GB，连最小模型都跑不动）", &d);

        assert_eq!(s.file_name, "qwen3.5-0.8b-q4km.gguf");
        assert!(
            !s.can_run,
            "0.8B 需要 1.5GB，可用 1GB 装不下，不该说能跑"
        );
        assert!(
            s.blocked_reason.contains("内存不足"),
            "应说明是内存问题：{}",
            s.blocked_reason
        );
        assert!(
            s.blocked_reason.contains("关闭"),
            "应告诉用户关闭哪些程序：{}",
            s.blocked_reason
        );
    }

    // ── 场景 2：4GB 老机器 ────────────────────────────────

    /// ★★★ 4GB 机器必须选 0.8B
    #[test]
    fn scenario_4gb_picks_smallest() {
        let s = print_report("4GB 老机器", &weak_device(4, 3, 50));
        assert_eq!(s.file_name, "qwen3.5-0.8b-q4km.gguf");
        assert!(s.can_run, "blocked: {}", s.blocked_reason);
        assert_eq!(s.tier, HardwareTier::Minimal);
    }

    /// ★★★ 4GB 机器内存耗尽时，**不能**说「没有 .gguf 文件」
    ///
    /// ★★★ 这是本轮最核心的断言：
    ///   模型文件明明在磁盘上，只是此刻内存不够。
    ///   说「没有 .gguf 文件」是**与事实完全相反**的结论。
    #[test]
    fn scenario_4gb_out_of_memory_never_claims_models_missing() {
        // 可用 0GB（极端）—— 用 1GB 更接近真实
        let s = print_report("4GB 老机器（内存耗尽）", &weak_device(4, 1, 50));

        assert!(
            !s.blocked_reason.contains("没有 .gguf"),
            "内存不足被误报成「没有模型文件」：{}",
            s.blocked_reason
        );
        assert!(
            s.blocked_reason.contains("内存"),
            "应说明是内存问题：{}",
            s.blocked_reason
        );
        // ★ 解法必须可操作
        assert!(
            s.blocked_reason.contains("关闭"),
            "应告诉用户关闭哪些程序：{}",
            s.blocked_reason
        );
    }

    // ── 场景 3：磁盘不足 ──────────────────────────────────

    /// ★★★ 磁盘不足与内存不足的文案必须分开
    ///
    /// ★★★ 注意这个场景的**正确行为**是什么：
    ///   16GB 机器，内存充足，磁盘只剩 1GB。
    ///   选型器挑了 0.8B（532MB < 1GB）→ **确实能跑**。
    ///
    ///   所以 `can_run` 必须是 true —— 0.8B 真的装得下。
    ///   但**磁盘受限这件事必须主动告诉用户**，
    ///   因为清一下磁盘就能用 4B（92% vs 76%）。
    ///
    /// ★★★ 这正是第十一轮实测抓出来的真缺陷：
    ///   原来磁盘不足只出现在「被排除候选」的折叠列表里，
    ///   而那个折叠区用户默认不会展开 ——
    ///   等于**信息丢失**：用户以为电脑只能这样。
    #[test]
    fn scenario_disk_shortage_suggests_cleaning_disk() {
        // 16GB 机器，内存充足，但磁盘只剩 1GB
        let s = print_report("16GB 机器但磁盘快满了", &weak_device(16, 12, 1));

        // ★ 0.8B 装得下 → 能跑
        assert!(s.can_run, "0.8B 在 1GB 磁盘上装得下，应该能跑");

        // ★★★ 但必须带上「磁盘受限」的提示 —— 否则用户不知道清磁盘能更强
        assert_eq!(
            s.limiting_factor,
            Some(crate::autopilot::LimitingFactor::DiskSpace),
            "磁盘受限必须被记录下来（否则用户以为电脑只能这样）"
        );

        // ★ 被排除的候选里必须说明磁盘问题
        let disk_r = s
            .rejected
            .iter()
            .find(|r| r.file_name.contains("4b"))
            .expect("4B 必须在排除列表里");
        assert!(
            disk_r.reason.contains("磁盘"),
            "排除理由应说明磁盘不足：{}",
            disk_r.reason
        );
        assert!(
            disk_r.reason.contains("清理"),
            "应告诉用户清理磁盘：{}",
            disk_r.reason
        );
        assert!(
            !disk_r.reason.contains("内存不足"),
            "磁盘问题不该同时报内存不足：{}",
            disk_r.reason
        );
        assert!(
            !disk_r.reason.contains("没有 .gguf"),
            "磁盘不足被误报成「没有模型文件」：{}",
            disk_r.reason
        );
    }

    /// ★★★ 磁盘不足到连 0.8B 都装不下时，才真的不能跑
    #[test]
    fn scenario_disk_too_full_blocks_even_smallest_model() {
        // 磁盘只剩 0.2GB → 连 0.8B（0.53GB）都装不下
        let s = print_report("磁盘几乎满了", &weak_device(16, 12, 0));

        assert!(!s.can_run, "0.8B 需要 0.53GB，磁盘只剩 0GB");
        assert!(
            s.blocked_reason.contains("磁盘"),
            "应说明磁盘不足：{}",
            s.blocked_reason
        );
        assert!(
            s.blocked_reason.contains("清理"),
            "应告诉用户清理磁盘：{}",
            s.blocked_reason
        );
        assert!(
            !s.blocked_reason.contains("没有 .gguf"),
            "磁盘不足被误报成「没有模型文件」：{}",
            s.blocked_reason
        );
    }

    /// ★★★ 内存与磁盘**同时**不足时，两条都要说，且给出两个解法
    #[test]
    fn scenario_both_shortages_report_both() {
        let s = print_report("内存和磁盘都不足", &weak_device(16, 1, 1));

        assert!(!s.can_run);
        assert!(
            s.blocked_reason.contains("内存") && s.blocked_reason.contains("磁盘"),
            "两种问题都要报：{}",
            s.blocked_reason
        );
        assert!(
            s.blocked_reason.contains("关闭") && s.blocked_reason.contains("清理"),
            "两个解法都要给：{}",
            s.blocked_reason
        );
    }

    // ── 场景 4：16GB 主流机 ──────────────────────────────

    /// ★★★ 16GB 机器应该拿到增强档 + 4B
    #[test]
    fn scenario_16gb_gets_performance_tier() {
        let d = weak_device(16, 10, 50);
        assert_eq!(d.tier_ceiling(), HardwareTier::Performance);

        let s = print_report("16GB 主流机", &d);
        assert_eq!(s.file_name, "qwen3.5-4b-q4km.gguf");
        assert!(s.can_run);
        assert_eq!(s.measured_accuracy, 92);
        assert!(
            s.degraded_note.is_empty(),
            "16GB 机器不该有降级说明：{}",
            s.degraded_note
        );
    }

    // ── 场景 5：未知模型（用户自己下的） ──────────────────

    /// ★★★ 用户自己下载的模型必须能用，不能因为「不在知识库里」就废掉
    #[test]
    fn scenario_unknown_user_model_is_usable() {
        let avail = vec![
            ("phi-3.5-mini-instruct-q4_k_m.gguf".into(), 2_400_000_000),
            ("qwen3.5-0.8b-q4km.gguf".into(), 532_517_120),
        ];
        let d = weak_device(16, 10, 50);
        let s = Selector::new(&avail, d).select();

        println!("\n╔══ 场景：用户自己下载的模型");
        println!("║ 选中：{}", s.file_name);
        println!("║ 理由：{}", s.reason);
        for r in &s.rejected {
            println!("║   排除 {}：{}", r.file_name, r.reason);
        }
        println!("╚══");

        // ★★★ 未实测的模型**不能拿到高准确率** ——
        //   知识库里没有实测数据，却显示 92% 就是**编造**。
        //   无论最终选中的是哪个模型，只要它是未实测的，准确率必须是中性值。
        let phi_selected = s.file_name.contains("phi");
        if phi_selected {
            assert!(
                s.measured_accuracy <= 60,
                "未实测的模型不能给高准确率：{}",
                s.measured_accuracy
            );
        }

        // ★ 要么选了未知模型，要么给了明确的排除理由 —— 不能悄无声息地消失
        let mentioned = phi_selected || s.rejected.iter().any(|r| r.file_name.contains("phi"));
        assert!(mentioned, "用户自己的模型必须在结果里出现");

        // ★★ 未实测模型被排除时，理由不能是「不会出错」这种未经验证的断言
        if !phi_selected {
            let r = s
                .rejected
                .iter()
                .find(|r| r.file_name.contains("phi"))
                .expect("phi 必须在排除列表里");
            println!("║ phi 排除理由：{}", r.reason);
            assert!(
                r.reason.contains("实测") || r.reason.contains("未实测"),
                "对未实测模型的判断必须说明依据：{}",
                r.reason
            );
        }
    }

    /// ★★★ 认不出大小的模型：排除，但**必须给出理由**
    #[test]
    fn scenario_unidentifiable_model_is_explained() {
        let avail = vec![("some-random-model.gguf".into(), 123_456_789)];
        let s = Selector::new(&avail, weak_device(16, 10, 50)).select();

        let r = s
            .rejected
            .iter()
            .find(|r| r.file_name.contains("random"))
            .expect("认不出大小的模型必须在排除列表里");
        assert!(
            r.reason.contains("无法判断"),
            "排除理由应说明「无法判断大小」：{}",
            r.reason
        );
        println!("\n║ 认不出大小的模型排除理由：{}", r.reason);
    }

    // ── 场景 6：塌陷模型在任何配置下都不能被选中 ──────────

    /// ★★★ MiniCPM5 塌陷模型在**所有**弱机配置下都不能被选中
    ///
    /// ★★★ 这是「保证流程运行」的底线：
    ///   塌陷模型会给用户「看似成功实则全空」的结果 ——
    ///   比直接报错更糟，因为它摧毁用户对整个产品的信任。
    #[test]
    fn scenario_collapsing_models_never_selected_on_any_weak_device() {
        let scenarios = [
            ("4GB/3GB 可用", weak_device(4, 3, 50)),
            ("8GB/1GB 可用", weak_device(8, 1, 50)),
            ("8GB/6GB 可用", weak_device(8, 6, 50)),
            ("16GB/2GB 可用", weak_device(16, 2, 50)),
            ("16GB/12GB 可用", weak_device(16, 12, 50)),
            ("32GB/4GB 可用", weak_device(32, 4, 50)),
        ];

        for (name, d) in scenarios {
            let s = Selector::new(&full_model_set(), d).select();
            assert!(
                !s.file_name.contains("minicpm"),
                "场景「{}」选了塌陷模型 {}",
                name,
                s.file_name
            );
            // ★ 而且必须说明为什么排除
            for bad in ["minicpm5-2b-q4km.gguf", "minicpm5-1b-q4km.gguf"] {
                if s.file_name == bad {
                    continue;
                }
                assert!(
                    s.rejected.iter().any(|r| r.file_name == bad),
                    "场景「{}」没有说明为什么排除 {}",
                    name,
                    bad
                );
            }
        }
    }

    // ── 场景 7：边界 —— 空模型目录 ────────────────────────

    /// ★★★ 没有任何模型时，错误信息必须**可操作**
    #[test]
    fn scenario_empty_directory_gives_actionable_error() {
        let s = print_report_with(
            "空模型目录",
            &weak_device(16, 10, 50),
            &[], // ★ 真的空目录
        );
        assert!(!s.can_run);
        assert!(s.file_name.is_empty());
        assert!(
            s.blocked_reason.contains("下载") || s.blocked_reason.contains("模型"),
            "错误信息应告诉用户下一步：{}",
            s.blocked_reason
        );
    }

    /// ★★★ 没有模型时**不能**误报「内存不足」或「磁盘不足」
    #[test]
    fn scenario_empty_directory_does_not_blame_hardware() {
        let s = Selector::new(&[], weak_device(4, 1, 1)).select();
        assert!(
            !s.blocked_reason.contains("内存不足"),
            "没模型时不该报内存不足：{}",
            s.blocked_reason
        );
        assert!(
            !s.blocked_reason.contains("磁盘空间不足"),
            "没模型时不该报磁盘不足：{}",
            s.blocked_reason
        );
    }
}
