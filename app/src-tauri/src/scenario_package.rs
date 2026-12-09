//! ★★★ 场景包读取（2026-12-09）—— 生态开放的第一块地基 ★★★
//!
//! ## 为什么需要
//!
//! 现在场景包是**构建期**静态展开的（`import.meta.glob`），
//! 第三方包**物理上装不进来** —— 这是路线图里「从优质项目到万星项目的关键一步」。
//!
//! 要支持运行时安装，Rust 侧必须先能**安全地读一个场景包目录**。
//!
//! ## ★★★ 安全设计（这一层本身就是防线）★★★
//!
//! 1. **扩展名白名单**：只接受 `.yaml/.yml/.json/.tmpl/.md`。
//!    出现任何其它扩展名（尤其 `.ts` / `.js`）→ **整包拒绝**。
//!    → 代码文件**根本进不来**，不需要靠「运行时沙箱」兜底。
//! 2. **符号链接一律拒绝**：防止把包指向授权目录之外。
//! 3. **体积与数量上限**：单文件 1 MiB、整包 4 MiB、最多 200 个文件。
//! 4. **必须授权**：走 `permission::Permissions::is_granted`，与读用户文件同一条边界。
//! 5. **必须有 `manifest.yaml`**：不是目录就能当场景包。
//!
//! ★ 纯函数 `collect_package_files` 不碰 Tauri、不碰授权，可单测；
//!   命令层只负责「授权 + 调它」。

use serde::Serialize;
use std::path::{Path, PathBuf};
use tauri::Manager;

/// 允许的扩展名（唯一真相源）
pub const ALLOWED_EXTENSIONS: &[&str] = &["yaml", "yml", "json", "tmpl", "md"];

