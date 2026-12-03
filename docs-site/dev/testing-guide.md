---
title: 测试指南
---

# 测试指南 —— 怎么用这个产品

> 版本：v1.1 ｜ 2026-11-21
> 面向：开发者本人 / 拿到安装包的其他测试者
> 配套：[`development-plan.md`](./development-plan.md)（设计与实测数据）

---

## 0. 三分钟速览

> 本文命令里的 `$PROJECT_ROOT` 指**你 clone 仓库后的根目录**（即含 `README.md` 的那一层）。
> 首次使用前先执行一次：`export PROJECT_ROOT="$(pwd)"`（在仓库根目录里运行）。

| 你想干什么 | 怎么做 |
|---|---|
| **当用户用一遍**（推荐先做这个） | 见 §1 —— 5 步，桌面窗口点按钮 |
| **跑自动化测试** | 见 §2 —— 3 条命令 |
| **看界面长什么样（不启动桌面端）** | 见 §3 —— 浏览器打开预览页 |
| **只验证引擎能不能跑** | 见 §4 —— 命令行跑真机 e2e |

---

## 1. 当用户用一遍（完整流程）

### 1.1 准备

```bash
# 在项目根目录执行（下面用 $PROJECT_ROOT 指代它）
cd "$PROJECT_ROOT/app"
export PATH="$HOME/.cargo/bin:$PATH"
npm run tauri dev
```

- 首次会编译 Rust（约 30–90 秒），之后启动只要几秒
- **会弹出一个桌面窗口**（标题「本地 AI 助手」），这就是产品本体
- 终端里 `vite` 起在 5173 端口，`cargo run` 起的是 Tauri 外壳

> ⚠️ **不要用浏览器打开 `http://127.0.0.1:5173/`** —— 那是给 Tauri 窗口提供页面的，
> 直接在浏览器里打开会因为拿不到 Tauri 内部 API 而报
> `Cannot read properties of undefined (reading 'invoke')`。
> **这不是产品缺陷**，是运行方式不对。想在浏览器里看界面请用 §3。

### 1.2 界面里的 5 步

| 步骤 | 卡片 | 你要做什么 |
|---|---|---|
| 0 | **隐私说明** | 不用管。点「查看完整能力边界」可以看每个能力是否联网 |
| 0 | **自动配置** | 点蓝色大按钮 **「检测我的电脑并自动配置」** |
| → | | 系统弹文件夹选择框 → 选**放着 `.gguf` 模型的目录** |
| 1 | **你的电脑** | 确认显示的内存/处理器/磁盘/计算方式与你的机器一致 |
| 2 | **已选模型** | 确认选中的模型（可点「换一个模型？」手动改） |
| 3 | **开始** | 点「开始使用」，引擎（llama-server）在本机启动 |
| 4 | **开始改写** | 选场景 → 填输入 → 点「开始改写」 |
| 5 | **使用统计** | 跑完一次后自动出现，显示次数/token/耗时/各场景分组 |

### 1.3 模型目录怎么准备

项目根目录已经放了 6 个实测模型，**直接选项目根目录即可**：

```
$PROJECT_ROOT/
├── qwen3.5-0.8b-q4km.gguf      532 MB   ← 4GB 机器用
├── qwen3.5-2b-q4km.gguf       1.28 GB   ← 8GB 机器主力（推荐）
├── qwen3.5-4b-q4km.gguf       2.74 GB   ← 16GB+ 机器
├── qwen3-4b-2507-q4km.gguf    2.50 GB
├── minicpm5-1b-q4km.gguf      688 MB   ← ⚠️ 已知会塌陷，不该被选中
└── minicpm5-2b-q4km.gguf      1.56 GB   ← ⚠️ 同上
```

> ★ 两个 minicpm 是**故意留在里面**的「塌陷模型」——
> 它们是用来验证「选型器不会选中会塌陷的模型」的。
> 如果界面推荐了它们，说明选型逻辑坏了。

### 1.4 三个场景怎么测

项目里已备好测试素材（`fixtures/`）：

```
$PROJECT_ROOT/fixtures/
├── 简历样例.txt    635 字节
└── 论文样例.txt    965 字节
```

#### 场景 A：改简历

