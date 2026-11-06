//! 本地 AI 助手 —— Rust 能力层
//!
//! 【分层约定】
//!
//! | 模块 | 依赖 | 可独立测试 | 职责 |
//! |---|---|---|---|
//! | `hw.rs` | serde | ✅ `cargo test` | 硬件分档、错误分类、端口、密钥 |
//! | `permission.rs` | 无 | ✅ `cargo test` | 目录授权、路径安全、读写 |
//! | `autopilot.rs` | serde | ✅ `cargo test` | 设备检测、模型知识库、自动选型 |
//! | `sidecar.rs` | tauri / tokio / reqwest | ⚠️ 需完整工程 | llama-server 生命周期 |
//!
//! ★ `hw.rs` 与 `permission.rs` 被刻意做成**依赖极少**，
//!   这样 `cargo test` 不必拉起整个 Tauri 依赖树，测试跑得快、失败定位准。
//!
//! ★ 安全边界在 Rust 侧（`permission.rs`），不在 TS 侧。
//!   TS 的 `tools.ts` 只是给测试与 Web 预览用的等价实现 —— 风险 R13。

pub mod autopilot;
pub mod commands;
pub mod hw;
pub mod permission;
pub mod sidecar;
pub mod smoke;

/// ★★★ 真机验证测试（第十轮新增）
///
/// ★ 为什么用 `include!` 而不是 cargo 的集成测试（`tests/` 目录）：
///   cargo 集成测试需要链接被测 crate 的 **rlib**，
///   而 rlib 打包要删除临时归档目录 —— 本环境禁止删除操作。
///   `include!` 把测试编进 lib 的测试二进制，绕开 rlib 打包这一步。
///
/// ★ 它验证的是**真实探测链路**：
///   `hw::available_memory_gb()` 真的去跑 `vm_stat`，
///   真的去解析 —— 单元测试用构造数据，覆盖不到这一层。
///
/// ★ 典型它能抓到的 bug：
///   可用内存探测在 macOS 上解析错列 → 返回 0 → 所有模型被排除
#[cfg(test)]
#[path = "../tests/real_device.rs"]
mod real_device;

pub use commands::AppState;
pub use hw::{Backend, HardwareTier};
pub use permission::Permissions;
