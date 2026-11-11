//! 目录授权与路径安全
//!
//! ★ 为什么 Rust 侧必须**独立实现**一份，而不是复用 TS 侧：
//!   TS 侧的 `tools.ts` 是给测试与 Web 预览用的，
//!   它不是安全边界 —— 真正的边界在这个 Rust 模块里。
//!   风险登记册 R13 记的就是这件事。
//!
//! 三道检查（缺一不可）：
//!   1. 绝对路径     —— 相对路径依赖 CWD，工作目录一变语义就变
//!   2. 路径穿越     —— 拒绝 `..` 片段
//!   3. 授权目录     —— 目标必须落在用户授权的目录树内
//!
//! ★★ 第 3 条的边界处理非常容易写错：
//!   朴素的字符串前缀比较会把 `/Users/foo/bar2` 判成在 `/Users/foo/bar` 内。
//!   正确做法是比较**路径组件**，或者要求前缀以分隔符结尾。

use std::path::{Component, Path, PathBuf};

/// 授权目录集合
#[derive(Debug, Clone, Default)]
pub struct Permissions {
    granted: Vec<PathBuf>,
}

impl Permissions {
    pub fn new() -> Self {
        Self { granted: Vec::new() }
    }

    /// 授权一个目录。会自动规范化（消解 `.` / `..`）。
    ///
    /// ★ **不要求目录已存在**。
    ///   用户授权的是「我打算在这个位置工作」的**意图**，
    ///   而不是一个当前就存在的目录 —— 写入场景下目标目录常常还没建。
    ///   如果这里强制要求存在，用户就没法授权「新建」的位置。
    ///   真正执行时由 read_file / write_file 负责创建与报错。
    pub fn grant(&mut self, dir: &Path) -> Result<(), String> {
        let canon = normalize(dir);
        if !canon.is_absolute() {
            return Err(format!("授权路径必须是绝对路径: {}", canon.display()));
        }
        if !self.granted.iter().any(|g| g == &canon) {
            self.granted.push(canon);
        }
        Ok(())
    }

    /// 撤销授权
    pub fn revoke(&mut self, dir: &Path) {
        let canon = normalize(dir);
        self.granted.retain(|g| g != &canon);
    }

    /// 已授权的目录列表
    pub fn granted_dirs(&self) -> &[PathBuf] {
        &self.granted
    }

    /// ★ 路径是否在授权范围内
    ///
    /// 用 `Path::starts_with` —— 它比较的是**路径组件**而非字符串，
    /// 所以 `/Users/foo/bar2` 不会被判成在 `/Users/foo/bar` 内。
    /// （这是 Rust 标准库帮我们避开的坑；TS 侧得自己写。）
    pub fn is_granted(&self, target: &Path) -> bool {
        let t = normalize(target);
        self.granted.iter().any(|root| t.starts_with(root))
    }

    /// ★ 完整校验 —— 不通过则返回带可操作提示的错误
    pub fn check(&self, target: &Path) -> Result<PathBuf, String> {
        // ① 必须是绝对路径
        if !target.is_absolute() {
            return Err(format!(
                "路径必须是绝对路径: {}",
                target.display()
            ));
        }

        // ② 拒绝路径穿越片段
        if target
            .components()
            .any(|c| matches!(c, Component::ParentDir))
        {
            return Err(format!(
                "路径包含 `..` 穿越片段，已拒绝: {}",
                target.display()
            ));
        }

        // ③ 必须在授权目录内
        let canon = normalize(target);
        if !self.is_granted(&canon) {
            let list = if self.granted.is_empty() {
                "（尚未授权任何目录）".to_string()
            } else {
                self.granted
                    .iter()
                    .map(|p| p.display().to_string())
                    .collect::<Vec<_>>()
                    .join("、")
            };
            return Err(format!(
                "路径不在已授权的目录内: {}\n  已授权: {}\n  → 请在应用里授权该目录后再试。",
                canon.display(),
                list
            ));
        }

        Ok(canon)
    }
}

