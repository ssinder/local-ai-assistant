# 本地 AI 助手 —— 开发方案

> 版本：v1.0 ｜ 2026-11-02
> 状态：**技术可行性已本机实测验证**，等待产品决策拍板后进入 M0
> 配套文档：[`benchmarks.md`](./benchmarks.md)（本机实测数据）｜[`../research/`](../research/)（三份深度调研）

---

## 0. 一页纸总结

| 维度 | 决策 | 依据 |
|---|---|---|
| 外壳 | **Tauri 2** + React/TS | 安装包 3-15MB vs Electron 80-150MB；内存 20-100MB vs 100-400MB。8GB 机器上 UI 内存与模型内存直接竞争 |
| 推理 | **llama-server 内嵌 sidecar**（MIT） | 唯一同时提供 OpenAI 兼容 + JSON schema 约束 + 跨平台预编译的运行时。实测 4 平台二进制齐备，16MB |
| 编排 | **自研轻量层**（TS，~2k 行） | 框架的自主编排能力恰是小模型最弱的部分。引入 LangGraph 只换来 300 行自己能写的东西，却带来 38 个依赖包 |
| 场景 | **声明式场景包**（manifest + steps） | 第三方加场景不改核心代码、不用发版 |
| 模型 | Apache-2.0 优先（Qwen3 / Gemma 4） | `gemma-4-12B-it` 实测为 Apache-2.0，规避 gemma-3 自定义 license 的再分发摩擦 |
| 核心路线 | **固定流程 + 受限分支**，不做自主 Agent | BFCL V4：Qwen3-8B 多轮 tool-call 仅 41.8%，Llama-3.2-3B 仅 4.0% |

**一句话产品定义**：把「你的简历/病历/合同/论文」放在自己电脑上处理，不上传任何数据。

---

## 1. 为什么是这个方案（三个第一性原理）

### 1.1 决定可靠性的不是模型，是编排方式

本机实测发现：小模型把工具调用写进了 `content` 字段而非原生 `tool_calls`，解析器拿到 `null`。这与 BFCL V4 的多轮数据（Qwen3-8B 41.8%、Llama-3.2-3B 4.0%）指向同一件事——**小模型的协议遵循度是系统性缺陷，不是偶发 bug**。

而自主 Agent 的本质就是多轮 tool-call 循环。所以：

> 让一个每三步出错一次的多轮循环控制产品，等于让一个失败率 58% 的程序在跑。
> **固定流程把每一步的正确率锁定在 schema 约束解码的确定范围内**——本机实测 100% 类型与枚举正确。

### 1.2 决定能否分发的不是代码质量，是运行时许可证和体积

| 运行时 | License | 可否内嵌分发 | 结论 |
|---|---|---|---|
| **llama.cpp** | MIT | ✅ 可 | **选用** |
| Ollama | MIT | ✅ 可 | 备选（用户已装时的便利后端） |
| LM Studio | 专有 EULA | ❌ 明确禁止再分发 | **排除** |
| Jan | 开源 | ⚠️ 已是 llama.cpp 封装 | 不自研，做适配层 |
| GPT4All | 开源 | ⚠️ 无 `/v1/embeddings`、无 tool calling | 排除 |

llama.cpp 官方预编译二进制（实测 b12038）覆盖 macOS arm64/x64 + Windows x64/arm64 + Linux，**单个平台仅 16MB**——完全可接受地内嵌进安装包。

### 1.3 决定用户是否用的不是功能，是首次成功体验

小白用户的真实死法不是"功能不够"，而是"装完不知道能干什么"和"第一次用模型卡住 30 秒以为坏了"。因此：

- **场景卡片**代替空白对话框——用户看到"改简历""看合同""读论文"，而不是"请输入提示词"
- **模型进度条 + 流式输出**——把 27s 首字延迟变成可感知的进度而非白屏
- **模型下载与应用分离**——应用先装（3MB，即刻可用），模型按需下载（2.5-5GB，带进度和断点续传）

---

## 2. 整体架构

