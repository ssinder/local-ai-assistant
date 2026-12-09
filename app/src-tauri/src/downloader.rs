//! 应用内模型下载器 —— 低依赖核心（第三十六轮）
//!
//! ★★ 为什么单独成一个模块、且刻意少依赖：
//!   下载器最危险的不是「下不下来」，而是「大小对但内容损坏」——
//!   `scripts/fetch_model.py:30-44` 记录了实测踩坑：分段写入偏移算错后，
//!   文件大小完全正确、llama-server 能加载、tok/s 正常，但输出乱码碎片。
//!   尾部检查查不出来，只有 SHA-256 能查。
//!   → 所以把这些校验抽成**纯函数**，用测试把「损坏必被拦截」钉死，
//!     再接网络与 UI。这一层不碰 Tauri、不碰网络，cargo test 直接跑。

use serde::Serialize;
use sha2::{Digest, Sha256};
use std::sync::OnceLock;
use std::fs::{File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};

/// 下载进度事件（通过 Tauri Channel 推给前端）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadProgress {
    pub phase: String,       // preparing / downloading / verifying / done / failed
    pub downloaded: u64,
    pub total: u64,
    pub message: String,
}

/// 一次 fetch 的结果元信息（内容通过 sink 回调边收边写，不进内存）。
#[derive(Debug, Clone)]
pub struct FetchOutcome {
    /// 服务端声明的文件总长度（来自 Content-Range 的 total）
    pub total: u64,
}

/// 字节接收器：fetch 每拿到一块就调它。返回 Err 表示写入失败，中止下载。
pub type ChunkSink<'a> = dyn FnMut(&[u8]) -> Result<(), String> + 'a;

/// 获取从 `start` 起的数据流。
/// ★ 签名刻意抽象：真机实现用 reqwest stream，测试注入假实现复刻损坏响应。
///   约定：实现内部**必须**校验 206 + Content-Range（调用 parse_content_range），
///   并把收到的字节通过 sink 交给调用方写文件。
pub type FetchRange<'a> = dyn FnMut(u64, &mut ChunkSink<'_>) -> Result<FetchOutcome, String> + 'a;

// ─────────────────────────────────────────────────────────────
// 域名白名单 —— 下载是唯一允许出网的能力，必须锁死目标
// ─────────────────────────────────────────────────────────────

/// 共享模型目录（TS 与 Rust 读同一份字节，防漂移）。
const MODEL_CATALOG_JSON: &str = include_str!("../../src/orchestrator/model-catalog.json");

/// 主下载源（HuggingFace）。镜像列表在目录里，由 `mirrors()` 给出。
pub const PRIMARY_BASE: &str = "https://huggingface.co";

/// 目录里的一个模型。
///
/// ★ `repo`/`file` 是**下载源**的真实坐标（必须真实存在，否则下载必失败）；
///   `local_name` 是**落盘文件名** —— 它必须能在 `autopilot.rs` 的知识库里查到，
///   否则用户下到的模型会被当成「未实测模型」。
/// ★ `sha256` 钉死官方值：拿到它就不再需要联网查 API（国内网络下 HF API 常不可达）。
#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogModel {
    pub id: String,
    pub repo: String,
    pub file: String,
    pub local_name: String,
    pub sha256: String,
    pub size_bytes: u64,
    // ★ JSON 里是 sizeGB（全大写 B），serde 的 camelCase 会期望 sizeGb —— 必须显式改名
    #[serde(rename = "sizeGB")]
    pub size_gb: f64,
    pub label: String,
}

#[derive(Debug, Clone, serde::Deserialize)]
struct CatalogFile {
    mirrors: Vec<String>,
    #[serde(rename = "recommendedId")]
    recommended_id: String,
    models: Vec<CatalogModel>,
}

/// 解析共享目录。解析失败直接 panic —— 共享表坏了却静默跳过
/// 会让前后端各用各的，用户下载完选不中（比报错更危险）。
fn catalog() -> &'static CatalogFile {
    static C: OnceLock<CatalogFile> = OnceLock::new();
    C.get_or_init(|| {
        serde_json::from_str(MODEL_CATALOG_JSON).expect("model-catalog.json 解析失败")
    })
}

/// 目录里的全部模型（按目录顺序）。
pub fn catalog_models() -> &'static [CatalogModel] {
    &catalog().models
}

/// 全部模型 id（给前端做下拉、给错误信息列举可选值）。
pub fn model_ids() -> Vec<String> {
    catalog_models().iter().map(|m| m.id.clone()).collect()
}

/// 按 id 取模型；未知 id 返回 None（调用方必须拒绝，不能瞎猜一个）。
pub fn model_by_id(id: &str) -> Option<&'static CatalogModel> {
    catalog_models().iter().find(|m| m.id == id)
}

/// 推荐模型。目录里没有 `recommendedId` 对应的条目 → panic（配置坏了必须炸）。
pub fn recommended_model() -> &'static CatalogModel {
    let id = catalog().recommended_id.clone();
    model_by_id(&id).expect("model-catalog.json 的 recommendedId 指向不存在的模型")
}

/// 下载源列表（主源 + 镜像）。顺序即尝试顺序。
pub fn mirrors() -> &'static [String] {
    &catalog().mirrors
}

