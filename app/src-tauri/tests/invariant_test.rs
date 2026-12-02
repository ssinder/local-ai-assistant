//! ★★★★★ 守卫：选型决策的**理由措辞**在各种档位下都成立 ★★★★★
//!
//! ═══════════════════════════════════════════════════════════════════
//! 【为什么需要这个】
//! ═══════════════════════════════════════════════════════════════════
//!
//! ★★★ 实测踩到（CI 的 macOS runner 上失败）：
//!   `排除理由应说明会出错：需要 标准 档（你的电脑是 轻量 档，跑不了这么大的模型）`
//!
//! ★★★ 根因：排除理由的**措辞随档位变**：
//!   · 低档（跑不动）→ 「需要 标准 档（…跑不了这么大的模型）」
//!   · 高档（模型会塌陷）→ 「实测会在结构化抽取时出错：…字段塌陷」
//! → 而旧断言只接受后者的字面量（"塌陷" / "出错"）
//!   → **低档机器上必然失败** → 依赖了机器状态。
//!
//! ═══════════════════════════════════════════════════════════════════
//! 【★ 本守卫做什么】
//! ═══════════════════════════════════════════════════════════════════
//!
//! ★ 遍历 **4GB ~ 64GB** 的各种档位，验证「排除理由的不变量」都成立：
//!   ① 塌陷模型一定在排除列表里
//!   ② 理由不是空话（长度 ≥ 6）
//!   ③ 理由**指向具体原因**（模型名 / 档位 / 跑不了 / 塌陷 …）
//!      → **不指定具体措辞**，因为措辞不是被测语义
//!
//! ★ 这样无论落在哪个措辞分支都成立 → 测试变确定性。
use local_ai_assistant_lib::autopilot::{DeviceProfile, Selector};
use local_ai_assistant_lib::hw::Backend;

fn device(total_gb: u32) -> DeviceProfile {
    DeviceProfile {
        total_memory_gb: total_gb,
        available_memory_gb: total_gb,
        cpu_cores: 12,
        free_disk_gb: 28,
        backend: Backend::Metal,
        backend_usable: true,
    }
}

#[test]
fn invariant_holds_across_tiers() {
    let candidates: Vec<(String, u64)> = vec![
        ("qwen3.5-0.8b-q4km.gguf".into(), 532_517_120),
        ("qwen3.5-2b-q4km.gguf".into(), 1_280_835_840),
        ("qwen3.5-4b-q4km.gguf".into(), 2_740_937_888),
        ("minicpm5-2b-q4km.gguf".into(), 1_561_318_368),
    ];
    // ★ 遍历各种内存档（模拟不同 CI runner / 开发机）
    for gb in [4u32, 6, 8, 12, 16, 24, 32, 64] {
        let s = Selector::new(&candidates, device(gb)).select();
        let mini = s.rejected.iter().find(|r| r.file_name.contains("minicpm"));
        assert!(mini.is_some(), "{}GB 档下塌陷模型必须在排除列表里", gb);
        let reason = &mini.unwrap().reason;
        assert!(reason.len() >= 6, "{}GB 档下理由太简略：{}", gb, reason);
        let mentions = ["minicpm", "档", "跑不了", "超出", "太大", "塌陷", "出错"]
            .iter().any(|k| reason.contains(k));
        assert!(mentions, "{}GB 档下理由必须指向具体原因：{}", gb, reason);
        println!("{}GB → {}", gb, reason);
    }
}