```
┌─────────────────────────────────────────────────────────────┐
│  Tauri 2 + React  (界面层)                                   │
│  场景卡片 · 对话 · 文件拖入 · 进度可视化 · 设置                │
└────────────────────────┬────────────────────────────────────┘
                         │ invoke() / 事件流
┌────────────────────────▼────────────────────────────────────┐
│  编排层  TypeScript ~2k 行  (跑在 WebView 内，零系统权限)      │
│  场景路由 → 步骤执行器 → 输出守卫(schema校验+重试≤2)          │
└──────┬────────────────────────────────────┬─────────────────┘
       │ HTTP (OpenAI 兼容)                  │ JSON-RPC
┌──────▼─────────────────┐        ┌─────────▼────────────────┐
│ llama-server sidecar    │        │ script-worker sidecar   │
│ 意图/生成/改写/抽取      │        │ 读文件/解析/统计/转换     │
│ json_schema 约束解码     │        │ 沙箱内执行 · 需用户授权  │
└────────────────────────┘        └──────────────────────────┘
┌─────────────────────────────────────────────────────────────┐
│  Rust 能力层  (唯一持有系统权限的地方)                        │
│  进程生命周期 · 模型文件管理 · 目录授权 · 沙箱策略 · 签名     │
└─────────────────────────────────────────────────────────────┘
```

### 分层职责的关键约定

**编排层跑在 WebView 内（TypeScript），Rust 只写能力层。** 理由：
- 编排层是纯逻辑，不需要 Rust 的系统能力
- 场景包需要持续演进，「改完当天上线」比「等 Rust 重新编译发版」重要得多
- WebView 沙箱天然限制了编排层能碰的东西

**Rust 能力层是唯一持有权限的进程。** 编排层只能通过 `invoke()` 请求能力，能力层自己决定是否放行。

---

## 3. 核心抽象：可复用 Agent 模块

### 3.1 基础模块接口

```typescript
// ─── 基础能力原语：所有场景复用 ────────────────────────────
interface LLMNode {
  run(input: LLMInput): Promise<LLMOutput>
}

interface LLMInput {
  system: string              // 系统提示
  user: string                // 用户内容
  schema?: JSONSchema         // ★ 约束解码 schema
  temperature?: number
  maxTokens?: number
}

interface LLMOutput<T> {
  value: T                    // 已通过 schema 校验的强类型值
  raw: string                 // 原始文本（调试用）
  attempts: number            // 实际重试次数
  latencyMs: number
  degraded: boolean           // 是否走了降级路径
}

// ─── 确定性步骤原语 ────────────────────────────────────────
interface ScriptNode {
  run(input: ScriptInput): Promise<ScriptOutput>
}

interface ScriptInput {
  tool: string                // 工具名，如 "read_file"
  args: Record<string, unknown>
  grantedPaths: string[]      // 用户已授权的目录
}

interface ScriptOutput {
  ok: boolean
  data: unknown
  error?: { code: string; message: string }
}
```

### 3.2 场景包：声明式定义，第三方可扩展

```yaml
# app/scenarios/resume-rewrite/manifest.yaml
id: resume-rewrite
name: 简历改写
version: 1.0.0
icon: resume
privacy: local-only          # 声明数据不出本机
triggers:
  - 简历
  - 改简历
  - resume
minMemoryGB: 8

steps:
  - id: extract
    type: llm                # 模型做抽取
    prompt: prompts/extract.tmpl
    schema: schemas/extract.json
    output: profile

  - id: read_file
    type: script              # 脚本做读取
    tool: read_file
    args: { path: "$input.file" }
    output: rawText

  - id: rewrite
    type: llm                # 模型做改写
    prompt: prompts/rewrite.tmpl
    schema: schemas/rewrite.json
    inputs:
      profile: "$steps.extract.value"
      rawText: "$steps.read_file.data"
    output: rewritten

  - id: export
    type: script
    tool: write_file
    args: { path: "$output.path", content: "$steps.rewritten.value" }
    requiresPermission: write   # ★ 需用户确认
```

**核心设计**：
- 步骤类型只有 `llm` / `script` / `branch` 三种，**没有"让模型自由决定下一步"**
- `branch` 允许有限分支，但必须是**枚举选择 + 置信度阈值**，低于阈值时问用户
- `requiresPermission` 标记需要用户确认的动作
- 启动只加载 `id`/`name`/`triggers`，命中后才加载完整 steps（渐进式披露）

