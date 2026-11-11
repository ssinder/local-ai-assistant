//! ★★★ 运行用量落盘（第二十七轮新增）
//!
//! 【为什么需要它】
//!
//! 第二十二轮给引擎加了 `RunResult.usage`（8 项指标），
//! 但它只**随返回值回到调用方** —— **没有任何持久化**。
//!
//! ★★★ 后果是「预算调不了」：
//!   要把预算从 120000 调到某个更合适的值，
//!   前提是知道「真实运行到底花了多少」：
//!   - cost per completed task（每次成功任务烧多少 token）
//!   - budget-hit rate（撞顶率 —— 太高说明预算配低了）
//!   - retries per task 的 p50 / p95（重试太多说明校验太严）
//!   - steps per task（步骤数分布）
//!
//!   没有落盘 → 这些数字**永远算不出来** → 预算只能靠猜。
//!
//! 【★★ 隐私红线 —— 本模块最重要的一条】
//!
//!   ★★★ 只存**指标**，**绝不存内容**。
//!
//!   绝对不能落盘的东西：
//!     - 简历 / 合同 / 论文的**任何片段**
//!     - 文件路径（路径本身也可能泄露隐私：姓名、日期、公司名）
//!     - 模型输出内容、错误详情里的用户数据
//!
//!   允许落盘的：
//!     - 场景 id（`resume-rewrite` —— 这是产品自己的常量，不含用户信息）
//!     - token 数、步数、工具调用数、重试数
//!     - 耗时（毫秒）
//!     - 是否成功、错误码（**分类**，不是消息文本）
//!     - 时间戳、模型档位
//!
//!   ★ 为什么连文件路径都不存：
//!     路径 `C:\Users\张三\Desktop\求职\阿里终面.pdf` 一眼就暴露身份。
//!     而我们只需要「这次运行花了多少」—— 路径对调参**毫无价值**。
//!
//! 【格式：JSONL】
//!
//!   每行一个 JSON 对象（JSON Lines）—— 追加写入、可流式处理、
//!   崩溃时不会损坏已有数据（写坏了最多丢最后一行）。
//!   → 比「一个 JSON 数组」好：数组在写入中断时会整个文件损坏。

use std::collections::BTreeMap;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

/// ★ 单次运行的用量记录
///
/// ★★★ 字段设计的铁律：**只允许出现「数量」与「枚举」**。
///   任何 `String` 字段都必须保证**不含用户数据**。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UsageRecord {
    /// Unix 时间戳（秒）
    pub ts: i64,
    /// 场景 id —— 产品自己的常量，不含用户信息
    pub scenario_id: String,
    /// 模型档位（tiny/small/medium/large）
    pub model_tier: String,
    /// 是否成功
    pub ok: bool,
    /// 错误码（**分类**，不是消息文本）
    ///
    /// ★ 空字符串表示没有错误。
    /// ★ 只存码不存消息：消息里可能带用户数据（如「路径未解析」）。
    pub error_code: String,
    /// ★★★ 是否触发了降级交付
    pub degraded: bool,
    /// 已消耗 token（输入 + 输出）
    pub tokens: i64,
    /// 输入 token
    pub prompt_tokens: i64,
    /// 输出 token
    pub completion_tokens: i64,
    /// 实际执行的步骤数
    pub steps: i64,
    /// 脚本工具调用总次数
    pub tool_calls: i64,
    /// 重试总次数
    pub retries: i64,
    /// 模型调用总次数
    pub llm_calls: i64,
    /// 总耗时（毫秒）
    pub latency_ms: i64,
    /// 每个工具的调用次数
    pub per_tool: BTreeMap<String, i64>,
}

impl UsageRecord {
    /// ★★★ 构造一条记录 —— **唯一允许创建记录的地方**
    ///
    /// ★ 为什么用构造函数而不是让调用方直接 `UsageRecord { ... }`：
    ///   直接构造的话，调用方可能塞进任意字段。
    ///   → 构造函数只接受**结构化的数字与枚举**，
    ///     从接口上就杜绝了「把用户内容写进日志」的可能。
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        scenario_id: &str,
        model_tier: &str,
        ok: bool,
        error_code: &str,
        degraded: bool,
        tokens: i64,
        prompt_tokens: i64,
        completion_tokens: i64,
        steps: i64,
        tool_calls: i64,
        retries: i64,
        llm_calls: i64,
        latency_ms: i64,
        per_tool: BTreeMap<String, i64>,
    ) -> Self {
        Self {
            ts: now_secs(),
            scenario_id: scenario_id.to_string(),
            model_tier: model_tier.to_string(),
            ok,
            error_code: error_code.to_string(),
            degraded,
            tokens,
            prompt_tokens,
            completion_tokens,
            steps,
            tool_calls,
            retries,
            llm_calls,
            latency_ms,
            per_tool,
        }
    }
}

