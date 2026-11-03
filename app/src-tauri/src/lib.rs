//! 本地 AI 助手 —— Rust 能力层
//!
//! 【分层约定】
//!
//! | 模块 | 依赖 | 可独立测试 | 职责 |
//! |---|---|---|---|
//! | `hw.rs` | serde | ✅ `cargo test` | 硬件分档、错误分类、端口、密钥 |
//! | `permission.rs` | 无 | ✅ `cargo test` | 目录授权、路径安全、读写 |
//! | `sidecar.rs` | tauri / tokio / reqwest | ⚠️ 需完整工程 | llama-server 生命周期 |
//!
//! ★ `hw.rs` 与 `permission.rs` 被刻意做成**依赖极少**，
//!   这样 `cargo test` 不必拉起整个 Tauri 依赖树，测试跑得快、失败定位准。
//!
//! ★ 安全边界在 Rust 侧（`permission.rs`），不在 TS 侧。
//!   TS 的 `tools.ts` 只是给测试与 Web 预览用的等价实现 —— 风险 R13。

pub mod commands;
pub mod hw;
pub mod permission;
pub mod sidecar;
pub mod smoke;

pub use commands::AppState;
pub use hw::{Backend, HardwareTier};
pub use permission::Permissions;