### 3.3 输出守卫：四层防线

```
① 约束解码      json_schema(strict) → 语法层面不可能违反
② schema 校验   类型/枚举/必填 → 拦掉 schema 本身不严谨的情况
③ 业务校验      语义规则（如"风险等级必须在 低/中/高"）→ 拦幻觉
④ read-after-write  写入后回读校验 → 拦执行失败
```

**关键**：① 只保证语法合法，**不保证语义正确**。把"低风险"写成"高"仍然语法合法，必须靠 ③ 拦。
重试上限 2 次，仍失败则降级（给出模板化结果 + 提示用户），**绝不静默返回错误数据**。

### 3.4 三条实测得出的硬性工程约束

以下三条来自本机实测（详见 `benchmarks.md`），必须写进代码，不能靠"注意"：

| 约束 | 实测依据 | 实现要求 |
|---|---|---|
| **禁止依赖原生 `tool_calls`** | 模型把工具调用写进 `content`，`tool_calls` 返回 `null` | 解析器双通道：先读 `tool_calls`，为空则回退解析 `content` 中的 JSON |
| **禁止使用 `json_object` 模式** | 字段名被模型改写成英文（`name/age/language`），不报错、不抛异常 | 所有结构化输出必须用 `json_schema` + `strict:true` + `additionalProperties:false` |
| **禁止启用 `--props` / `--tools`** | `POST /props` 在未启用时返回 501（不可写）；传 `tools` 时服务端不执行 shell | 启动参数固化 + 启动前断言校验；沙箱设计已实测成立 |
| **必须用自定义 `--chat-template-file` 剥离思考** | Qwen3 混合思考模型把全部 token 花在 reasoning，content 为空、耗时 23.5s | 内置 `qwen3-nothink.jinja` 模板 → 实测 **0 字 reasoning、0.5s 完成、47 倍提速** |

**附带发现**：
- `/api/tags` 返回 404 → llama-server **不兼容 Ollama API**，需自建适配层，不能假设"装了 Ollama 就能无缝切"
- `/embedding` 返回 501 → embedding 需 `--embeddings` 单独启用，会额外占内存。RAG 场景要么加参数、要么起独立进程
- `--models-dir` + `--models-max` + `--models-memory-margin` → **路由服务器模式**，高配机器可常驻多档位模型并 LRU 自动卸载，**切换模型无需重启进程**

---

## 4. 场景清单（12 个，按隐私价值排序）

| # | 场景 | 口语触发语 | 脚本部分 | 模型部分 | 隐私价值 | 最低内存 |
|---|---|---|---|---|---|---|
| 1 | 简历改写 | "帮我把这个简历改得更专业" | 读取/导出 | 抽取/改写 | 高 | 8GB |
| 2 | 合同审阅 | "看看这份合同有没有坑" | 解析/条款定位 | 风险标注 | **极高** | 8GB |
| 3 | 病历整理 | "把这些检查单整理成表" | OCR/表格化 | 结构化抽取 | **极高** | 8GB |
| 4 | 论文润色 | "润色一下这段论文" | 读取 | 学术改写 | 高 | 8GB |
| 5 | 票据录入 | "把这些发票记成表格" | 解析/汇总 | 分类填表 | 高 | 8GB |
| 6 | 会议纪要 | "整理这段录音转写" | 读取/分段 | 提炼要点 | 中 | 8GB |
| 7 | 长文摘要 | "总结这份 50 页的 PDF" | 解析/分块 | 逐块摘要+合并 | 中 | 8GB |
| 8 | 翻译 | "翻译成英文" | 读取 | 翻译 | 低 | 8GB |
| 9 | 表格分析 | "分析这个 CSV" | 统计/绘图 | 解释结论 | 低 | 8GB |
| 10 | 邮件润色 | "帮我写封邮件" | — | 生成 | 中 | 8GB |
| 11 | 学习助手 | "解释这个概念" | — | 生成 | 低 | 8GB |
| 12 | 代码解释 | "这段代码在干嘛" | 读取 | 解释 | 低 | 8GB |