1. 场景选择器点「**改简历**」
2. 「你想投什么岗位？」→ 填 `后端开发工程师`
   > ★ **这个必填**，不填会报 `prompt 模板变量未解析: target_role`
3. 「简历文件」→ 点「选择文件」→ 选 `fixtures/简历样例.txt`
4. 点「开始改写」
5. 预期：输出一个改写后的 JSON 简历 + 进度列表显示各步骤

#### 场景 B：润色论文

1. 场景选择器点「**润色论文**」
2. 「论文文件」→ 点「选择文件」→ 选 `fixtures/论文样例.txt`
   > 也支持 `.docx`（Word）
3. 点「开始润色」
4. 预期：
   - 产出**两份**文件：润色后的论文 + **改动报告**
   - 界面下方**直接显示改动预览**（不用打开文件找）
   - 改动报告里逐段列出「哪一段改了什么、原文、改后」

#### 场景 C：审合同（第三十二轮接入界面）

1. 场景选择器点「**审合同**」
2. 「合同文件」→ 点「选择文件」→ 选一份 `.txt` 合同
   > 支持 `.txt` / `.md`；合同会用「第 X 条」切开逐条看
3. 点「开始审查」
4. 预期：
   - 产出 `合同审查报告.json`
   - 报告里逐条列出「风险点 / 严重程度 / 依据原文 / 谈判建议」
   - **风险点与谈判建议一一对应**（条数必须一样多）

> ★★ 为什么这个场景值得单独试：
>
> 它是本产品里**唯一一个「替用户做判断」**的场景 ——
> 论文润色改措辞，简历改写改表达，
> 而合同审查会直接告诉用户「这条对你不利」。
>
> 所以它把「确定的部分」和「模型判的部分」分得很清楚：
> - **规则命中的风险**（付款周期过长、违约金过高、竞业限制过久…）
>   是按数值算出来的，**一定会出现在报告里**，模型无权改写；
> - **模型判定的风险**会带理由，**需要你自己核对**。
>
> ★★ 想验证规则库确实在工作，可以造一份对照合同：
> ```text
> 第二条 付款方式
> 甲方应当在合同签订之日起 90 日内一次性支付全部款项。
> ```
> - 写成「90 日」→ 命中「付款周期过长」
> - 写成「九十日」→ **也命中**（第三十二轮修好了中文数字解析）
> - 写成「30 日」→ 不命中（阈值是 60 天）

### 1.5 该看什么（验收清单）

| 看什么 | 期望 |
|---|---|
| 自动配置报告 | 说清楚「为什么选这个模型」，不是只给一个结果 |
| 引擎启动 | 几秒内就绪；2B 模型约 3–6 秒 |
| 进度列表 | 每一步都可见，校验提醒也在里面 |
| 场景选择器 | **三个场景都在**：改简历 / 润色论文 / 审合同 |
| 论文的改动预览 | 显示中文场景名，不显示英文 id |
| **改动报告里有没有「单字碎片」** | 应显示「把「组成」改成「构成」」，**不是**「把「组」改成「构」」 |
| **合同报告的风险与建议** | 条数一一对应；「依据原文」能在合同原文里找到 |
| 使用统计 | 有数字，且「各场景分别花了多少」按 token 降序 |
| 隐私 | 用量统计里**不含**你的简历内容 |
| **流式输出** | 模型开始生成后，界面**立刻**出现逐字增长的文本（不是等全部跑完才一次性出现） |
| **foreach 进度** | 润论文时能看到「第 N / M 项」+ 当前段落预览（不是静止等几分钟） |
| **失败提示** | 出错时显示**中文 + 该做什么**（如「等待模型响应超时 → 缩短输入 / 换一个更小的模型档位」），而不是「某一步执行出错」 |
| **错误码文案** | 诊断面板里错误码有中文解释（如 `VALIDATION_FAILED` →「结果没通过内容检查」） |

---

## 2. 跑自动化测试

### 2.0 ★★ 可视化验证（一条命令出图）

```bash
cd "$PROJECT_ROOT/app"
npm run shot              # 截主界面 → screenshots/app.png
npm run shot -- preview   # 截预览页 → screenshots/preview.png
npm run shot -- --all     # 两张都截 + 抓控制台错误
```

★ **这个脚本解决什么问题**：

