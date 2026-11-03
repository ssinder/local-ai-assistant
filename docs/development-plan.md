# 本地 AI 助手 —— 开发方案

> 版本：v1.1 ｜ 2026-11-02（第二轮：新硬件基线）
> 状态：**技术可行性已本机实测验证**，等待产品决策拍板后进入 M0
> 配套文档：[`benchmarks.md`](./benchmarks.md)（本机实测数据）｜[`../research/`](../research/)（四份深度调研）

---

## 0. 一页纸总结

| 维度 | 决策 | 依据 |
|---|---|---|
| 外壳 | **Tauri 2** + React/TS | 安装包 3-15MB vs Electron 80-150MB；内存 20-100MB vs 100-400MB。8GB 机器上 UI 内存与模型内存直接竞争 |
| 推理 | **llama-server 内嵌 sidecar**（MIT） | 唯一同时提供 OpenAI 兼容 + JSON schema 约束 + 跨平台预编译的运行时。实测 4 平台二进制齐备，16MB |
| 编排 | **自研轻量层**（TS，~2k 行） | 框架的自主编排能力恰是小模型最弱的部分。引入 LangGraph 只换来 300 行自己能写的东西，却带来 38 个依赖包 |
| 场景 | **声明式场景包**（manifest + steps） | 第三方加场景不改核心代码、不用发版 |
| **模型基线** | **Qwen3.5 系列**（0.8B / 2B / 4B / 9B，Apache-2.0） | ★ 第二轮改。4B 的 C-Eval 85.1 反超上一代旗舰 Qwen3-4B-2507；2B 仅 1.28GB 却是 8GB 档主力。llama.cpp b12038 原生支持 `qwen35` 架构（已实测） |
| **默认模型** | **Qwen3.5-2B Q4_K_M（1.28GB）** | ★ 面向「大多数人的设备」：主流 Windows 笔记本带宽只有 M4 Pro 的 1/4~1/7 |
| **Windows 后端** | **Vulkan 核显优先**，DirectML 排除 | ★ 中国 65-80% 在用 PC 是纯核显；llama.cpp 17 个后端无 DirectML，微软已 maintenance mode |
| **「流畅」定义** | **≥15 tok/s 合格 / ≥30 tok/s 目标** | ★ 中文体感推导：1 token ≈ 1.2 汉字，<15 tok/s 明显感觉「卡」 |
| 核心路线 | **固定流程 + 受限分支**，不做自主 Agent | BFCL V4：Qwen3-8B 多轮 tool-call 仅 41.8%，Llama-3.2-3B 仅 4.0% |
| **结构化输出** | **schema 是唯一事实来源 + 代码注入 description** | ★ 第三轮改。llama.cpp 里 `description` 是空操作（源码 0 处 / prompt eval 仅 13 token）。不注入则模型看不见字段语义，2B 字段正确率只有 5/12；注入后 11~12/12 |

**一句话产品定义**：把「你的简历/病历/合同/论文」放在自己电脑上处理，不上传任何数据。

> **第二轮的核心判断**：原方案按「M4 Pro 能跑 4B」定基线，
> 而**绝大多数用户的机器内存带宽只有 M4 Pro 的 1/4 到 1/7**。
> 不换模型基线，「大多数人的设备都能流畅使用」就是空话。
> 换到 Qwen3.5 后，8GB 核显笔记本上 2B 模型可达 17-27 tok/s（达标线 15）。

> **第三轮的核心判断**：**约束解码只保证「结构合法」，不保证「语义正确」。**
> llama.cpp 把 JSON Schema 转成 GBNF 语法后，`description` 就被丢弃了 ——
> 模型只看到字段名，看不到「这个字段该填什么」。
> 结果是「学校」数组里混进「专业、学历」，JSON 完全合法、语义完全错位。
> 修复不是调参，而是**把 description 渲染进 prompt**（`schema-prompt.ts`）。
> 这条认知决定了：**凡是让小模型做语义判断的地方，都必须显式写进 prompt 或用脚本预处理。**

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

> ★★★ **第六轮实测：守卫层曾因一个「返回值语义不一致」的缺陷而完全失效。**
>
> `guardStructured` 的类型声明写「可能返回 null」，实现却永远返回对象
> （失败时返回 `{ value: null }`）。调用方按 `if (!guarded)` 判断重试，
> **这个分支永远不成立** —— 业务规则报出的「空值传播塌陷」被当成了通过。
>
> **教训（已写进 §3.6）**：一个函数的「失败表示」必须有且只有一种。
> 返回 `null` / 返回 `value: null` / 返回 `ok: false` 三种混用时，
> 早晚会有人用错那一种。现已统一为 `{ ok, value, issues }`。

### 3.6 ★★★ 编排层的「接线契约」（第六轮新增，最容易被忽略）

> 前五轮都在优化「模型」这一个变量，第六轮才发现真正的瓶颈在「接线」。

编排层由四个组件构成，**每个组件单独看都对，接起来就可能错**：

```
manifest.yaml ──(manifest-loader)──> LoadedStep
                                        │
              ┌─────────────────────────┼─────────────────────────┐
              │                         │                         │
        script 步骤               llm 步骤                  branch 步骤
              │                         │                         │
        tools.ts                llm.ts + guard.ts              runner.ts
              │                         │                         │
              └─────────────────────────┴─────────────────────────┘
                                        │
                                   RunResult
```

**六条必须成立的契约**（每条都有一条测试守着）：

| # | 契约 | 违反时的症状 | 守着它的测试 |
|---|---|---|---|
| C1 | 守卫层的失败表示只有一种（`ok: false`） | 校验失败被当成通过，**所有规则静默失效** | 场景 4 / 场景 9 |
| C2 | 模板未解析的变量必须在**调模型前**报错 | 把 `{{xxx}}` 送给模型，浪费 10 秒推理 | 场景 8 |
| C3 | branch 匹配先按**原始字符串**，再归一化 | 中文键（`是`/`否`）匹配不上，两条路都跑 | 场景 7 |
| C4 | branch 的候选路径**互斥** | 选中的路径之外也执行 | 场景 7 |
| C5 | branch 重排队列时 **cursor 语义不变** | 已执行步骤被重跑 → 死循环 | 场景 7 |
| C6 | `ctx.upstream` 必须贯通到业务规则 | 跨步骤校验（如条数一致）全部失效 | 场景 4 / 场景 9 |

**→ 铁律：每加一个组件，必须有一条「把它接进真实链路」的测试。**
单组件测试全绿 ≠ 系统能用。这条已写进 `docs/benchmarks.md` §11.11。

### 3.4 七条实测得出的硬性工程约束

以下七条来自本机实测（详见 `benchmarks.md`），必须写进代码，不能靠"注意"：