**共同特征**：任务类型都是「抽取、改写、分类、摘要」——正是小模型可信的能力边界，且天然有隐私支付意愿。

**明确排除**（看起来酷但不适合离线小模型）：联网 Deep Research、自主编程 Agent、实时多模态理解、需要长链推理的任务、多步自主规划。

---

## 5. 内存分档与模型策略

### 5.1 硬件分档

| 档位 | 内存 | 主模型 | 磁盘 | 实测速度 |
|---|---|---|---|---|
| 低配 | 8GB | Qwen3-4B Q4_K_M | 2.5GB | **62-70 tok/s**（本机实测） |
| 中配 | 16GB | Qwen3-8B Q4_K_M | 5.0GB | 20-35 tok/s（估算） |
| 高配 | 24-32GB+ | Qwen3-14B / Gemma-4-12B | 8.9GB | 20-45 tok/s |

**实测基准（M4 Pro 本机）**：
- Qwen3-4B Q4_K_M：**62.56 tok/s**（生成）、130 tok/s（prompt）、首字 0.25s
- Qwen2.5-Coder 14.8B Q4_K_M：20.77 tok/s（llama-server 服务端自报）
- **端到端实测**：完整简历改写（抽取 + 改写两步）**18.5 秒完成**，零幻觉

> ⚠️ 8GB 档的 4B 模型是**本机实测**（24GB 机器跑 4B 模型），推论到真实 8GB Windows 机器
> 需实机验证。但 4B 模型常驻内存仅约 3.5GB，8GB 机器跑得动的余量充足。

### 5.2 思考模型的处理（★ 关键工程决策）

Qwen3 系列是混合思考模型，实测会浪费上千 token 在 reasoning 上。**处理策略**：

| 层次 | 做法 | 实测效果 |
|---|---|---|
| 首选 | 选 **非思考型模型**（Qwen3-4B-Instruct-2507 等） | 天然无思考 |
| 兜底 | 剥离思考的自定义模板 | 23.5s → **0.5s** |
| 禁止 | 依赖 `enable_thinking:false` 参数 | **无效**，reasoning 仍 2000+ 字 |

**决策**：以**非思考型模型为主力**（用户等待体验好），同时内置剥离模板作为兜底，
应对用户自行导入混合思考模型的情况。

### 5.3 降级策略（四层次）

```
① 上下文降级  长文分块处理，逐块摘要后合并
② 模型降级    内存不足 → 自动切小模型档位
③ 功能降级    关掉高内存功能（如本地 embedding 检索）
④ 无模型模式  ★ 这是产品状态，不是异常处理
               所有纯脚本功能（格式转换、文件整理）照常可用
```

第 ④ 条很重要：**用户不该因为模型没装好就完全不能用产品**。

### 5.3 运行时参数必须按内存动态调整

实测发现 llama-server 默认 `n_slots = 4`（4 路并发），KV cache 会成倍占用。

| 内存 | `--ctx-size` | `--parallel` | `--threads` |
|---|---|---|---|
| 8GB | 4096 | **1** | 4 |
| 16GB | 8192 | 2 | 6 |
| 24GB+ | 16384 | 4 | 8 |

---

## 6. 工程目录结构

