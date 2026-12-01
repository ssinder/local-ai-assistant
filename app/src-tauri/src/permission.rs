//! 目录授权与路径安全
//!
//! ★ 为什么 Rust 侧必须**独立实现**一份，而不是复用 TS 侧：
//!   TS 侧的 `tools.ts` 是给测试与 Web 预览用的，
//!   它不是安全边界 —— 真正的边界在这个 Rust 模块里。
//!   风险登记册 R13 记的就是这件事。
//!
//! 四道检查（缺一不可）：
//!   1. 绝对路径     —— 相对路径依赖 CWD，工作目录一变语义就变
//!   2. 路径穿越     —— 拒绝 `..` 片段
//!   3. 授权目录     —— 目标必须落在用户授权的目录树内
//!   4. 符号链接     —— ★★ 第四十八轮实机测试补上（第四十八轮）
//!
//! ★★★ 第 4 条是**实机测试抓出来的漏洞**：
//!   前三道检查都只做**词法**判定 ——
//!   而授权目录里放一个指向别处的**符号链接**，
//!   就能读到授权范围**之外**的文件。
//!   → 实测：授权 `/tmp/granted`，里面放 `link -> /tmp/real`，
//!     读 `/tmp/granted/link/secret.txt` → **读到了授权外的文件内容**。
//!   → 授权边界形同虚设。
//!   → 修法：判定前把路径**解析成真实路径**（`canonicalize`），
//!     符号链接指向哪里，就按**哪里**判授权。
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
        // ★★★★ 第四十八轮：授权目录也存**真实路径** ★★★★
        //   ★ 为什么必须：
        //     macOS 上 `/tmp` 本身是 `/private/tmp` 的符号链接 →
        //     授权时存词法路径 `/tmp/x`，而读取时目标解析成 `/private/tmp/x`
        //     → `starts_with` 失败 → **所有文件都被拒绝**。
        //   → 两边都用真实路径 → 判定才一致。
        let canon = canonicalize_best_effort(&normalize(dir));
        if !canon.is_absolute() {
            return Err(format!("授权路径必须是绝对路径: {}", canon.display()));
        }
        if !self.granted.iter().any(|g| g == &canon) {
            self.granted.push(canon);
        }
        Ok(())
    }

    /// 撤销授权
    ///
    /// ★★★★ 第三十八轮：改用 `canonicalize_best_effort`（与 `grant` 一致）★★★★
    ///
    /// ★★★ 为什么必须改（这是一个**静默失效**的真实缺陷）★★★
    ///   `grant()` 存的是**真实路径**（`canonicalize_best_effort`）：
    ///     macOS 上 `/tmp` 本身是 `/private/tmp` 的符号链接
    ///     → 授权 `/tmp/x` 实际存入 `/private/tmp/x`
    ///   而原来的 `revoke()` 比的是**词法路径**（`normalize`）：
    ///     撤销时传 `/tmp/x` → 拿去比的是 `/tmp/x`
    ///     → 与存入的 `/private/tmp/x` **不相等** → `retain` 保留原记录
    ///     → ★★ **撤销变成 no-op**（用户以为撤销了，实际授权还在）
    ///
    /// ★★ 为什么它极难被发现：
    ///   ① `revoke` 的调用方（`commands.rs::revoke_directory`）
    ///      通常先调 `granted_directories()` 拿列表再回传
    ///      → 拿到的是**已 canonicalize 的路径** → 恰好能命中 → 看起来是好的
    ///   ② 只有**直接传用户原始路径**（如界面上的「撤销」按钮
    ///      记着用户当时输入的路径）才会触发
    ///   ③ 本模块的测试**完全没有覆盖 revoke**（grep 只命中定义与调用点）
    ///
    /// ★★★ 判据：**「存」与「取」成对出现时，两边的规范化必须一致** ——
    ///   `grant` 用 canonicalize，`revoke` 就必须也用 canonicalize。
    ///   否则「写进去的」和「找出来比的」不是同一个东西 → 静默失效。
    pub fn revoke(&mut self, dir: &Path) {
        let canon = canonicalize_best_effort(&normalize(dir));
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
        // ★★★★ 第四十八轮：先解析**真实路径**，再判授权 ★★★★
        //   符号链接指向哪里，就按**哪里**判授权 ——
        //   否则授权目录里的 symlink 就是一条通向外部的「后门」。
        //
        //   ★ 为什么不能只判词法路径：
        //     `normalize()` 消掉 `.` / `..`，但**不解析符号链接** →
        //     `/授权目录/link/secret.txt` 词法上在授权目录内，
        //     实际指向 `/别处/secret.txt`。
        //
        //   ★ `canonicalize` 对**不存在的路径**会失败 ——
        //     而写入场景的目标文件常常还没建。
        //   → 失败时退回词法判定（写入场景由父目录的真实路径来把关）。
        //
        // ★★★ 注意：**没有词法兜底** —— 兜底就是漏洞本身：
        //   符号链接的真实路径在授权外，而词法路径在授权内 →
        //   兜底会让它**通过** → 逃逸。
        //   → 词法路径只用于**报错信息**与**相对路径解析**，
        //     授权判定**只看真实路径**。
        let real = canonicalize_best_effort(&t);
        self.granted.iter().any(|root| real.starts_with(root))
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

/// ★ 尽力解析真实路径（符号链接 → 真实目标）
///
/// ★ `canonicalize` 对不存在的路径会失败 → 那就退回**父目录**的真实路径
///   + 文件名（写入场景：目标文件还没建，但父目录是存在的）。
fn canonicalize_best_effort(p: &Path) -> PathBuf {
    if let Ok(c) = p.canonicalize() {
        return c;
    }
    // ★ 逐级向上：找到**第一个存在的祖先**，解析它，再把剩下的段接回去。
    //   为什么不能只退一级：
    //     macOS 上 `/tmp` 本身是 `/private/tmp` 的符号链接 →
    //     授权 `/tmp/x`（不存在）时，只退一级得到 `/tmp` 的真实路径 `/private/tmp`
    //     → 接上 `x` → `/private/tmp/x` ✓
    //     但如果只退一级且父目录也不存在，就会漏掉更上层的符号链接。
    let mut suffix: Vec<&std::ffi::OsStr> = Vec::new();
    let mut cur = p;
    loop {
        let (parent, name) = match (cur.parent(), cur.file_name()) {
            (Some(parent), Some(name)) => (parent, name),
            _ => break,
        };
        suffix.push(name);
        if let Ok(c) = parent.canonicalize() {
            let mut out = c;
            for s in suffix.iter().rev() {
                out.push(s);
            }
            return out;
        }
        cur = parent;
    }
    p.to_path_buf()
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

/// ★ 写二进制文件（第三十九轮）—— .docx 回写专用通道
///
/// ★ 与 write_file 完全同一套授权边界（perms.check）+ 自动建目录 +
///   read-after-write 校验，只是字节比较而非字符串。
///   ★ 不能复用 write_file：内容转 String 会把非法 UTF-8 换成 U+FFFD，
///     那正是 .docx（ZIP）被静默损坏的根因。
pub fn write_binary(
    perms: &Permissions,
    path: &Path,
    bytes: &[u8],
) -> Result<usize, String> {
    let canon = perms.check(path)?;
    if let Some(parent) = canon.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("创建目录失败 {}: {}", parent.display(), e))?;
    }
    std::fs::write(&canon, bytes)
        .map_err(|e| format!("写入文件失败 {}: {}", canon.display(), e))?;

    // read-after-write（字节级）
    let back = std::fs::read(&canon)
        .map_err(|e| format!("写入后回读失败 {}: {}", canon.display(), e))?;
    if back != bytes {
        return Err(format!(
            "写入后回读校验不匹配: {}\n  期望 {} 字节，实际读回 {} 字节。\n  → 可能是磁盘空间不足或被安全软件拦截。",
            canon.display(), bytes.len(), back.len()
        ));
    }
    Ok(bytes.len())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn p(s: &str) -> PathBuf {
        PathBuf::from(s)
    }

    #[test]
    fn write_binary_preserves_bytes_and_checks_authorization() {
        // ★ 二进制必须逐字节往返（UTF-8 不可解码的字节也不能被改）
        let dir = tempfile::tempdir().unwrap();
        let mut perms = Permissions::new();
        perms.grant(dir.path()).unwrap();

        let target = dir.path().join("out.docx");
        let bytes: Vec<u8> = vec![0x50, 0x4b, 0x03, 0x04, 0xff, 0x00, 0x80, 0xfe];
        let n = write_binary(&perms, &target, &bytes).unwrap();
        assert_eq!(n, bytes.len());
        assert_eq!(std::fs::read(&target).unwrap(), bytes, "字节必须完全一致");

        // ★ 未授权路径必须被拒（与 write_file 同一道闸）
        let outside = std::env::temp_dir().join("permission-write-binary-outside.docx");
        let _ = std::fs::remove_file(&outside);
        assert!(write_binary(&perms, &outside, b"x").is_err());
    }

    /// ★★★★ 实机测试（第四十八轮）：符号链接能不能绕过授权 ★★★★
    ///
    /// ★ 为什么这个测试重要：
    ///   `normalize()` 只做**词法**归一化（消掉 `.` / `..`），
    ///   **不解析符号链接** → 授权目录里放一个指向别处的 symlink，
    ///   就能读到授权范围**之外**的文件。
    ///   → 而这个项目的产品承诺是「你的文件只在这台电脑上处理」，
    ///     授权目录是**安全边界**。
    #[test]
    fn symlink_inside_grant_does_not_escape() {
        // 造一个「授权目录」和一个「目录外的真实文件」
        let outside = tempfile::tempdir().unwrap();
        let secret = outside.path().join("secret.txt");
        std::fs::write(&secret, "SECRET").unwrap();

        let granted = tempfile::tempdir().unwrap();
        // 在授权目录里放一个指向外部的符号链接
        #[cfg(unix)]
        {
            let link = granted.path().join("link");
            std::os::unix::fs::symlink(outside.path(), &link).unwrap();

            let mut perms = Permissions::new();
            perms.grant(granted.path()).unwrap();

            // 通过链接访问外部文件
            let escape = link.join("secret.txt");
            let res = read_file(&perms, &escape, 20_000);

            // ★ 判据：要么直接拒绝，要么**读到的是链接本身的目标**
            //   但**不能**把授权范围外的文件内容原样返回。
            match res {
                Err(_) => { /* 拒绝 = 正确 */ }
                Ok((content, _)) => {
                    assert!(
                        !content.contains("SECRET"),
                        "★ 符号链接逃逸了授权边界！读到内容: {}",
                        content
                    );
                }
            }
        }
        #[cfg(not(unix))]
        {
            let _ = (outside, secret, granted);
        }
    }

    /// ★★★★ 第四十八轮：修复符号链接洞后，**不能引入误拒** ★★★★
    ///
    /// ★ 这条测试守护的是一个真实的副作用：
    ///   把授权判定改成「只看真实路径」之后，
    ///   macOS 上 `/tmp`（本身是 `/private/tmp` 的符号链接）这类路径
    ///   如果处理不当 → **所有文件都被拒绝** → 产品直接不可用。
    ///   → 所以要断言「正常路径仍然能读」。
    #[test]
    fn real_world_paths_still_work_after_symlink_fix() {
        let dir = tempfile::tempdir().unwrap();
        let mut perms = Permissions::new();
        perms.grant(dir.path()).unwrap();

        let f = dir.path().join("a.txt");
        std::fs::write(&f, "hello").unwrap();

        // ① 直接读
        let (content, truncated) = read_file(&perms, &f, 20_000).unwrap();
        assert_eq!(content, "hello");
        assert!(!truncated);

        // ② 带 `.` 的路径
        let dotted = dir.path().join(".").join("a.txt");
        assert!(read_file(&perms, &dotted, 20_000).is_ok(), "带 `.` 的路径应能读");

        // ③ 写入新文件（目标还不存在）
        let out = dir.path().join("new.txt");
        write_file(&perms, &out, "x").unwrap();
        assert!(out.exists(), "应能写出新文件");
    }

    /// ★★★★ 第三十八轮：`revoke` 必须真的撤销授权 ★★★★
    ///
    /// ★★★ 为什么这个测试必须有（它是「静默失效」的守卫）★★★
    ///   `grant()` 存**真实路径**（canonicalize），
    ///   而原来的 `revoke()` 比**词法路径**（normalize）
    ///   → 在符号链接目录下（macOS 的 `/tmp` 就是）→ 撤销是 **no-op**
    ///   → 用户以为撤销了，实际授权还在 → **隐私承诺失效**
    ///
    /// ★★ 判据：**「存」与「取」成对时两边规范化必须一致**
    #[test]
    fn revoke_actually_revokes_through_symlinked_paths() {
        let dir = tempfile::tempdir().unwrap();
        // ★ 造一个**符号链接目录**，模拟 macOS 的 `/tmp -> /private/tmp`
        let link_parent = dir.path().join("link_parent");
        std::fs::create_dir_all(&link_parent).unwrap();
        let real_dir = link_parent.join("real");
        std::fs::create_dir_all(&real_dir).unwrap();
        #[cfg(unix)]
        let link = link_parent.join("link");
        #[cfg(unix)]
        std::os::unix::fs::symlink(&real_dir, &link).unwrap();

        let mut perms = Permissions::new();

        #[cfg(unix)]
        {
            // ★ 授权**符号链接路径** → 存进去的是真实路径
            perms.grant(&link).unwrap();
            assert!(
                perms.is_granted(&real_dir.join("a.txt")),
                "授权后应能读到目录内的文件",
            );

            // ★★★ 撤销时传**同一个符号链接路径** → 必须真的撤销掉
            perms.revoke(&link);
            assert!(
                !perms.is_granted(&real_dir.join("a.txt")),
                "撤销后不应再能读（撤销曾经是 no-op —— grant 存真实路径，revoke 比词法路径）",
            );
            assert!(
                perms.granted_dirs().is_empty(),
                "撤销后授权列表应为空，实际：{:?}",
                perms.granted_dirs(),
            );
        }

        // ★ 无论平台，**直接用存进去的路径**撤销也必须生效
        let mut perms2 = Permissions::new();
        perms2.grant(&real_dir).unwrap();
        perms2.revoke(&real_dir);
        assert!(
            perms2.granted_dirs().is_empty(),
            "用已存储路径撤销应生效，实际：{:?}",
            perms2.granted_dirs(),
        );
    }

    /// ★★★★ 第三十八轮：撤销一个**未授权**的目录不应误伤别的授权 ★★★★
    ///
    /// ★★ 判据：撤销是「移除一条」，不是「清空全部」——
    ///   若实现写成 `self.granted.clear()` → 撤销 A 会把 B 也删掉
    #[test]
    fn revoke_only_removes_the_target_directory() {
        let mut perms = Permissions::new();
        perms.grant(&p("/tmp/keep_me")).unwrap();
        perms.grant(&p("/tmp/remove_me")).unwrap();
        assert_eq!(perms.granted_dirs().len(), 2);

        perms.revoke(&p("/tmp/remove_me"));
        assert_eq!(
            perms.granted_dirs().len(),
            1,
            "只应撤销目标目录，实际剩余：{:?}",
            perms.granted_dirs(),
        );
        assert!(perms.is_granted(&p("/tmp/keep_me/a.txt")));
        assert!(!perms.is_granted(&p("/tmp/remove_me/a.txt")));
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