| 约束 | 实测依据 | 实现要求 |
|---|---|---|
| **禁止依赖原生 `tool_calls`** | 模型把工具调用写进 `content`，`tool_calls` 返回 `null` | 解析器双通道：先读 `tool_calls`，为空则回退解析 `content` 中的 JSON |
| **禁止使用 `json_object` 模式** | 字段名被模型改写成英文（`name/age/language`），不报错、不抛异常 | 所有结构化输出必须用 `json_schema` + `strict:true` + `additionalProperties:false` |
| **禁止启用 `--props` / `--tools`** | `POST /props` 在未启用时返回 501（不可写）；传 `tools` 时服务端不执行 shell | 启动参数固化 + 启动前断言校验；沙箱设计已实测成立 |
| **必须用自定义 `--chat-template-file` 剥离思考** | Qwen3 混合思考模型把全部 token 花在 reasoning，content 为空、耗时 23.5s | 内置 `qwen3-nothink.jinja` 模板 → 实测 **0 字 reasoning、0.5s 完成、47 倍提速** |
| **★ 必须把 schema 的 `description` 注入 prompt** | llama.cpp 的 `json-schema-to-grammar.cpp` 中 `description` 出现 **0 次**；带 2000+ token schema 的请求 `prompt eval` 仅 **13 token** | `schema-prompt.ts` 自动渲染字段说明表并追加到 prompt；`llm.ts` 的 `buildBody()` 统一接入 |
| **★ 必须校验模型文件的 SHA-256** | 分段并行下载可能写入错误偏移 —— **文件大小完全正确但内容损坏**。实测 MiniCPM5-2B 加载无报错、tok/s 正常（102），但输出是无意义 token 碎片（`汉汉汉汉…` / `groupgroup…`） | `fetch_model.py` 自动取 HF 官方 sha256 并**强制**校验；`verify_model.py` 可独立复验任何本地 gguf。**「llama-server 能加载」不等于文件完好** |
| **★★ 必须剥离 Markdown 代码块再解析模型输出** | MiniCPM5 系在**无 GBNF 约束**时输出 ```` ```json {...} ``` ````，Qwen3.5 系直接输出裸 JSON —— 两种都要兼容 | `model-compat.ts` 的 `stripCodeFence()` / `parseLooseJSON()` 统一处理；**直接 `JSON.parse` 会抛异常** |

**★ 第五条为什么是硬性约束**：

约束解码（GBNF）保证的是**结构合法**，不是**语义正确**。
`description` 被丢弃意味着模型只看到字段名 —— 于是：

| 模型 | 仅 schema | 注入 description |
|---|---|---|
| 2B | 5/12 ~ 9/12 字段正确 | **11/12 ~ 12/12** |
| 0.8B | 8/12 ~ 11/12 | 8/12 ~ 10/12 |

而且这类错误**校验器查不出来** —— 「学校」数组里混进「本科」，
JSON 完全合法、schema 完全合规，只有业务规则或原文交叉检测才能发现。

**★ 第六条为什么是硬性约束（第四轮实测，最隐蔽的一条）**：

分段并行下载时，若服务端/代理忽略 `Range` 头返回 200，各分段会写到**错误偏移**。
结果是：**文件大小完全正确，但内容已损坏**。实测后果：

```
MiniCPM5-2B 加载：无报错、tok/s 102 正常
裸生成「中国的首都是」→ ' sociaux众群里groupdirectoryumacherumphumphumphlengroup...'
带 schema 抽取 → '{"姓名" :"汉汉汉汉汉汉汉汉汉汉汉汉汉汉汉汉汉汉汉汉...'
```

注意 **JSON 键名完全正确**（说明 GBNF 生效了），只有值是垃圾 ——
所以第一反应会误判为「架构不兼容」「模板不对」「tokenizer 前缀不支持」，
实际全是错的方向。**唯一可靠的判据是 SHA-256**：

```
官方 sha256: ec2d5801640099e97d8d7e8003ad4d81f336e757811f03a26173dddf386602fd
本地 sha256: ecd70a45cc6ec965966be6cb58d41e7ee2bb295ebb64664c6ef91af28dd8a2df
```

尾部非零校验查不出这种损坏；`llama-server` 加载不报错也查不出。
**唯一能查的就是 SHA-256 —— 所以它必须是下载流程的强制步骤，不是可选参数。**

**★★ 第七条为什么是硬性约束（第五轮实测）**：
不同模型家族的**输出封装格式**不一样，这是无法从「架构兼容性」推断出来的：

| 模型 | 无 GBNF 时的原始输出 |
|---|---|
| MiniCPM5-2B | ```` ```json\n{"学校": "四川大学", ...}\n``` ```` |
| Qwen3.5-2B | `{"学校": "四川大学", ...}`（裸 JSON） |

后果：`JSON.parse(raw)` 直接抛 `SyntaxError` → 被守卫层判为「第 ① 层 JSON 语法错误」→ 触发重试 → **每次都失败**。
正确做法是解析前统一剥离代码块包裹。已在 `model-compat.ts` 实现 `stripCodeFence()` / `parseLooseJSON()`。

**附带发现**：
- `/api/tags` 返回 404 → llama-server **不兼容 Ollama API**，需自建适配层，不能假设"装了 Ollama 就能无缝切"
- `/embedding` 返回 501 → embedding 需 `--embeddings` 单独启用，会额外占内存。RAG 场景要么加参数、要么起独立进程
- `--models-dir` + `--models-max` + `--models-memory-margin` → **路由服务器模式**，高配机器可常驻多档位模型并 LRU 自动卸载，**切换模型无需重启进程**

### 3.5 ★★★ 模型兼容性预检（第五轮新增，最容易被忽略的一层）

**问题**：某些模型在结构化抽取时会「**整段字段塌陷**」——
原文里明明写了学校、专业、公司，输出却是空数组。而这种输出
**JSON 语法合法、schema 完全合规**，守卫层第 ①② 层**都拦不住**。

**实测（MiniCPM5-2B，简历B 极简无项目无技能）**：

| schema 形态 | 填出值的字段数 |
|---|---|
| 完整 12 字段 | **3**（姓名 / 所在城市 / 职责描述） |
| 删掉末尾 2 个「原文不存在」的字段 | **7**（教育 4 个全部恢复） |
| 把空字段挪到最前 | **3**（又塌陷） |

→ **根因**：模型遇到某个「原文不存在」的字段输出 `[]` 后，
把这个「空」状态**错误传播**给相邻及后续的结构化字段。

**已排除的其他解释**（都是错的）：

| 假说 | 实测结论 |
|---|---|
| GBNF 约束与该模型不兼容 | 去掉 `response_format` 只差 **+2.0pp**（55.6% → 57.6%） |
| 模型没有抽取能力 | 能力探针：一次列出 7 项命中 6/7、行式对齐 2/2 —— **能力够** |
| 字段太多导致塌陷 | 拆成 2/3/4 组分别抽取 → **55.6% / 50.0% / 41.7%**，越拆越差 |
| 输出被 Markdown 代码块包裹导致 | 带 GBNF 时实测 **0/4 次出现代码块**；剥离后正确率不变 |

**两条应对措施**（都已落地）：

1. **事前预检**：`model-compat.ts` 的 `probeModelCompatibility()` ——
   在场景选定模型之前，用「含多个结构化字段 + 若干必然为空的字段」的探测样本，
   跑一次抽取，看应填字段是否被填出。塌陷的模型直接排除。
   **★ 探测样本必须用「反类型」内容**（模型预训练分布之外的领域）——
   实测用「典型后端工程师」内容时 MiniCPM5-2B 得分 6/6 会被放行（假阳性），
   改用「护理学 + 医院」内容后正确判为 2/6 不兼容。
   验证脚本 `scripts/test_model_compat_probe.ts`（**9/9 通过**）。