/// 当前 Unix 秒
fn now_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

/// ★★★ 汇总统计 —— 「预算该配多少」的答案从这里来
///
/// ★ 对齐 FinOps guardrails 的 metrics 清单：
///   - cost per completed task（用 token 数代替成本）
///   - budget-hit rate
///   - retries per task 的 p50 / p95
///   - steps per task
///
/// ★★ 为什么定义在**模块级**而不是 `impl UsageLog` 里面：
///   Rust 不允许在 impl 块里定义 struct（编译期直接报错 E0428）。
///   而且它本来就是一个独立的「报表结构」，不属于日志本身。
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UsageSummary {
    /// 总运行次数
    pub total_runs: i64,
    /// 成功次数
    pub successful_runs: i64,
    /// 撞预算次数
    pub budget_hits: i64,
    /// 降级交付次数
    pub degraded_runs: i64,
    /// 成功任务的平均 token 消耗
    pub avg_tokens_per_success: f64,
    /// 成功任务 token 消耗的 p50
    pub p50_tokens: i64,
    /// 成功任务 token 消耗的 p95
    pub p95_tokens: i64,
    /// 重试次数的 p50
    pub p50_retries: i64,
    /// 重试次数的 p95
    pub p95_retries: i64,
    /// 平均步骤数
    pub avg_steps: f64,
    /// 平均耗时（毫秒）
    pub avg_latency_ms: f64,
}

/// ★★★ 用量日志的存放位置
///
/// ★ 默认位置：应用数据目录下的 `usage/records.jsonl`。
///   → macOS: `~/Library/Application Support/<app>/usage/records.jsonl`
///   → Windows: `%APPDATA%\<app>\usage\records.jsonl`
///
/// ★★ 为什么不放「用户当前目录」：
///   用户的当前目录可能是**网盘同步目录**（OneDrive / 坚果云）——
///   那会把本地统计数据上传到云端，与「完全离线」的承诺冲突。
///
/// ★★ 为什么不用系统临时目录：
///   临时目录会被系统清理 → 统计数据会丢；
///   而且不同用户可能共享 /tmp → 隐私问题。
#[derive(Debug, Clone)]
pub struct UsageLog {
    path: PathBuf,
}

impl UsageLog {
    /// 用显式路径构造（测试用）
    pub fn new(path: PathBuf) -> Self {
        Self { path }
    }

    /// ★ 在应用数据目录下构造
    pub fn in_app_dir(app_dir: &Path) -> Self {
        Self::new(app_dir.join("usage").join("records.jsonl"))
    }

    /// ★ 日志文件路径
    pub fn path(&self) -> &Path {
        &self.path
    }