```
agent/
├── app/                          # Tauri 应用
│   ├── src/                      # 前端 + 编排层 (TS)
│   │   ├── orchestrator/
│   │   │   ├── router.ts         # 场景路由
│   │   │   ├── runner.ts         # 步骤执行器
│   │   │   ├── guard.ts          # 输出守卫(四层防线)
│   │   │   ├── llm.ts            # llama-server 客户端
│   │   │   └── types.ts          # 核心接口定义
│   │   ├── scenarios/            # 场景包加载器
│   │   ├── ui/                   # React 组件
│   │   └── main.ts
│   ├── src-tauri/                # Rust 能力层
│   │   ├── src/
│   │   │   ├── main.rs           # Tauri 入口
│   │   │   ├── sidecar.rs        # llama-server 进程管理
│   │   │   ├── models.rs         # 模型文件管理/下载
│   │   │   ├── permission.rs     # 目录授权
│   │   │   ├── sandbox/          # Seatbelt / Job Object
│   │   │   └── commands.rs       # invoke 接口
│   │   ├── tauri.conf.json
│   │   └── Cargo.toml
│   └── scenarios/                # 声明式场景包
│       ├── resume-rewrite/
│       │   ├── manifest.yaml
│       │   ├── steps.yaml
│       │   ├── prompts/
│       │   └── schemas/
│       └── ... (12 个)
├── sidecars/                     # 打包进安装包的二进制
│   ├── darwin-arm64/llama-server
│   ├── darwin-x64/llama-server
│   ├── win32-x64/llama-server.exe
│   └── win32-arm64/llama-server.exe
├── docs/
│   ├── development-plan.md       # 本文
│   ├── benchmarks.md             # 本机实测基准
│   └── architecture.md
├── research/                     # 三份深度调研报告
└── scripts/                      # 构建/打包脚本
```

---

## 7. 里程碑

### M0 · 可行性验证（建议 1-2 周）

**这是唯一必须在写代码前做完的阶段**——它决定后续所有投入方向。

| 任务 | 验收标准 |
|---|---|
| Tauri 2 + sidecar 打包跑通 | macOS 上 Tauri 应用能拉起 llama-server 并完成一次对话 |
| 签名公证链路 | Developer ID 签名 → notarization → stapling 全流程成功 |
| Windows 沙箱可行性 | Job Object 方案在 Win10/11 上验证读写隔离 |
| llama-server 安全参数验证 | `--tools` / `--props` 确认关闭；`--cors-origins` 收窄生效 |
| 真实 8GB Windows 实测 | 4B 模型 tok/s + 内存峰值数据（**本机无法覆盖，必须实机**） |

**退出条件**：4B/8B 模型在真实低端 Windows 机器上可接受地流畅，否则整个 8GB 档策略要重做。

### M1 · 核心骨架（2-3 周）

- 编排层四件套：router / runner / guard / llm 客户端
- Rust 能力层：sidecar 生命周期管理、模型文件管理
- 场景包加载器 + 首个场景（简历改写）跑通端到端
- 流式输出 + 进度可视化

### M2 · 小白体验（2 周）

- 场景卡片首页 + 渐进式披露
- 首次启动向导：模型下载（进度/断点续传/失败重试）
- 硬件检测与模型档位自动推荐
- 权限申请 UX

### M3 · 场景扩充与分发（3-4 周）

- 补齐 12 个场景
- macOS DMG 双架构 + Windows 安装包
- 自动更新
- 打包分发（灰度）

### M4 · 生态（P3 之后）

- 场景包签名与第三方开放
- 场景包市场

---

## 8. 风险登记册

| # | 风险 | 影响 | 缓解 |
|---|---|---|---|
| R1 | 8GB Windows 实测不流畅 | 8GB 档用户流失 | M0 必须实机验证；准备 4B 更小量化（Q4_0）备选 |
| R2 | Windows 无原生运行时沙箱 | 越权风险 | Job Object + 最小权限 + 显式确认；macOS 有 Seatbelt 保底 |
| R3 | 用户模型加载失败/内存不足 | 首次体验崩塌 | 无模型模式兜底 + 清晰降级提示 |
| R4 | 小模型 JSON 语义错误 | 结果不可用 | 四层防线 + 业务校验 + 人工确认 |
| R5 | SmartScreen 警告 | 安装转化率低 | 主推 Microsoft Store (MSIX)，商店自动重签名 |
| R6 | macOS 公证失败 | 无法分发 | M0 打通链路；避免 PyInstaller 类多 dylib 方案 |
| R7 | 模型再分发版权 | 法律风险 | 只用 Apache-2.0 / MIT；自建镜像；保留 license 清单 |
| R8 | 磁盘空间不足 | 无法装模型 | 安装前检测 + 明确提示最低要求 |
| R9 | 首字延迟 27s | 用户以为卡死 | 流式输出 + 进度动画 + 预加载模型 |
| R10 | 场景包被恶意利用 | 安全 | 场景包签名 + 静态扫描；P3 前不开放第三方 |

---

## 9. 验收标准（可量化）

