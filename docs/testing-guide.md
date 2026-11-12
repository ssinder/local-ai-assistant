# 测试指南 —— 怎么用这个产品

> 版本：v1.0 ｜ 2026-11-11
> 面向：开发者本人 / 拿到安装包的其他测试者
> 配套：[`development-plan.md`](./development-plan.md)（设计与实测数据）

---

## 0. 三分钟速览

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
cd /Users/jung/Desktop/work/agent/app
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
/Users/jung/Desktop/work/agent/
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

项目里已备好测试素材（`testdata/`）：

```
/Users/jung/Desktop/work/agent/testdata/
├── 简历样例.txt    635 字节
└── 论文样例.txt    965 字节
```

#### 场景 A：改简历

1. 场景选择器点「**改简历**」
2. 「你想投什么岗位？」→ 填 `后端开发工程师`
   > ★ **这个必填**，不填会报 `prompt 模板变量未解析: target_role`
3. 「简历文件」→ 点「选择文件」→ 选 `testdata/简历样例.txt`
4. 点「开始改写」
5. 预期：输出一个改写后的 JSON 简历 + 进度列表显示各步骤

#### 场景 B：润色论文

1. 场景选择器点「**润色论文**」
2. 「论文文件」→ 点「选择文件」→ 选 `testdata/论文样例.txt`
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

---

## 2. 跑自动化测试

### 2.1 全量（前端 29 组 + 类型检查）

```bash
cd /Users/jung/Desktop/work/agent/app
npm test              # 29 组测试链
npm run typecheck     # 类型检查
```

### 2.2 Rust 侧

```bash
cd /Users/jung/Desktop/work/agent/app/src-tauri
export PATH="$HOME/.cargo/bin:$PATH"
cargo test --lib      # 162 项
```

### 2.3 真机 e2e（★ 必须先有引擎在跑）

```bash
# 1) 先起引擎（另开一个终端）
cd /Users/jung/Desktop/work/agent/app/src-tauri/binaries
./llama-server -m /Users/jung/Desktop/work/agent/qwen3.5-2b-q4km.gguf \
  --port 8399 --api-key testkey123 --alias small \
  --reasoning off          # ★★★ 千万别漏这个参数！

# 2) 跑 e2e
cd /Users/jung/Desktop/work/agent/app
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

### 2.4 单项速查

| 想验什么 | 命令 |
|---|---|
| 中文 diff 改动描述 | `npm run test:diff` |
| 产出物预览 | `npm run test:preview` / `npm run test:preview:ui` |
| 分组用量统计 | `npm run test:usage-scenarios` |
| 论文场景 | `npm run test:paper` |
| Word 输入 | `npm run test:docx` |
| 离线/隐私不变量 | `npm run test:offline` |
| 错误码防漂移 | `npm run test:error-codes` |
| 第三十二轮缺陷回归 | `npm run test:regressions` |
| 预算护栏 | `npm run test:budget` |

---

## 3. 在浏览器里看界面（不启动桌面端）

Tauri 窗口在自动化环境里截不到图。为此我们做了一个**模拟后端的预览页**：

```bash
cd /Users/jung/Desktop/work/agent/app
npm run dev
# 浏览器打开：
# http://127.0.0.1:5173/preview.html
```

| 页面 | 用途 |
|---|---|
| `/preview.html` | ★ 模拟后端的完整界面（数据是假的，样式是真的） |
| `/` | 真实入口 —— **在浏览器里打开会报错**，别用这个 |

> ★ mock 的假数据**故意做得像真的**（含内存、后端类型、准确率、速度预期）。
> 少一个字段界面就会显示 `undefined` —— 那正是要抓的 bug。

---

## 4. 只验证引擎（命令行，不开界面）

```bash
cd /Users/jung/Desktop/work/agent/app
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