/// 单文件上限
pub const MAX_FILE_BYTES: u64 = 1024 * 1024;
/// 整包上限
pub const MAX_TOTAL_BYTES: u64 = 4 * 1024 * 1024;
/// 文件数上限
pub const MAX_FILES: usize = 200;
/// 目录递归深度上限
pub const MAX_DEPTH: usize = 4;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PackageFile {
    /// 包内相对路径（统一用 `/`，跨平台一致）
    pub path: String,
    pub content: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScenarioPackage {
    /// 场景 id（目录名净化后）
    pub id: String,
    pub files: Vec<PackageFile>,
}

/// 扩展名是否在白名单里（小写比较）
pub fn is_allowed_extension(path: &Path) -> bool {
    match path.extension().and_then(|e| e.to_str()) {
        Some(ext) => ALLOWED_EXTENSIONS.contains(&ext.to_ascii_lowercase().as_str()),
        None => false,
    }
}

fn walk(dir: &Path, root: &Path, depth: usize, out: &mut Vec<PackageFile>, total: &mut u64) -> Result<(), String> {
    if depth > MAX_DEPTH {
        return Err(format!("场景包目录层级超过 {MAX_DEPTH} 层，拒绝读取"));
    }
    let entries = std::fs::read_dir(dir)
        .map_err(|e| format!("读不了目录 {}：{e}", dir.display()))?;

    // ★ 排序：保证同一次读取的顺序稳定（测试与界面都依赖它）
    let mut paths: Vec<PathBuf> = Vec::new();
    for entry in entries {
        let entry = entry.map_err(|e| format!("读目录项失败：{e}"))?;
        paths.push(entry.path());
    }
    paths.sort();

    for path in paths {
        let name = match path.file_name().and_then(|n| n.to_str()) {
            Some(n) => n.to_string(),
            None => continue,
        };
        // ★ 隐藏文件直接跳过（.DS_Store / .git 之类不该进包）
        if name.starts_with('.') {
            continue;
        }

        let meta = std::fs::symlink_metadata(&path)
            .map_err(|e| format!("读不到 {} 的元信息：{e}", path.display()))?;
        // ★ 符号链接一律拒绝（防止指向授权目录之外）
        if meta.file_type().is_symlink() {
            return Err(format!(
                "场景包里出现了符号链接：{} —— 拒绝读取（防止指向授权目录之外）",
                path.display()
            ));
        }

        if meta.is_dir() {
            walk(&path, root, depth + 1, out, total)?;
            continue;
        }
        if !meta.is_file() {
            continue;
        }

        // ★★★ 扩展名白名单：不是声明/文本文件 → 整包拒绝 ★★★
        if !is_allowed_extension(&path) {
            return Err(format!(
                "场景包里出现了不允许的文件类型：{}（只接受 {}）\n  → 外部场景包不能带代码文件",
                path.display(),
                ALLOWED_EXTENSIONS.iter().map(|e| format!(".{e}")).collect::<Vec<_>>().join(" / ")
            ));
        }
        if meta.len() > MAX_FILE_BYTES {
            return Err(format!(
                "文件过大：{}（{} 字节，上限 {MAX_FILE_BYTES}）",
                path.display(),
                meta.len()
            ));
        }
        if out.len() >= MAX_FILES {
            return Err(format!("场景包文件数超过 {MAX_FILES} 个，拒绝读取"));
        }

        let content = std::fs::read_to_string(&path)
            .map_err(|e| format!("读不了 {}（必须是 UTF-8 文本）：{e}", path.display()))?;
        *total += content.len() as u64;
        if *total > MAX_TOTAL_BYTES {
            return Err(format!("场景包总大小超过 {MAX_TOTAL_BYTES} 字节，拒绝读取"));
        }

        let rel = path
            .strip_prefix(root)
            .map_err(|e| format!("算相对路径失败：{e}"))?
            .components()
            .map(|c| c.as_os_str().to_string_lossy().to_string())
            .collect::<Vec<_>>()
            .join("/");

        out.push(PackageFile { path: rel, content });
    }
    Ok(())
}

/// ★ 收集一个场景包目录里的全部可读文件（纯函数：可单测）
pub fn collect_package_files(root: &Path) -> Result<Vec<PackageFile>, String> {
    let manifest = root.join("manifest.yaml");
    if !manifest.is_file() {
        return Err(format!(
            "这个目录不是场景包：缺少 manifest.yaml（{}）",
            root.display()
        ));
    }

    let mut out = Vec::new();
    let mut total = 0u64;
    walk(root, root, 1, &mut out, &mut total)?;
    if out.is_empty() {
        return Err("场景包里没有可读的文件".into());
    }
    Ok(out)
}

// ─────────────────────────────────────────────────────────────
// 索引下载通道（2026-12-09 第三刀）
// ─────────────────────────────────────────────────────────────

/// ★ 允许下载场景包/索引的域名（GitHub 一族）。
///   与模型下载的白名单**分开**：模型只从 HF 来，场景包只从 GitHub 来，
///   两者互不扩大对方的攻击面。
pub const PACKAGE_HOSTS: &[&str] = &[
    "github.com",
    "raw.githubusercontent.com",
    "objects.githubusercontent.com",
    "codeload.github.com",
    "githubusercontent.com",
];

fn package_host_of(url: &str) -> Option<String> {
    let rest = url.split_once("://").map(|(_, r)| r)?;
    let authority = rest.split('/').next()?;
    if authority.is_empty() {
        return None;
    }
    let host = authority.rsplit('@').next()?;
    let host = host.split(':').next()?;
    if host.is_empty() {
        return None;
    }
    Some(host.to_ascii_lowercase())
}

/// ★ URL 是否指向允许的包下载域名（必须 https）
pub fn is_allowed_package_url(url: &str) -> bool {
    if !url.starts_with("https://") {
        return false;
    }
    let Some(host) = package_host_of(url) else {
        return false;
    };
    PACKAGE_HOSTS
        .iter()
        .any(|h| host == *h || host.ends_with(&format!(".{h}")))
}

/// 索引文件大小上限
pub const MAX_REGISTRY_BYTES: u64 = 256 * 1024;

#[derive(Debug, serde::Deserialize)]
struct BundleFile {
    path: String,
    content: String,
}

#[derive(Debug, serde::Deserialize)]
struct Bundle {
    files: Vec<BundleFile>,
}

/// ★ 校验一个「包 bundle」（内存里的 JSON）—— 与目录读取**同一套规则**
///
/// ★ 为什么不做成 zip：解压要引新依赖，而 zip slip / 符号链接 / 代码文件
///   每一项都是攻击面。JSON bundle 只有「路径 + 内容」，
///   规则可以在**这里**一次验完，不需要解压后补救。
pub fn validate_bundle(raw: &str) -> Result<Vec<PackageFile>, String> {
    let bundle: Bundle = serde_json::from_str(raw)
        .map_err(|e| format!("场景包不是合法的 JSON bundle：{e}"))?;
    if bundle.files.is_empty() {
        return Err("场景包里没有文件".into());
    }

    let mut out: Vec<PackageFile> = Vec::new();
    let mut seen = std::collections::BTreeSet::new();
    let mut total = 0u64;

    for f in bundle.files {
        if !is_safe_rel_path(&f.path) {
            return Err(format!("场景包里有不安全的路径：{}", f.path));
        }
        if !is_allowed_extension(Path::new(&f.path)) {
            return Err(format!(
                "场景包里有不允许的文件类型：{}（只接受 {}）\n  → 外部场景包不能带代码文件",
                f.path,
                ALLOWED_EXTENSIONS.iter().map(|e| format!(".{e}")).collect::<Vec<_>>().join(" / ")
            ));
        }
        if !seen.insert(f.path.clone()) {
            return Err(format!("场景包里有重复路径：{}", f.path));
        }
        if f.content.len() as u64 > MAX_FILE_BYTES {
            return Err(format!("文件过大：{}（上限 {MAX_FILE_BYTES} 字节）", f.path));
        }
        total += f.content.len() as u64;
        if total > MAX_TOTAL_BYTES {
            return Err(format!("场景包总大小超过 {MAX_TOTAL_BYTES} 字节"));
        }
        if out.len() >= MAX_FILES {
            return Err(format!("场景包文件数超过 {MAX_FILES} 个"));
        }
        out.push(PackageFile { path: f.path, content: f.content });
    }

    if !out.iter().any(|f| f.path == "manifest.yaml") {
        return Err("场景包里没有 manifest.yaml".into());
    }
    Ok(out)
}

/// 暂存目录（过闸门之前不落地到正式位置）
pub fn staging_root(dest_root: &Path) -> PathBuf {
    dest_root.join(".staging")
}

fn write_files(files: &[PackageFile], dest: &Path) -> Result<(), String> {
    std::fs::create_dir_all(dest).map_err(|e| format!("建不了目录：{e}"))?;
    for f in files {
        if !is_safe_rel_path(&f.path) {
            let _ = std::fs::remove_dir_all(dest);
            return Err(format!("场景包里有不安全的路径：{}", f.path));
        }
        let target = dest.join(&f.path);
        if let Some(parent) = target.parent() {
            std::fs::create_dir_all(parent).map_err(|e| format!("建不了子目录：{e}"))?;
        }
        std::fs::write(&target, &f.content).map_err(|e| format!("写不了 {}：{e}", f.path))?;
    }
    Ok(())
}

/// ★ 把一份已校验的文件集写进**暂存区**（闸门通过前不落地）
pub fn stage_files(files: &[PackageFile], dest_root: &Path, raw_id: &str) -> Result<ScenarioPackage, String> {
    let id = crate::commands::sanitize_scenario_id(raw_id);
    if id.is_empty() || id != raw_id {
        return Err(format!("场景 id 不合法：{raw_id}"));
    }
    let dest = staging_root(dest_root).join(&id);
    if dest.exists() {
        let _ = std::fs::remove_dir_all(&dest);
    }
    if let Err(e) = write_files(files, &dest) {
        let _ = std::fs::remove_dir_all(&dest);
        return Err(e);
    }
    Ok(ScenarioPackage { id, files: files.to_vec() })
}

/// ★ 提交暂存区里的包（闸门通过后）
pub fn commit_staged(dest_root: &Path, id: &str) -> Result<(), String> {
    let safe = crate::commands::sanitize_scenario_id(id);
    if safe.is_empty() || safe != id {
        return Err(format!("场景 id 不合法：{id}"));
    }
    let from = staging_root(dest_root).join(&safe);
    let to = dest_root.join(&safe);
    if !from.is_dir() {
        return Err(format!("没有待安装的「{safe}」（可能已处理）"));
    }
    if to.exists() {
        return Err(format!("已经装过一个叫「{safe}」的功能了，先移除再装"));
    }
    std::fs::rename(&from, &to).map_err(|e| format!("提交安装失败：{e}"))
}

/// ★ 丢弃暂存区里的包（闸门拒绝时）
pub fn discard_staged(dest_root: &Path, id: &str) -> Result<(), String> {
    let safe = crate::commands::sanitize_scenario_id(id);
    if safe.is_empty() || safe != id {
        return Err(format!("场景 id 不合法：{id}"));
    }
    let dir = staging_root(dest_root).join(&safe);
    if dir.exists() {
        std::fs::remove_dir_all(&dir).map_err(|e| format!("清理暂存失败：{e}"))?;
    }
    Ok(())
}

/// ★ 校验字节的 SHA-256（下载后、解析前）
pub fn verify_bytes_sha256(bytes: &[u8], expected: &str) -> Result<(), String> {
    use sha2::{Digest, Sha256};
    let expected = expected.trim().to_ascii_lowercase();
    if expected.is_empty() {
        return Err("索引里没有给 SHA-256，拒绝下载（无法校验完整性）".into());
    }
    let got = format!("{:x}", Sha256::digest(bytes));
    if got != expected {
        return Err(format!(
            "场景包 SHA-256 不匹配：实际 {got}，索引里是 {expected}\n  → 文件损坏或被篡改，已丢弃"
        ));
    }
    Ok(())
}

/// 拉取字节（带域名白名单 + 跳转终点白名单 + 大小上限）
async fn fetch_bytes(url: &str, max_bytes: u64) -> Result<Vec<u8>, String> {
    if !is_allowed_package_url(url) {
        return Err(format!("下载地址不在允许域名内：{url}"));
    }
    let client = reqwest::Client::new();
    let resp = client
        .get(url)
        .send()
        .await
        .map_err(|e| format!("连接失败：{e}\n  → 请检查网络或代理设置"))?;
    // ★ 跳转终点也要过白名单（与模型下载同一条纪律）
    let final_url = resp.url().to_string();
    if !is_allowed_package_url(&final_url) {
        return Err(format!("下载源跳转到了不在允许域名内的地址：{final_url}"));
    }
    if !resp.status().is_success() {
        return Err(format!("服务器返回 HTTP {}", resp.status().as_u16()));
    }
    if let Some(len) = resp.content_length() {
        if len > max_bytes {
            return Err(format!("文件过大（{len} 字节，上限 {max_bytes}）"));
        }
    }
    let bytes = resp
        .bytes()
        .await
        .map_err(|e| format!("接收数据失败：{e}"))?;
    if bytes.len() as u64 > max_bytes {
        return Err(format!("文件过大（{} 字节，上限 {max_bytes}）", bytes.len()));
    }
    Ok(bytes.to_vec())
}

/// ★ 拉取索引（返回原始 JSON 文本，由产品侧解析）
#[tauri::command]
pub async fn fetch_package_registry(url: String) -> Result<String, String> {
    let bytes = fetch_bytes(&url, MAX_REGISTRY_BYTES).await?;
    String::from_utf8(bytes).map_err(|_| "索引不是 UTF-8 文本".to_string())
}

/// ★★★ 下载一个场景包到**暂存区**（不直接安装 —— 产品侧还要过纯声明式闸门）★★★
#[tauri::command]
pub async fn download_scenario_package(
    app: tauri::AppHandle,
    url: String,
    sha256: String,
    id: String,
) -> Result<ScenarioPackage, String> {
    let bytes = fetch_bytes(&url, MAX_TOTAL_BYTES).await?;
    verify_bytes_sha256(&bytes, &sha256)?;
    let raw = String::from_utf8(bytes).map_err(|_| "场景包不是 UTF-8 文本".to_string())?;
    let files = validate_bundle(&raw)?;

    let root = packages_root(&app)?;
    std::fs::create_dir_all(&root).map_err(|e| format!("建不了安装目录：{e}"))?;
    stage_files(&files, &root, &id)
}

/// ★ 提交暂存区里的包（闸门通过后由产品侧调用）
#[tauri::command]
pub fn commit_staged_package(app: tauri::AppHandle, id: String) -> Result<(), String> {
    commit_staged(&packages_root(&app)?, &id)
}

/// ★ 丢弃暂存区里的包（闸门拒绝时）
#[tauri::command]
pub fn discard_staged_package(app: tauri::AppHandle, id: String) -> Result<(), String> {
    discard_staged(&packages_root(&app)?, &id)
}

// ─────────────────────────────────────────────────────────────
// 持久化：装进应用数据目录 / 列出 / 移除（2026-12-09）
// ─────────────────────────────────────────────────────────────

/// 已安装包的根目录名（应用数据目录下）
pub const PACKAGES_DIR: &str = "packages";

/// 相对路径必须安全：不允许 `..`、绝对路径、空段
pub fn is_safe_rel_path(rel: &str) -> bool {
    if rel.is_empty() || rel.starts_with('/') || rel.contains('\\') {
        return false;
    }
    rel.split('/').all(|seg| !seg.is_empty() && seg != "." && seg != "..")
}

/// ★ 把一个已通过校验的包**装进**应用数据目录（纯函数：可单测）
///
/// ★ 为什么要复制而不是「记住原路径」：
///   原路径是用户随手选的文件夹（可能被删、被改名、被移走），
///   而「装了一个功能」应该是**产品的状态**，不该依赖外部目录还在不在。
pub fn install_package_from(src: &Path, dest_root: &Path, raw_id: &str) -> Result<ScenarioPackage, String> {
    let files = collect_package_files(src)?;
    // ★ id 由产品侧从 manifest 里解析后传进来（目录名是用户随手选的，不是场景身份）
    let id = crate::commands::sanitize_scenario_id(raw_id);
    if id.is_empty() || id != raw_id {
        return Err(format!("场景 id 不合法：{raw_id}（只允许小写字母、数字、- 和 _）"));
    }

    let dest = dest_root.join(&id);
    if dest.exists() {
        return Err(format!("已经装过一个叫「{id}」的功能了，先移除再装"));
    }
    std::fs::create_dir_all(&dest).map_err(|e| format!("建不了安装目录：{e}"))?;

    for f in &files {
        // ★ 防御纵深：写入前再验一次相对路径（虽然 collect 已经是从 strip_prefix 来的）
        if !is_safe_rel_path(&f.path) {
            let _ = std::fs::remove_dir_all(&dest);
            return Err(format!("场景包里有不安全的路径：{}", f.path));
        }
        let target = dest.join(&f.path);
        if let Some(parent) = target.parent() {
            std::fs::create_dir_all(parent).map_err(|e| format!("建不了子目录：{e}"))?;
        }
        std::fs::write(&target, &f.content).map_err(|e| format!("写不了 {}：{e}", f.path))?;
    }

    Ok(ScenarioPackage { id, files })
}

/// ★ 列出已安装的包（坏掉的包跳过，但把原因带回去 —— 不静默丢）
pub fn list_packages(dest_root: &Path) -> (Vec<ScenarioPackage>, Vec<String>) {
    let mut packages = Vec::new();
    let mut warnings = Vec::new();

    let entries = match std::fs::read_dir(dest_root) {
        Ok(e) => e,
        // ★ 没装过任何包 → 目录不存在是**正常情况**，不是错误
        Err(_) => return (packages, warnings),
    };

    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("?");
        if name.starts_with('.') {
            continue;
        }
        match collect_package_files(&path) {
            Ok(files) => packages.push(ScenarioPackage {
                id: name.to_string(),
                files,
            }),
            Err(e) => warnings.push(format!("{name}：{e}")),
        }
    }
    packages.sort_by(|a, b| a.id.cmp(&b.id));
    (packages, warnings)
}

