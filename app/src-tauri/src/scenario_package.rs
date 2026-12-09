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
    fn extension_check_is_case_insensitive() {
        assert!(is_allowed_extension(Path::new("a.YAML")));
        assert!(is_allowed_extension(Path::new("a.Json")));
        assert!(!is_allowed_extension(Path::new("a.ts")));
        assert!(!is_allowed_extension(Path::new("noext")));
    }
}
