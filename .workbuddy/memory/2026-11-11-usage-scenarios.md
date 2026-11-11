# 第三十一轮：按场景分组的用量统计（任务 #95）

> 日期：2026-11-11（周三）
> 上一个提交：`8f2d1b0`（第三十轮：产出物预览 + 修掉中文 diff 单字碎片）
> 本阶段状态：**已完成并提交**

---

## 一、这个功能解决什么问题

### ★★★ 全局汇总是「混在一起」的

| 场景 | 真实成本 |
|------|----------|
| 简历改写 | 一段文本、一次模型调用 → ~1000 token |
| 论文润色 | 逐段调用，调用次数与段落数成正比 → ~25000 token |

混在一起的均值（「平均每次成功烧 8000 token」）
- 既不是简历的价，也不是论文的价
- **同时掩盖了两个场景的真相**
- 看不出「哪个场景贵」，也看不出「哪个场景的预算配得不对」

### 分组后能回答的三个问题

1. 「论文润色每次平均烧多少？」→ 该配多少预算
2. 「哪个场景成功率低？」→ 校验是不是太严
3. 「哪个场景撞预算最多？」→ 预算配低了还是场景本身太重

### 隐私前提

场景 id 是**产品常量**（`resume-rewrite` / `paper-polish` / `contract-review`），
不含用户信息 → 可以分组。这与 `usage_log.rs` 的既有隐私红线一致。

---

## 二、实现

### Rust 侧（`app/src-tauri/src/usage_log.rs`）

```rust
pub struct UsageSummary {
    // ...原有 11 个字段...
    #[serde(default)]           // ★★★ 向后兼容的关键
    pub by_scenario: Vec<ScenarioUsage>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ScenarioUsage {
    pub scenario_id: String,
    pub runs: i64,
    pub successful_runs: i64,
    pub budget_hits: i64,
    pub degraded_runs: i64,
    pub avg_tokens_per_success: f64,
    pub avg_latency_ms: f64,
    pub avg_steps: f64,
}
```

聚合函数 `summarize_by_scenario(records)`:
- 用 `BTreeMap` 收集 → key 有序 → 输出顺序天然稳定
- 再按「运行次数降序 + 场景 id 升序」排序 → 顺序**可复现**
- **撞预算口径直接复用 `is_budget_code`**（同一张白名单），保证「分组之和 = 全局」

### TS 侧

- `app/src/orchestrator/usage-reporter.ts`：`UsageSummary.byScenario` + `ScenarioUsage` 接口
- **新建 `app/src/orchestrator/usage-scenarios.ts`**（纯计算、0 DOM）：
  `scenarioLabel` / `formatTokens` / `formatSeconds` / `renderScenarioRow` / `renderScenarioBreakdown`
- `app/src/main.ts`：`renderUsageSummary` 末尾接入 `${renderScenarioBreakdown(s.byScenario)}`
- `app/src/index.html`：新增 `.usage-scn` 系列 6 条 CSS

---

## 三、★★★ 本轮的核心发现

### 发现 1：「哪些产出给用户看」是展示层的关切，不是场景包的关切

（承接第三十轮）`collectOutputs` 收集所有顶层步骤声明的 output →
`paper_split`（装着整篇论文）进来了 → 预览面板被撑爆。
→ **最终解法：由调用方显式点名**（`exposeOutputs: string[]`），最小化原则。
输出名是场景的**对外契约**，步骤 id 是内部实现细节。

### 发现 2：展示层必须对**任何**形状都活着

`renderScenarioBreakdown` 是在渲染**整个用量面板**的模板字符串里被调用的。
一旦它抛异常 → 模板字符串整体求值失败 → `box.innerHTML = ...` 根本没执行
→ **连本来正常的全局统计也一起没了**。

用户看到的是「用量统计整个不见了」，而不是「分组那一块没显示」。

→ 修法：`if (!Array.isArray(groups) || groups.length === 0) return ''`
→ `renderScenarioRow` 里所有数字字段统一走「非有限数 → 0」

**这是契约测试顺手抓出来的**——测试里把 `byScenario` 塞成普通对象，立刻炸了。

### 发现 3：★★★ `#[derive(Default)]` 对 `Deserialize` **不生效**

```rust
// ❌ 只有 Default::default() 有默认值；反序列化缺字段会报 missing field
#[derive(Default, Deserialize)]
pub struct UsageSummary { ..., pub by_scenario: Vec<ScenarioUsage> }
```

少了 `#[serde(default)]`，读一份**旧版本写出来的**汇总 JSON
（没有 `byScenario` 字段）会直接报错 → 用户升级后之前缓存的统计读不出来。

→ 加 `#[serde(default)]` + 测试 `summary_deserializes_legacy_json_without_by_scenario`

### 发现 4：★★★ 跨语言字段契约必须「一份表，两边读同一份字节」

TS 侧的 `UsageSummary` 是手写 interface，Rust 侧是手写 struct + serde。
两边各写一份 → 字段改名时**必然漂移**。
而漂移的后果特别隐蔽：前端读到 `undefined` → 界面显示「NaN」或空白 → **不会让任何测试变红**。