2. **事中拦截**：manifest 的 `detect_empty_propagation_collapse` 业务规则 ——
   检测「原文含『就读于/任职于』，但对应字段整段为空」，命中即判错触发重试。
   验证脚本 `scripts/test_collapse_guard.ts`（**10/10 通过**）。

**★ 选型铁律**：**不要用模型卡的 benchmark 分数选结构化抽取模型。**
MiniCPM5-2B 宣称中文平均分 53.9 vs Qwen3.5-2B 的 28.0，
实测在本场景是 **55.6% vs 79.9%** —— **方向完全相反**。

**★★★ 另两类失败模式**（同场景实测，MiniCPM5-1B）：

| 类型 | 表现 | 根因 | 能否工程化修复 |
|---|---|---|---|
| **A. 过度复制** | 整行连前缀一起抄进字段 | 倾向复制整块而非切分到字段 | **能** —— 原文交叉检测 + 收紧 schema description |
| **B. 整段塌陷** | 数组型字段成片变空 | 约束解码下「空值状态」错误传播 | **能** —— 兼容性预检 + 塌陷检测规则 |
| **C. 模板填充** | 跨文档串「典型简历」内容 | **参数量不足以维持逐字段对齐** | **不能** —— 只能换更大的模型 |

→ **A/B 是工程问题，C 是能力边界。** 预检要同时能识别 B 与 C：
用反类型样本时，塌陷表现为「变空」，模板填充表现为「填了别的领域的内容」。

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

## 5. 硬件分档与模型策略

> ★ 本章在 2026-11-02 第二轮重写。原方案以「本机 M4 Pro 能跑 4B」为基线，
> 追加约束「**需要让大多数人的设备都能流畅使用**」后整体推倒重来。

### 5.0 为什么原方案不成立

原方案的 8GB 档配 Qwen3-4B（2.32GB），实测速度 62-70 tok/s —— 但那是 **M4 Pro** 跑出来的。

真实用户的机器是什么水平？调研的实测数据：

| 配置 | 内存带宽 | 相对 M4 Pro | 跑 4B 的预期速度 |
|---|---:|---:|---:|
| M4 Pro（本机，参照） | ~200 GB/s | 1.0× | 75 tok/s |
| N100 单通道 LPDDR5-4800（迷你主机主流） | 30 GB/s | **6.7× 更慢** | ~11 tok/s |
| i5-1235U DDR4-3200 双通道（主流轻薄本） | 46 GB/s | **4.3× 更慢** | ~17 tok/s |
| 台式 DDR5-6000 双通道 | 86 GB/s | 2.3× 更慢 | ~32 tok/s |

**结论：绝大多数 Windows PC 的内存带宽只有 M4 Pro 的 1/4 到 1/7。**
按 M4 Pro 的体验去设计默认模型大小，在主流笔记本上会慢 4 倍以上。

再加两条中国市场的结构性事实：

- **约 65%-80% 的在用 PC 是纯核显**（无独显）→ CUDA 路径覆盖不到大多数人
- **DRAM 短缺导致 8GB 笔记本重成主流**（TrendForce），2026 中国 PC 出货预计 −10%（Omdia）
  → 8GB 档不是「降级选项」，是**一等公民**

### 5.1 新模型基线：Qwen3.5 系列

| 模型 | Q4_K_M 体积 | C-Eval | IFEval | 定位 |
|---|---:|---:|---:|---|
| **Qwen3.5-0.8B** | **0.53 GB** | 46.4 | 52.1 | 4-8GB 机器的「极小但能用」 |
| **Qwen3.5-2B** | **1.28 GB** | 65.2 | 61.2 | **8GB 档主力**（本方案默认） |
| **Qwen3.5-4B** | **2.74 GB** | **85.1** | **89.8** | 16GB+ 档 |
| Qwen3.5-9B | 5.68 GB | 88.2 | 91.5 | 32GB+ 档 |

**为什么是 Qwen3.5 而不是 Qwen3**：

- Qwen3.5-4B 的 C-Eval **85.1 已反超**上一代旗舰 Qwen3-4B-2507（80.2），IFEval 89.8 同样反超（83.4）
- Qwen3.5-2B 体积只有 Qwen3-4B 的 55%，中文能力（C-Eval 65.2）却接近 Qwen3-1.7B 世代的整体水平
- Qwen3.5 官方模板**默认关闭思考**（`enable_thinking` 未定义 → 输出 `<think>\n\n</think>`）
  → 不再需要为思考浪费 token
- 架构兼容性已实测确认：`GGUF 元数据 general.architecture = qwen35`，
  llama.cpp **b12038 原生支持**（`libllama` 内含 `qwen35`/`qwen35moe` 架构实现）

> ★ 但有个陷阱：llama-server 的 `--reasoning` 默认是 `auto`，会**覆盖**模型模板的默认关闭行为。
> 实测 Qwen3.5-0.8B 不加 `--reasoning off`：`reasoning=3907 字 / content 为空 / JSON 解析失败 / 5.82s`。
> 加了之后：`reasoning=0 / JSON 合法 / 2.27s`。→ 已在 `sidecar.rs` 固化为必传参数。

### 5.2 三档硬件基线（★ 第四轮按实测重算）

> ★ 本节的「预期速度」已从**估算**换成**公式外推**，公式用本机两个实测点标定并自检通过
> （`scripts/estimate_laptop_speed.py`，回代误差 0.0000）。见 §5.4。

| | **最低端** | **主流档（产品重心）** | **高端档** |
|---|---|---|---|
| CPU | Intel N100/N305、N150、赛扬、锐龙 200 H | i3-1215U / i5-1235U / 锐龙 5 7530U / 7 8845HS | R9 7940HS、酷睿 Ultra 7、锐龙 AI 9 HX 370 |
| 内存 | 8GB（**单通道风险高**） | 16GB（最低 8GB） | 32GB+ |
| 内存类型 | LPDDR5-4800 单通道 / DDR4-3200 双通道 | DDR4-3200 双通道 或 DDR5-4800 双通道 | DDR5-5600 / DDR5-6000 双通道 |
| 有效带宽 | ~21 GiB/s | ~28-33 GiB/s | ~40-45 GiB/s |
| GPU | 无独显，24-32EU 核显 | 无独显，Iris Xe / 780M / Arc 核显 | RTX 4050+ 或 Arc 独显 |
| 磁盘 | SSD，≥10 GB 空闲 | SSD，≥20 GB 空闲 | SSD，≥50 GB 空闲 |
| **模型文件上限** | **≤ 3.0 GiB** | ≤ 3.0 GiB | ≤ 8 GiB |
| **默认模型** | **Qwen3.5-2B（1.19 GiB）** | **Qwen3.5-2B → 4B** | **Qwen3.5-4B（2.55 GiB）** |
| 预期速度 | 17 tok/s | 23-27 tok/s | 33-40 tok/s |
| 体感 | 可用（一次抽取 ~12s） | 接近流畅 | 流畅 |
| 建议后端 | CPU（Vulkan 增益仅 +10-20%） | **Vulkan（核显，+20-35%）** | CUDA（有独显）；核显则 Vulkan |
| ctx | 4096 | 8192 | 16384 |
| parallel | 1 | 1 | 2 |
| threads | 4 | 6 | 8 |