/// 允许下载的域名（HuggingFace 及其 LFS CDN + 国内镜像）。
/// ★ 命令只收 {模型 id, dir}，URL 在 Rust 侧拼装；这里再兜一层，
///   防止将来有人误把「任意 URL」传进来，把下载器变成通用 fetch 代理。
const ALLOWED_HOSTS: &[&str] = &[
    "huggingface.co",
    "cdn-lfs.huggingface.co",
    "cdn-lfs-us-1.huggingface.co",
    "cdn-lfs-eu-1.huggingface.co",
    // ★ 国内镜像（2026-12-09 新增）：实测直连 huggingface.co 在国内超时，
    //   而 hf-mirror.com 可达 —— 没有它，国内用户即使仓库名对了也下不到模型。
    "hf-mirror.com",
    // ★ HF 的 Xet/CDN 跳转目标（2026-12-09 实测）：镜像与主源都会 302 到
    //   cas-bridge.xethub.hf.co。**必须放行**，否则跟随跳转后会被最终 URL 校验拦掉。
    //   用后缀匹配覆盖 cas-bridge / transfer 等子域。
    "xethub.hf.co",
    "hf.co",
];

/// 从 URL 里取出 host（不引入 url crate，简单可靠即可）。
/// 形状不对返回 None —— 调用方据此拒绝。
fn host_of(url: &str) -> Option<String> {
    let rest = url.split_once("://").map(|(_, r)| r)?;
    let authority = rest.split('/').next()?;
    if authority.is_empty() {
        return None;
    }
    // 去掉 userinfo 与端口
    let host = authority.rsplit('@').next()?;
    let host = host.split(':').next()?;
    if host.is_empty() {
        return None;
    }
    Some(host.to_ascii_lowercase())
}

/// URL 是否指向允许的下载域名。
pub fn is_allowed_download_url(url: &str) -> bool {
    let Some(host) = host_of(url) else { return false };
    ALLOWED_HOSTS.iter().any(|h| host == *h || host.ends_with(&format!(".{h}")))
}

/// 校验仓库名：只允许 [A-Za-z0-9._-]/[A-Za-z0-9._-]，且拒绝 `..`/`.`/空段
/// —— 否则 `Qwen/../evil` 会把 URL 指到别的仓库。
fn validate_repo(repo: &str) -> Result<(), String> {
    if repo.is_empty() || !repo.chars().all(|c| c.is_ascii_alphanumeric() || "._-/".contains(c)) {
        return Err("模型仓库名格式不对（只允许字母、数字、点、横线、下划线和斜杠）".into());
    }
    if repo.split('/').any(|seg| seg == ".." || seg == "." || seg.is_empty()) {
        return Err("模型仓库名含有非法路径段".into());
    }
    Ok(())
}

/// 校验文件名：不允许路径穿越。
fn validate_file(file: &str) -> Result<(), String> {
    if file.is_empty() || file.contains('/') || file.contains('\\') || file.contains("..") {
        return Err("模型文件名格式不对（不能包含路径）".into());
    }
    Ok(())
}

/// 校验下载源 base：必须是 https，且拼出来的地址落在白名单域名内。
fn validate_base(base: &str) -> Result<&str, String> {
    let base = base.trim_end_matches('/');
    if !base.starts_with("https://") {
        return Err(format!("下载源必须使用 https：{base}"));
    }
    Ok(base)
}

/// 拼装某个下载源的解析下载地址。
pub fn resolve_url(base: &str, repo: &str, file: &str) -> Result<String, String> {
    validate_repo(repo)?;
    validate_file(file)?;
    let base = validate_base(base)?;
    let url = format!("{base}/{repo}/resolve/main/{file}");
    if !is_allowed_download_url(&url) {
        return Err(format!("拼接出的下载地址不在允许域名内：{url}"));
    }
    Ok(url)
}

/// 拼装某个下载源的 tree API 地址（查官方 SHA-256 用）。
pub fn tree_url(base: &str, repo: &str) -> Result<String, String> {
    validate_repo(repo)?;
    let base = validate_base(base)?;
    let url = format!("{base}/api/models/{repo}/tree/main");
    if !is_allowed_download_url(&url) {
        return Err(format!("拼接出的地址不在允许域名内：{url}"));
    }
    Ok(url)
}

/// ★ 按镜像顺序拼出全部候选下载地址（主源在前）。
///   任一镜像拼装失败 → 整体失败（配置坏了必须炸，不能静默少一个源）。
pub fn resolve_urls(repo: &str, file: &str) -> Result<Vec<String>, String> {
    mirrors().iter().map(|b| resolve_url(b, repo, file)).collect()
}

/// 按镜像顺序拼出全部候选 tree API 地址。
pub fn tree_urls(repo: &str) -> Result<Vec<String>, String> {
    mirrors().iter().map(|b| tree_url(b, repo)).collect()
}

/// 主源（HuggingFace）的解析下载地址 —— 兼容既有调用方与测试。
pub fn hf_resolve_url(repo: &str, file: &str) -> Result<String, String> {
    resolve_url(PRIMARY_BASE, repo, file)
}

/// 主源的官方 SHA-256 查询地址 —— 兼容既有调用方与测试。
pub fn hf_tree_url(repo: &str) -> Result<String, String> {
    tree_url(PRIMARY_BASE, repo)
}

// ─────────────────────────────────────────────────────────────
// 分段规划与 Content-Range 校验
// ─────────────────────────────────────────────────────────────

/// 把 [0,total) 切成 n 段，返回每段的 (start, end_inclusive)。
/// ★ 与 Python `chunk = total // nthreads + 1` 同一算法，保证跨语言一致。
pub fn plan_chunks(total: u64, n: u64) -> Vec<(u64, u64)> {
    if total == 0 || n == 0 {
        return vec![];
    }
    let chunk = total / n + 1;
    let mut out = Vec::with_capacity(n as usize);
    for i in 0..n {
        let s = i * chunk;
        if s >= total {
            break;
        }
        let e = std::cmp::min(total - 1, (i + 1) * chunk - 1);
        out.push((s, e));
    }
    out
}

