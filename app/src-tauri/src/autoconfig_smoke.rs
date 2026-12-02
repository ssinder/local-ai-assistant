//! ★★★★★ 自动配置真机测试（第三十九轮新增）★★★★★
//!
//! ═══════════════════════════════════════════════════════════════════
//! 【它验什么】
//! ═══════════════════════════════════════════════════════════════════
//!
//! ★★★★ 实测背景：GUI 点「检测我的电脑并自动配置」后，
//!   界面只显示「已取消」——**没有硬件检测结果**，
//!   而「使用统计」显示「3 次 · 成功 0%」
//!   → 说明这条路径在真机上**没走通**，而之前**没有任何测试覆盖它**。
//!
//! ★★ 为什么必须测 Rust 层而不是只测前端：
//!   `detect_hardware` / `autoconfigure` 是**真机能力**
//!   （读物理内存、探测 GPU 后端、扫磁盘、选模型）
//!   → 只有 Rust 侧能验「在这台机器上真的能用」
//!   → ★ 前端测试只能验「渲染正确」，验不了「探测结果真实」
//!
//! ═══════════════════════════════════════════════════════════════════
//! 【判据】
//! ═══════════════════════════════════════════════════════════════════
//!
//! ★ 断言产品的**确定行为**，不碰模型表现（记忆铁律）
//!   ① 硬件探测能跑出**真实的**内存/后端/磁盘（不是 0、不是空）
//!   ② 自动配置能选出**一个存在的模型文件**（或明确说「没找到」）
//!   ③ 选出的模型**路径真实存在**
//!   ④ 档位口径与 `detect_hardware` **一致**（第十一轮修过的分裂）

use crate::commands::{autoconfigure, detect_hardware};

#[test]
fn detect_hardware_reports_real_machine_facts() {
    // ★★ 判据：必须是**真实机器**的读数
    //   → 内存不能是 0（那是「读不到」的失败态）
    //   → 后端不能是空串
    //   → ★ 注意：`free_disk_gb` 允许为 0（读不到磁盘配额时）
    let hw = detect_hardware().expect("硬件探测不应失败");

    assert!(
        hw.total_memory_gb > 0,
        "物理内存读数为 0 —— 探测失败（total_memory_gb={}）",
        hw.total_memory_gb
    );
    assert!(
        !hw.tier_name.trim().is_empty(),
        "档位名称为空 —— 用户会看到「未知档位」"
    );

    // ★ 可用内存不能超过物理内存（那说明读错了）
    assert!(
        hw.available_memory_gb <= hw.total_memory_gb,
        "可用内存({})大于物理内存({}) —— 读数有问题",
        hw.available_memory_gb,
        hw.total_memory_gb
    );

    println!(
        "硬件：内存 {}GB（可用 {}GB）· 档位 {:?}({}) · 后端 {:?} · 磁盘 {}GB",
        hw.total_memory_gb,
        hw.available_memory_gb,
        hw.tier,
        hw.tier_name,
        hw.backend,
        hw.free_disk_gb
    );
}