> ★ **为什么最低端不再用 0.8B**：实测证明 0.8B 的判别型字段正确率 **0/6**
> （毕业时间归属、工作时间归属、所在城市边界全部失败）——
> 这类字段错在业务上会误导用户，比慢 3 秒严重得多。
> 0.8B 降级为「最低档兜底 / 多模型投票弱成员」，不作为默认档。

### 5.2.1 ★ 候选模型池（第五轮实测修正 + 调研）

> 完整调研见 `research/lightweight-model-candidates.md`（782 行），
> 所有仓库 ID / 文件名 / 字节数均经 HF API 实测验证。
>
> ⚠️ **第五轮实测推翻了调研报告的推荐结论** —— 详见下方「实测修正」。

| 模型 | 仓库 | Q4_K_M | 思考 | 许可 | 定位 | **实测结果** |
|---|---|---:|---|---|---|---|
| **Qwen3.5-4B** | `unsloth/Qwen3.5-4B-GGUF` | 2.553 GiB | 是（已用 `--reasoning off` 解决） | Apache-2.0 | **16GB+ 档首选** | ✅ **91.7%**（全场最高），反类型简历 C 满分 48/48，50.4 tok/s |
| **Qwen3-4B-Instruct-2507** | `unsloth/Qwen3-4B-Instruct-2507-GGUF` | 2.326 GiB | 否 | Apache-2.0 | 16GB 档备选 | ✅ **83.3%**，60.6 tok/s |
| **Qwen3.5-2B** | `unsloth/Qwen3.5-2B-GGUF` | 1.192 GiB | 否 | Apache-2.0 | **8GB 档主推** | ✅ **79.9%**，102.2 tok/s |
| Qwen3.5-0.8B | `unsloth/Qwen3.5-0.8B-GGUF` | 0.508 GiB | 否 | Apache-2.0 | 最低档兜底 | ✅ **75.7%**，173.1 tok/s |
| MiniCPM5-1B | `openbmb/MiniCPM5-1B-GGUF` | 0.641 GiB | 否 | Apache-2.0 | ~~备选兜底~~ | ❌ **50.7%** —— **模板填充** |
| **MiniCPM5-2B** | `openbmb/MiniCPM5-2B-GGUF` | 1.454 GiB | 否 | Apache-2.0 | ~~8GB 主推~~ | ⚠️ **55.6%** —— **塌陷** |
| Qwen3.5-4B UD-IQ3_XXS | 同上 | 1.815 GiB | 是 ⚠️ | Apache-2.0 | 8GB 高质量（待实测） | 待测 |
| Qwen3-4B-2507 UD-IQ2_XXS | 同上 | 1.169 GiB | 否 | Apache-2.0 | 8GB 高质量（待实测） | 待测 |

**★★★★★ 第八轮六模型实测定档** —— 三个档位的正确率差距是 **75.7% → 79.9% → 91.7%**：

| 档位 | 内存 | 主推模型 | 字段正确率 | 单次耗时 | 反类型样本 C |
|---|---|---|---:|---:|---:|
| 最低 | 4-8GB | Qwen3.5-0.8B | 75.7% | 1.23s | — |
| 标准 | 8-16GB | **Qwen3.5-2B** | 79.9% | 1.45s | 83.3% |
| 增强 | 16GB+ | **Qwen3.5-4B** | **91.7%** | 4.33s | **100%** |

**★ 关键判断：2B → 4B 是「质变」而非「量变」。**
0.8B → 2B 只涨 4.2 个百分点；2B → 4B 涨 **11.8 个百分点**，
且**反类型样本（临床医学）从 83.3% 直接到满分**——
4B 才真正跨过「陌生领域不失手」的门槛。

**★ 但 4B 不能下放到 8GB 档**：8GB 轻薄本跑 2.55GB 模型时，
统一内存（模型 + KV cache + 系统本身）已接近上限。
**11.8 个百分点也不值得拿「随时可能 OOM」去换。**

**→ 这正是「档位 → 模型」映射按实测而非按参数量直觉确定的例子。**

> **★★ 由此派生一条产品要求**：
> 8GB 用户必须被告知「换 16GB 机器能提升 11.8 个百分点」，
> 而不是让他们以为「本地 AI 就这样」。诚实地呈现设备限制带来的差距，
> 比掩盖它更有价值。

**★★ 三类失败模式（第五轮方法论沉淀）** —— 同样是「结构化抽取」失败，性质完全不同：

| 类型 | 表现 | 根因 | 能否工程化修复 |
|---|---|---|---|
| **A. 过度复制** | 整行连前缀一起抄进字段 | 倾向「复制整块」而非「切分到字段」 | **能** —— 原文交叉检测 + 收紧 schema description |
| **B. 整段塌陷** | 数组型字段成片变空（MiniCPM5-2B） | 约束解码下「空值状态」错误传播 | **能** —— 兼容性预检 + 塌陷检测规则 |
| **C. 模板填充** | 跨文档串内容，填「典型简历」（MiniCPM5-1B） | **参数量不足以维持逐字段对齐** | **不能** —— 只能换更大的模型 |

→ **A/B 是工程问题，C 是能力边界。**
→ 预检必须用**反类型样本**（本项目的简历B「会计学/出纳」、简历C「临床医学/住院医师」正是为此设计）。

**★ 实测修正（第五轮，最重要的一条）**：

> 第四轮调研报告基于**模型卡宣称的中文 benchmark 分数**，
> 得出「MiniCPM5-2B（宣称 53.9）是 ≤4B 最优候选」的结论。
> **实测证明该结论不成立。**

| 模型 | 宣称中文分 | **本场景结构化抽取实测** |
|---|---|---|
| MiniCPM5-2B | 53.9 | **55.6%**（整段字段塌陷） |
| Qwen3.5-2B | 28.0 | **79.9%** ✅ |

**方向完全相反。** 根因是 MiniCPM5 的**空值传播塌陷**（见 §3.5）——
不是它不会抽（能力探针证明能列全 7 项），而是它在 schema 化输出里
遇到空字段就把后续字段一起清空。

**→ 选型铁律：必须用「本场景的目标产物格式」实测，禁止用模型卡分数替代。**
**→ 且必须加 §3.5 的兼容性预检 —— 塌陷是模型家族特有的，测一个不够。**

**四个必须记住的坑**：

**四个必须记住的坑**：

1. **Qwen3.5 的 thinking 默认值按尺寸变** —— 0.8B/2B 默认 non-thinking，
   **4B/9B 默认 thinking** → 4B 必须显式 `--reasoning off`
2. **Qwen3.5 家族没有 2507 变体** —— 不要照搬 Qwen3 的命名习惯
3. **MiniCPM5 是标准 `LlamaForCausalLM`** → 走 llama.cpp 最成熟路径，无边缘算子风险
4. **MoE 在 8GB 上不可行** —— gpt-oss-20b 的 MXFP4 是 11.28 GiB。
   **MoE 省算力不省内存**，权重必须全驻留

### 5.3 「流畅」的量化定义

这是本次新增的验收标准，原方案里是模糊的。

| 档位 | 生成速度 | 中文体感 | 首 token 延迟 |
|---|---:|---|---|
| 不可用 | < 5 tok/s | 明显等待，产品感为「坏了」 | > 3 s |
| 勉强可用 | 5-15 tok/s | 短问答可接受，长文不可忍 | 1-2 s |
| **可用（合格线）** | **≥ 15 tok/s** | 短回答自然，长回答需等待 | < 1 s |
| **流畅（目标线）** | **≥ 30 tok/s** | 接近跟读速度，体验良好 | < 0.6 s |