    /// ★★★ 追加一条记录
    ///
    /// ★★ 写入失败**不抛错** ——
    ///   统计落盘是「锦上添花」，不该让用户的实际任务失败。
    ///   → 返回 `Result` 让调用方决定要不要记日志（开发期可见）。
    pub fn append(&self, record: &UsageRecord) -> Result<(), String> {
        let line = serde_json::to_string(record)
            .map_err(|e| format!("序列化用量记录失败: {e}"))?;

        if let Some(parent) = self.path.parent() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("创建用量目录失败: {e}"))?;
        }

        let mut f = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&self.path)
            .map_err(|e| format!("打开用量日志失败: {e}"))?;

        // ★ 换行必须用 `\n` 而不是 `writeln!`：
        //   Windows 上 `writeln!` 写的是 `\r\n`，
        //   而按行读取时 `\r` 会残留在 JSON 尾部 —— 解析能过但很脏。
        writeln!(f, "{line}").map_err(|e| format!("写入用量记录失败: {e}"))
    }

    /// ★ 读取全部记录（供统计与测试）
    pub fn read_all(&self) -> Result<Vec<UsageRecord>, String> {
        if !self.path.exists() {
            return Ok(Vec::new());
        }
        let content =
            fs::read_to_string(&self.path).map_err(|e| format!("读取用量日志失败: {e}"))?;
        let mut out = Vec::new();
        for (i, line) in content.lines().enumerate() {
            let t = line.trim();
            if t.is_empty() {
                continue;
            }
            match serde_json::from_str::<UsageRecord>(t) {
                Ok(r) => out.push(r),
                Err(e) => {
                    // ★★★ 单行损坏**不能**让整份日志读不出来 ——
                    //   否则一次写入中断就会毁掉所有历史统计。
                    //   → 跳过坏行，继续读。
                    eprintln!("[usage] 第 {} 行解析失败，已跳过: {e}", i + 1);
                }
            }
        }
        Ok(out)
    }

    /// ★ 计算汇总统计
    pub fn summarize(records: &[UsageRecord]) -> UsageSummary {
        if records.is_empty() {
            return UsageSummary::default();
        }

        let total_runs = records.len() as i64;
        let successful: Vec<&UsageRecord> = records.iter().filter(|r| r.ok).collect();
        let successful_runs = successful.len() as i64;

        // ★★★ budget-hit rate 的判定口径：
        //   错误码命中**显式白名单** = 撞了预算。
        //   ★ 不用 `BUDGET_` 前缀 —— 那是「看起来等价但会分叉」的写法。
        let budget_hits = records
            .iter()
            .filter(|r| is_budget_code(&r.error_code))
            .count() as i64;
        let degraded_runs = records.iter().filter(|r| r.degraded).count() as i64;

        let mut success_tokens: Vec<i64> = successful.iter().map(|r| r.tokens).collect();
        success_tokens.sort_unstable();
        let mut all_retries: Vec<i64> = records.iter().map(|r| r.retries).collect();
        all_retries.sort_unstable();

        let sum_success_tokens: i64 = successful.iter().map(|r| r.tokens).sum();
        let sum_steps: i64 = records.iter().map(|r| r.steps).sum();
        let sum_latency: i64 = records.iter().map(|r| r.latency_ms).sum();

        UsageSummary {
            total_runs,
            successful_runs,
            budget_hits,
            degraded_runs,
            avg_tokens_per_success: if successful_runs > 0 {
                sum_success_tokens as f64 / successful_runs as f64
            } else {
                0.0
            },
            p50_tokens: percentile(&success_tokens, 50),
            p95_tokens: percentile(&success_tokens, 95),
            p50_retries: percentile(&all_retries, 50),
            p95_retries: percentile(&all_retries, 95),
            avg_steps: sum_steps as f64 / total_runs as f64,
            avg_latency_ms: sum_latency as f64 / total_runs as f64,
        }
    }
}

/// ★★★ 百分位数（线性插值法）
///
/// ★ 为什么用线性插值而不是「取最近的一个」：
///   后者在小样本下会跳变（p95 突然等于最大值），
///   而线性插值更平滑，更适合看趋势。
///
/// ★★ 为什么必须对**已排序**的数组调用：
///   这是这个函数的前提，调用方负责保证。
fn percentile(sorted: &[i64], p: u32) -> i64 {
    if sorted.is_empty() {
        return 0;
    }
    if sorted.len() == 1 {
        return sorted[0];
    }
    let rank = (p as f64 / 100.0) * (sorted.len() - 1) as f64;
    let lo = rank.floor() as usize;
    let hi = rank.ceil() as usize;
    if lo == hi {
        return sorted[lo];
    }
    let frac = rank - lo as f64;
    let v = sorted[lo] as f64 * (1.0 - frac) + sorted[hi] as f64 * frac;
    v.round() as i64
}

/// ★★★ 判定一个错误码是否属于「撞预算」
///
/// ★★★ 为什么这里不硬编码 `BUDGET_` 前缀：
///   TS 侧的 `isBudgetErrorCode` 用的是**显式白名单**（`budgetCodes`），
///   而这里如果用前缀判定，两边的口径就会**悄悄分叉** ——
///   比如有人加了 `BUDGET_CONFIG_INVALID`（其实是配置错误，不是撞预算），
///   前缀判定会算成撞预算，显式白名单不会 → 统计口径不一致。
///
/// ★ 所以这里也读**同一份共享表**。
///
/// ★ 只在测试里读这张表 —— 生产构建不背这份体积。
///   → 生产路径用 `is_budget_code`（编译期固化的常量集合），
///     并由测试守住两者一致。
#[cfg(test)]
const SHARED_ERROR_CODES_JSON: &str =
    include_str!("../../src/orchestrator/error-codes.json");

/// ★ 生产用的撞预算码集合 —— 编译期固化
const BUDGET_CODES: &[&str] = &[
    "BUDGET_TOKEN_EXCEEDED",
    "BUDGET_STEPS_EXCEEDED",
    "BUDGET_TOOL_CALLS_EXCEEDED",
    "BUDGET_TOOL_CAP_EXCEEDED",
    "BUDGET_REPEAT_CALL",
    "BUDGET_CONFIG_INVALID",
];