/// 路径规范化 —— 消解 `.` 与 `..`，不要求路径存在
///
/// ★ 不能用 `canonicalize()`：它要求路径**已存在**，
///   而「读文件」的目标可能正是「还不存在的文件」（写入场景）。
///   写入前做 canonicalize 会直接失败。
pub fn normalize(p: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for comp in p.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                // 弹掉最后一个普通组件；若已经没有则忽略（保持绝对路径语义）
                if !out.pop() {
                    out.push("..");
                }
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

/// 读文件（受权限约束）
///
/// 返回 (内容, 是否被截断)
pub fn read_file(perms: &Permissions, path: &Path, max_chars: usize) -> Result<(String, bool), String> {
    let canon = perms.check(path)?;
    let raw = std::fs::read_to_string(&canon)
        .map_err(|e| format!("读取文件失败 {}: {}", canon.display(), e))?;
    if raw.chars().count() > max_chars {
        let truncated: String = raw.chars().take(max_chars).collect();
        Ok((truncated, true))
    } else {
        Ok((raw, false))
    }
}

/// ★★★ 读文件为二进制（受权限约束）—— 第二十九轮新增
///
/// ★ 为什么需要这条：
///   `read_file` 走的是 `read_to_string` —— 对 .docx（ZIP 二进制）来说，
///   非法 UTF-8 字节会被**替换**成 U+FFFD，文件内容被静默损坏。
///   → 表现是「zip 解压失败」，而用户会以为是文件坏了。
///
/// ★ 授权检查与 `read_file` **完全一致** —— 走同一条 `perms.check()`。
///   新增一条读路径绝不能成为绕过授权的后门。
pub fn read_binary(perms: &Permissions, path: &Path) -> Result<Vec<u8>, String> {
    let canon = perms.check(path)?;
    std::fs::read(&canon).map_err(|e| format!("读取文件失败 {}: {}", canon.display(), e))
}

/// 写文件（受权限约束）—— 带 read-after-write 校验
///
/// ★ 为什么必须回读：磁盘满、权限不足、杀毒软件拦截都会让写失败，
///   而部分平台上写调用不报错（数据进了 page cache）。
///   不回读就会出现「界面说保存成功，文件其实没写进去」。
pub fn write_file(
    perms: &Permissions,
    path: &Path,
    content: &str,
) -> Result<usize, String> {
    let canon = perms.check(path)?;

    // 自动建目录
    if let Some(parent) = canon.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("创建目录失败 {}: {}", parent.display(), e))?;
    }

    std::fs::write(&canon, content)
        .map_err(|e| format!("写入文件失败 {}: {}", canon.display(), e))?;

    // read-after-write
    let back = std::fs::read_to_string(&canon)
        .map_err(|e| format!("写入后回读失败 {}: {}", canon.display(), e))?;
    if back != content {
        return Err(format!(
            "写入后回读校验不匹配: {}\n  期望 {} 字节，实际读回 {} 字节。\n  → 可能是磁盘空间不足或被安全软件拦截。",
            canon.display(),
            content.len(),
            back.len()
        ));
    }

    Ok(content.len())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn p(s: &str) -> PathBuf {
        PathBuf::from(s)
    }

    #[test]
    fn grants_only_inside_tree() {
        let mut perms = Permissions::new();
        perms.grant(&p("/tmp/x")).unwrap();
        assert!(perms.is_granted(&p("/tmp/x/a.txt")));
        assert!(perms.is_granted(&p("/tmp/x/deep/b.txt")));
        // ★ 相似前缀不算授权
        assert!(!perms.is_granted(&p("/tmp/x2/a.txt")));
        assert!(!perms.is_granted(&p("/tmp/y/a.txt")));
    }

    #[test]
    fn rejects_relative_and_traversal() {
        let mut perms = Permissions::new();
        perms.grant(&p("/tmp/x")).unwrap();
        assert!(perms.check(&p("relative.txt")).is_err());
        assert!(perms.check(&p("/tmp/x/../y/a.txt")).is_err());
    }

    #[test]
    fn normalize_resolves_dot_dot() {
        assert_eq!(normalize(&p("/tmp/a/./b/../c")), p("/tmp/a/c"));
    }

    #[test]
    fn empty_grants_denies_everything() {
        let perms = Permissions::new();
        assert!(!perms.is_granted(&p("/tmp/x/a.txt")));
        let err = perms.check(&p("/tmp/x/a.txt")).unwrap_err();
        assert!(err.contains("尚未授权"));
    }

    // ── 二进制读取（第二十九轮新增）───────────────────────────

    /// ★ 二进制读取必须与文本读取走**同一条**授权检查
    ///
    /// ★★★ 为什么这条测试必须有：
    ///   新增一条读路径时，最容易犯的错是「忘了加授权检查」——
    ///   而那就是一个能读任意文件的后门。
    ///   → 所以这里显式断言：未授权目录的二进制读取**必须失败**。
    #[test]
    fn binary_read_respects_the_same_permission_boundary() {
        let mut perms = Permissions::new();
        perms.grant(&p("/tmp/x")).unwrap();

        // 未授权目录 → 必须报错
        let err = read_binary(&perms, &p("/tmp/other/a.docx")).unwrap_err();
        assert!(
            err.contains("不在已授权") || err.contains("尚未授权"),
            "二进制读取绕过了授权检查: {err}"
        );

        // 相对路径 → 必须报错
        assert!(read_binary(&perms, &p("a.docx")).is_err());
    }

    /// ★ 二进制读取能拿到**原始字节**（不被 UTF-8 替换）
    ///
    /// ★★★ 这是本函数存在的全部理由：
    ///   .docx 是 ZIP 二进制，含大量非法 UTF-8 序列。
    ///   若这里走 `read_to_string`，字节会被替换成 U+FFFD → 文件静默损坏。
    ///   → 断言读出来的字节与写入的**完全一致**。
    #[test]
    fn binary_read_returns_exact_bytes_without_utf8_replacement() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("t.docx");
        // 典型 ZIP 头 + 非法 UTF-8 序列
        let bytes: Vec<u8> = vec![0x50, 0x4b, 0x03, 0x04, 0xff, 0xfe, 0xfd, 0x00, 0x80];
        std::fs::write(&file, &bytes).unwrap();

        let mut perms = Permissions::new();
        perms.grant(dir.path()).unwrap();

        let got = read_binary(&perms, &file).unwrap();
        assert_eq!(got, bytes, "二进制内容被改动（很可能发生了 UTF-8 替换）");
        assert!(
            got.windows(2).any(|w| w == [0xff, 0xfe]),
            "非法 UTF-8 字节被替换掉了 —— 这正是本函数要防的事"
        );
    }
}