推导依据（中文体感）：
- 1 token ≈ 1-1.5 个汉字（中文 tokenizer 平均约 1 token / 1.2 字）
- 成人中文默读 400-500 字/分 ≈ 330-420 tok/s → 理想但绝大多数设备达不到
- 普通人说话 160-180 字/分 ≈ 130-150 tok/s → 良好的交互体感下限
- **< 15 tok/s（≈18 字/分）用户会明显感觉「卡」**

**产品决策**：合格线 = **≥15 tok/s 且 TTFT < 1.5s**，目标线 = **≥30 tok/s**。

> ★ 注意区分两种延迟：
> - **TTFT**（首 token）—— 用户感知「开始响应了没有」
> - **单次抽取总时长** —— 结构化抽取输出 ~200 token，
>   在 i5 核显上 2B 约 11.6s、4B 约 24.3s。
> **产品的核心交互应该是「分步流式展示」而不是「等一个完整 JSON」**，
> 否则 4B 在低端机上体感会很差。

### 5.4 各档预期速度明细（★ 公式外推，可复现）

```
tok/s = 有效带宽(GiB/s) ÷ 模型体积(GiB)
```

标定（本机实测）：Qwen3-4B 2.32 GiB @ 75.61 tok/s → 175.4 GiB/s；
qwen2-14B 8.37 GiB @ 25.26 tok/s → 211.4 GiB/s。
→ **M4 Pro 有效带宽 ≈ 193 GiB/s**（理论 273，实测效率 71%）。

| 机器（有效带宽） | Qwen3.5-2B | MiniCPM5-2B | Qwen3-4B-2507 | Qwen3.5-4B |
|---|---:|---:|---:|---:|
| i5-1240P 核显 DDR4（21 GiB/s）| 17.2 tok/s | 14.5 tok/s | 9.0 tok/s | 8.2 tok/s |
| R7-7840U 核显 DDR5（28 GiB/s）| 23.0 tok/s | 19.3 tok/s | 12.0 tok/s | 11.0 tok/s |
| U7-155H 核显 DDR5（33 GiB/s）| 27.1 tok/s | 22.8 tok/s | 14.2 tok/s | 12.9 tok/s |
| Apple M1 8GB（17 GiB/s）| 13.9 tok/s | 11.7 tok/s | 7.3 tok/s | 6.7 tok/s |
| Apple M2 Air（40 GiB/s）| 32.8 tok/s | 27.6 tok/s | 17.2 tok/s | 15.7 tok/s |
| （参照）M4 Pro（193 GiB/s）| 102.3 tok/s | 133.1 tok/s | 82.9 tok/s | 75.7 tok/s |

复现命令：`python3 scripts/estimate_laptop_speed.py`

> 「有效带宽」= 标称内存带宽 × 0.55（已含 Vulkan 后端相对纯 CPU 的 1.1~2.5x 增益、
> 内存争抢与其他开销）。误差预计 ±25% —— **必须在真实目标机型上复测**。

### 5.5 Windows 后端策略（★ 完全重写）

**DirectML 已死 —— 从产品设计里彻底删除。** 三条独立证据：

1. llama.cpp 官方 README 的 17 个后端列表里**没有 DirectML**，官方 Windows 预编译也没有 `win-directml` 资产
2. 微软已把 DirectML 移入 **maintenance mode**，并从 Intel/高通 NPU 驱动中移除
3. 性能灾难：ONNX Runtime + DirectML 跑 Qwen2.5-1.5B 只有 **8.3 tok/s**（瓶颈是 KV cache 优化极弱）

**后端优先级**：

| 平台 | 首选 | 理由 |
|---|---|---|
| macOS | Metal | 统一内存，无显存概念 |
| Windows + NVIDIA 独显 | CUDA | 最快；但要处理混合显卡笔记本选错设备的问题 |
| **Windows 无独显** | **Vulkan（核显）** | **Win11 自带 Vulkan Runtime，不需要装 CUDA Toolkit** —— 对「小白点击即用」是决定性优势 |
| 其他 | CPU | 兜底 |

**Vulkan 相对纯 CPU 的增益**：1.1×-2.5×（小模型上增益小，因为瓶颈已在带宽而非算力）。

**必须处理的两个坑**：
1. **混合显卡笔记本** → llama.cpp 可能选到核显，需用 `GGML_VK_DEVICE=1` 强制指定独显
2. **Vulkan 显存不足不会自动回退 CPU，直接报错退出** → 必须实现「检测 → 降级到 CPU → 提示用户」，
   且 stderr 不能丢弃（否则用户只看到「启动超时」这种无法自诊断的报错）
   → 已实现：`sidecar.rs` 改为 `Stdio::piped()`，新增 `classify_start_error()` 分类为
   `GPU_OOM` / `BACKEND_UNSUPPORTED` / `MODEL_LOAD_FAILED`，前端据此给出可操作提示。

### 5.6 思考模型的处理

Qwen3 系列是混合思考模型，实测会浪费上千 token 在 reasoning 上。**处理策略**：

| 层次 | 做法 | 实测效果 |
|---|---|---|
| 首选 | **Qwen3.5 系列**（模板默认关思考） | reasoning = 0 |
| 兜底 | `--reasoning off`（sidecar 必传） | 3907 字 → 0 字 |
| 兜底2 | 剥离思考的自定义模板（用户自导入第三方模型时） | 23.5s → 0.5s |
| 禁止 | 依赖 `enable_thinking:false` 参数 | **无效**，reasoning 仍 2000+ 字 |
| 禁止 | 依赖模型模板的默认行为 | **无效**，`--reasoning auto` 会覆盖它 |

### 5.7 小模型专项：schema 与 prompt 必须重新设计

**本节已被第三轮实测大幅修正。** 关键结论与数据见 `docs/benchmarks.md` §8。

#### 5.7.1 ★★★ `description` 在 llama.cpp 中是空操作

前两轮的 schema 设计都建立在一个错误前提上：**「写在 schema 里的 `description` 模型能看到」**。
第三轮用三重证据推翻了这个前提：

| 证据 | 内容 |
|---|---|
| 源码 | llama.cpp b12038 `common/json-schema-to-grammar.cpp` 中 `description` 出现 **0 次** |
| token 数 | `--verbose` 日志：带 2000+ token schema 的请求，`prompt eval = 13 tokens` |
| A/B 对照 | 同一 schema 去掉全部 description，逐字段结果**完全一致** |

**根因**：`response_format: json_schema` 只把 schema 翻译成 **GBNF 语法约束**。
字段名会作为 JSON key 约束输出结构（模型看得见），但 `description` 既不进 GBNF 也不进 prompt。

**修复**：新增 `app/src/orchestrator/schema-prompt.ts`，
由代码把 schema 的 `description` 渲染成字段说明表并追加到 prompt 末尾。
**schema 仍是唯一事实来源** —— 不需要在两个地方维护同一份语义。

**效果**（2B，逐字段精确断言，N=6/简历）：