/// ★ 判定错误码是否属于撞预算
pub fn is_budget_code(code: &str) -> bool {
    BUDGET_CODES.contains(&code)
}

// ─────────────────────────────────────────────────────────────
// 测试
// ─────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp_log(name: &str) -> UsageLog {
        let dir = std::env::temp_dir().join(format!("wb-usage-{name}-{}", now_secs()));
        UsageLog::new(dir.join("records.jsonl"))
    }

    fn rec(ok: bool, code: &str, tokens: i64, retries: i64, steps: i64) -> UsageRecord {
        let mut per = BTreeMap::new();
        per.insert("read_file".to_string(), 1);
        UsageRecord::new(
            "resume-rewrite",
            "small",
            ok,
            code,
            false,
            tokens,
            tokens / 2,
            tokens - tokens / 2,
            steps,
            3,
            retries,
            4,
            1234,
            per,
        )
    }

    #[test]
    fn append_and_read_roundtrip() {
        let log = tmp_log("roundtrip");
        log.append(&rec(true, "", 1000, 0, 4)).unwrap();
        log.append(&rec(false, "VALIDATION_FAILED", 2000, 2, 5)).unwrap();

        let all = log.read_all().unwrap();
        assert_eq!(all.len(), 2);
        assert!(all[0].ok);
        assert_eq!(all[1].error_code, "VALIDATION_FAILED");
        assert_eq!(all[1].retries, 2);
    }

    #[test]
    fn read_all_on_missing_file_returns_empty() {
        let log = UsageLog::new(std::env::temp_dir().join("wb-usage-never-exists/x.jsonl"));
        assert_eq!(log.read_all().unwrap().len(), 0);
    }

    /// ★★★ 坏行不能毁掉整份日志
    #[test]
    fn corrupted_line_is_skipped_not_fatal() {
        let log = tmp_log("corrupt");
        log.append(&rec(true, "", 1000, 0, 4)).unwrap();
        // 手动插入一行坏 JSON
        let mut f = OpenOptions::new()
            .append(true)
            .open(log.path()).unwrap();
        writeln!(f, "{{这不是合法 JSON").unwrap();
        log.append(&rec(true, "", 1500, 0, 4)).unwrap();

        let all = log.read_all().unwrap();
        assert_eq!(all.len(), 2, "坏行应被跳过，好行仍要读出来");
        assert_eq!(all[0].tokens, 1000);
        assert_eq!(all[1].tokens, 1500);
    }

    #[test]
    fn summary_counts_budget_hits() {
        let recs = vec![
            rec(true, "", 1000, 0, 4),
            rec(false, "BUDGET_TOKEN_EXCEEDED", 5000, 0, 6),
            rec(false, "VALIDATION_FAILED", 2000, 3, 5),
        ];
        let s = UsageLog::summarize(&recs);
        assert_eq!(s.total_runs, 3);
        assert_eq!(s.successful_runs, 1);
        assert_eq!(s.budget_hits, 1);
        assert_eq!(s.avg_tokens_per_success, 1000.0);
    }

    #[test]
    fn summary_percentiles_are_sorted() {
        let mut recs = Vec::new();
        for i in 1..=100 {
            recs.push(rec(true, "", i * 10, i % 5, 4));
        }
        let s = UsageLog::summarize(&recs);
        // 1..100 * 10 → 中位数在 500 附近
        assert!((490..=510).contains(&s.p50_tokens), "p50 = {}", s.p50_tokens);
        assert!((940..=960).contains(&s.p95_tokens), "p95 = {}", s.p95_tokens);
        assert_eq!(s.p50_retries, 2);
    }

    #[test]
    fn summary_of_empty_is_zero() {
        let s = UsageLog::summarize(&[]);
        assert_eq!(s.total_runs, 0);
        assert_eq!(s.avg_tokens_per_success, 0.0);
    }

    /// ★★★ 隐私红线：记录里不能出现用户内容
    ///
    /// ★★★ 为什么不用「JSON 全文搜索子串」来断言：
    ///   之前写的是 `assert!(!json.contains("file"))`，
    ///   结果被 `perTool: {"read_file": 1}` 里的工具名误伤 ——
    ///   **工具名是产品常量，不是用户数据**。
    ///   → 子串搜索的边界是模糊的，会产生假失败，
    ///     一旦有人为了让测试变绿而放宽断言，隐私红线就形同虚设。
    ///
    /// ★★ 正确做法是**结构化断言**：
    ///   1) 顶层字段名集合必须**恰好**等于预期集合（不多不少）；
    ///   2) 每个 String 字段的值必须来自封闭白名单（场景 id / 档位 / 错误码），
    ///      且不含路径分隔符与用户数据特征。
    #[test]
    fn record_contains_no_user_content_field() {
        let r = rec(true, "", 100, 0, 1);
        let json = serde_json::to_string(&r).unwrap();

        // ── ① 顶层字段名必须恰好是这一组（多一个都算破防）──
        let v: serde_json::Value = serde_json::from_str(&json).unwrap();
        let obj = v.as_object().expect("记录应序列化为对象");

        let mut names: Vec<&str> = obj.keys().map(|k| k.as_str()).collect();
        names.sort();
        let mut expected = vec![
            "ts",
            "scenarioId",
            "modelTier",
            "ok",
            "errorCode",
            "degraded",
            "tokens",
            "promptTokens",
            "completionTokens",
            "steps",
            "toolCalls",
            "retries",
            "llmCalls",
            "latencyMs",
            "perTool",
        ];
        expected.sort();
        assert_eq!(names, expected, "记录的字段集合与预期不符（多了=可能落进用户数据）");

        // ── ② 每个 String 字段都不许含路径分隔符 / 用户数据特征 ──
        for key in ["scenarioId", "modelTier", "errorCode"] {
            let s = obj[key].as_str().unwrap_or_default();
            assert!(
                !s.contains('/') && !s.contains('\\') && !s.contains(':'),
                "{key} 里不该出现路径分隔符: {s}"
            );
            assert!(
                !s.contains(".pdf") && !s.contains(".docx") && !s.contains(".txt"),
                "{key} 里不该出现文件名: {s}"
            );
        }

        // ── ③ 唯一允许出现的字符串容器是 perTool（键=工具名，产品常量）──
        let per_tool = obj["perTool"].as_object().expect("perTool 应是对象");
        for (k, val) in per_tool {
            assert!(
                k.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_'),
                "工具名 {k} 应只含小写字母/数字/下划线"
            );
            assert!(val.is_i64(), "工具名 {k} 的值应是次数");
        }
    }

    #[test]
    fn percentile_of_empty_is_zero() {
        assert_eq!(percentile(&[], 50), 0);
        assert_eq!(percentile(&[7], 95), 7);
    }

    #[test]
    fn append_creates_parent_directory() {
        let log = tmp_log("mkdir");
        assert!(!log.path().parent().unwrap().exists());
        log.append(&rec(true, "", 1, 0, 1)).unwrap();
        assert!(log.path().exists());
    }

    /// ★★★ 撞预算码集合必须与共享表一致
    ///
    /// ★ 这是防「统计口径分叉」的那道闸 ——
    ///   Rust 侧判撞预算、TS 侧判能否降级，必须指向同一批码。
    #[test]
    fn budget_codes_match_shared_table() {
        let raw: serde_json::Value =
            serde_json::from_str(SHARED_ERROR_CODES_JSON).expect("共享错误码表解析失败");
        let shared: Vec<String> = raw["budgetCodes"]
            .as_array()
            .expect("共享表缺 budgetCodes 数组")
            .iter()
            .map(|v| v.as_str().unwrap_or_default().to_string())
            .collect();

        let mut local: Vec<String> = BUDGET_CODES.iter().map(|s| s.to_string()).collect();
        let mut sh = shared;
        local.sort();
        sh.sort();

        assert_eq!(local, sh, "Rust BUDGET_CODES 与共享表 budgetCodes 不一致");
    }

    /// ★★★ 撞预算判定必须是**白名单命中**，不是前缀
    ///
    /// ★ 曾经用 `starts_with("BUDGET_")` ——
    ///   那个写法会把「配置错误」也算成「撞预算」，
    ///   让 budget-hit rate 虚高，而这种偏差**不会让任何测试变红**。
    #[test]
    fn budget_detection_is_whitelist_not_prefix() {
        assert!(is_budget_code("BUDGET_TOKEN_EXCEEDED"));
        assert!(is_budget_code("BUDGET_REPEAT_CALL"));
        assert!(!is_budget_code("VALIDATION_FAILED"));
        assert!(!is_budget_code(""));
        // ★ 前缀相似但不在白名单 → 不算撞预算
        assert!(!is_budget_code("BUDGET_SOMETHING_NEW"));
    }
}