- 之前「验证产品长什么样」只能手工操作：启 dev server → 找端口 →
  手动敲 Chrome 参数 → 手动看图 → **每次 5~10 分钟**，
  于是验证慢慢就消失了。
- 现在一条命令跑完，而且**顺带抓控制台错误**。

★ **两个页面各验证什么**：

| 页面 | 地址 | 能验证 | **不能**验证 |
|---|---|---|---|
| 预览页 | `/preview.html` | 场景界面（tab、文件卡片、能力表）、用量统计、隐私说明 | Tauri IPC、权限 |
| 主界面 | `/index.html` | 首屏流程、降级提示 | 同上 |

★ **浏览器验证不了的部分**（走 Rust 侧）：
Tauri IPC、目录授权、引擎启动、模型下载 → 靠 `cargo test` 与真机 e2e。
★ **两条路互补，不是替代。**

> ★★ **第四十八轮的真机教训**：
> 浏览器里能看到的**布局与文案问题**，是 e2e 脚本**永远发现不了**的 ——
> 而 e2e 能发现的**引擎与数据问题**，浏览器又看不到。
> ★ 所以这两条路**都要跑**。

### 2.1 全量（前端测试链 + 类型检查）

```bash
# 在项目根目录执行（下面用 $PROJECT_ROOT 指代它）
cd "$PROJECT_ROOT/app"
npm test              # 全量测试链
npm run typecheck     # 类型检查
```

### 2.2 Rust 侧

```bash
cd "$PROJECT_ROOT/app/src-tauri"
export PATH="$HOME/.cargo/bin:$PATH"
cargo test --lib      # 全量单测
```

### 2.3 真机 e2e（★ 必须先有引擎在跑）

```bash
# 1) 先起引擎（另开一个终端）
cd "$PROJECT_ROOT/app/src-tauri/binaries"
./llama-server -m "$PROJECT_ROOT/qwen3.5-2b-q4km.gguf" \
  --port 8399 --api-key testkey123 --alias small \
  --reasoning off          # ★★★ 千万别漏这个参数！

# 2) 跑 e2e
# 在项目根目录执行（下面用 $PROJECT_ROOT 指代它）
cd "$PROJECT_ROOT/app"
npm run test:e2e:all
```

**健康检查**：`curl http://127.0.0.1:8399/health` → `{"status":"ok"}`

> ★★★ **`--reasoning off` 是必须的，漏了会踩一个很难查的坑**
>
> llama-server 的 `--reasoning` 默认是 `auto`，语义是「从模板探测」——
> 它会主动把 `enable_thinking=true` 注入模板，**覆盖** Qwen3.5 官方模板里
> 「未定义 → 关闭思考」的默认行为。
>
> **漏掉它的症状**：模型产生几千字思考内容、`content` 为空字符串，
> 然后所有场景都以同一个报错失败：
>
> ```
> 步骤「extract_profile」失败：模型产生了思考内容（sidecar 参数或模型类型不对），重试无用。
> ```
>
> ★ 这个报错**看起来像模型问题，其实是启动参数问题**。
> ★ 产品代码本身是对的 —— `app/src-tauri/src/sidecar.rs` 的 `build_llama_args()`
>   一定带 `--reasoning off`（还有 Rust 单测守着）。
>   只有「手动起引擎跑 e2e」时才会漏掉。
>
> **换端口跑 e2e**：所有 e2e 脚本都支持 `E2E_PORT` 环境变量：
> ```bash
> E2E_PORT=8398 npm run test:e2e:all
> ```
>
> ★★★ **别用 `&` 把引擎丢后台**（第四十轮踩过）
>
> ```bash
> # ✗ 别这么写：父 shell 一退出，引擎就被一起杀掉 → e2e 报「引擎未运行」
> ./llama-server ... &
> sleep 20
> ```
>
> 两种错法都会浪费时间：
> - `&` + `run_in_background`（双重后台）→ 进程**立刻退出**，日志 0 行、端口无监听
> - `&` + `sleep` → 引擎起来了，但**父 shell 一退出它就被杀**
>
> ✅ 正确做法：让引擎跑在**独立托管的后台任务**里，
> 然后**轮询健康检查**直到就绪（2B 模型约 3–6 秒，冷启动可能更久）：
> ```bash
> curl -s http://127.0.0.1:8399/health   # → {"status":"ok"}
> ```