/// 严格校验 Content-Range 头。
/// ★ 移植自 `fetch_model.py:57-61`：必须是 206，且 Content-Range 前缀
///   必须精确等于 `bytes {req_start}-{req_end}/`。
///   返回该响应实际给出的 total，供调用方核对文件大小。
pub fn parse_content_range(header: &str, req_start: u64, req_end: u64) -> Result<u64, String> {
    let expected_prefix = format!("bytes {req_start}-{req_end}/");
    if !header.starts_with(&expected_prefix) {
        return Err(format!("Content-Range 不匹配：期望前缀 {expected_prefix:?}，实际 {header:?}"));
    }
    let total_str = &header[expected_prefix.len()..];
    if total_str == "*" {
        return Err("Content-Range 的总长度是 *，无法确定文件完整性".into());
    }
    total_str.parse::<u64>().map_err(|_| format!("Content-Range 总长度不是数字：{total_str:?}"))
}

/// 解析 `bytes=start-end` 这类 Range 请求头里的起点（用于续传）。
pub fn parse_range_start(header: &str) -> Result<u64, String> {
    let rest = header.strip_prefix("bytes=").ok_or_else(|| format!("Range 头格式不对：{header:?}"))?;
    let start = rest.split('-').next().unwrap_or("");
    start.parse::<u64>().map_err(|_| format!("Range 起点不是数字：{start:?}"))
}

// ─────────────────────────────────────────────────────────────
// SHA-256 校验 —— 唯一能查出「大小对但内容损坏」的闸门
// ─────────────────────────────────────────────────────────────

/// 流式计算文件的 SHA-256（4MB 分块，不整文件读入内存）。
/// ★ 与 `fetch_model.py:100-105` 同一分块大小。
pub fn sha256_of_file(path: &Path) -> Result<String, String> {
    let mut f = File::open(path).map_err(|e| format!("打不开文件 {}: {e}", path.display()))?;
    sha256_of_reader(&mut f)
}

/// 从任意 Read 流式计算 SHA-256（便于测试用内存样本）。
pub fn sha256_of_reader<R: Read>(reader: &mut R) -> Result<String, String> {
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 4 * 1024 * 1024];
    loop {
        let n = reader.read(&mut buf).map_err(|e| format!("读取失败：{e}"))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(format!("{:x}", hasher.finalize()))
}

/// 校验文件 SHA-256；不匹配时给出明确错误（不是静默通过）。
pub fn verify_sha256(path: &Path, expected: &str) -> Result<(), String> {
    let expected = expected.trim().to_ascii_lowercase();
    if expected.is_empty() {
        return Err("没有可用的官方 SHA-256，拒绝开始（未校验的模型可能内容损坏）".into());
    }
    let got = sha256_of_file(path)?;
    if got != expected {
        return Err(format!("模型文件 SHA-256 不匹配：实际 {got}，官方 {expected}\n  → 文件内容损坏，必须删除后重新下载"));
    }
    Ok(())
}

/// 尾部非零检查 —— 预分配但未写满的文件会全零（低成本辅助校验）。
pub fn check_tail_nonzero(path: &Path) -> Result<(), String> {
    const TAIL: usize = 4096;
    let mut f = File::open(path).map_err(|e| format!("打不开文件：{e}"))?;
    let len = f.metadata().map_err(|e| format!("读元数据失败：{e}"))?.len();
    if len < TAIL as u64 {
        return Ok(()); // 小文件不适用，交给 SHA-256
    }
    f.seek(SeekFrom::End(-(TAIL as i64))).map_err(|e| format!("seek 失败：{e}"))?;
    let mut buf = [0u8; TAIL];
    f.read_exact(&mut buf).map_err(|e| format!("读尾部失败：{e}"))?;
    if buf.iter().all(|&b| b == 0) {
        return Err("文件尾部 4096 字节全为零 —— 下载未完成".into());
    }
    Ok(())
}

// ─────────────────────────────────────────────────────────────
// 独占锁 —— 防止两个进程写同一个文件（Python 踩过的第二个坑）
// ─────────────────────────────────────────────────────────────

/// 下载锁。持有期间占用 `.dl.lock` 文件；Drop 时自动清理。
#[derive(Debug)]
pub struct DownloadLock {
    lock_path: PathBuf,
}

impl DownloadLock {
    /// 创建独占锁。若锁已存在则返回明确错误。
    pub fn acquire(target: &Path) -> Result<Self, String> {
        let lock_path = target.with_extension(format!("{}.dl.lock",
            target.extension().and_then(|s| s.to_str()).unwrap_or("gguf")));
        let mut f = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&lock_path)
            .map_err(|_| format!(
                "目标文件正在被另一个下载任务占用：{}\n  锁文件：{}\n  → 请停止另一个任务后重试（并发写同一文件会产生「大小对但内容损坏」）",
                target.display(), lock_path.display()
            ))?;
        use std::io::Write;
        let _ = writeln!(f, "pid={}", std::process::id());
        Ok(Self { lock_path })
    }
}

impl Drop for DownloadLock {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.lock_path);
    }
}

/// `.part` 临时文件名：目标文件名 + `.part`（与 `.dl.lock` 区分开）。
fn part_path(target: &Path) -> PathBuf {
    let name = target.file_name().and_then(|s| s.to_str()).unwrap_or("model.gguf");
    target.with_file_name(format!("{name}.part"))
}

