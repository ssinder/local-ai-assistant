//! ★★★ sidecar 端到端冒烟测试 —— example 薄壳 ★★★
//!
//! ## 怎么跑
//!
//! ```bash
//! cd app/src-tauri
//! cargo run --example sidecar_smoke -- /path/to/model.gguf
//! ```
//!
//! 没有模型文件时它会跳过并返回 0 —— 这样 CI 上不会因为缺模型而红。
//!
//! ## ★ 为什么要做薄壳
//!
//! 验证逻辑本体在 `src/smoke.rs` 里（因为 `cargo test` 与受限环境下的
//! 直编流程都需要能直接编译它 —— 两者都不方便链接 example）。
//!
//! 本文件只负责「把 main 接到验证逻辑上」，**不重复任何验证代码** ——
//! 这样 example 与 `cargo test` 跑的是同一份逻辑，不会出现
//! 「example 里改了、test 里没改」的割裂。

use local_ai_assistant_lib::smoke::run_smoke;

#[tokio::main]
async fn main() {
    let ok = run_smoke().await;
    if !ok {
        std::process::exit(1);
    }
}