### 2.3.1 ★ e2e 脚本清单（12 个）

| 脚本 | 验什么 | 关键断言 |
|---|---|---|
| `e2e_resume.ts` | 简历改写全链路 | 产出结构完整、目标岗位真的被用上 |
| `e2e_contract.ts` | 合同审阅全链路 | **规则命中项照抄原文**（模型无权改写）｜★ PDF 与 txt 两条路径检出**相同数量**风险 |
| `e2e_paper.ts` | 论文润色 + 溯源报告 | 每处改动都能解释、Word 回写稿保留原格式 |
| `e2e_translate.ts` | 逐段翻译 + 对照表 | 数字原样保留、**没被照抄的中文** |
| `e2e_code_explain.ts` | 代码逐块解释 | 护栏下沉机制真的生效（`guard: none` vs 无 guard） |
| `e2e_csv_read.ts` | CSV 读取 | 引号内的逗号不错位、**GBK 编码**不乱码 |
| `e2e_table_analyze.ts` | 表格分析 | **程序算的统计精确**、业务规则拦下编造的数字 |
| `e2e_pdf_read.ts` | PDF 读取 | 关键词能识别（**康熙部首已修复**）、**无文本层明确拒绝** |
| `e2e_summarize.ts` | 长文摘要 | **分级合并**真的变短、每部分都被覆盖 |
| `e2e_meeting_notes.ts` | 会议纪要 | **行动项结构完整**、负责人**必须在转写里出现过** |
| `e2e_email_polish.ts` | 邮件润色 | 称呼/结尾/落款**各只出现一次**、数字没被改 |
| `e2e_invoice_booking.ts` | 票据录入（多文件） | **每张金额精确**、总额程序算、**税号没被当金额** |

```bash
# 单跑一个
cd "$PROJECT_ROOT/app"
node --experimental-strip-types ../scripts/e2e_summarize.ts

# 全跑
npm run test:e2e:all
```

★ **每个场景另有一个纯逻辑测试**（不需要引擎）：

```bash
npm run test:scenario-contracts   # ★ 遍历所有场景包的契约套件（O(1) 成本）
npm run test:numbers-shared       # 共享数字规则库的等价性
```

### 2.4 单项速查

| 想验什么 | 命令 |
|---|---|
| 中文 diff 改动描述 | `npm run test:diff` |
| 产出物预览 | `npm run test:preview` / `npm run test:preview:ui` |
| 分组用量统计 | `npm run test:usage-scenarios` |
| 论文场景 | `npm run test:paper` |
| Word 输入 | `npm run test:docx` |
| 离线/隐私不变量 | `npm run test:offline` |
| 错误码防漂移（白名单 ↔ 产出点） | `npm run test:error-codes` |
| **错误码可达性**（真实路径能否产出该码） | `npm run test:error-codes:behavior` |
| 第三十二轮缺陷回归 | `npm run test:regressions` |
| 预算护栏 | `npm run test:budget` |
| 流式输出接线 | `npm run test:streaming` |
| 引擎启动进度 | `npm run test:engine-start-view` |
| 应用内模型下载 | `npm run test:model-download` |

> ★★ 为什么错误码要分两条命令：
>
> | 命令 | 查的是 | 抓什么 |
> |---|---|---|
> | `test:error-codes` | **文本**：白名单 ↔ 源码产出点 ↔ 诊断文案 | 「新加的码忘了接线」「文案漏了某个码」 |
> | `test:error-codes:behavior` | **行为**：走真实执行路径触发每个码 | 「源码里写了字符串，但那条路径根本走不到」 |
>
> ★ 只有第一条会**假绿**：
> 第四十轮实测发现 6 个错误码**有中文文案、零产出点**，
> 而当时的守卫检出后只打印不判失败 → CI 全绿。
> 两条命令都跑，且行为级那条**每个码都配了「不该命中它」的对照用例**。

---

## 3. 在浏览器里看界面（不启动桌面端）

Tauri 窗口在自动化环境里截不到图。为此我们做了一个**模拟后端的预览页**：