| 变体 | 简历A | 简历B | 简历C |
|---|---|---|---|
| 仅 schema | 5/12 | 9/12 | 9/12 |
| **注入 description** | **11/12** | **11/12** | **12/12** |

#### 5.7.2 `required` 的真实语义：「字段必须出现」

| 现象 | 数据 |
|---|---|
| required 字段 | 必然出现且有值（4/4） |
| 非 required 字段 | 模型随机挑几个填，其余直接消失（学历/专业/工作时间 0/4） |

→ **收敛 `required` 会丢字段，不是防幻觉。**
上一版方案把 `required` 收到只留 `["姓名"]`，结果「城市/学校/公司/职位/专业」全部 None。
现改为**全字段 required + description 告诉模型何时填空值**。

> ⚠️ 早前「required 全字段必填会逼小模型编造」的结论已被推翻 ——
> 那是把「required 全填」和「description 缺失」两个变量混在一起的产物。
> 有 description 时，全 required + 0.8B 实测 6/6 JSON 合规、0 幻觉。

#### 5.7.3 其余确认的结论

| 发现 | 数据 |
|---|---|
| 嵌套 schema 放大结构错位（但非根因） | 嵌套 avg 277-310 tok → 扁平 208-217 tok（**省 ~25%**） |
| 温度必须随模型变小而下调 | 0.8B：temp 0.1 → 0 幻觉；temp 0.5 → 2 幻觉；temp 0.9 → 3 幻觉 |
| token 预算不能太紧 | 0.8B：max_tokens 256 → 截断失败；384+ → 全部成功 |
| **GBNF 约束本身无害** | 变体 E（有约束）≈ 变体 H（无约束），可放心使用 |
| **规则越多小模型越差** | 6 条规则 11/12 → 9 条规则 10/12（毕业时间被清空） |
| **0.8B 适合复制、不适合判别** | 复制型字段 6/6；判别型字段 0/6（城市边界/年份归属） |

#### 5.7.4 已落实的改动

- **新增** `app/src/orchestrator/schema-prompt.ts`：schema → prompt 渲染器
- `llm.ts` 的 `buildBody()` 自动注入字段说明（`injectSchemaNotes: false` 可关闭）
- `schemas/profile.json` 扁平结构 + **全 required** + 每字段 description
- `schemas/profile.json` 的「学历」加 `enum`（GBNF 会硬约束，模型也看得见）
- `manifest.yaml` 的 `no_fabricated_projects` 改为**基于原文交叉检测**（修正旧 bug）
- **新增** `manifest.yaml` 的 `array_items_from_source`：抓「学校里混本科」这类结构合法但语义错的输出
- `llm.ts` 温度与 max_tokens 按模型档位分档（`tiny` 0.1/768、`small` 0.2/1024、`medium` 0.3/2048）

#### 5.7.5 ★ 遗留的模型能力边界

「项目名称」在**内嵌语义**的写法下始终抽不到（2B 0/6），
但**显式标签**的写法能抽到（5/6）：

| 简历 | 项目写法 | 2B 结果 |
|---|---|---|
| A | "2021年主导的推荐召回优化项目使 P99 延迟…" | 0/6 |
| C | "项目名称：广告召回排序优化项目" | 5/6 |

→ 小模型对显式标签的抽取远比对内嵌语义的抽取可靠。
需要覆盖内嵌场景时，应在**预处理阶段**用正则定位，而不是指望模型。

### 5.8 降级策略（四层次）

```
① 上下文降级  长文分块处理，逐块摘要后合并
② 模型降级    内存不足 → 自动切小模型档位（0.8B ← 2B ← 4B）
③ 功能降级    关掉高内存功能（如本地 embedding 检索）
④ 无模型模式  ★ 这是产品状态，不是异常处理
               所有纯脚本功能（格式转换、文件整理）照常可用
```

第 ④ 条很重要：**用户不该因为模型没装好就完全不能用产品**。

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
| R11 | ★★★ 业务规则里的 `new Function` 拿到宿主全局对象 | 若开放第三方场景包，可执行任意代码 | **P3 前只允许内置场景包**；开放前必须换成 QuickJS / Worker 隔离（第六轮新增） |
| R12 | ★★ 组件之间的「接线契约」被违反 | 守卫层/规则**静默失效**，用户拿到空结果 | 六条契约各有测试守着（§3.6）；每加组件必须补一条「接进真实链路」的测试 |
| R13 | ~~Rust 侧未实现等价的路径授权检查~~ | TS 侧检查形同虚设，越权读写 | ✅ **已消除**（第七轮）：`app/src-tauri/src/permission.rs` 实现三道检查，`cargo test` 16/16 通过 |
| R14 | ~~代码写了但从未跑过（无编译器/无测试）~~ | 错误在用户手里才暴露 | ✅ **已消除**（第八轮）：`cargo test` 32/32 + `examples/sidecar_smoke.rs` 真机启动 llama-server（健康检查/推理/鉴权/思考关闭/端口释放 全通过）。**从「登记风险」升级为「有可重复执行的验证路径」** |
| R15 | ★★ 解析外部命令输出时取错列/格式假设 | 静默返回错误值（如 `df` 取到 `%iused` 列 → 恒为 0） | **凡是解析外部输出的代码，必须用真实输出写测试**；`hw::parse_df_available_gb` 已按列名定位并有「真实机器输出」测试（第八轮） |
| R16 | ★★ 模块重构后旧路径残留 | 编译器报「找不到符号」，但不知道是「你搬家了」 | **重构后必须全仓搜一遍旧路径**；`crate::sidecar::find_available_port` → `crate::hw::` 遗漏即例（第八轮） |
| R17 | ★★★ 验证逻辑放在 `cargo test` 跑不到的位置 | 验证代码长期不更新而不被发现（`examples/` 里的逻辑 `cargo test` 覆盖不到） | **验证逻辑必须放在 `src/` 下**，让 `cargo test` / 直编脚本 / example 三条入口共享同一份；`src/smoke.rs` 即为此改造（第九轮） |
| R18 | ★★★ 验证能力寄生在特定开发环境 | 换个环境/工具链策略就完全无法验证（第八轮末尾：cargo 与 rustc 均需删除临时产物，受限环境下双双失效） | **验证能力必须可复现地脚本化**；`scripts/rustc_direct_build.sh` 让受限环境也能跑通 Rust 编译+测试+端到端冒烟（第九轮） |
| R19 | ★★★ 注释/文档描述了不存在的机制 | 后来者以为保护存在而不再检查，保护缺失反而更难被发现（第九轮：提交脚本的注释声称有「ref 自检」与「update-ref 回退」，代码里两者都不存在） | **注释即契约** —— 描述的机制必须真的存在；「打算做」要么现在实现，要么别写。**保护机制写完必须反向测试**（构造它该拒绝的输入），只会放行的自检是假保护（第九轮·续） |
| R20 | ★★★ 跨语言思维惯性导致隐蔽 bug | Python 的 `'x' * n` 与 JS 的 `.repeat()` 写法相似语义相反，复制粘贴时眼睛发现不了（第九轮·续二：分隔线 `'='*50` 长期打印成 NaN，断言全绿掩盖了它） | **审查时专门扫这类模式**（正则 `'...' * N`）；**断言的数值必须显式查 NaN** —— `NaN !== NaN` 会让断言静默失效；输出里的 NaN 是信号不是噪音（第九轮·续二） |

