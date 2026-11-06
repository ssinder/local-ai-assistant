// Windows 发布版不弹控制台窗口
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

//! 本地 AI 助手 —— 应用入口
//!
//! 只做三件事：
//!   1. 初始化应用状态（sidecar 管理器 + 目录授权）
//!   2. 注册 invoke 接口
//!   3. 启动 Tauri
//!
//! ★ 业务逻辑一律不写在这里 —— 编排层在 TS 侧（app/src/orchestrator/），
//!   这里只做「把能力暴露出去」。

fn main() {
    tauri::Builder::default()
        .manage(local_ai_assistant_lib::AppState {
            sidecar: local_ai_assistant_lib::sidecar::SidecarManager::new(),
            permissions: std::sync::Mutex::new(local_ai_assistant_lib::Permissions::new()),
        })
        .invoke_handler(tauri::generate_handler![
            local_ai_assistant_lib::commands::detect_hardware,
            // ★★ 一键自动配置 —— 设备检测 + 模型自动选型的单一入口
            local_ai_assistant_lib::commands::autoconfigure,
            local_ai_assistant_lib::commands::list_models,
            local_ai_assistant_lib::commands::grant_directory,
            local_ai_assistant_lib::commands::revoke_directory,
            local_ai_assistant_lib::commands::granted_directories,
            local_ai_assistant_lib::commands::pick_directory,
            local_ai_assistant_lib::commands::read_authorized_file,
            local_ai_assistant_lib::commands::write_authorized_file,
            local_ai_assistant_lib::commands::start_sidecar,
            local_ai_assistant_lib::commands::stop_sidecar,
            local_ai_assistant_lib::commands::sidecar_status,
            local_ai_assistant_lib::commands::sidecar_endpoint,
        ])
        .run(tauri::generate_context!())
        .expect("启动 Tauri 应用失败");
}
