//! ★★★ sidecar 端到端冒烟测试（可复用模块） ★★★
//!
//! ## 为什么它是一个模块而不是只放在 examples/ 里
//!
//! `sidecar.rs` 的 `start()` 依赖 `tauri::AppHandle`，因此**无法在 `cargo test` 里跑**。
//! 这正是「R14：代码写了但从未跑过」的根源 —— 从第五轮写下 `sidecar.rs`
//! 到第七轮第一次编译，中间空了整整两轮。
//!
//! ## 为什么不能只放在 examples/ 里
//!
//! 第九轮发现：本项目的工作环境里 **所有删除操作都被工具层拦截**。
//! 而 `cargo` 产出 `.rlib` 需要创建并删除临时归档目录 —— 于是
//! 「编译 example → 链接 lib rlib」这条路也被堵死。
//!
//! 但 `--test` 模式能正常产出可执行文件（不需要 .rlib）。
//!
//! 所以这里把逻辑放在 `src/` 下做成模块，让三条入口都能到达
//! **同一份验证逻辑**（单一真相源）：
//!
//! | 入口 | 命令 | 场景 |
//! |---|---|---|
//! | `cargo test` | `cargo test --lib smoke` | 常规开发 |
//! | 直编脚本 | `scripts/rustc_direct_build.sh smoke` | 沙箱/受限环境 |
//! | example | `cargo run --example sidecar_smoke -- <model>` | 手动调试 |
//!
//! 三条路径跑的是同一段代码 —— 不会出现「example 里的逻辑能过，
//! 但 `cargo test` 里没有覆盖」这种割裂。

use std::path::PathBuf;
use std::time::{Duration, Instant};

use crate::hw::{Backend, HardwareTier};
use crate::sidecar::{build_llama_args, SidecarConfig};

/// 模型路径：优先 `SMOKE_MODEL` 环境变量，其次第一个命令行参数。
///
/// ★ 用环境变量是**为了绕开当前环境的参数传递限制** ——
///   直编流程下 example 与 lib 是两个独立的 rustc 调用，
///   只能通过环境变量传递配置。
pub fn resolve_model_path() -> Option<PathBuf> {
    let raw = std::env::var("SMOKE_MODEL")
        .ok()
        .or_else(|| std::env::args().nth(1))?;
    if raw.trim().is_empty() {
        return None;
    }
    Some(PathBuf::from(raw))
}

/// llama-server 可执行文件位置。
///
/// 优先用 `SMOKE_BIN` 环境变量覆盖（便于指向临时构建），
/// 否则用打包进应用的 `binaries/llama-server`。
pub fn resolve_binary() -> PathBuf {
    if let Ok(p) = std::env::var("SMOKE_BIN") {
        if !p.trim().is_empty() {
            return PathBuf::from(p);
        }
    }
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("binaries")
        .join("llama-server")
}

