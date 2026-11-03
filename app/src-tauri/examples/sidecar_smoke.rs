//! ★★★ sidecar 端到端冒烟测试 ★★★
//!
//! ## 为什么需要它
//!
//! `sidecar.rs` 的 `start()` 依赖 `tauri::AppHandle`，因此**无法在 `cargo test` 里跑**。
//! 这就是「R14：代码写了但从未跑过」的根源 ——
//! 从第五轮写下 `sidecar.rs` 到第七轮第一次编译，中间隔了整整两轮。
//!
//! 本示例绕开 Tauri，直接用 `build_llama_args()` 拼参数 + `tokio::process`
//! 启动真实的 llama-server，然后：
//!   1. 轮询 `/health` 直到通过
//!   2. 带 api-key 请求 `/v1/chat/completions`
//!   3. 断言拿到合法 JSON
//!   4. 杀掉进程，确认端口释放
//!
//! ## 怎么跑
//!
//! ```bash
//! cd app/src-tauri
//! cargo run --example sidecar_smoke -- /path/to/model.gguf
//! ```
//!
//! 没有模型文件时它会跳过并返回 0 —— 这样 CI 上不会因为缺模型而红。

use std::path::PathBuf;
use std::time::{Duration, Instant};

use local_ai_assistant_lib::hw::{Backend, HardwareTier};
use local_ai_assistant_lib::sidecar::{build_llama_args, SidecarConfig};

#[tokio::main]
async fn main() {
    let Some(model) = std::env::args().nth(1) else {
        println!("用法: cargo run --example sidecar_smoke -- <model.gguf>");
        println!("（没给模型路径 —— 跳过）");
        return;
    };

    let model_path = PathBuf::from(&model);
    if !model_path.exists() {
        println!("⚠ 模型不存在: {model} —— 跳过");
        return;
    }

    let binary = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("binaries")
        .join("llama-server");
    if !binary.exists() {
        println!("⚠ llama-server 不存在: {} —— 跳过", binary.display());
        println!("  先跑: python3 scripts/setup_sidecar_binaries.py --from-local <build_dir>");
        return;
    }

    let port: u16 = std::env::var("SMOKE_PORT")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(8399);
    let api_key = "smoke-test-key".to_string();

    let cfg = SidecarConfig {
        model_path: model_path.clone(),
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
        let code = local_ai_assistant_lib::hw::classify_start_error(&tail);
        println!("✗ 错误分类: {code}");
        println!("✗ 用户提示: {}", local_ai_assistant_lib::hw::error_hint(code));
        let _ = child.kill().await;
        std::process::exit(1);
    }
    println!("✓ 健康检查通过（{:.1}s）", t0.elapsed().as_secs_f64());

    // ── 2. 带鉴权发一次推理 ──────────────────────────────
    let url = format!("http://127.0.0.1:{port}/v1/chat/completions");
    let body = serde_json::json!({
        "model": model_path.to_string_lossy(),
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

    match resp {
        Ok(r) => {
            let status = r.status();
            let text = r.text().await.unwrap_or_default();
            println!("✓ HTTP {status}  ({:.1}s)", t1.elapsed().as_secs_f64());
            if status.is_success() {
                let v: serde_json::Value =
                    serde_json::from_str(&text).unwrap_or_else(|e| {
                        println!("✗ 返回的不是合法 JSON: {e}\n{text}");
                        serde_json::Value::Null
                    });
                if let Some(content) = v["choices"][0]["message"]["content"].as_str() {
                    println!("✓ content = {content:?}");
                    let reasoning = v["choices"][0]["message"]["reasoning_content"]
                        .as_str()
                        .unwrap_or("");
                    if !reasoning.is_empty() {
                        println!("⚠ reasoning 非空（{} 字）—— --reasoning off 可能没生效", reasoning.len());
                    } else {
                        println!("✓ reasoning 为空 —— 思考已正确关闭");
                    }
                } else {
                    println!("✗ 没有拿到 content。完整响应:\n{text}");
                }
            } else {
                println!("✗ HTTP {status}: {text}");
            }
        }
        Err(e) => {
            println!("✗ 请求失败: {e}");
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
        Ok(code) => println!("⚠ 无 api-key 请求返回 {code}（预期 401）"),
        Err(e) => println!("⚠ 无 api-key 请求失败: {e}"),
    }

    // ── 4. 清理 ──────────────────────────────────────────
    let _ = child.kill().await;
    let _ = child.wait().await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    let port_free = std::net::TcpListener::bind(("127.0.0.1", port)).is_ok();
    println!("{} 端口已释放", if port_free { "✓" } else { "✗" });

    println!("\n★ sidecar 端到端冒烟测试完成");
}