/// 下载主流程（单流 + 续传 + 强校验）。
///
/// ★ 参数：
///   - target：最终文件路径（只写这里，且调用方需保证路径安全）
///   - expected_total：服务端 HEAD 声明的总长度
///   - expected_sha：官方 SHA-256（为空则拒绝，不静默放行）
///   - fetch：获取 [start..] 数据流的闭包（内部必须校验 206 + Content-Range）
///   - on_progress：进度回调
///
/// ★ 正确性不变量（每一条都有测试）：
///   1. 续传起点 = `.part` 实际字节数；fetch 必须从该点返回
///   2. fetch 声明的 total 必须与 expected_total 一致
///   3. 实际写入量必须精确 = total - resume_from（多写/少写都失败）
///   4. 写完必须过 SHA-256 + 尾部非零，才原子 rename 到 target
pub fn run_download(
    target: &Path,
    expected_total: u64,
    expected_sha: &str,
    fetch: &mut FetchRange<'_>,
    on_progress: &mut dyn FnMut(DownloadProgress),
) -> Result<(), String> {
    if expected_total == 0 {
        return Err("服务端声明的文件长度是 0，无法下载".into());
    }
    if expected_sha.trim().is_empty() {
        return Err("没有官方 SHA-256，拒绝下载（无法校验内容完整性）".into());
    }

    // ★ 独占锁 —— 防两个任务并发写同一个文件
    let _lock = DownloadLock::acquire(target)?;
    let part = part_path(target);

    // ★ 已有完整文件且校验通过 → 直接复用（Python fetch_model.py 的复用语义）
    if target.exists() {
        let actual = std::fs::metadata(target).map_err(|e| format!("读文件信息失败：{e}"))?.len();
        if actual == expected_total && verify_sha256(target, expected_sha).is_ok() {
            on_progress(DownloadProgress {
                phase: "done".into(),
                downloaded: expected_total,
                total: expected_total,
                message: "文件已存在且校验通过，直接使用".into(),
            });
            return Ok(());
        }
        // 大小不对 → 删除重下（不复用损坏文件）
        let _ = std::fs::remove_file(target);
    }

    // ★ 续传起点 = .part 当前大小（但不能超过 total，超了就是损坏）
    let resume_from = if part.exists() {
        let n = std::fs::metadata(&part).map_err(|e| format!("读 .part 信息失败：{e}"))?.len();
        if n > expected_total {
            let _ = std::fs::remove_file(&part);
            0
        } else {
            n
        }
    } else {
        0
    };

    on_progress(DownloadProgress {
        phase: "downloading".into(),
        downloaded: resume_from,
        total: expected_total,
        message: if resume_from > 0 { "从断点继续下载".into() } else { "开始下载".into() },
    });

    // ★ 打开 .part 追加写
    let mut f = OpenOptions::new().create(true).write(true).append(true).open(&part)
        .map_err(|e| format!("打不开临时文件 {}: {e}", part.display()))?;
    let mut written_in_this_run: u64 = 0;

    {
        let mut sink = |chunk: &[u8]| -> Result<(), String> {
            // ★ 严格限制单次写入长度：防止服务端/代理返回超量数据越界
            let remain = expected_total.saturating_sub(resume_from + written_in_this_run);
            let take = std::cmp::min(chunk.len() as u64, remain) as usize;
            if take == 0 {
                return Ok(());
            }
            f.write_all(&chunk[..take]).map_err(|e| format!("写入临时文件失败：{e}"))?;
            written_in_this_run += take as u64;
            Ok(())
        };
        let outcome = fetch(resume_from, &mut sink)?;
        if outcome.total != expected_total {
            return Err(format!("文件长度不一致：HEAD 声明 {expected_total}，下载得到 {}", outcome.total));
        }
    }
    f.flush().map_err(|e| format!("刷新缓冲失败：{e}"))?;
    drop(f);

    let total_written = resume_from + written_in_this_run;
    // ★ 实际写入量必须精确 —— 少写是多写都是损坏
    if total_written != expected_total {
        return Err(format!("下载字节数不对：实际 {total_written}，应为 {expected_total}（.part 已保留，下次续传）"));
    }

    // ★ SHA-256 强校验（唯一能查出「大小对但内容损坏」的闸门）
    on_progress(DownloadProgress {
        phase: "verifying".into(),
        downloaded: total_written,
        total: expected_total,
        message: "下载完成，正在校验文件完整性…".into(),
    });
    if let Err(e) = verify_sha256(&part, expected_sha) {
        // 校验失败 → 删除 .part，不留损坏文件
        let _ = std::fs::remove_file(&part);
        return Err(e);
    }
    if let Err(e) = check_tail_nonzero(&part) {
        let _ = std::fs::remove_file(&part);
        return Err(e);
    }

    // ★ 原子重命名（同一目录内 rename 是原子的）
    std::fs::rename(&part, target).map_err(|e| format!("保存文件失败：{e}"))?;
    on_progress(DownloadProgress {
        phase: "done".into(),
        downloaded: expected_total,
        total: expected_total,
        message: "下载完成并通过完整性校验".into(),
    });
    Ok(())
}

// ─────────────────────────────────────────────────────────────
// 真实 HTTP 实现 —— 只在命令层调用，纯函数测试不碰网络
// ─────────────────────────────────────────────────────────────

/// HEAD 取文件总长度。
/// ★ reqwest 默认读 HTTP_PROXY/HTTPS_PROXY —— 下载场景允许走代理；
///   这与 llm_chat 的 `.no_proxy()` 是两条独立路径，不能混用客户端。
pub async fn head_content_length(url: &str) -> Result<u64, String> {
    if !is_allowed_download_url(url) {
        return Err("下载地址不在允许域名内".into());
    }
    let client = reqwest::Client::new();
    let resp = client.head(url).send().await
        .map_err(|e| format!("连接模型下载服务器失败：{e}\n  → 请检查网络或代理设置"))?;
    // ★★★ 跳转后的**最终**地址也必须过白名单 ★★★
    //   2026-12-09 实测：主源与镜像都会 302 到 HF 的 Xet CDN。
    //   既然现在会跟随第三方镜像的跳转，就必须校验终点 ——
    //   否则一个恶意镜像只要 302 到 evil.com 就能让下载器去拉任意内容。
    let final_url = resp.url().to_string();
    if !is_allowed_download_url(&final_url) {
        return Err(format!("下载源跳转到了不在允许域名内的地址：{final_url}"));
    }
    if !resp.status().is_success() {
        return Err(format!("模型下载服务器返回 HTTP {}", resp.status().as_u16()));
    }
    resp.headers().get(reqwest::header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.parse::<u64>().ok())
        .ok_or_else(|| "下载服务器没返回文件长度（Content-Length）".into())
}