```bash
# 在项目根目录执行（下面用 $PROJECT_ROOT 指代它）
cd "$PROJECT_ROOT/app"
npm run dev
# 浏览器打开：
# http://127.0.0.1:5173/preview.html
```

| 页面 | 用途 |
|---|---|
| `/preview.html` | ★ 模拟后端的完整界面（数据是假的，样式是真的） |
| `/` | 真实入口 —— 在浏览器里打开会提示「需要桌面应用」（**这是正常降级**，不是 bug） |

> ★ mock 的假数据**故意做得像真的**（含内存、后端类型、准确率、速度预期）。
> 少一个字段界面就会显示 `undefined` —— 那正是要抓的 bug。
>
> ★★ 第四十八轮起：mock 与产品**共用同一套渲染器**
> （`buildVerdict` / `plainModelName` / 场景声明）→
> **预览页看到的就是产品的样子**，不可能分叉。

---

## 4. 只验证引擎（命令行，不开界面）

```bash
# 在项目根目录执行（下面用 $PROJECT_ROOT 指代它）
cd "$PROJECT_ROOT/app"
node --experimental-strip-types ../scripts/e2e_usage_scenarios.ts
```

会真实跑多个场景、落盘用量记录、并验证分组统计与隐私红线。

---

## 5. 常见问题

| 现象 | 原因 | 怎么办 |
|---|---|---|
| 浏览器打开报 `reading 'invoke'` | 在浏览器里开了真实入口 | 用 §3 的 `/preview.html` |
| 「检测配置」后列不出模型 | 选的目录里没有 `.gguf` | 选项目根目录（§1.3） |
| 简历场景报 `target_role 未解析` | 没填目标岗位 | 填上（§1.4） |
| 简历场景报「文件不存在」 | 选了 `.docx` 但简历只支持 `.txt`/`.md` | 换纯文本 |
| e2e 全失败 | 引擎没起 | 先起引擎（§2.3） |
| `cargo` 找不到 | PATH 没设 | `export PATH="$HOME/.cargo/bin:$PATH"` |
| 端口 5173 被占 | Vite 没关 | `lsof -i :5173` 找进程 |
| 界面一直不动，没有字出来 | 流式通道没通 | 确认引擎在跑（`curl http://127.0.0.1:8399/health`）；若是 Node 宿主环境，流式会自动退回非流式（**功能不受影响**，只是看不到逐字） |
| 失败提示说「某一步执行出错」 | 该错误码没有产出点（僵尸码） | 跑 `npm run test:error-codes:behavior` 看是哪个码断了 |
| 界面显示「Vulkan 加速」但很慢 | 下了纯 CPU 的二进制 | 重新跑 `python3 scripts/setup_sidecar_binaries.py` 按目标后端分发产物；用 `llama-server --list-devices` 确认引擎自报的后端 |
| 4GB 机器点场景直接被拦 | `minRamGB` 门槛生效了 | 正常行为 —— 该场景声明了至少需要 6GB 内存，换更轻量的场景或换机器 |

---

## 6. 隐私自检（任何人都能做）

跑完一次后，检查用量日志：

```bash
# macOS
cat ~/Library/Application\ Support/com.localai.assistant/usage/records.jsonl | tail -3
```

应该看到**只有数字和场景 id**（下面是真实序列化出来的字节，
由 `cargo test --lib usage_log::tests::print_record_shape_for_docs` 打印）：

```json
{"ts":1794401568,"scenarioId":"resume-rewrite","modelTier":"small","ok":true,
 "errorCode":"","degraded":false,"tokens":2389,"promptTokens":1194,
 "completionTokens":1195,"steps":6,"toolCalls":3,"retries":0,"llmCalls":4,
 "latencyMs":1234,"perTool":{"read_file":1}}
```

**不该出现**：你的简历原文、文件路径、模型输出内容。

> ★ 连**文件路径**都不存 —— 路径本身会泄露身份
> （`C:\Users\张三\Desktop\求职\阿里终面.pdf`），而它对调参毫无价值。
>
> ★ 想看自己机器上的真实记录：
> ```bash
> # macOS
> cat ~/Library/Application\ Support/com.localai.assistant/usage/records.jsonl | tail -3
> # Windows
> type %APPDATA%\com.localai.assistant\usage\records.jsonl
> ```