### 9.1 性能基线（当前实测值作为门槛）

| 指标 | 8GB 档 | 16GB 档 | 24GB 档 |
|---|---|---|---|
| 结构化抽取（1000 字输入） | ≤ 15s | ≤ 12s | ≤ 12s |
| 改写（1000 字输入） | ≤ 20s | ≤ 18s | ≤ 18s |
| 首字延迟（模型已加载） | ≤ 1s | ≤ 1.5s | ≤ 2s |
| 端到端场景（2 步） | ≤ 40s | ≤ 35s | ≤ 35s |
| 空闲内存占用 | ≤ 6GB | ≤ 12GB | ≤ 20GB |

### 9.2 可靠性门槛

| 指标 | 门槛 | 当前实测 |
|---|---|---|
| json_schema 结构合规率 | 100%（单次） | ✅ 100% |
| 枚举值合法率 | 100% | ✅ 100% |
| 额外字段出现率 | 0% | ✅ 0% |
| 端到端幻觉（虚构事实） | 0 例 | ✅ 0 例（简历场景实测） |
| 重试后成功率 | ≥ 99% | 待压测 |

### 9.3 安全门槛（M0 必过）

- [ ] 无 API key 请求推理端点 → 必须 401
- [ ] `POST /props` → 必须 501（不可篡改全局参数）
- [ ] 传入 `tools` → 服务端不执行任何命令
- [ ] 监听地址 → 仅 `127.0.0.1`，不对外暴露
- [ ] CORS → 仅允许应用自身 origin（默认为 `*`，必须收窄）
- [ ] macOS 公证 → 通过 `stapler validate`
- [ ] 脚本执行 → 在沙箱内，越权读写被拒绝

---

## 10. 需要你拍板的 5 件事

| # | 问题 | 我的建议 |
|---|---|---|
| 1 | **模型从哪来？** 自建镜像分发 vs 引导用户装 Ollama | **自建镜像**。引导用户装 Ollama 会把"一键安装"变成"两步安装 + 版本地狱"，与小白定位冲突 |
| 2 | **首发支持哪些平台？** | **macOS arm64 优先**，跑通后再做 Windows。Windows 的签名、沙箱、Store 上架是三倍工作量，不该同时开 |
| 3 | **第一个场景做哪个？** | **简历改写**。隐私价值高、流程简单、用户愿意立刻试、不需要复杂权限 |
| 4 | **商业模式？** | 基础版完全免费离线；可选增值：高级场景包 / 更大的模型档位。**若未来加云模型，必须做成独立、默认关闭、明确标注的模块**，否则会摧毁"数据不出本机"的核心信任 |
| 5 | **8GB 档是刚需还是可选项？** | 若刚需，M0 必须实机验证且要预留 Q4_0 更小量化方案；若可接受"8GB 建议 16GB 以上"，产品压力小很多 |

---

## 11. 下一步立即可做的事

```bash
# 1. 安装 Rust（Tauri 前置）
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh

# 2. 初始化 Tauri 2 项目
npm create tauri-app@latest app -- --template react-ts

# 3. 把 sidecar 放进去（已下载验证过的版本）
#    app/src-tauri/binaries/llama-server-{darwin-arm64,darwin-x64,win32-x64,win32-arm64}

# 4. 跑通第一个 hello world + 本地模型对话
```

---

## 附：文档索引

| 文档 | 内容 |
|---|---|
| [`docs/development-plan.md`](./development-plan.md) | 本文：开发方案（决策、架构、抽象、里程碑、风险） |
| [`docs/benchmarks.md`](./benchmarks.md) | 本机实测基准（速度、内存、故障模式、模型核验） |
| [`research/local-model-runtime-and-model-selection-report.md`](../research/local-model-runtime-and-model-selection-report.md) | 运行时与模型选型（1519 行） |
| [`research/local-ai-assistant-architecture-research.md`](../research/local-ai-assistant-architecture-research.md) | Agent 架构与场景设计（1710 行） |
| [`research/offline-local-ai-desktop-architecture-report.md`](../research/offline-local-ai-desktop-architecture-report.md) | 工程架构与打包分发（2180 行） |