/// 从 HuggingFace tree API 取官方 SHA-256（lfs.oid）。
/// ★ 与 `scripts/fetch_model.py:82-97` 同源。取不到就返回 Err —— 不静默放行。
pub async fn fetch_official_sha(repo: &str, file: &str) -> Result<String, String> {
    let url = hf_tree_url(repo)?;
    let client = reqwest::Client::new();
    let resp = client.get(&url).send().await
        .map_err(|e| format!("查询模型校验信息失败：{e}"))?;
    if !resp.status().is_success() {
        return Err(format!("HuggingFace API 返回 HTTP {}", resp.status().as_u16()));
    }
    let tree: Vec<serde_json::Value> = resp.json().await
        .map_err(|e| format!("解析模型校验信息失败：{e}"))?;
    for node in &tree {
        if node.get("path").and_then(|v| v.as_str()) == Some(file) {
            let sha = node.get("lfs").and_then(|v| v.get("oid")).and_then(|v| v.as_str());
            if let Some(s) = sha {
                return Ok(s.to_string());
            }
        }
    }
    Err(format!("没找到 {file} 的官方 SHA-256 —— 拒绝下载（无法校验完整性）"))
}

/// ★ 按镜像顺序 HEAD，返回（总长度, 命中的镜像下标）。
///
/// ★★ 为什么必须有（2026-12-09 实测）：国内网络直连 huggingface.co 超时，
///   而 hf-mirror.com 可达 —— 只有一个源等于「仓库名修对了也下不到」。
///   逐个尝试，**全部失败才报错**，且错误信息要列出每个源为什么失败
///   （否则用户只会看到一句「下载失败」，无从下手）。
pub async fn head_content_length_any(urls: &[String]) -> Result<(u64, usize), String> {
    if urls.is_empty() {
        return Err("没有可用的下载源".into());
    }
    let mut errors: Vec<String> = Vec::new();
    for (idx, url) in urls.iter().enumerate() {
        match head_content_length(url).await {
            Ok(total) => return Ok((total, idx)),
            Err(e) => errors.push(format!("  · {} → {}", url, e)),
        }
    }
    Err(format!(
        "所有下载源都连不上：\n{}\n  → 请检查网络（或代理）后重试",
        errors.join("\n")
    ))
}

/// ★ 按镜像顺序查官方 SHA-256（lfs.oid）。全部失败才报错。
///   ★ 目录里钉死了 sha256 时**根本不会走到这里**（见 commands.rs）——
///     这一层只是给「目录里没钉死」的新模型兜底。
pub async fn fetch_official_sha_any(urls: &[String], file: &str) -> Result<String, String> {
    if urls.is_empty() {
        return Err("没有可用的校验信息源".into());
    }
    let client = reqwest::Client::new();
    let mut errors: Vec<String> = Vec::new();
    for url in urls {
        match client.get(url).send().await {
            Ok(resp) if resp.status().is_success() => {
                match resp.json::<Vec<serde_json::Value>>().await {
                    Ok(tree) => {
                        for node in &tree {
                            if node.get("path").and_then(|v| v.as_str()) == Some(file) {
                                if let Some(s) = node
                                    .get("lfs")
                                    .and_then(|v| v.get("oid"))
                                    .and_then(|v| v.as_str())
                                {
                                    return Ok(s.to_string());
                                }
                            }
                        }
                        errors.push(format!("  · {url} → 没找到 {file} 的官方 SHA-256"));
                    }
                    Err(e) => errors.push(format!("  · {url} → 解析失败：{e}")),
                }
            }
            Ok(resp) => errors.push(format!("  · {url} → HTTP {}", resp.status().as_u16())),
            Err(e) => errors.push(format!("  · {url} → {e}")),
        }
    }
    Err(format!(
        "查不到 {file} 的官方 SHA-256，拒绝下载（无法校验完整性）：\n{}",
        errors.join("\n")
    ))
}

/// 构造真实 HTTP 的 fetch 闭包：从 `start` 起 Range 下载，边收边写。
/// ★ 内部严格校验 206 + Content-Range（移植自 Python fetch_model.py:57-61）。
///   返回的总长度供 run_download 与 HEAD 结果交叉核对。
/// ★★ 为什么用 blocking client 而不是 async + block_on：
///   Tauri 命令跑在 tokio runtime 里，即使在 spawn_blocking 中取 Handle::block_on
///   仍会触发 "Cannot start a runtime from within a runtime" panic（真机测试抓到过）。
///   reqwest::blocking 专为 blocking 线程设计，自己在独立 runtime 上驱动请求，
///   从根上避开这个问题。调用方必须把它放进 spawn_blocking（见 commands.rs）。
pub fn http_fetch_range<'a>(
    client: &'a reqwest::blocking::Client,
    url: &'a str,
) -> impl FnMut(u64, &mut ChunkSink<'_>) -> Result<FetchOutcome, String> + 'a {
    move |range_start: u64, sink: &mut ChunkSink<'_>| {
        let resp = client.get(url)
            .header(reqwest::header::RANGE, format!("bytes={range_start}-"))
            .send()
            .map_err(|e| format!("下载请求失败：{e}"))?;
        // ★ 跳转后的最终地址必须过白名单（理由同 head_content_length）
        let final_url = resp.url().to_string();
        if !is_allowed_download_url(&final_url) {
            return Err(format!("下载源跳转到了不在允许域名内的地址：{final_url}"));
        }
        if resp.status().as_u16() != 206 {
            return Err(format!("服务器未返回 206 Partial Content（实际 {}），可能是代理忽略了 Range 头 —— 拒绝续传以免文件损坏", resp.status().as_u16()));
        }
        let cr = resp.headers().get(reqwest::header::CONTENT_RANGE)
            .and_then(|v| v.to_str().ok())
            .ok_or_else(|| "服务器没返回 Content-Range 头，无法校验下载区间".to_string())?;
        let total = parse_content_range_flexible(cr, range_start)?;
        // ★ 流式读取响应体（blocking Read，不整块进内存）
        let mut body = resp;
        let mut buf = [0u8; 64 * 1024];
        loop {
            let n = std::io::Read::read(&mut body, &mut buf)
                .map_err(|e| format!("接收数据失败：{e}"))?;
            if n == 0 { break; }
            sink(&buf[..n])?;
        }
        Ok(FetchOutcome { total })
    }
}