→ 沿用项目既有的 `error-codes.json` 范式，新建 **`app/src/orchestrator/usage-shape.json`**：
- Rust 侧：`include_str!` + 断言「序列化出的键集合 == 契约表」
- TS 侧：断言「契约表里每个字段都真的被渲染出来」（防止幽灵字段）
- 另加一条：契约表字段名必须是 camelCase（否则「Rust 与契约一致」会通过，但前端读不到）

### 发现 5：整数秒不该显示「9.0 秒」

`formatSeconds(9000)` 原本返回「9.0 秒」——用户不关心多余的小数。
→ 改实现而非改断言：整数秒不带 `.0`，分数位是整数时也不带（2.0 分 → 2 分）。

### 发现 6：★★★ 真机 e2e 抓出了「参数形状错了，单元测试根本发现不了」

第一次跑 e2e，`resume-rewrite` **0 秒就失败**、token=0：
- 第一次误判：传 `{ text }` → 简历场景第 1 步是 `read_file`，需要**文件路径**
- 第二次误判：传 `{ file }` → 仍失败，`STEP_EXCEPTION: prompt 模板变量未解析: target_role`
  → **`target_role` 是简历改写的必需输入**（抽取与改写两个 prompt 都要用「目标岗位」）

★★★ 这两次都**不是产品 bug**，是 e2e 的调用姿势错了。
但它证明了一件事：**场景包的输入契约是真实存在的约束**，
参数形状错了 → 立刻失败（这是好事，不是坏事），
但只有真机能暴露「我传错了」。

### 发现 7：场景 id 来自 `result.scenarioId`，不是调用方传的

`buildUsageReport(result, modelTier)` 只有两个参数，场景 id 取自 `result.scenarioId`。
→ e2e 里额外断言「`res.scenarioId` 等于场景包的 id」——
这正是分组统计的唯一依据，若它被净化成空串，
所有记录会挤进同一个分组，分组退化成全局统计，**而且不报错**。

---

## 四、验证状态

| 项目 | 结果 |
|------|------|
| `scripts/test_usage_scenarios.ts` | **81 项全绿**（§1 中文名 / §2 格式化 / §3 单行 / §4 整块排序 / §5 口径一致 / §6 跨语言契约） |
| Rust `cargo test --lib usage_log` | **22 项全绿**（含 2 项契约测试 + 2 项兼容性测试） |
| Rust `cargo test --lib` | **161 项全绿** |
| 前端 `npm test`（27 组） | **全绿**（新增 `test:usage-scenarios` 已接入主链） |
| `scripts/e2e_usage_scenarios.ts`（真机） | **21 项全绿** |
| 其余真机 e2e | e2e_paper 40 / e2e_docx 22 / e2e_docx_negative 13 / e2e_paper_negative 21 / e2e_resume ✓ / e2e_contract 27 / e2e_output_preview 15 |
| `npm run typecheck` | 全过（含 `usage-scenarios.ts`） |
| `npx vite build` | 成功（index 205.33 kB / gzip 69.69 kB） |
| 界面级验证 | Chrome 无头截图确认：三行分组清晰、撞预算橙色标签显眼、无重叠/截断/错位 |

### 真机 e2e 的实际数字（2026-11-11，2B 档）

```
paper-polish    ok=true   2.4s   2389 token
resume-rewrite  ok=true   6.7s   2159 token
分组区块：论文润色（2.5 万 token 口径）/ 简历改写，排序正确
```

---

## 五、新增/修改的文件

| 文件 | 改动 |
|------|------|
| `app/src-tauri/src/usage_log.rs` | `ScenarioUsage` 结构体、`summarize_by_scenario()`、`#[serde(default)]`、9 项新测试 |
| `app/src/orchestrator/usage-shape.json` | **新建**：跨语言字段契约表 |
| `app/src/orchestrator/usage-scenarios.ts` | **新建**：纯计算展示层（场景中文名 / 格式化 / 渲染） |
| `app/src/orchestrator/usage-reporter.ts` | `UsageSummary.byScenario` + `ScenarioUsage` 接口 |
| `app/src/main.ts` | 接入 `renderScenarioBreakdown` |
| `app/src/index.html` | `.usage-scn` 系列 6 条 CSS |
| `scripts/test_usage_scenarios.ts` | **新建**：81 项 |
| `scripts/e2e_usage_scenarios.ts` | **新建**：真机 21 项 |
| `app/package.json` | 新增 `test:usage-scenarios`、`test:e2e:usage-scenarios`，均接入主链 |

---

## 六、本阶段刻意没做的事

- **任务 #41**（真实 Windows 8GB 机器端到端验收）—— 需真实 Windows 机器，
  用户已明确指示跳过。本环境无该条件。
- **Windows 版 llama-server** —— 当前只有 macOS arm64，Vulkan 核显路径依赖它。
- 未新增场景包（本阶段只做「看得清已有统计」，不扩场景）

---

## 七、留给下一阶段的缺口

1. **分组统计还没有「跨多次运行的真实趋势」视图** —— 现在只有累计均值，
   看不出「这次比上次贵了」。
2. **`UsageSummary` 的 TS 类型仍是手写 interface** —— 现在有契约表守着，
   但类型本身仍可能与契约表漂移（契约测试验的是「字段被消费」，不是「类型完整」）。
3. 其余 9 个场景包仍未实现（当前跑通 3/12：resume-rewrite / contract-review / paper-polish）。
4. Tauri release 安装包打包（dmg / NSIS）、签名公证。