/// ★ 移除一个已安装的包（纯函数：可单测）
pub fn remove_package(dest_root: &Path, id: &str) -> Result<(), String> {
    let safe = crate::commands::sanitize_scenario_id(id);
    if safe.is_empty() || safe != id {
        return Err(format!("包名不合法：{id}"));
    }
    let dir = dest_root.join(&safe);
    // ★ 双保险：必须在根目录内
    if dir.parent() != Some(dest_root) {
        return Err("包目录不在安装根目录内，拒绝移除".into());
    }
    if !dir.exists() {
        return Err(format!("没有装过「{safe}」"));
    }
    std::fs::remove_dir_all(&dir).map_err(|e| format!("删不掉 {safe}：{e}"))
}

fn packages_root(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("取不到应用数据目录: {e}"))?;
    Ok(dir.join(PACKAGES_DIR))
}

/// ★★★ 安装：授权 → 读 → **复制进应用数据目录**（重启后还在）★★★
#[tauri::command]
pub fn install_scenario_package(
    app: tauri::AppHandle,
    state: tauri::State<'_, crate::commands::AppState>,
    dir: String,
    id: String,
) -> Result<ScenarioPackage, String> {
    let dir_path = crate::permission::normalize(Path::new(&dir));
    {
        let perms = state
            .permissions
            .lock()
            .map_err(|_| "授权状态被占用，请稍后重试".to_string())?;
        if !perms.is_granted(&dir_path) {
            return Err("请先授权这个文件夹，再安装场景包".into());
        }
    }
    let root = packages_root(&app)?;
    std::fs::create_dir_all(&root).map_err(|e| format!("建不了安装目录：{e}"))?;
    install_package_from(&dir_path, &root, &id)
}