/// 解析 Content-Range（宽松 end，严格 start/total）。
/// 形如 `bytes 100-999/1000`；start 必须等于请求起点，total 必须是数字。
fn parse_content_range_flexible(header: &str, req_start: u64) -> Result<u64, String> {
    let body = header.strip_prefix("bytes ").ok_or_else(|| format!("Content-Range 格式不对：{header:?}"))?;
    let (range, total_str) = body.split_once('/').ok_or_else(|| format!("Content-Range 缺少总长：{header:?}"))?;
    let (start_str, _end_str) = range.split_once('-').ok_or_else(|| format!("Content-Range 缺少区间：{header:?}"))?;
    let start: u64 = start_str.parse().map_err(|_| format!("Content-Range 起点非数字：{start_str:?}"))?;
    if start != req_start {
        return Err(format!("Content-Range 起点不匹配：期望 {req_start}，实际 {start}"));
    }
    if total_str == "*" {
        return Err("Content-Range 总长度未知（*）".into());
    }
    total_str.parse::<u64>().map_err(|_| format!("Content-Range 总长非数字：{total_str:?}"))
}

// ─────────────────────────────────────────────────────────────
// 测试 —— 重点是把「大小对但内容损坏」必被拦截钉死
// ─────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;
    use tempfile::tempdir;

    fn sha(data: &[u8]) -> String {
        sha256_of_reader(&mut Cursor::new(data)).unwrap()
    }

    #[test]
    fn url_whitelist_allows_only_huggingface() {
        assert!(is_allowed_download_url("https://huggingface.co/Qwen/Qwen3.5-2B-GGUF/resolve/main/x.gguf"));
        assert!(is_allowed_download_url("https://cdn-lfs.huggingface.co/repo/resolve/main/x.gguf"));
        assert!(!is_allowed_download_url("https://evil.com/x.gguf"));
        assert!(!is_allowed_download_url("https://huggingface.co.evil.com/x.gguf")); // ★ 后缀伪装
        assert!(!is_allowed_download_url("not a url"));
    }

    #[test]
    fn hf_urls_are_built_and_checked() {
        let u = hf_resolve_url("Qwen/Qwen3.5-2B-GGUF", "qwen3.5-2b-q4km.gguf").unwrap();
        assert!(u.ends_with("/Qwen/Qwen3.5-2B-GGUF/resolve/main/qwen3.5-2b-q4km.gguf"));
        assert!(is_allowed_download_url(&u));
        // ★ 参数注入防护 —— 必须是真断言，不能写 || true 这种永远绿的假测试
        assert!(hf_resolve_url("Qwen/../evil", "x.gguf").is_err(), "repo 路径穿越必须被拒绝");
        assert!(hf_resolve_url("Qwen/x", "../evil.gguf").is_err());
        assert!(hf_resolve_url("Qwen/x", "a/b.gguf").is_err());
        assert!(hf_tree_url("Qwen/x").unwrap().contains("/api/models/Qwen/x/tree/main"));
    }

    #[test]
    fn mirror_host_is_allowed_but_lookalikes_are_not() {
        // ★ 镜像必须放行（否则国内用户下不到模型）
        assert!(is_allowed_download_url("https://hf-mirror.com/unsloth/Qwen3.5-2B-GGUF/resolve/main/x.gguf"));
        // ★ 但伪装域名仍然必须被拒
        assert!(!is_allowed_download_url("https://hf-mirror.com.evil.com/x.gguf"));
        assert!(!is_allowed_download_url("https://evil.com/x.gguf"));
    }

    #[test]
    fn xet_cdn_redirect_targets_are_allowed_but_others_are_not() {
        // ★ 实测：主源与镜像都会 302 到 cas-bridge.xethub.hf.co —— 必须放行
        assert!(is_allowed_download_url("https://cas-bridge.xethub.hf.co/xet-bridge-us/abc"));
        assert!(is_allowed_download_url("https://transfer.xethub.hf.co/x"));
        // ★ 但跳转终点仍然不能是任意外部域名
        assert!(!is_allowed_download_url("https://evil.com/x.gguf"));
        assert!(!is_allowed_download_url("https://xethub.hf.co.evil.com/x"));
    }

    #[test]
    fn non_https_base_is_rejected() {
        assert!(resolve_url("http://huggingface.co", "a/b", "x.gguf").is_err(), "下载源必须是 https");
        assert!(resolve_url("https://evil.com", "a/b", "x.gguf").is_err(), "非白名单源必须被拒");
    }

    #[test]
    fn resolve_urls_covers_every_mirror_in_order() {
        let urls = resolve_urls("unsloth/Qwen3.5-2B-GGUF", "Qwen3.5-2B-Q4_K_M.gguf").unwrap();
        assert_eq!(urls.len(), mirrors().len(), "每个镜像都要有一个候选地址");
        assert!(urls[0].starts_with(PRIMARY_BASE), "主源必须排第一");
        for u in &urls {
            assert!(is_allowed_download_url(u), "候选地址必须过白名单：{u}");
            assert!(u.ends_with("/unsloth/Qwen3.5-2B-GGUF/resolve/main/Qwen3.5-2B-Q4_K_M.gguf"));
        }
    }

    #[test]
    fn catalog_is_wellformed_and_pinned() {
        let models = catalog_models();
        assert!(models.len() >= 3, "至少要有三档模型（0.8B / 2B / 4B）");

        let mut ids = std::collections::BTreeSet::new();
        for m in models {
            assert!(ids.insert(m.id.clone()), "模型 id 必须唯一：{}", m.id);
            assert!(
                m.sha256.len() == 64 && m.sha256.chars().all(|c| c.is_ascii_hexdigit()),
                "sha256 必须是 64 位十六进制（钉死官方值）：{}",
                m.id
            );
            assert!(m.local_name.ends_with(".gguf"), "落盘名必须是 .gguf：{}", m.local_name);
            assert!(!m.local_name.contains('/') && !m.local_name.contains('\\'), "落盘名不能含路径");
            assert!(m.size_bytes > 0, "体积必须标注：{}", m.id);
            // ★ 源坐标必须能拼出合法地址（否则下载必失败）
            let urls = resolve_urls(&m.repo, &m.file).expect("目录里的源坐标必须合法");
            assert_eq!(urls.len(), mirrors().len());
        }

        // ★ 推荐模型必须在目录里（否则 recommended_model() 会 panic）
        let rec = recommended_model();
        assert!(model_by_id(&rec.id).is_some());
        // ★ 未知 id 必须返回 None —— 调用方据此拒绝，不能瞎猜
        assert!(model_by_id("不存在的模型").is_none());
    }

    #[test]
    fn plan_chunks_covers_all_bytes_without_gaps() {
        let chunks = plan_chunks(100, 8);
        assert!(!chunks.is_empty());
        assert_eq!(chunks[0].0, 0);
        assert_eq!(chunks.last().unwrap().1, 99);
        // ★ 连续无重叠
        for w in chunks.windows(2) {
            assert_eq!(w[0].1 + 1, w[1].0, "分段之间有空洞或重叠");
        }
        assert!(plan_chunks(0, 8).is_empty());
        assert!(plan_chunks(100, 0).is_empty());
    }

    #[test]
    fn content_range_must_match_exactly() {
        assert_eq!(parse_content_range("bytes 0-99/100", 0, 99).unwrap(), 100);
        assert_eq!(parse_content_range("bytes 100-199/1000", 100, 199).unwrap(), 1000);
        // ★ 三种损坏响应必须被拒绝
        assert!(parse_content_range("bytes 0-49/100", 0, 99).is_err());   // 起点对、终点错
        assert!(parse_content_range("bytes 1-99/100", 0, 99).is_err());   // 终点对、起点错
        assert!(parse_content_range("bytes 0-99/*", 0, 99).is_err());     // 总长度未知
        assert!(parse_content_range("bytes 0-99/abc", 0, 99).is_err());   // 总长度非数字
    }

    #[test]
    fn range_start_parsing() {
        assert_eq!(parse_range_start("bytes=500-").unwrap(), 500);
        assert!(parse_range_start("500-").is_err());
        assert!(parse_range_start("bytes=abc-").is_err());
    }

    #[test]
    fn sha256_matches_known_vector() {
        // 标准 SHA-256("abc")
        assert_eq!(
            sha(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }

    #[test]
    fn size_ok_but_content_corrupt_is_caught() {
        // ★★★ 这是整个模块存在的核心理由 ★★★
        //   Python 实测：文件大小完全正确，但分段偏移算错导致内容错位，
        //   llama-server 能加载、tok/s 正常，输出却是乱码。
        //   尾部检查查不出，只有 SHA-256 能拦。
        let dir = tempdir().unwrap();
        let good = dir.path().join("good.gguf");
        let corrupt = dir.path().join("corrupt.gguf");
        let n = 4 * 1024 * 1024 + 123; // 跨过 4MB 分块边界，测流式逻辑

        let original: Vec<u8> = (0..n).map(|i| (i % 251) as u8).collect();
        let official_sha = sha(&original);
        std::fs::write(&good, &original).unwrap();

        // 造一份「大小完全一样、内容被悄悄改过」的文件
        let mut bad = original.clone();
        bad[n / 2] ^= 0xFF; // 只改一个字节
        assert_eq!(bad.len(), original.len(), "前提：大小必须完全一致");
        std::fs::write(&corrupt, &bad).unwrap();
        assert_eq!(check_tail_nonzero(&corrupt).is_ok(), true, "前提：尾部检查查不出来");

        // ★ 断言：SHA-256 必然拦截，且错误信息明确
        assert!(verify_sha256(&good, &official_sha).is_ok());
        let err = verify_sha256(&corrupt, &official_sha).unwrap_err();
        assert!(err.contains("不匹配"), "错误信息要说明是不匹配：{err}");
        assert!(err.contains("删除后重新下载"), "错误信息要给下一步：{err}");
    }

    #[test]
    fn empty_expected_sha_is_rejected() {
        // ★ HF API 取不到 lfs.oid 时不能静默放行
        let dir = tempdir().unwrap();
        let f = dir.path().join("x.gguf");
        std::fs::write(&f, b"data").unwrap();
        let err = verify_sha256(&f, "").unwrap_err();
        assert!(err.contains("拒绝开始"));
    }

    #[test]
    fn all_zero_tail_is_caught() {
        let dir = tempdir().unwrap();
        let f = dir.path().join("preallocated.gguf");
        std::fs::write(&f, vec![0u8; 8192]).unwrap();
        assert!(check_tail_nonzero(&f).is_err());
        let f2 = dir.path().join("normal.gguf");
        std::fs::write(&f2, vec![7u8; 8192]).unwrap();
        assert!(check_tail_nonzero(&f2).is_ok());
        // 小文件不适用
        let f3 = dir.path().join("small.gguf");
        std::fs::write(&f3, b"x").unwrap();
        assert!(check_tail_nonzero(&f3).is_ok());
    }

    // ── 主流程：注入假 fetch，复刻三种真实损坏 ──

    /// 假 fetch：从 data 的 start 处返回全部剩余字节，声明 total。
    fn normal_fetch<'a>(data: &'a [u8]) -> impl FnMut(u64, &mut ChunkSink<'_>) -> Result<FetchOutcome, String> + 'a {
        move |start: u64, sink: &mut ChunkSink<'_>| {
            let s = start as usize;
            if s <= data.len() {
                sink(&data[s..])?;
            }
            Ok(FetchOutcome { total: data.len() as u64 })
        }
    }

    #[test]
    fn happy_path_download_and_resume() {
        let dir = tempdir().unwrap();
        let target = dir.path().join("model.gguf");
        let data: Vec<u8> = (0..5000).map(|i| (i % 256) as u8).collect();
        let official = sha(&data);
        let mut progress = vec![];

        // 首次下载 2000 字节的 .part，然后续传剩下的
        std::fs::write(part_path(&target), &data[..2000]).unwrap();
        let mut fetch = normal_fetch(&data);
        let r = run_download(&target, data.len() as u64, &official, &mut fetch,
            &mut |p| progress.push(p));
        assert!(r.is_ok(), "续传应成功：{:?}", r.err());
        assert_eq!(std::fs::read(&target).unwrap(), data, "最终文件必须逐字节正确");
        assert!(!part_path(&target).exists(), "成功后 .part 应被清理");
        assert!(progress.iter().any(|p| p.phase == "verifying"), "应报告校验阶段");
        assert_eq!(progress.last().unwrap().phase, "done");
    }

    #[test]
    fn corrupt_200_response_is_rejected() {
        // ★ 损坏一：服务端忽略 Range 返回 200（全量数据），
        //   若直接 append 到 .part 会造成内容重复 → SHA 必挂。
        let dir = tempdir().unwrap();
        let target = dir.path().join("model.gguf");
        let data: Vec<u8> = (0..3000).map(|i| (i % 251) as u8).collect();
        let official = sha(&data);
        std::fs::write(part_path(&target), &data[..1000]).unwrap();

        // 假 fetch 无视 start，从 0 开始返回全部（模拟 200）
        let bad_data = data.clone();
        let mut bad_fetch = move |_start: u64, sink: &mut ChunkSink<'_>| {
            sink(&bad_data)?;
            Ok(FetchOutcome { total: bad_data.len() as u64 })
        };
        let r = run_download(&target, data.len() as u64, &official, &mut bad_fetch, &mut |_| {});
        assert!(r.is_err(), "返回全量数据的损坏响应必须被拦截");
        assert!(!target.exists(), "损坏时不能留下目标文件");
        assert!(!part_path(&target).exists(), "损坏时 .part 必须被删除，避免下次续传污染");
    }

    #[test]
    fn wrong_total_is_rejected() {
        // ★ 损坏二：Content-Range 声明的总长与 HEAD 不一致
        let dir = tempdir().unwrap();
        let target = dir.path().join("model.gguf");
        let data = b"hello model";
        let official = sha(data);
        let mut fetch = |start: u64, sink: &mut ChunkSink<'_>| {
            sink(&data[start as usize..])?;
            Ok(FetchOutcome { total: 999 }) // 声明长度错误
        };
        let r = run_download(&target, data.len() as u64, &official, &mut fetch, &mut |_| {});
        assert!(r.is_err());
        assert!(r.unwrap_err().contains("长度不一致"));
    }

    #[test]
    fn short_write_is_rejected() {
        // ★ 损坏三：少写字节（代理截断）→ 实际写入量不足
        let dir = tempdir().unwrap();
        let target = dir.path().join("model.gguf");
        let data = b"0123456789";
        let official = sha(data);
        let mut fetch = |_start: u64, sink: &mut ChunkSink<'_>| {
            sink(&data[..5])?; // 只给一半
            Ok(FetchOutcome { total: data.len() as u64 })
        };
        let r = run_download(&target, data.len() as u64, &official, &mut fetch, &mut |_| {});
        assert!(r.is_err());
        assert!(r.unwrap_err().contains("字节数不对"));
        // .part 应保留，供下次续传
        assert!(part_path(&target).exists(), "少写时保留 .part 以便续传");
    }

    #[test]
    fn existing_valid_file_is_reused() {
        let dir = tempdir().unwrap();
        let target = dir.path().join("model.gguf");
        let data = b"already downloaded";
        let official = sha(data);
        std::fs::write(&target, data).unwrap();
        let mut never_called = |_s: u64, _k: &mut ChunkSink<'_>| -> Result<FetchOutcome, String> {
            panic!("文件已校验通过时不应发起下载")
        };
        let mut progress = vec![];
        let r = run_download(&target, data.len() as u64, &official, &mut never_called,
            &mut |p| progress.push(p));
        assert!(r.is_ok());
        assert!(progress.last().unwrap().message.contains("已存在"));
    }

    #[test]
    fn exclusive_lock_prevents_concurrent_writes() {
        let dir = tempdir().unwrap();
        let target = dir.path().join("model.gguf");
        let lock1 = DownloadLock::acquire(&target);
        assert!(lock1.is_ok(), "第一个锁应该成功：{:?}", lock1.err());
        let lock2 = DownloadLock::acquire(&target);
        assert!(lock2.is_err(), "第二个锁必须失败（防并发写损坏）");
        assert!(lock2.unwrap_err().contains("正在被另一个下载任务占用"));
        drop(lock1);
        // ★ 锁释放后可以再拿
        assert!(DownloadLock::acquire(&target).is_ok());
    }
}
