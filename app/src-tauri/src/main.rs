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
            // ★★★ 场景包读取（2026-12-09）—— 生态开放的第一块地基
            local_ai_assistant_lib::scenario_package::read_scenario_package,
            local_ai_assistant_lib::scenario_package::install_scenario_package,
            local_ai_assistant_lib::scenario_package::list_installed_packages,
            local_ai_assistant_lib::scenario_package::remove_installed_package,
            // ★★★ 索引下载通道（2026-12-09 第三刀）：先暂存，过闸门才提交
            local_ai_assistant_lib::scenario_package::fetch_package_registry,
            local_ai_assistant_lib::scenario_package::download_scenario_package,
            local_ai_assistant_lib::scenario_package::commit_staged_package,
            local_ai_assistant_lib::scenario_package::discard_staged_package,
            // ★★ 一键自动配置 —— 设备检测 + 模型自动选型的单一入口
            local_ai_assistant_lib::commands::autoconfigure,
            // ★★ 应用内模型下载（第三十六轮）—— 唯一允许出网的命令，带白名单与强校验
            local_ai_assistant_lib::commands::download_model,
            local_ai_assistant_lib::commands::list_models,
            local_ai_assistant_lib::commands::grant_directory,
            local_ai_assistant_lib::commands::revoke_directory,
            local_ai_assistant_lib::commands::granted_directories,
            local_ai_assistant_lib::commands::pick_directory,
            // ★★★ 记住「上次选的模型目录」（第三十九轮新增）
            //   → 之前 modelDir 只在内存 → **每次启动 App 都要重选一遍**
            //   → 只存路径字符串（用户的选择，不是用户的内容）
            local_ai_assistant_lib::commands::recall_model_dir,
            local_ai_assistant_lib::commands::remember_model_dir,
            // ★★ 选单个文件（第十九轮新增）—— 场景执行要用
            local_ai_assistant_lib::commands::pick_file,
            // ★ 第三十五轮：多选文件（票据录入场景）
            local_ai_assistant_lib::commands::pick_files,
            local_ai_assistant_lib::commands::read_authorized_file,
            local_ai_assistant_lib::commands::write_authorized_file,
            // ★★ 读二进制文件（第二十九轮新增）—— .docx（ZIP）必须走这条
            //   走 read_to_string 会把非法 UTF-8 字节替换成 U+FFFD，静默损坏文件
            local_ai_assistant_lib::commands::read_authorized_binary,
            // ★★ 写二进制文件（第三十九轮）—— .docx 回写；与读走同一套授权边界
            local_ai_assistant_lib::commands::write_authorized_binary,
            local_ai_assistant_lib::commands::start_sidecar,
            local_ai_assistant_lib::commands::stop_sidecar,
            local_ai_assistant_lib::commands::sidecar_status,
            local_ai_assistant_lib::commands::sidecar_endpoint,
            // ★★ 场景执行（第十九轮新增）
            //   llm_chat：把模型请求转发给 Rust 发（.no_proxy()，绕过系统代理）
            //   file_size：区分「文件是空的」与「文件不存在」
            local_ai_assistant_lib::commands::llm_chat,
            // ★★ 流式推理（第四十轮）—— 让用户看到模型在逐字生成
            //   与 llm_chat 同构（同样的回环 + .no_proxy() 不变量），
            //   区别是逐块把 delta 推给前端。
            local_ai_assistant_lib::commands::llm_chat_stream,
            local_ai_assistant_lib::commands::file_size,
            // ★★ 用量落盘（第二十七轮新增）—— 支撑「预算该配多少」的调参闭环
            //   record_usage：前端上报一次运行的**指标**（不含任何用户内容）
            //   usage_summary：读回汇总统计
            local_ai_assistant_lib::commands::record_usage,
            local_ai_assistant_lib::commands::usage_summary,
        ])
        .run(tauri::generate_context!())
        .expect("启动 Tauri 应用失败");
}