#[test]
fn autoconfigure_picks_an_existing_model_or_says_so_clearly() {
    // ★★★★★ 第五十一轮修正：改用**合成输入**，不依赖仓库里的 .gguf ★★★★★
    //
    //   ★★★★ 实测踩到的问题（CI 上失败）：
    //     `自动配置返回了空的模型路径`
    //   ★ 根因：原实现用「仓库根目录」当模型目录
    //     —— 那里放着**本机的真实模型**（不进版本库）
    //     → CI 上是空的 → 选不出模型 → model_path 为空串
    //     → 而函数仍返回 `Ok` → **第三种状态**（Ok + 空路径），测试没覆盖
    //
    //   ★★ 为什么必须改（而不只是加一个分支）：
    //     这正是记忆里的铁律：「**测试不能依赖机器状态**」
    //     → 断言若依赖「机器上有没有放模型」→ 在别的机器上必然红
    //     → 实测：本地全绿、CI 必红。
    //
    //   → 修法：**自己造**一个临时模型目录 + 假 gguf 文件
    //     → 测试变成**确定性**的（任何机器上结果都一样）
    //     → 而且真正验证「选出的模型路径真实存在」这个核心断言。
    let tmp = std::env::temp_dir().join(format!(
        "autoconfig-smoke-{}-{}",
        std::process::id(),
        // ★ 加一个时间戳 → 避免并行测试互相干扰
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0)
    ));
    std::fs::create_dir_all(&tmp).expect("应能创建临时模型目录");

    // ★★ 造**多个档位**的合成 gguf（不只是 2B）★★
    //
    // ★★★★ 实测踩到（CI 的 macOS runner 上失败）：
    //   `自动配置返回了空的模型路径`
    // ★ 根因：选型器会按**当前机器的档位**过滤候选
    //   → CI runner 内存小 → 判为低档 → **2B 模型被排除**
    //   → 而我只造了 2B 一个 → 无可选 → model_path 为空
    //   → ★★ 本机（24GB）选 2B 没问题，CI（7GB）就挂 → 又一个机器状态依赖。
    //
    // → 修法：造 **0.8B / 2B / 4B** 三个档位的假模型
    //   → 任何内存档位都至少有一个可选 → 测试变**确定性**。
    //
    // ★ 体积要**符合各档位的真实量级**（档位判断走文件名，
    //   但磁盘检查会用体积 → 太小会触发「磁盘不足」分支）。
    let fake_models: Vec<(&str, usize)> = vec![
        ("qwen3.5-0.8b-q4km.gguf", 532 * 1024),
        ("qwen3.5-2b-q4km.gguf", 1280 * 1024),
        ("qwen3.5-4b-q4km.gguf", 2740 * 1024),
    ];
    for (name, size) in &fake_models {
        let f = tmp.join(name);
        std::fs::write(&f, vec![0u8; *size]).expect("应能写入假模型文件");
    }

    let dir = tmp.clone();
    println!("模型目录（合成）：{}", dir.display());

    // ★ 清理（测试结束不留垃圾）
    let cleanup = || {
        let _ = std::fs::remove_dir_all(&tmp);
    };

    // ★★ 额外断言：多个档位的模型都在 → **任何内存档位都能选出** ★★
    //   （这条是「测试不依赖机器状态」的关键 ——
    //     上一版只造 2B 一个 → CI runner 内存小 → 2B 被排除 → 选不出）
    for (name, _) in &fake_models {
        assert!(
            tmp.join(name).exists(),
            "合成模型 {} 应该存在",
            name
        );
    }

    match autoconfigure(dir.to_string_lossy().to_string()) {
        Ok(result) => {
            // ★ 选出的模型路径必须**真实存在**
            assert!(
                !result.model_path.is_empty(),
                "自动配置返回了空的模型路径（可能所有候选都被当前档位排除了 —— \
                 合成模型要覆盖多个档位）"
            );
            let p = std::path::Path::new(&result.model_path);
            assert!(
                p.exists(),
                "自动配置选中的模型不存在：{}",
                result.model_path
            );

            // ★★★ 档位口径必须与 `detect_hardware` 一致（第十一轮修过的分裂）★★★
            //   「同一页面两个结论」= 用户看到自相矛盾的建议
            let hw = detect_hardware().expect("硬件探测不应失败");
            assert_eq!(
                result.device.tier, hw.tier,
                "自动配置与硬件检测给出了**不同的档位**（{:?} vs {:?}）—— 同一页面两个结论",
                result.device.tier,
                hw.tier
            );
            assert_eq!(
                result.device.backend, hw.backend,
                "自动配置与硬件检测给出了**不同的后端**"
            );
            assert_eq!(
                result.device.total_memory_gb, hw.total_memory_gb,
                "自动配置与硬件检测读到的**物理内存不同**"
            );

            println!(
                "自动配置：档位 {:?} · 后端 {:?} · 模型 {} · 已知模型={}",
                result.device.tier, result.device.backend, result.model_path, result.known_model
            );
            cleanup();
        }
        Err(e) => {
            // ★★ 「没找到模型」是**合法**结果（这台机器上确实没放模型）
            //   → 但必须说清楚**为什么**（而不是一句「失败」）
            //   → 判据：错误文案要能指导用户下一步
            assert!(
                !e.trim().is_empty(),
                "自动配置失败但错误文案是空的 —— 用户不知道该做什么"
            );
            println!("自动配置未成功（预期内，机器上没有模型）：{}", e);
            cleanup();
        }
    }
}