/// 端到端冒烟测试的主体。
///
/// 返回 `true` 表示全部检查通过；`false` 表示有检查未通过。
/// 缺模型/缺二进制时返回 `true`（跳过）—— CI 上不该因为缺资产而红。
pub async fn run_smoke() -> bool {
    let Some(model) = resolve_model_path() else {
        println!("（没给模型路径 —— 跳过）");
        return true;
    };

    if !model.exists() {
        println!("⚠ 模型不存在: {} —— 跳过", model.display());
        return true;
    }

    let binary = resolve_binary();
    if !binary.exists() {
        println!("⚠ llama-server 不存在: {} —— 跳过", binary.display());
        println!("  先跑: python3 scripts/setup_sidecar_binaries.py --from-local <build_dir>");
        return true;
    }

    let port: u16 = std::env::var("SMOKE_PORT")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(8399);
    let api_key = "smoke-test-key".to_string();

    let cfg = SidecarConfig {
        model_path: model.clone(),
        port,
        api_key: api_key.clone(),
        tier: HardwareTier::Standard,
        backend: Backend::Metal,
        app_origin: "tauri://localhost".into(),
        template_path: None,
        memory_margin_mb: 512,
    };

    let args = build_llama_args(&cfg);
    println!("▶ 启动参数: {:?}", args);

    let mut cmd = tokio::process::Command::new(&binary);
    cmd.args(&args)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);

    let mut child = cmd.spawn().expect("启动 llama-server 失败");
    let pid = child.id();
    println!("▶ pid = {pid:?}, port = {port}");

    // ── 1. 健康检查 ──────────────────────────────────────
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(3))
        .no_proxy()
        .build()
        .unwrap();

    let health_url = format!("http://127.0.0.1:{port}/health");
    let t0 = Instant::now();
    let mut healthy = false;
    while t0.elapsed() < Duration::from_secs(120) {
        if let Ok(resp) = client.get(&health_url).send().await {
            if resp.status().is_success() {
                healthy = true;
                break;
            }
        }
        // 进程死了就别等了
        if let Ok(Some(_)) = child.try_wait() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
    }

    if !healthy {
        // 把 stderr 尾部打出来 —— 这正是 classify_start_error 要分类的原文
        let mut tail = String::new();
        if let Some(stderr) = child.stderr.as_mut() {
            use tokio::io::AsyncReadExt;
            let mut buf = vec![0u8; 8192];
            if let Ok(n) = stderr.read(&mut buf).await {
                tail = String::from_utf8_lossy(&buf[..n]).to_string();
            }
        }
        println!("✗ 健康检查失败。stderr 尾部:\n{tail}");
        let code = crate::hw::classify_start_error(&tail);
        println!("✗ 错误分类: {code}");
        println!("✗ 用户提示: {}", crate::hw::error_hint(code));
        let _ = child.kill().await;
        return false;
    }
    println!("✓ 健康检查通过（{:.1}s）", t0.elapsed().as_secs_f64());

    // ── 2. 带鉴权发一次推理 ──────────────────────────────
    let url = format!("http://127.0.0.1:{port}/v1/chat/completions");
    let body = serde_json::json!({
        "model": model.to_string_lossy(),
        "messages": [{"role": "user", "content": "只回复一个词：你好"}],
        "temperature": 0.1,
        "max_tokens": 64,
    });

    let t1 = Instant::now();
    let resp = client
        .post(&url)
        .header("Authorization", format!("Bearer {api_key}"))
        .json(&body)
        .send()
        .await;

    let mut all_ok = true;
    match resp {
        Ok(r) => {
            let status = r.status();
            let text = r.text().await.unwrap_or_default();
            println!("✓ HTTP {status}  ({:.1}s)", t1.elapsed().as_secs_f64());
            if status.is_success() {
                let v: serde_json::Value = serde_json::from_str(&text).unwrap_or_else(|e| {
                    println!("✗ 返回的不是合法 JSON: {e}\n{text}");
                    serde_json::Value::Null
                });
                if let Some(content) = v["choices"][0]["message"]["content"].as_str() {
                    println!("✓ content = {content:?}");
                    let reasoning = v["choices"][0]["message"]["reasoning_content"]
                        .as_str()
                        .unwrap_or("");
                    if !reasoning.is_empty() {
                        println!(
                            "⚠ reasoning 非空（{} 字）—— --reasoning off 可能没生效",
                            reasoning.len()
                        );
                        all_ok = false;
                    } else {
                        println!("✓ reasoning 为空 —— 思考已正确关闭");
                    }
                } else {
                    println!("✗ 没有拿到 content。完整响应:\n{text}");
                    all_ok = false;
                }
            } else {
                println!("✗ HTTP {status}: {text}");
                all_ok = false;
            }
        }
        Err(e) => {
            println!("✗ 请求失败: {e}");
            all_ok = false;
        }
    }

    // ── 3. 鉴权必须真的生效 ──────────────────────────────
    let noauth = client
        .post(&url)
        .json(&body)
        .send()
        .await
        .map(|r| r.status().as_u16());
    match noauth {
        Ok(code) if code == 401 => println!("✓ 无 api-key 请求被拒（401）—— 鉴权生效"),
        Ok(code) => {
            println!("⚠ 无 api-key 请求返回 {code}（预期 401）");
            all_ok = false;
        }
        Err(e) => {
            println!("⚠ 无 api-key 请求失败: {e}");
            all_ok = false;
        }
    }

    // ── 4. 清理 ──────────────────────────────────────────
    let _ = child.kill().await;
    let _ = child.wait().await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    let port_free = std::net::TcpListener::bind(("127.0.0.1", port)).is_ok();
    println!("{} 端口已释放", if port_free { "✓" } else { "✗" });
    if !port_free {
        all_ok = false;
    }

    println!("\n★ sidecar 端到端冒烟测试完成");
    all_ok
}

#[cfg(test)]
mod tests {
    use super::*;

    /// ★ 同一个 smoke 逻辑的 test 形态 —— 让 `cargo test` 也能跑端到端验证。
    ///
    /// 没给 `SMOKE_MODEL` 时直接跳过（返回 Ok），CI 上不会因缺资产而红。
    #[tokio::test]
    async fn sidecar_end_to_end_smoke() {
        if resolve_model_path().is_none() {
            println!("（SMOKE_MODEL 未设置 —— 跳过端到端冒烟测试）");
            return;
        }
        let ok = run_smoke().await;
        assert!(ok, "sidecar 端到端冒烟测试未全部通过（见上方输出）");
    }
}