---

## 9. 验收标准（可量化）

### 9.1 性能基线

> ★ 2026-11 第二轮重写：原表按「8GB 档跑 4B」制定，
> 该配置在真实 8GB Windows 机器上只有 ~11 tok/s，达不到任何可用的门槛。
> 新表按新模型基线（0.8B / 2B / 4B）+ 新的「流畅」定义制定。

**生成速度门槛（按机型带宽）**

| 机型档位 | 模型 | 合格线 | 目标线 | 实测依据 |
|---|---|---:|---:|---|
| 8GB DDR4-3200 双通道 | 2B | ≥ 15 tok/s | ≥ 25 tok/s | 社区实测 i5-1235U + Vulkan = 17.3 tok/s |
| 8GB DDR5-4800 双通道 | 2B | ≥ 20 tok/s | ≥ 30 tok/s | 同上机器换 DDR5 推算 |
| 16GB DDR5-5600 | 4B | ≥ 25 tok/s | ≥ 35 tok/s | R9 7940HS 社区实测 ~24 tok/s |
| 16GB 台式 DDR5-6000 | 4B | ≥ 30 tok/s | ≥ 45 tok/s | 社区实测 ~30 tok/s |
| 4GB 单通道 N100 | 0.8B | ≥ 8 tok/s | ≥ 12 tok/s | 社区实测纯 CPU ~10 tok/s |

**延迟与资源门槛**

| 指标 | 8GB 档 | 16GB 档 | 32GB 档 |
|---|---|---|---|
| 结构化抽取（1000 字输入） | ≤ 20s | ≤ 15s | ≤ 12s |
| 改写（1000 字输入） | ≤ 25s | ≤ 20s | ≤ 15s |
| 首字延迟（模型已加载） | ≤ 1.5s | ≤ 1.2s | ≤ 1.0s |
| 端到端场景（2 步） | ≤ 45s | ≤ 35s | ≤ 30s |
| 空闲内存占用 | ≤ 4GB | ≤ 8GB | ≤ 14GB |
| 模型磁盘占用 | 1.28GB | 2.74GB | 5.68GB |

### 9.2 可靠性门槛

| 指标 | 门槛 | 当前实测 |
|---|---|---|
| json_schema 结构合规率 | 100%（单次） | ✅ 100%（4B / 2B / 0.8B 均验证） |
| 枚举值合法率 | 100% | ✅ 100% |
| 额外字段出现率 | 0% | ✅ 0%（`additionalProperties:false` 对小模型是净收益） |
| 端到端幻觉（虚构事实） | 0 例 | ✅ 0 例（4B 场景实测）；0.8B 需依赖业务规则层 |
| 重试后成功率 | ≥ 99% | 待压测 |
| **小模型专项：凭空造项目** | **0 例** | ✅ 0/6（**全 required + description 注入** 后） |
| **小模型专项：结构错位（教育/工作段数错乱）** | **0 例** | ✅ 0/6（**description 注入** 后） |
| **小模型专项：字段语义正确率** | **≥ 90%** | ✅ 2B 11/12、12/12、11/12（逐字段精确断言）；0.8B 8-10/12 |
| **小模型专项：字段说明必须真正进入 prompt** | **必须** | ✅ 已实现 `schema-prompt.ts` 自动注入（`llm.ts` `buildBody()`） |
| **小模型专项：数组元素须出自原文** | **0 例** | ✅ 守卫层 `array_items_from_source` 已实现 |

### 9.3 安全门槛（M0 必过）

- [ ] 无 API key 请求推理端点 → 必须 401
- [ ] `POST /props` → 必须 501（不可篡改全局参数）
- [ ] 传入 `tools` → 服务端不执行任何命令
- [ ] 监听地址 → 仅 `127.0.0.1`，不对外暴露
- [ ] CORS → 仅允许应用自身 origin（默认为 `*`，必须收窄）
- [ ] macOS 公证 → 通过 `stapler validate`
- [ ] 脚本执行 → 在沙箱内，越权读写被拒绝
- [ ] 模型文件完整性 → 下载后校验 SHA-256（HF LFS oid），避免「大小对但内容损坏」导致输出乱码且不报错

### 9.4 兼容性门槛（Qwen3.5 迁移专项）

- [ ] `--reasoning off` 生效 → `reasoning_content` 长度为 0
- [ ] 推理端点 `reasoning_length > 0` → 客户端判失败并重试（不静默使用空 content）
- [ ] `finish_reason == "length"` → 客户端识别为截断并给出「精简内容」的重试提示
- [ ] tool-call 场景 → 原生 / JSON / XML 三通道至少一条能解析成功
- [ ] Windows 8GB 机器 → 内存检测返回真实值（不是默认值 16）
- [ ] Vulkan 显存不足 → 报错可分类为 `GPU_OOM`，并提供 CPU 降级路径
- [ ] **★ schema 的 `description` 真的进了 prompt** → 抓包或 `--verbose` 看 prompt token 数不再等于「消息本身」的 token 数
- [ ] **★ prompt 里没有重复的 JSON 输出指令** → `appendFieldNotes` 幂等性已有单元测试覆盖

---

## 10. 需要你拍板的事

| # | 问题 | 状态 / 我的建议 |
|---|---|---|
| 1 | **模型从哪来？** 自建镜像分发 vs 引导用户装 Ollama | **建议：自建镜像**。引导用户装 Ollama 会把「一键安装」变成「两步安装 + 版本地狱」，与小白定位冲突。Qwen3.5 系列体积友好（0.53-2.74GB），自建镜像成本可接受 |
| 2 | **首发支持哪些平台？** | **建议：Windows 优先**（★ 与原建议相反）。理由：①「大多数人的设备」在中国市场主要是 Windows 笔记本；② 调研显示 65-80% 是纯核显 → 必须先把 Vulkan 核显路径做扎实；③ macOS 只有一个 Metal 后端，反而简单。**代价**：Windows 的代码签名、沙箱、Store 上架是 macOS 的三倍工作量，且「点击即用」要额外处理 VC++ 运行时依赖 |
| 3 | **第一个场景做哪个？** | **简历改写**。隐私价值高、流程简单、用户愿意立刻试、不需要复杂权限 |
| 4 | **商业模式？** | 基础版完全免费离线；可选增值：高级场景包 / 更大的模型档位。**若未来加云模型，必须做成独立、默认关闭、明确标注的模块**，否则会摧毁「数据不出本机」的核心信任 |
| 5 | ~~8GB 档是刚需还是可选项？~~ | ✅ **已回答：是刚需**。用户明确「需要让大多数人的设备都能流畅使用」。已据此重写第 5 章，8GB 档升为一等公民，默认模型改为 Qwen3.5-2B |
| 6 | **★ 是否需要支持 4GB 最低端？** | **建议：支持，但只跑 0.8B，且明确告知「本机性能受限」**。4GB 机器（含 Celeron N3160 这类 10 年老机）实测只有 1-3 tok/s，体验上接近「产品坏了」。**折中方案**：4GB 档只开放「纯脚本 + 短问答」场景，长文场景直接灰掉 |
| 7 | **★ 是否内置「用户自导入模型」能力？** | **建议：P3 再做，但架构上要预留**。Qwen3.5 官方模板与第三方模型（Llama3、Mistral）的 chat template 格式不同，非 ChatML 家族不能复用同一模板。且现在的 `parseToolCall` 只覆盖 Qwen 系格式 —— 用户导入别的家族会踩坑 |
| 8 | **★ 模型分发渠道？** | **建议：自建 CDN + ModelScope 镜像双通道**。HuggingFace 直连在国内不稳定（本次实测下载 0.53GB 用了 8 分钟，约 1.1MB/s）。面向「小白点击即用」，下载体验本身就是产品的一部分 |
| 9 | **★ 小模型是「独立档」还是「同一场景的降级版」？** | **建议：同一场景的降级版**。0.8B 跑完整的「抽取 + 改写」两步会累积错误（抽取阶段编造的字段进入改写阶段，基于假信息再创作）。→ 0.8B 档只开放 `extract_profile` 单步场景，改写步骤禁用 |