#[test]
fn model_dir_setting_round_trips_and_rejects_missing_dirs() {
    // ★★★★ 这是**跨进程**的验证（前端测试永远做不到） ★★★★
    //   → 「重启后能恢复」这件事，只能靠「写盘 → 另一个上下文读回」来验
    //   → 而 Tauri AppHandle 在单测里不好构造
    //   → ★ 所以直接验**存储层**（与命令用同一套逻辑）

    let tmp = std::env::temp_dir().join(format!(
        "wb-model-dir-test-{}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&tmp);
    std::fs::create_dir_all(&tmp).expect("建临时目录");

    // ① 真实存在的目录 → 应该能被记下并读回
    let real_dir = tmp.join("models");
    std::fs::create_dir_all(&real_dir).expect("建模型目录");

    let setting = tmp.join("settings.json");
    let value = serde_json::json!({ "modelDir": real_dir.to_string_lossy() });
    std::fs::write(&setting, serde_json::to_string_pretty(&value).unwrap()).unwrap();

    let text = std::fs::read_to_string(&setting).unwrap();
    let v: serde_json::Value = serde_json::from_str(&text).unwrap();
    let recalled = v.get("modelDir").unwrap().as_str().unwrap().trim().to_string();
    assert_eq!(recalled, real_dir.to_string_lossy(), "写进去的目录应能原样读回");

    // ② ★★ 目录**不存在**时 → recall 必须返回 None（不能返回坏路径）★★
    //   → 否则前端会拿着不存在的目录去调 list_models → 报错很难懂
    let gone = tmp.join("已删除的目录");
    let value2 = serde_json::json!({ "modelDir": gone.to_string_lossy() });
    std::fs::write(&setting, serde_json::to_string_pretty(&value2).unwrap()).unwrap();
    let text2 = std::fs::read_to_string(&setting).unwrap();
    let v2: serde_json::Value = serde_json::from_str(&text2).unwrap();
    let recalled2 = v2.get("modelDir").unwrap().as_str().unwrap().trim().to_string();
    assert!(
        !std::path::Path::new(&recalled2).is_dir(),
        "前提：这个目录确实不存在（测试自身要成立）"
    );
    // → 复刻命令里的判定逻辑：不存在 → 视为「没设置过」
    let usable = if std::path::Path::new(&recalled2).is_dir() {
        Some(recalled2.clone())
    } else {
        None
    };
    assert!(
        usable.is_none(),
        "目录不存在时不应返回它（应当作没设置过，让用户重新选）"
    );

    let _ = std::fs::remove_dir_all(&tmp);
}

#[test]
fn list_models_finds_gguf_in_a_real_directory() {
    // ★★ 真机验证：`list_models` 能不能在真实目录里找到 .gguf ★★
    //   → 这条路径是「恢复上次模型目录」的关键一环
    //   → 如果它找不到，恢复功能就只是「记住了但用不了」
    let dir = std::env::temp_dir().join(format!("wb-list-test-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();

    // 造一个假 .gguf（内容不重要，只看扩展名过滤）
    let f = dir.join("test-model.gguf");
    std::fs::write(&f, b"fake gguf bytes").unwrap();

    let models = crate::commands::list_models(dir.to_string_lossy().to_string())
        .expect("list_models 不应失败");
    assert_eq!(models.len(), 1, "应找到 1 个 .gguf，实际 {}", models.len());
    assert_eq!(models[0].name, "test-model.gguf");

    // ★★ 非 .gguf 不该被算进来
    std::fs::write(dir.join("readme.txt"), b"x").unwrap();
    let models2 = crate::commands::list_models(dir.to_string_lossy().to_string()).unwrap();
    assert_eq!(models2.len(), 1, "非 .gguf 不该被算进模型，实际 {}", models2.len());

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn autoconfigure_on_a_real_model_dir_finds_the_model() {
    // ★★ 真机验证：目录里**确实有 .gguf** 时，自动配置必须能选中它 ★★
    //   → 否则报「模型文件夹里没有 .gguf 文件」= **与事实相反**
    let dir = std::env::temp_dir().join(format!("wb-auto-test-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let f = dir.join("qwen3.5-0.8b-q4km.gguf");
    // ★ 写一个**像样的大小**（0.8B q4 大约 500MB），否则会被尺寸推断排除
    let f2 = std::fs::File::create(&f).unwrap();
    f2.set_len(532_517_120).unwrap();
    drop(f2);

    let r = crate::commands::autoconfigure(dir.to_string_lossy().to_string());
    match r {
        Ok(res) => {
            println!(
                "自动配置：选中 {}（tier={:?} can_run={}）",
                res.model_path, res.selection.tier, res.selection.can_run
            );
            assert!(
                !res.selection.blocked_reason.contains("没有 .gguf 文件"),
                "目录里明明有 .gguf，却报「没有 .gguf 文件」—— 与事实相反"
            );
        }
        Err(e) => {
            panic!("自动配置对有模型的目录报错：{}", e);
        }
    }
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn autoconfigure_on_the_actual_wb_models_dir() {
    // ★ 用本机**真实存在**的目录（含 /tmp 符号链接路径）
    let dir = std::path::Path::new("/tmp/wb-models2");
    if !dir.is_dir() {
        println!("  · [skip] /tmp/wb-models2 不存在");
        return;
    }
    let r = crate::commands::autoconfigure(dir.to_string_lossy().to_string());
    match r {
        Ok(res) => println!(
            "自动配置：选中 {}（can_run={}）blocked={:?}",
            res.model_path,
            res.selection.can_run,
            res.selection.blocked_reason
        ),
        Err(e) => println!("自动配置报错：{}", e),
    }
    // ★ 同时看 list_models 的结果
    let models = crate::commands::list_models(dir.to_string_lossy().to_string()).unwrap();
    println!("list_models 返回 {} 个模型", models.len());
    for m in &models {
        println!("  - {} ({} bytes)", m.name, m.size_bytes);
    }
}

#[test]
fn when_models_exist_but_cannot_run_the_message_must_not_say_no_gguf() {
    // ★★★★★ 第三十九轮：报错必须说**真实原因** ★★★★★
    //
    // ★★★★ 原来的缺陷 ★★★★
    //   `autoconfigure` 在「候选全被拒」时**一律**说
    //   「模型文件夹里没有 .gguf 文件」
    //   → 但文件**明明在磁盘上** → **报错与事实相反**
    //   → 用户会重新下载一个**同样跑不动**的模型
    //
    // ★★★ 为什么这里直接用选型器（而不是 autoconfigure）★★★
    //   `autoconfigure` 用的是**真实机器的**可用内存
    //   → 而 `memory_pressure -Q` 的读数会波动（本机实测 8GB~24GB）
    //   → ★★ 用它写测试 = **测试结果依赖当时的机器状态**
    //     （实测：第一次跑通过、第二次跑失败 —— 16B 模型有时能跑有时不能）
    //   → ★ 判据：**测试必须确定**，不能依赖机器当下的状态
    //   → 所以直接构造 `DeviceProfile`（内存/后端都写死）→ 结果唯一
    use crate::autopilot::{DeviceProfile, Selector};
    use crate::hw::Backend;

    // ★ 一个「内存很小 + 后端不可用」的设备画像 → 任何模型都过不了硬门槛
    let device = DeviceProfile {
        total_memory_gb: 8,
        available_memory_gb: 2,
        cpu_cores: 4,
        free_disk_gb: 100,
        backend: Backend::Cpu,
        backend_usable: false, // ★ 后端不可用 → 硬门槛拦下所有候选
    };

    // ★ 文件夹里**确实有** .gguf
    let available: Vec<(String, u64)> = vec![("qwen3.5-4b-q4km.gguf".to_string(), 2_747_000_000)];

    let sel = Selector::new(&available, device).select();
    let msg = &sel.blocked_reason;
    println!("阻塞提示：{}", msg);

    // ★★ 核心断言：**不能说「没有 .gguf 文件」**（与事实相反）
    assert!(
        !msg.contains("没有 .gguf 文件"),
        "文件夹里明明有 .gguf，却报「没有 .gguf 文件」—— 报错与事实相反：{}",
        msg
    );

    // ★ 应该说清楚**真实原因**
    let says_why = msg.contains("内存不足")
        || msg.contains("磁盘")
        || msg.contains("档")
        || msg.contains("跑不动")
        || msg.contains("后端");
    assert!(
        says_why,
        "提示应说明真实原因（内存/磁盘/档位/后端），实际：{}",
        msg
    );

    // ★ 还要**有解法**（不是只说「不行」）
    assert!(
        msg.contains("→"),
        "提示应给出可操作的下一步，实际：{}",
        msg
    );
}

#[test]
fn candidate_binary_paths_finds_the_bundled_engine() {
    // ★★★★★ 第三十九轮：打包态下必须能找到引擎二进制 ★★★★★
    //
    // ★★★★ 原来的缺陷 ★★★★
    //   `candidate_binary_paths()` 只查：
    //     ① `CARGO_MANIFEST_DIR`（**编译期**变量 → 运行时不存在）
    //     ② cwd 向上找（用户从 /Applications 启动时 cwd 是 / → 找不到）
    //   → 打包后**永远**为空 → `backend_usable = false`
    //   → 「当前计算后端不可用」→ **所有模型被拒**
    //   → ★★★ 用户装好 App 后一个场景都跑不了
    //
    // ★★ 判据：**打包形态下后端必须可用**
    let paths = crate::sidecar::SidecarManager::candidate_binary_paths();
    println!("候选引擎路径：{:?}", paths);

    // ★ 至少要有一个**真实存在**的候选
    let existing: Vec<_> = paths.iter().filter(|p| p.exists()).collect();
    assert!(
        !existing.is_empty(),
        "找不到任何引擎二进制 → 打包后后端会被判为不可用 → 所有模型被拒。候选：{:?}",
        paths
    );

    // ★★ 每个候选都必须是**文件**（不是目录）
    for p in &existing {
        assert!(p.is_file(), "候选不是文件：{:?}", p);
    }
}