/// ★ 列出已安装的包（启动时恢复用）
#[tauri::command]
pub fn list_installed_packages(app: tauri::AppHandle) -> Result<Vec<ScenarioPackage>, String> {
    let root = packages_root(&app)?;
    let (packages, warnings) = list_packages(&root);
    for w in warnings {
        eprintln!("[场景包] 跳过：{w}");
    }
    Ok(packages)
}

/// ★ 移除一个已安装的包
#[tauri::command]
pub fn remove_installed_package(app: tauri::AppHandle, id: String) -> Result<(), String> {
    let root = packages_root(&app)?;
    remove_package(&root, &id)
}

/// ★ 读取一个**已授权**的场景包目录（唯一入口）
#[tauri::command]
pub fn read_scenario_package(
    state: tauri::State<'_, crate::commands::AppState>,
    dir: String,
) -> Result<ScenarioPackage, String> {
    let dir_path = crate::permission::normalize(Path::new(&dir));
    {
        let perms = state
            .permissions
            .lock()
            .map_err(|_| "授权状态被占用，请稍后重试".to_string())?;
        if !perms.is_granted(&dir_path) {
            return Err("请先授权这个文件夹，再安装场景包".into());
        }
    }

    let files = collect_package_files(&dir_path)?;
    let raw_id = dir_path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("scenario");
    Ok(ScenarioPackage {
        id: crate::commands::sanitize_scenario_id(raw_id),
        files,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    fn write(dir: &Path, rel: &str, content: &str) {
        let p = dir.join(rel);
        if let Some(parent) = p.parent() {
            std::fs::create_dir_all(parent).unwrap();
        }
        std::fs::write(p, content).unwrap();
    }

    #[test]
    fn happy_path_reads_declarative_files() {
        let dir = tempdir().unwrap();
        write(dir.path(), "manifest.yaml", "id: demo\n");
        write(dir.path(), "prompts/a.tmpl", "hello");
        write(dir.path(), "schemas/b.json", "{}");

        let files = collect_package_files(dir.path()).unwrap();
        let paths: Vec<&str> = files.iter().map(|f| f.path.as_str()).collect();
        assert!(paths.contains(&"manifest.yaml"));
        // ★ 相对路径统一用 '/'（Windows 上也不能出现 '\'）
        assert!(paths.contains(&"prompts/a.tmpl"), "{paths:?}");
        assert!(paths.contains(&"schemas/b.json"), "{paths:?}");
        assert!(paths.iter().all(|p| !p.contains('\\')), "{paths:?}");
    }

    #[test]
    fn code_files_are_rejected() {
        let dir = tempdir().unwrap();
        write(dir.path(), "manifest.yaml", "id: demo\n");
        write(dir.path(), "tools/evil.ts", "export const x = 1");

        let err = collect_package_files(dir.path()).unwrap_err();
        assert!(err.contains("不允许的文件类型"), "{err}");
        assert!(err.contains(".ts"), "{err}");
    }

    #[test]
    fn missing_manifest_is_rejected() {
        let dir = tempdir().unwrap();
        write(dir.path(), "prompts/a.tmpl", "hello");
        let err = collect_package_files(dir.path()).unwrap_err();
        assert!(err.contains("不是场景包"), "{err}");
    }

    #[test]
    fn hidden_files_are_skipped() {
        let dir = tempdir().unwrap();
        write(dir.path(), "manifest.yaml", "id: demo\n");
        write(dir.path(), ".DS_Store", "junk");
        let files = collect_package_files(dir.path()).unwrap();
        assert!(files.iter().all(|f| !f.path.contains("DS_Store")));
    }

    #[test]
    fn symlinks_are_rejected() {
        let dir = tempdir().unwrap();
        write(dir.path(), "manifest.yaml", "id: demo\n");
        let outside = tempdir().unwrap();
        write(outside.path(), "secret.md", "top secret");
        let link = dir.path().join("link.md");
        #[cfg(unix)]
        std::os::unix::fs::symlink(outside.path().join("secret.md"), &link).unwrap();

        #[cfg(unix)]
        {
            let err = collect_package_files(dir.path()).unwrap_err();
            assert!(err.contains("符号链接"), "{err}");
        }
    }

    #[test]
    fn oversized_file_is_rejected() {
        let dir = tempdir().unwrap();
        write(dir.path(), "manifest.yaml", "id: demo\n");
        let big = "x".repeat((MAX_FILE_BYTES + 1) as usize);
        write(dir.path(), "prompts/big.tmpl", &big);
        let err = collect_package_files(dir.path()).unwrap_err();
        assert!(err.contains("文件过大"), "{err}");
    }

    #[test]
    fn install_copies_files_and_survives_source_removal() {
        let src = tempdir().unwrap();
        let dest = tempdir().unwrap();
        write(src.path(), "manifest.yaml", "id: demo\n");
        write(src.path(), "prompts/a.tmpl", "hello");

        let pkg = install_package_from(src.path(), dest.path(), "demo").unwrap();
        assert_eq!(pkg.id, "demo");
        assert!(dest.path().join("demo/manifest.yaml").is_file());
        assert!(dest.path().join("demo/prompts/a.tmpl").is_file());

        // ★ 源目录删掉也不影响已安装的包
        std::fs::remove_dir_all(src.path()).unwrap();
        let (list, warnings) = list_packages(dest.path());
        assert_eq!(list.len(), 1);
        assert!(warnings.is_empty(), "{warnings:?}");
        assert_eq!(list[0].files.len(), 2);
    }

    #[test]
    fn install_rejects_duplicate_id() {
        let src = tempdir().unwrap();
        let dest = tempdir().unwrap();
        write(src.path(), "manifest.yaml", "id: demo\n");
        install_package_from(src.path(), dest.path(), "demo").unwrap();
        let err = install_package_from(src.path(), dest.path(), "demo").unwrap_err();
        assert!(err.contains("已经装过"), "{err}");
    }

    #[test]
    fn install_rejects_package_with_code() {
        let src = tempdir().unwrap();
        let dest = tempdir().unwrap();
        write(src.path(), "manifest.yaml", "id: demo\n");
        write(src.path(), "tools/evil.ts", "x");
        let err = install_package_from(src.path(), dest.path(), "demo").unwrap_err();
        assert!(err.contains("不允许的文件类型"), "{err}");
        // ★ 失败时不能留下半个包
        assert!(!dest.path().join("demo").exists());
    }

    #[test]
    fn list_packages_on_missing_root_is_not_an_error() {
        let dest = tempdir().unwrap();
        let missing = dest.path().join("nope");
        let (list, warnings) = list_packages(&missing);
        assert!(list.is_empty() && warnings.is_empty());
    }

    #[test]
    fn list_packages_reports_broken_package_instead_of_dropping_silently() {
        let dest = tempdir().unwrap();
        write(dest.path(), "broken/manifest.yaml", "id: x\n");
        write(dest.path(), "broken/tools/evil.ts", "x");
        let (list, warnings) = list_packages(dest.path());
        assert!(list.is_empty());
        assert_eq!(warnings.len(), 1, "{warnings:?}");
        assert!(warnings[0].contains("broken"));
    }

    #[test]
    fn remove_package_deletes_and_rejects_bad_ids() {
        let dest = tempdir().unwrap();
        write(dest.path(), "demo/manifest.yaml", "id: demo\n");
        remove_package(dest.path(), "demo").unwrap();
        assert!(!dest.path().join("demo").exists());

        assert!(remove_package(dest.path(), "../etc").is_err());
        assert!(remove_package(dest.path(), "不存在").is_err());
    }

    #[test]
    fn install_rejects_ids_that_are_not_already_sanitized() {
        let src = tempdir().unwrap();
        let dest = tempdir().unwrap();
        write(src.path(), "manifest.yaml", "id: demo\n");
        // ★ 大写、斜杠、点号都不允许 —— Rust 只接受**已净化**的 id
        assert!(install_package_from(src.path(), dest.path(), "Demo").is_err());
        assert!(install_package_from(src.path(), dest.path(), "../evil").is_err());
        assert!(install_package_from(src.path(), dest.path(), "a/b").is_err());
        assert!(install_package_from(src.path(), dest.path(), "").is_err());
    }

    #[test]
    fn package_url_allowlist_is_github_only() {
        assert!(is_allowed_package_url("https://raw.githubusercontent.com/a/b/main/x.json"));
        assert!(is_allowed_package_url("https://github.com/a/b/releases/download/v1/x.json"));
        assert!(is_allowed_package_url("https://objects.githubusercontent.com/x"));
        // ★ 伪装域名与非 https 必须被拒
        assert!(!is_allowed_package_url("https://github.com.evil.com/x.json"));
        assert!(!is_allowed_package_url("http://github.com/x.json"));
        assert!(!is_allowed_package_url("https://evil.com/x.json"));
        assert!(!is_allowed_package_url("not a url"));
    }

    #[test]
    fn bundle_rejects_code_and_unsafe_paths() {
        let code = r#"{"files":[{"path":"manifest.yaml","content":"id: demo"},{"path":"tools/evil.ts","content":"x"}]}"#;
        let err = validate_bundle(code).unwrap_err();
        assert!(err.contains("不允许的文件类型"), "{err}");

        let traversal = r#"{"files":[{"path":"../evil.yaml","content":"x"},{"path":"manifest.yaml","content":"id: d"}]}"#;
        assert!(validate_bundle(traversal).unwrap_err().contains("不安全的路径"));

        let dup = r#"{"files":[{"path":"manifest.yaml","content":"a"},{"path":"manifest.yaml","content":"b"}]}"#;
        assert!(validate_bundle(dup).unwrap_err().contains("重复路径"));

        let noManifest = r#"{"files":[{"path":"prompts/a.tmpl","content":"x"}]}"#;
        assert!(validate_bundle(noManifest).unwrap_err().contains("manifest.yaml"));

        assert!(validate_bundle("not json").is_err());
        assert!(validate_bundle(r#"{"files":[]}"#).is_err());
    }

    #[test]
    fn bundle_happy_path() {
        let ok = r#"{"files":[{"path":"manifest.yaml","content":"id: demo"},{"path":"prompts/a.tmpl","content":"hi"}]}"#;
        let files = validate_bundle(ok).unwrap();
        assert_eq!(files.len(), 2);
        assert!(files.iter().any(|f| f.path == "manifest.yaml"));
    }

    #[test]
    fn staging_commit_discard_roundtrip() {
        let dest = tempdir().unwrap();
        let files = vec![
            PackageFile { path: "manifest.yaml".into(), content: "id: demo".into() },
            PackageFile { path: "prompts/a.tmpl".into(), content: "hi".into() },
        ];
        let pkg = stage_files(&files, dest.path(), "demo").unwrap();
        assert_eq!(pkg.id, "demo");
        // ★ 暂存时正式目录里还没有
        assert!(!dest.path().join("demo").exists());
        assert!(staging_root(dest.path()).join("demo/manifest.yaml").is_file());

        commit_staged(dest.path(), "demo").unwrap();
        assert!(dest.path().join("demo/manifest.yaml").is_file());
        assert!(!staging_root(dest.path()).join("demo").exists());

        // ★ 再提交一次必须失败（已安装）
        assert!(commit_staged(dest.path(), "demo").is_err());
    }

    #[test]
    fn discard_removes_staging_only() {
        let dest = tempdir().unwrap();
        let files = vec![PackageFile { path: "manifest.yaml".into(), content: "id: demo".into() }];
        stage_files(&files, dest.path(), "demo").unwrap();
        discard_staged(dest.path(), "demo").unwrap();
        assert!(!staging_root(dest.path()).join("demo").exists());
        // ★ 丢弃不存在的暂存不算错误（幂等）
        assert!(discard_staged(dest.path(), "demo").is_ok());
    }

    #[test]
    fn sha256_mismatch_is_rejected() {
        let bytes = b"hello";
        // sha256("hello")
        let ok = "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824";
        assert!(verify_bytes_sha256(bytes, ok).is_ok());
        assert!(verify_bytes_sha256(bytes, "deadbeef").is_err());
        // ★ 没有 SHA 就拒绝（不静默放行）
        assert!(verify_bytes_sha256(bytes, "").is_err());
    }

    #[test]
    fn unsafe_rel_paths_are_rejected() {
        assert!(is_safe_rel_path("prompts/a.tmpl"));
        assert!(!is_safe_rel_path("../evil"));
        assert!(!is_safe_rel_path("/abs"));
        assert!(!is_safe_rel_path("a/../b"));
        assert!(!is_safe_rel_path(""));
    }

    #[test]
    fn extension_check_is_case_insensitive() {
        assert!(is_allowed_extension(Path::new("a.YAML")));
        assert!(is_allowed_extension(Path::new("a.Json")));
        assert!(!is_allowed_extension(Path::new("a.ts")));
        assert!(!is_allowed_extension(Path::new("noext")));
    }
}