---

## 11. 下一步立即可做的事

### 11.1 已完成（本机实测验证）

```bash
# ✓ llama.cpp b12038 下载并验证（4 平台预编译齐备）
# ✓ llama-server 启动参数全部实测固化
# ✓ json_schema strict 约束解码 100% 合规
# ✓ 混合思考模型陷阱识别并解决（--reasoning off / 自定义模板）
# ✓ Qwen3.5 架构兼容性确认（general.architecture = qwen35）
# ✓ 编排层单元测试（42/42 通过）
# ✓ ★★★ schema 的 description 在 llama.cpp 中失效已定位并修复
#     → 新增 schema-prompt.ts（schema → prompt 渲染器）
#     → 2B 字段语义正确率 5/12 → 11/12 ~ 12/12
# ✓ 0.8B / 2B 模型文件下载 + SHA-256 校验通过
# ✓ 幻觉检测器改为交叉污染判定（避免把原文已有的词误判为幻觉）
# ✓ ★★★★ 跨模型实测（4 个模型）：Qwen3.5-2B 79.9% / Qwen3.5-0.8B 75.7%
#     / MiniCPM5-2B 55.6% / MiniCPM5-1B 50.7%
# ✓ ★★★★ 「空值传播塌陷」根因定位（四步排查法 + 决定性对照实验）
#     → 三类失败模式区分：过度复制 / 整段塌陷 / 模板填充
# ✓ ★★★ 模型兼容性预检（model-compat.ts）—— 探测样本必须用「反类型」
# ✓ ★★★ 下载器并发写保护（O_CREAT|O_EXCL 独占锁），实测拦截成功
# ✓ ★★★★ 编排执行器 + 场景包加载器 + 脚本工具层（第六轮）
#     → manifest-loader.ts / runner.ts / tools.ts
#     → 端到端测试 59/59；连同旧测试合计 120/120
#     → 修掉三个真实缺陷：守卫层返回值语义不一致 / branch 中文键失配 / branch 死循环
# ✓ ★★★★ Rust 工具链安装 + src-tauri 首次编译验证（第七轮）
#     → 装 Rust 1.99.1（清华镜像 + clash 代理），建 Cargo 工程
#     → sidecar.rs 从未编译过 → 第一次编译就报出 5 个真实编译错误，全部修掉
#     → 抽出 hw.rs / permission.rs 两层（零外部依赖，可独立测）
#     → 顺带测出 classify_start_error 匹配不到 Vulkan 真实报错（OutOfDeviceMemoryError）
#     → cargo test --lib 16/16 通过
```


**第九轮（2026-11-03）：把验证能力从环境里解耦出来**

| 成果 | 说明 |
|---|---|
| ✅ Rust 39/39 | 单元测试（新增 6 项「档位 ↔ 实测结论绑定」断言） |
| ✅ 端到端冒烟通过 | 真机起 llama-server，健康检查/推理/鉴权/思考关闭/端口释放 5 项全通 |
| ✅ 前端构建通过 | 5.00 kB HTML + 4.74 kB JS（顺带修掉一个真实 TS 重复声明 bug） |
| ✅ TypeScript 111/111 | runner 59 + orchestrator 42 + collapse_guard 10 |
| ✅ `scripts/rustc_direct_build.sh` | 受限环境下的 Rust 编译/测试/冒烟一键脚本 |
| ✅ `src/smoke.rs` | 验证逻辑从 `examples/` 提到 `src/`，三条入口共享同一份真相源 |

**实测结论已固化为断言**（第八轮铁律的兑现）：

```
measured_accuracy_matches_benchmark   76 / 80 / 92  ← 对齐实测 75.7% / 79.9% / 91.7%
model_size_is_measured_not_nominal   实测字节数，非标称值
recommended_model_names_are_exact    与实际 GGUF 文件名一致
measured_accuracy_increases_with_tier  严格单调递增
```

### 11.2 待做

```bash
# ★ 最高优先级
#   ① 4B 模型实测（qwen3-4b-2507 / qwen3.5-4b），补全四档对比表
#   ② ★ Tauri 应用的完整打包（main.rs / tauri.conf.json / commands.rs 尚未写）
#      → sidecar.rs 只是库模块，还缺 Tauri 入口与 invoke 接口
#   ③ 实现模型切换的 LRU 编排（多模型常驻，sidecar.rs 已有 --models-memory-margin）

# ★ 场景包扩充
#   ④ 按 12 个场景清单逐个实现（当前只有 resume-rewrite 一个跑通）

# ★ 分发链路
#   ⑤ 签名公证 + Windows MSIX 打包
#      （需要真实 8GB 机器实测数据 —— 风险 R1）
```

```bash
# 1. 安装 Rust（Tauri 前置）
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh

# 2. 初始化 Tauri 2 项目
npm create tauri-app@latest app -- --template react-ts

# 3. 把 sidecar 放进去（已下载验证过的版本）
#    app/src-tauri/binaries/llama-server-{darwin-arm64,darwin-x64,win32-x64,win32-arm64}
#    ★ Windows 需要额外准备 Vulkan 版本产物（核显路径依赖它）

# 4. ★ 已完成（第六轮）：实现编排执行器
#    ✓ manifest-loader.ts：解析 prompt_ref / schema_ref / businessRules
#    ✓ runner.ts：把 guardStructured 接成 LLM 步骤的必经路径
#    ✓ ★ 把 raw_text 传给抽取步骤的 businessRules（ctx.upstream 跨步骤上下文）
#    ✓ tools.ts：read_file / write_file（含路径授权 + read-after-write）
#    ✓ 六条「接线契约」各有测试守着（见 §3.6）
#    → 详见 docs/benchmarks.md §11

# 4.1 判别型字段改用脚本预处理（第三轮实测结论）
#    → 「毕业时间」「工作时间」「所在城市」这类需要判断归属的字段，
#      0.8B 正确率 0/6，应改用正则从原文定位，而不是交给模型
#    → 「项目名称」同理：内嵌写法 2B 0/6，显式标签写法 5/6

# 4.2 ★ 已完成（第八轮）：Rust 侧真机验证链路
#    cargo test --lib                                    # 32/32
#    cargo run --example sidecar_smoke -- <model.gguf>    # 真机冒烟

# 5. 实机验证（在真实 8GB Windows 机器上）★ 仍待做
#    → 内存检测准确性（Windows 分支已实现，待实机确认）
#    → Vulkan 核显路径的实际 tok/s
#    → GPU_OOM 的降级路径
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
