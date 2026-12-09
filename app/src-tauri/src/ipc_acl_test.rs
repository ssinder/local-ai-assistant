//! ★★★ 真实 IPC + ACL 验证（2026-12-09）★★★
//!
//! ## 为什么必须走真实 IPC
//!
//! 给应用加权限清单（`capabilities/default.json`）之后，有两个问题
//! **只有走真实 IPC 才能回答**：
//!
//!   ① 加了权限清单，本项目自己的命令会不会被 ACL 拦掉？
//!   ② 原生拖放（`onDragDropEvent` → `plugin:event|listen`）现在到底能不能用？
//!
//! 普通单元测试与 `cargo test` 都**绕过**了 ACL；
//! 只有 `get_ipc_response` 走的是和真实 WebView **同一条 `on_message` 路径**。
//!
//! ## 判据设计
//!
//! ★ 第三条测试（未授权窗口必须被拒）是**判决性实验**：
//!   如果它也通过，说明 ACL 根本没生效 —— 那么前两条的「通过」就毫无意义。

use tauri::ipc::{CallbackFn, InvokeBody};
use tauri::test::{get_ipc_response, mock_builder, INVOKE_KEY};
use tauri::webview::InvokeRequest;

/// 构造一次 invoke 请求
fn request(cmd: &str) -> InvokeRequest {
    InvokeRequest {
        cmd: cmd.into(),
        callback: CallbackFn(0),
        error: CallbackFn(1),
        url: "tauri://localhost".parse().unwrap(),
        body: InvokeBody::default(),
        headers: Default::default(),
        invoke_key: INVOKE_KEY.to_string(),
    }
}

/// 用**真实 context**（含真实 tauri.conf.json 与 capabilities）构建 mock 应用
fn app() -> tauri::App<tauri::test::MockRuntime> {
    mock_builder()
        .manage(crate::AppState {
            sidecar: crate::sidecar::SidecarManager::new(),
            permissions: std::sync::Mutex::new(crate::Permissions::new()),
        })
        .invoke_handler(tauri::generate_handler![
            crate::commands::detect_hardware,
            crate::commands::granted_directories,
        ])
        .build(tauri::generate_context!())
        .expect("构建 mock 应用失败")
}

/// 监听事件的请求体。
///
/// ★ `handler` 是必填参数（`onDragDropEvent` 在真实调用里会带上它）——
///   缺了它会在**参数校验**阶段失败，那与 ACL 无关，会让测试结论失真。
fn listen_request() -> InvokeRequest {
    let mut req = request("plugin:event|listen");
    req.body = InvokeBody::Json(serde_json::json!({
        "event": "tauri://drag-drop",
        "target": { "kind": "Any" },
        "handler": 0
    }));
    req
}

#[test]
fn app_commands_are_not_gated_by_capabilities() {
    let app = app();
    let w = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
        .build()
        .unwrap();
    let res = get_ipc_response(&w, request("detect_hardware"));
    assert!(
        res.is_ok(),
        "★ 本项目自己的命令被 ACL 拦了 —— 说明加权限清单破坏了原有功能：{res:?}"
    );
}

#[test]
fn event_listen_is_allowed_on_main_window() {
    let app = app();
    let w = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
        .build()
        .unwrap();
    let res = get_ipc_response(&w, listen_request());
    assert!(
        res.is_ok(),
        "★ main 窗口应能监听事件（capabilities 授了 core:event:default）：{res:?}"
    );
}

#[test]
fn event_listen_is_denied_on_unlisted_window() {
    let app = app();
    let w = tauri::WebviewWindowBuilder::new(&app, "other", Default::default())
        .build()
        .unwrap();
    let res = get_ipc_response(&w, listen_request());
    let err = match res {
        Err(v) => v.to_string(),
        Ok(_) => panic!("★ 未授权窗口必须被拒 —— 若它也通过，说明 ACL 根本没生效，前两条测试毫无意义"),
    };
    // ★ 判据必须**区分「被 ACL 拒」与「参数错」**：两者都是 Err，但只有前者算数
    assert!(
        !err.contains("invalid args"),
        "★ 这条必须是被 ACL 拒的，而不是参数校验失败（否则证明不了 ACL 在生效）：{err}"
    );
    println!("未授权窗口的错误（应为权限类）：{err}");
}
