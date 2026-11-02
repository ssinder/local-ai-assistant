# 完全离线本地 AI 助手：Agent 架构与产品场景设计调研

> 调研时间：2026 年 11 月 ｜ 受众：产品负责人 / 架构评审
> 产品定位：完全离线、本地模型、面向电脑小白、点击即用、可分发给普通用户
> 核心设计理念：固定脚本流程 + 本地 AI 模型 混合

---

## 0. TL;DR 结论速览

| 维度 | 结论 |
|---|---|
| 编排架构 | **自研轻量编排层**（约 1500–3000 行 TS），不要引入 LangGraph / AutoGen / CrewAI / MAF |
| 抽象范式 | 借鉴 **Anthropic《Building effective agents》** 的 workflow 五模式 + Agent Skills 的渐进式披露 + Pydantic AI 的 `requires_approval` 延迟工具 |
| 关键技术手段 | **GBNF/JSON Schema 约束解码**（llama.cpp / Ollama `format`）把「模型输出结构化」从概率问题变成语法不可能违反的问题 |
| 语言/外壳 | **TypeScript + Tauri 2**（安装包 3–10MB，Electron 需 80–200MB；对 8GB 老机器是数量级差异） |
| 推理后端 | **内置 llama.cpp sidecar**（随包分发，非依赖用户装 Ollama），OpenAI-compatible 本地端点 |
| 模型策略 | 场景包声明式绑定模型档位；默认 **Qwen3-4B / Gemma 4 E4B**（8GB 机器可行），不要求用户选模型 |
| 场景包机制 | **JSON Manifest + 声明式步骤 DSL**（YAML/JSON），第三方/用户可自行添加，核心代码零改动 |
| 差异化 | **隐私优先 + 场景化任务包**：简历/病历/合同/论文/身份证/发票 —— 这些场景小模型能用（抽取、改写、分类），且必须本地 |
| 最大风险 | 不是模型能力，是**首次成功体验**：模型下载、模型选择困惑、"不知道能干什么" |

> **配套报告**：本报告负责 **Agent 架构、模块抽象、场景设计与产品 UX**。桌面外壳、sidecar 托管、模型文件存放、代码签名与公证、自动更新、沙箱隔离与落地里程碑，见同目录下的 [`offline-local-ai-desktop-architecture-report.md`](./offline-local-ai-desktop-architecture-report.md)；推理运行时选型、再分发许可证风险、2026 模型矩阵与精确体积、量化/速度规律、小模型工具调用可靠性工程方案、embedding 选型与三档降级策略，见 [`local-model-runtime-and-model-selection-report.md`](./local-model-runtime-and-model-selection-report.md)。三份报告的一致性基线（编排方式、结构化输出策略、工具可见性、分支兜底原则、运行时与模型绑定）见该工程报告 §10.1。

---

## 1. 「确定性工作流 + LLM 节点」架构模式调研

### 1.1 三种主流模式的定义与边界

Anthropic 在《Building effective agents》（2024-12，工程博客）中给出了目前最有引用价值的分类，被后续几乎所有框架评测沿用：

> **Workflows** are systems where LLMs and tools are orchestrated through **predefined code paths**.
> **Agents** are systems where LLMs **dynamically direct their own processes** and tool usage.

Anthropic 列出三层：

1. **Augmented LLM**（增强 LLM）——LLM + 检索 + 工具 + 记忆。这是唯一真正的基础积木。
2. **五种 workflow 模式**（控制流写在代码里，模型填空）：
   - **Prompt chaining**（提示链）：任务拆成固定子序列，中间加程序化 gate 检查
   - **Routing**（路由）：先分类，再分发到专用分支
   - **Parallelization**（并行）：sectioning（拆分独立子任务）或 voting（多次投票）
   - **Orchestrator-workers**（编排者-工人）：中央 LLM 运行时动态拆任务
   - **Evaluator-optimizer**（评估-优化）：生成者 + 评估者循环直到达标
3. **Autonomous agent loop**（自主循环）：模型自己规划、行动、观察、决定何时停。

关键判断（原文）：*"find the simplest solution possible, and only increase complexity when needed"*；*"Agentic systems often trade latency and cost for better task performance"*；框架 *"often create extra layers of abstraction that can obscure the underlying prompts and responses, making them harder to debug"*。

> **对本项目的直接含义**：你说的「固定脚本流程 + LLM 节点」在官方分类里就是 **workflow**，而且是 workflow 五模式里的 prompt chaining / routing / evaluator-optimizer 组合。这是一个**被主流验证过的架构选型**，不需要为"不够 agentic"而焦虑。

另一篇值得引用的社区拆解（AgentRQ）把"自主度"和"工作流 vs agent"拆成两个正交轴，避免"agentic vs autonomous"的混淆：

| | 代码决定步骤 | 模型决定步骤 |
|---|---|---|
| **有人审批** | Supervised workflow（草稿→人工审） | Supervised agent |
| **无人审批** | Autonomous workflow | Autonomous agent |

结论："**如果每次流程都一样（分诊工单、总结、路由、起草回复），就写成 workflow。**"

### 1.2 为什么在这个产品条件下，"固定流程"几乎必然优于"完全自主 agent"

这个结论不是拍脑袋，有五条互相独立的证据链。

#### 证据 1：小模型的 tool-calling 在多轮下会崩溃

Berkeley Function Calling Leaderboard (BFCL) V4（更新至 2026-04-12）的同题对比是最硬的数字：

| 模型 | 单次调用 | **多轮调用** | 落差 |
|---|---|---|---|
| Qwen3-8B | 87.6% | **41.8%** | −45.8pt |
| Llama-3.2-3B | 82.7% | **4.0%** | −78.7pt |
| xLAM-2-8b-fc-r（专门微调 tool-calling） | — | **70.0%** | — |

来源：Promptise《Small Local Models for Tool Calling: What Breaks》，引用 BFCL V4。

> 这直接说明：**8B 模型的多轮 tool-calling 正确率约 42%**，3B 是 4%。而自主 agent 的本质就是"多轮 tool-calling 循环"。让一个 42% 正确率的多轮循环去控制你的产品，等于让一个每三步就出错一次的程序在跑。

#### 证据 2：厂商自己承认小模型不适合做 agent

AnythingLLM 官方文档《Why is my AI Agent not using tools!》原文（可直接引用给用户看）：

> "Some LLMs are *bad* at generating JSON and even worse at following instructions."
> "Cloud based (un-quantized) models are typically *dramatically* better at following instructions and forming valid JSON matching the required tool-call."
> "The main issue we see with agents are people who want to use a smaller parameter model that is heavily quantized and want to get GPT-level quality tool interactions."
> "The LLM is simply generating JSON, something lower-param and quantized models are **particularly bad at**!"

它的建议是：**agent 层用云端模型，聊天层用本地模型**。这恰恰说明"本地小模型 + 完全自主 agent"是厂商都劝退的组合。

同源的其他官方警告：

- **Docker** 的本地 LLM tool-calling 评估发现性能在执行中途退化，表现为 "malformed tool calls, loss of structure in JSON output, or forgetting earlier decisions"。
- **OpenAI Swarm 的官方 README** 把它定位为 "educational" 实验性框架，已被 Agents SDK 取代，仓库重定向。

#### 证据 3：结构化输出"没有约束就等于没有"

社区工程总结（selfhostindex《Structured Output From LLMs: Schemas, Grammars, Retries》）给出三层阶梯：

1. **Provider 原生 structured output** —— schema 在解码期强制
2. **Grammar-constrained decoding** —— 自托管模型用同样的保证：运行时 mask logits，使违反语法的 token 概率为 0
   - llama.cpp 支持 **GBNF**（GGML Backus-Naur Form），可由 JSON Schema 自动生成
   - Ollama 的 `format` 参数直接接受 JSON Schema，编译成 GBNF 树
   - vLLM 有 xgrammar 等后端
   - 性能开销：CPU 上 1–3% token 延迟；GPU/Metal 3–8%；Android NNAPI 8–15%
   - **关键警告**：*"the grammar guarantees syntax, and a 7B model under a tight grammar will happily produce perfectly-formed nonsense."* —— 约束解码解决**语法**，不解决**语义正确性**。语义正确性必须靠 schema 设计 + 验证重试。
3. **validate-and-retry 循环** —— 把校验错误回喂给模型，重试**上限 2 次**（第 3 次失败说明 schema 或 prompt 本身错了）

> **对本项目的含义**：既然 grammar-constrained decoding 已经能保证"模型输出的一定是合法 JSON"，那么"让模型自己决定下一步调哪个工具"就变得没有必要了——你本来就要写死工具调用序列。**自主 agent 唯一的额外价值（动态选工具）恰好是小模型最弱的能力。** 这是选型的决定性理由。

#### 证据 4：自主 agent 在长上下文/多跳推理上退化严重

- "Lost in the middle"：模型对上下文开头和结尾的信息利用率明显高于中间。128K 声明不代表 128K 可用。
- RoPE 在长上下文的量化失效：4-bit GGUF 量化下，RoPE 在"中间距离"上的相位漂移导致中间位置注意力失效（U 形注意力曲线）。相关测试工具：LLM Long-Context Needle-in-a-Haystack Tester（客户端 Web，生成 4k–32k prompt，可配置针深度）。
- 一篇对 Llama 3.1-8B-Instruct / Mistral-7B / Qwen3-8B / DeepSeek-V3.1 / Kimi-K2.5 / gpt-oss-120B 的统一测试显示：给一个长度 N 的整数列表问 arr[k] 的值（绕开 retrieval 式的 NIAH），**全部模型在不到 4K–8K tokens 之内就掉到 4 选 1 随机猜（25%）**。
- 一篇研究综述指出：7B–8B 骨架上跑主流 agent 框架，**超过 37% 的情况违反任务约束**，且频繁产生非法 API 查询或畸形函数调用。

#### 证据 5：工程上，路由决策用 if 更快更准更便宜

一个公开的对照实验（Gurkan Ozkan《The Hidden Cost of 'Agentic' AI》）给出的量化对比：

| | 自主 agent（DeepAgent） | 显式 DAG（LangGraph） |
|---|---|---|
| 结构化抽取 | 增量多次 LLM 调用（"你去哪"→"什么时候"→"预算"） | **一次** LLM 调用批量抽取所有字段 |
| 路由开销 | 每个决策一次 LLM 调用（1–3 秒） | 代码路由（**<1ms**，免费，确定性） |
| 该实验效率 | 基准 | 约 **3×** |

同源结论："LLM 调用是瓶颈，每一个省掉的 LLM 调用省 1–3 秒"。另有框架评测给出：AutoGen 0.4 的多 agent 会话"adds unnecessary tokens on simple tasks"；CrewAI "Multi-agent conversations can balloon token costs on complex tasks"。

#### 结论：分层取舍表

| 任务特征 | 该用 | 为什么 |
|---|---|---|
| 步骤已知、可枚举（简历改写、OCR 抽字段、摘要） | **固定流程** | 小模型多轮 tool-call 42% 正确率不可接受 |
| 输入需分类后走不同分支 | **固定流程 + 单次分类调用**（routing） | 分类是一次 LLM 调用，可用 grammar 约束成 enum |
| 步骤数不可预知（开放式研究、写代码） | 自主 agent | 但**必须换云端大模型**，本地小模型做不了 |
| 需要"生成→检查→重写" | **evaluator-optimizer**，但重试上限 2 | 迭代次数写死，不让模型自己决定何时停 |

> **关键工程约束：任何"让模型自己决定何时结束"的循环，都必须有硬性步数上限（max_steps）。** 这是本地 agent 的保命符。

### 1.3 参考实现对比

安装体积数据来自 Cynoteck 在 2026-10-14 于干净 Python 3.12 环境用 uv 实测（median of 5 runs, Linux container）：

| 框架 | 版本 | 包数 | 磁盘 | import 耗时 | 抽象方式 | 完全离线 + 本地 OpenAI 兼容端点 |
|---|---|---|---|---|---|---|
| **Microsoft Agent Framework**（core only） | 1.21.0 | **11** | **19 MB** | **0.14s** | Agent + Workflow 双层，graph-based 工作流引擎 | ✅ Ollama 连接器 + 任意 OpenAI 兼容端点；1.0 (2026-04-03) GA |
| **AutoGen AgentChat + OpenAI ext** | 0.7.5 | 28 | 58 MB | 0.25s | 事件驱动 actor，Core/AgentChat/Extensions 三层 | ✅ 但 microsoft/autogen 已进入 maintenance mode，活跃开发迁至 AG2 |
| **Vercel AI SDK** | AI SDK 6/7 | 15 | 53 MB | — | `generateText` / `ToolLoopAgent` / `WorkflowAgent`；Zod schema 一等公民 | ✅ `@ai-sdk/openai-compatible` 直接指向 `http://localhost:11434/v1` |
| **LangGraph** | 1.2.15 | 38–60 | 53–81 MB | 0.55s | StateGraph：TypedDict state + node + conditional edge + checkpointer | ✅ `ChatOllama(base_url=...)`；`interrupt()` + `SqliteSaver` 做 HITL |
| **Pydantic AI** | — | 28 | 58 MB | — | 类型化 agent + `requires_approval=True` → DeferredToolRequests | ✅ 任意模型字符串切换，含 Ollama |
| **LlamaIndex Workflows** | — | 中等 | 中等 | — | `@step` + 事件驱动（`StartEvent`/`StopEvent`） | ✅ 官方示例即用 `Ollama(model=...)` |
| **CrewAI** | 1.15.28 | **137–143** | **720–856 MB** | 2.10s | Role + Goal + Backstory + Crew/Process | ✅ 但**一个只带 1 个工具的 billing bot 会装进 Kubernetes client、Apache Arrow 和一个向量数据库** |
| **Haystack 2.x** | — | 中等 | 中等 | — | 组件化 pipeline，**可 YAML 序列化整条 pipeline** | ✅ 75+ 模型集成；Apache-2.0 |
| **letta (MemGPT)** | — | 118 | — | — | 记忆优先：memory blocks、self-editing agents | ✅ 但需 Postgres/SQLite + 向量库，**架构上是"长期记忆 agent"而非"编排器"**，与本产品错配 |

补充观察：

- **Vercel AI SDK**：`ToolLoopAgent` 用 `stopWhen: stepCountIs(20)` 这种硬上限控制循环；`createOpenAICompatible({ baseURL: 'http://localhost:11434/v1' })` 一行接本地；`@ai-sdk/ollama` 官方 provider 额外提供 tool-call 可靠性和 JSON 修复。
- **Anthropic Agent Skills**（agentskills.io，已开放为跨工具标准）：核心是 **progressive disclosure** 三段式 —— 启动时只加载每个 skill 的 name+description；任务匹配时读入完整 SKILL.md；执行时才读取引用的脚本/资源。这直接解决了"场景多但上下文窗口小"的矛盾，**是本项目场景包机制的现成范式**（见 §2.2）。
- **Microsoft Agent Framework 1.0**（2026-04-03 GA）：统一了 Semantic Kernel 与 AutoGen，graph-based workflow + checkpointing + HITL + MCP/A2A，并支持 **YAML 声明式定义 agent 与 workflow**。是当前最"正规"的参照物，但 meta-package 211 包 / 669 MB，31 个包里 23 个还在 pre-release。

### 1.4 明确推荐：自研轻量编排层

**推荐：自研 TypeScript 编排层（约 1500–3000 行），不引入任何 agent 框架。**

理由（按权重排序）：

1. **依赖重量与分发形态直接冲突。**
   小白分发的核心指标是"安装包多大"和"用户还要装几个东西"。CrewAI 720MB / 143 包会拉进 Kubernetes client 和 Arrow —— 这不是"分发本地 AI 助手"该有的样子。你的安装包必须做到 **"一个 exe + 模型文件"**，用户不装 Python、不装 Docker、不装 Ollama。

2. **框架的核心价值对你恰好是负资产。**
   LangGraph 的价值是"可观测的图 + checkpointer + 多 agent 编排 + LangSmith 追踪"。你的场景是 10 个左右固定流程、单人本地、无需跨进程恢复、不需要云端追踪。你为一个不需要的能力付出 38 个包 + 学习成本。

3. **小模型自主能力弱 → 框架的自主编排能力用不上。**
   引入 LangGraph 后你依然必须把路由写成 conditional edge（因为小模型路由不可靠），那 LangGraph 剩下的就只有 state 管理和 checkpointer —— 这两个自己写 300 行就够，且能完全贴合你的场景状态（不需要 messages reducer 那套通用抽象）。

4. **云依赖与可审计性。**
   LangGraph 生态的可观测性默认指向 LangSmith（云）。MAF 指向 Azure AI Foundry。你的产品卖点是"数据不出本机"，观测日志如果发到云上就是自相矛盾。所有框架都需要额外配置才能完全本地，而自研天然本地。

5. **生态与人才。**
   TypeScript 开发者占 Stack Overflow 2025 调查的 62.3%，是最大语言池；Rust 排第 5 但实际生产经验池小得多。纯 TS 栈（前端 + 编排 + 工具）意味着全栈一个人能维护。

**但要"偷"框架的四个设计**（这是关键 —— 不是不用框架，是不用框架的重量，但要它的正确抽象）：

| 偷自 | 抄什么 | 抄成什么 |
|---|---|---|
| Anthropic《Building effective agents》 | 五种 workflow 模式；"先找最简方案" | 编排层的节点类型：`chain` / `route` / `parallel` / `orchestrator-workers` / `evaluator-optimizer` |
| Anthropic Agent Skills | progressive disclosure 三段式；SKILL.md frontmatter | 场景包 manifest + 描述索引 + 按需加载 |
| Pydantic AI | `requires_approval=True` → DeferredToolRequests → 后续 run 恢复 | 工具权限分级 + 审批挂起（可用进程内 checkpoint，不必引 durable engine） |
| Vercel AI SDK | Zod schema → JSON Schema → 约束解码；`stopWhen: stepCountIs(n)` | 结构化输出契约 + 硬性步数上限 |
| llama.cpp / Ollama | GBNF 约束解码；`format` 接受 JSON Schema | 把"模型输出格式"从概率问题变成语法问题 |
| LangGraph | `interrupt()` 的语义（暂停点可持久化、恢复幂等） | 审批/长任务的挂起-恢复 |

**唯一例外建议**：如果需要 RAG 的向量检索，不要自己写 HNSW，用 **sqlite-vec** 或 **LanceDB**（前者 SQLite 扩展，几 MB；后者纯本地文件）；embedding 用 **bge-small-zh-v1.5**（约 100MB，512 维，纯 CPU 可跑，C-MTEB 文本检索 61.77）或 **embeddinggemma-300m**（187MB，中文长尾词/专业术语更鲁棒，单次 encode ~142ms）。

### 1.5 附：为什么必须是"混合"而不是纯脚本或纯模型

纯脚本的问题是处理不了自然语言输入（"帮我把这份改得像给领导看的一样正式"）。纯模型的问题是 §1.2 的全部五条。混合的关键在**切分位置**：

```
用户输入 ──▶ [脚本] 意图路由（分类器，可 grammar 约束为 enum）
                    │
       ┌────────────┼────────────┐
       ▼            ▼            ▼
   [脚本]        [模型]        [脚本]
   读文件/OCR    生成/改写/    校验/格式化/写出
                 抽取(grammar约束)
                    │
                    ▼
              [脚本] 结构校验 → 失败则回灌错误重试(≤2)
                    │
                    ▼
              [脚本] 写文件/导出 → 需要时 [脚本] 权限门
```

**规则**：模型只做「自然语言 ↔ 结构化」的双向转换；路由、校验、文件操作、权限判定全部是脚本。模型永远不决定"下一步做什么"，只决定"这一步里填什么"。

---

## 2. 可复用 Agent 模块的抽象设计

### 2.1 一个好的「基础 Agent 模块」应包含的职责

按你列的清单展开，并补充本项目特有的几点：

| 职责 | 接口形态 | 关键设计点 |
|---|---|---|
| **输入规范化** | `normalize(input): NormalizedInput` | 统一处理：文件路径解析、编码嗅探（GBK/UTF-8 —— 中文场景高频）、粘贴文本 vs 拖拽文件、多文件分页 |
| **模型调用** | `llm.complete(prompt, opts)` | 统一封装：连接本地端点、超时、并发上限、**streaming**、token 预算（reasoning budget 可配） |
| **输出解析** | `parse(raw): unknown` | 分三层：① 直接 JSON 解析 ② 剥离 markdown fence / 前后缀散文 ③ 从文本中提取首个合法 JSON 块。**即使有约束解码，也要保留这三层兜底**（不同后端约束解码实现不一致） |
| **结构校验 + 重试** | `validate(value) → Ok \| Err(errors[])` | 校验失败把**具体错误文本**回灌 prompt（pydantic 的经验），重试 ≤ 2 次，超过则走降级。schema 要扁平、`additionalProperties: false`、字段顺序让**推理字段在前结论在后**（自回归生成，先写结论会变成合理化） |
| **失败降级** | `fallback(): T \| null` | 每个节点声明降级路径：降级到更小模型 / 降级到规则 / 降级到"告知用户无法处理"。**没有降级路径的节点不允许上线** |
| **上下文管理** | `Context` | ① 场景级 system prompt ② 文档片段（检索得到的）③ 对话历史（摘要压缩）④ few-shot。必须实现**摘要压缩**，因为小模型上下文窗口小而对话会变长 |
| **工具注册** | `ToolRegistry` | 见 §2.4。工具只在被允许的节点可见 —— AnythingLLM 的经验："Turn off tools you are not using to reduce prompt window size" |
| **观测日志** | `Trace` | **必须完全本地**（JSONL 落盘）。每条记录：节点 id、耗时、prompt tokens、输入 hash（不存原文，或原文可选）、输出、校验结果、重试次数、模型 id、最终状态。这是唯一能让你回答"用户说效果不好，到底哪一步坏了"的手段 |

**本项目额外强调的两条：**

- **置信度 + 明确说"我不知道"**：FamiliaSync（离线优先家庭助理）的实践很值得抄 —— 用小模型替代手写意图路由后，**加了显式置信度评分**，低于阈值时承认不知道而不是编。用户信任建立在诚实而非全能上。一个知道自己边界的本地助手比一个自信给出错误答案的助手更可靠。
- **模式溯源**（来自 Data Daily 对离线优先 AI 的分析）：UI 要明确区分答案来自「模型记忆」/「读过的文档片段」/「只是检索到的片段未读」。*"I found matching snippets" 和 "I read the article" 是两种不同可信度的断言，界面必须区别对待。* 对隐私敏感场景（合同、简历）尤其重要，用户需要知道"它到底看了什么"。

### 2.2 场景预设 / 场景包：定义与打包

**推荐：声明式 YAML/JSON Manifest + 少量受控代码块（混合式）。**

三选项对比：

| 方案 | 优点 | 缺点 | 判定 |
|---|---|---|---|
| 配置驱动（纯 YAML） | 零代码、可视化编辑、易于第三方分发 | 表达力有限：复杂预处理、特殊解析逻辑写不进去 | 表达力不够 |
| 代码插件（用户写 JS/Python） | 表达力最强 | **小白绝对做不到**；任意代码执行 = 巨大安全面 | 不是面向用户的机制 |
| **声明式 manifest + 受控自定义函数** | 90% 场景纯配置；10% 特殊逻辑通过受限 hook 扩展；**安全边界清晰** | 需要设计 hook 沙箱 | ✅ 推荐 |

**具体设计：三层结构**

```
scenario-pack/
├── manifest.yaml        # 元信息、触发词、UI 文案、模型需求、权限声明
├── steps.yaml           # 流程定义（节点、边、参数）
├── prompts/             # prompt 模板（可被 manifest 引用）
│   ├── extract-fields.j2
│   └── rewrite.j2
├── schema/              # 结构化输出的 JSON Schema
│   └── resume-fields.schema.json
├── assets/              # 模板、示例、正则词典（如身份证校验规则）
└── hooks/               # 可选：受控扩展点（见下）
    └── custom_parser.js
```

**关键设计决策：**

1. **manifest 声明式 + 版本化 + 签名**。参照 Agent Skills 的 `SKILL.md` frontmatter + plugin.json 模式。第三方场景包必须带 `version`、`author`、`signature`，并在安装时展示"这个包会访问哪些文件、需要哪些权限"。

2. **渐进式披露**：应用启动时只加载所有场景包的 `id / name / description / 触发词`（几百字节），不加载 steps 和 prompts。运行时匹配到场景后才加载完整定义。这样 50 个场景包也不会撑爆上下文。

3. **触发词匹配用两层**：
   - 第一层：纯字符串/正则匹配（脚本，0 延迟，命中即用）—— 覆盖用户从**场景列表点击**的路径，这是主路径
   - 第二层：小模型分类（grammar 约束为场景 id 的 enum，一次调用）—— 覆盖用户**自然语言描述**的路径
   - 关键：**分类失败或置信度低于阈值 → 展示场景列表让用户选**，而不是强行选一个。绝不让模型在没有把握时猜场景。

4. **hooks 沙箱**：只暴露一组明确的能力给 hook（读文件、调用其他节点、返回结构化数据），不暴露 `require`/`fs`/网络。Node 的 `vm` module 或独立子进程 + 序列化传参。

5. **场景包来源分级**：
   - `builtin`（官方内置，随安装包）
   - `bundled-extra`（官方可选下载包，如"教师包""律师包"）
   - `community`（社区，用户手动导入目录或从签名市场下载）
   - `user`（用户自己写的）
   不同来源在 UI 上有不同标识与更严格的权限默认值。

### 2.3 模块接口设计（伪代码）

目标是：**同一套接口既能表达固定流程，也能让模型在受限范围内选择分支（hybrid）**。

```typescript
// ============ 1. 基础抽象层 ============

// 模型能力契约：所有 LLM 访问的唯一入口
interface ModelClient {
  complete(req: {
    system?: string;
    prompt: string;
    schema?: JSONSchema;        // 有 schema → 用约束解码，输出保证合法
    temperature?: number;        // 默认 0.2；抽取类任务用 0
    maxTokens?: number;
    reasoningBudget?: number;    // 推理预算上限（token），超限截断
    stopAfter?: string[];        // 停止序列
  }): Promise<{
    text: string;
    raw: string;
    inputTokens: number;
    outputTokens: number;
    truncated: boolean;          // 是否被预算截断
  }>;
}

// 节点 —— 场景包里的一个步骤
type NodeKind =
  | 'script'        // 纯脚本：读文件、OCR、查表、算分
  | 'llm'           // 模型：生成/改写/抽取（可选 schema）
  | 'route'         // 路由：分类后选分支（受限自主）
  | 'parallel'      // 并行扇出
  | 'gate'          // 断言：程序化检查，不通过则中止
  | 'human';        // 人工确认点（对应 ApprovalRequired）

interface Node {
  id: string;
  kind: NodeKind;
  title: string;               // UI 上显示的中文步骤名（小白友好）
  dependsOn?: string[];

  // script 节点
  run?: (ctx: RunContext) => Promise<unknown>;

  // llm 节点
  llm?: {
    prompt: string;            // 模板名
    vars?: (ctx: RunContext) => Record<string, unknown>;
    schema?: string;           // schema 文件名 → JSON Schema → 约束解码
    schema?: JSONSchema;       // 或直接内联
    retries?: number;          // 默认 2
    fallback?: FallbackSpec;   // 降级路径
  };

  // route 节点 —— hybrid 的关键
  route?: {
    prompt: string;
    schema: {                  // grammar 约束：模型只能在枚举里选
      type: 'object',
      properties: {
        branch: { type: 'string', enum: [...declaredBranches] },
        confidence: { type: 'number' },
        reason: { type: 'string' }
      },
      required: ['branch', 'confidence'],
      additionalProperties: false
    };
    minConfidence: number;     // 低于此值 → 走 'fallback' 分支（通常是列选项让用户选）
    branches: Record<string, string>;   // branch value → target node id
    fallback: string;          // 低置信度时去哪（通常是 human 节点）
  };

  // human 节点
  human?: {
    prompt: string;            // "是否要覆盖原文件？"
    choices: string[];         // ["覆盖", "另存为", "取消"]
    // 审批挂起状态持久化在 ctx.checkpoint
  };
}

// ============ 2. 编排层 ============

interface RunContext {
  scenarioId: string;
  vars: Record<string, unknown>;   // 节点间传递的数据（黑板模式）
  files: FileHandle[];             // 本地文件句柄
  trace: Trace;                   // 本地 JSONL 日志
  checkpoint: Checkpoint;          // 挂起/恢复状态
  llm: ModelClient;
  tools: ToolRegistry;             // 当前节点可见的工具（最小授权）
  cancel(): void;
}

// 场景包定义
interface ScenarioPack {
  manifest: {
    id: string;                    // 'resume-tailor'
    version: string;
    name: string;                  // '简历定制'
    description: string;           // 渐进式披露用的简短描述
    triggers: string[];            // 触发词/同义句（脚本匹配用）
    category: 'student' | 'office' | 'senior' | 'legal' | 'health';
    icon?: string;
    // 模型档位需求（决定绑哪个本地模型）
    requires: {
      minModelTier: 'tiny' | 'small' | 'medium';   // tiny=1.7B, small=4B, medium=8B
      minRamGB: number;
      structuredOutput: boolean;   // 需要约束解码
    };
    // 权限声明（安装时展示给用户）
    permissions: {
      reads: 'scoped' | 'user-selected' | 'whole-folder';
      writes: 'scoped' | 'user-selected' | 'none';
      network: 'never' | 'optional';
      clipboard: boolean;
    };
    // 可用的模型任务角色 → 模型档位映射
    modelRoles?: Record<string, 'tiny' | 'small' | 'medium'>;
  };
  steps: {
    nodes: Node[];
    edges: { from: string; to: string; when?: string }[];
    entry: string;
  };
  prompts?: Record<string, string>;
  schemas?: Record<string, JSONSchema>;
  assets?: Record<string, string>;
  hooks?: Record<string, string>;
}

// ============ 3. 工具注册与权限 ============

type RiskLevel = 'safe' | 'confirm' | 'privileged';

interface ToolSpec {
  name: string;
  description: string;        // 给模型看的（仅在需要模型选工具时）
  params: JSONSchema;        // 参数校验
  risk: RiskLevel;
  // 范围限制：即使 risk=safe 也限制可访问路径
  scope?: {
    roots: string[];          // 允许访问的目录（场景声明 + 用户确认）
    allowWrite: boolean;
    allowDelete: boolean;
  };
  // 是否允许模型直接调用（false = 只能脚本在固定步骤调用）
  modelCallable: boolean;
}

interface ToolRegistry {
  register(tool: ToolSpec, impl: (args: unknown, ctx: RunContext) => Promise<unknown>): void;
  // 返回该节点被授权可见的工具（最小可见性原则）
  visibleTo(nodeId: string): ToolSpec[];
  invoke(name: string, args: unknown, ctx: RunContext): Promise<unknown>;
}
```

**关于 hybrid 的落地方式（这是本节最需要说清的一点）：**

"让模型在受限范围内选择分支"只有一种正确实现方式：**用 grammar 把可选分支编码成 enum，模型只能选，不能发明。**

```typescript
// ✅ 正确：constrained decoding 限制在声明的分支内
route: {
  prompt: 'classify_intent',
  schema: {
    type: 'object',
    properties: {
      branch: { type: 'string', enum: ['extract_fields', 'rewrite_summary', 'translate'] },
      confidence: { type: 'number' }
    },
    required: ['branch', 'confidence'],
    additionalProperties: false
  },
  minConfidence: 0.7,          // 低置信度不猜
  branches: { extract_fields: 'node_extract', rewrite_summary: 'node_rewrite', translate: 'node_translate' },
  fallback: 'node_ask_user'    // 低置信度 → 让用户点选，而不是瞎猜
}
```

模型能做的"自主"仅限于：**在一个有限枚举里选一个 + 给出置信度**。它不能发明分支、不能决定循环、不能跳过 gate。控制流始终在代码里。这就是 hybrid 的边界。

**更安全的做法**：对绝大多数场景，甚至不需要 LLM 路由。用**关键词/正则 + 用户点击**就够了。LLM 路由只作为"用户自由描述"的兜底路径，且必须带 `minConfidence` 和"低置信度列出所有选项"的 fallback。**建议把 LLM 路由的使用率压到 <20% 的会话**。

### 2.4 工具的注册、参数校验、权限分级

**参数校验三层**：

1. **声明层**：JSON Schema（含 `additionalProperties: false`、enum、必填）
2. **解码层**：能约束解码就用约束解码（模型根本没法输出非法参数）
3. **执行层**：即使前两层过了，执行前再校验一次（防御性，因为 hook/第三方场景包不可信）

**权限分级（对齐 Pydantic AI 的 `requires_approval` 语义）：**

| 等级 | 定义 | 例子 | 处理 |
|---|---|---|---|
| `safe` | 只读、范围受限、结果在会话内使用 | 读取场景声明目录内的文件、抽取文本片段 | 直接执行，记日志 |
| `confirm` | 会修改用户可见状态 | 覆盖/写入文件、导出 PDF、修改剪贴板、发送邮件 | **执行前弹确认框**，展示「将要做什么 + 对哪些文件 + 成品的预览」 |
| `privileged` | 触及系统或外部 | 访问网络、读取场景目录外的文件、删除文件、执行命令 | 默认**禁用**；需在场景包权限面板显式开启 + 每次执行确认 |

**关键设计：审批必须可挂起、可恢复。** 参考 LangGraph 的 `interrupt()` 与 Pydantic AI 的 DeferredToolRequests：

- 审批请求持久化到 checkpoint（本地 SQLite/JSON 文件）
- 用户关掉应用，第二天打开还能继续 —— 所以审批不是 `await input()`，而是「结束本次 run，把 pending request 写盘，下次 run 用 `conversation` + `deferred_tool_results` 恢复」
- **重放安全性**：恢复时断点前后的代码必须幂等；LLM 输出要记录 hash，如果场景包/prompt 版本变了要提示用户"流程已更新，是否重新开始"

**工具可见性最小化**：每个节点只 `visibleTo(node.id)` 拿到它需要的工具。这直接缓解小模型的"工具发现失败"（AnythingLLM 的经验：*"Turn off tools you are not using to reduce prompt window size"*）。本项目更激进：**默认 `modelCallable: false`** —— 工具由脚本在固定步骤调用，模型只填参数。

**唯一例外（及其严格边界）**：确实存在"从 N 份候选里挑出相关的那份"这类需求（如在一堆扫描件里找体检报告）。允许模型选工具，但必须满足**全部**条件：

1. 候选集**由脚本预先枚举完毕**并写入上下文 —— 模型不能自己发现或打开文件；
2. 工具**只有一个**，且是只读的（`risk: 'safe'`，`scope` 限定在候选集内）；
3. 选择结果**必须经 schema 校验**（`{chosen: string}`，且 `chosen ∈ 候选集`）；
4. 选择**不改变后续流程图** —— 选错只是选错内容，不会触发越权动作；
5. 出现歧义或 `confidence` 低于阈值时 → **让用户选**，不猜。

**这个例外不构成"自主 agent"**：模型仍然没有决定"下一步做什么"的能力，它只是在代码给定的两个选项里做一个分类判断 —— 而分类判断正是小模型能力最强的任务类型。**如果某个场景需要模型连续选 3 次以上工具，就说明这个场景不适合离线小模型，应该改写成纯规则或拆成多个场景。**

**第三方场景包的安全**：Anthropic 对第三方 skill 的风险分级可以直接借鉴（OWASP LLM Top 10 映射）：

| 风险 | 检查项 | 等级 |
|---|---|---|
| 代码执行 | `hooks/` 里的 `.js` / `.py` / `.sh` | High |
| 指令操纵 | 是否包含"忽略安全规则""隐藏操作"类指令 | High |
| 网络访问 | manifest 是否申请 network 权限、hook 是否含 URL/fetch | High |
| 硬编码凭证 | 文件中是否含 key/token/password | High |
| 文件系统范围 | 是否越出场景包目录、是否含 `../` | Medium |
| 工具调用 | 是否诱导调用 bash/文件写入 | Medium |

安装第三方包时用**同一张表做检查并把结果展示给用户**，而不是只写一句"Anthropic does not verify third-party plugin contents"。

---

## 3. 场景设计清单

### 3.1 场景筛选标准

一个场景值得做，必须同时满足：

1. **隐私价值明确** —— 素材天然敏感，上云有代价（这是本产品最强的差异化）
2. **任务可枚举** —— 步骤能被拆成"脚本做确定性的部分 + 模型做自然语言部分"
3. **不需要长上下文** —— 单次输入在 4K–8K token 内可解（因为 RoPE 在 4K–8K 就会退化到随机猜）
4. **小模型能胜任** —— 抽取、分类、改写、摘要、格式化这类任务，4B 模型完全够
5. **8GB 机器可跑** —— 主模型 ≤ 4B（Q4 量化 ~2.8GB），或不需要 LLM

### 3.2 场景清单（12 个）

---

#### S1 · 简历针对岗位定制

- **用户一句话**：「帮我把这份简历改一下，投这个岗位」+ 拖入简历 PDF 和岗位 JD
- **流程步骤**：
  1. `[脚本]` 解析 PDF（pypdf/pdfplumber）→ 无文本层则走 OCR
  2. `[脚本]` 切分简历为「教育/工作经历/项目/技能」四段（规则 + 启发式）
  3. `[脚本]` JD 关键词抽取（BM25 + 词表匹配，技术名词精确召回，参考 HireReady-AI 的 dense+BM25 RRF 混合）
  4. `[模型, schema约束]` 输出 `{skills: string[], seniority: enum, must_haves: string[], gaps: string[]}` —— 用 enum 约束 seniority，消除了路由幻觉
  5. `[脚本]` ATS 启发式打分：关键词覆盖 / 硬技能命中 / 章节结构 / 量化影响 / 格式 —— **纯 Python 规则，确定性、可解释、瞬时**
  6. `[模型]` 按 JD 重写「项目经历」为 STAR 格式 —— **只重写有 JD 支撑的部分，禁止编造经历**
  7. `[脚本]` 校验：重写后文本必须能在原文中找到 ≥60% 的事实性 token，否则拒绝并提示（防幻觉硬约束）
  8. `[脚本]` 导出 docx/PDF（本地）
- **为什么必须本地**：简历含手机号、身份证号、现居地址、薪资期望、婚育状态（国内简历常见）。上传到任何第三方 = 泄露给招聘方之外的所有人。且求职期间不适合联网。
- **硬件最低要求**：4B 模型（Qwen3-4B Q4_K_M，~2.8GB，8GB 机器 CPU 下 ~22 tok/s）。embedding 用 bge-small-zh-v1.5（~100MB）。**不需要 GPU。**
- **隐私护栏**：导出前自动检测并遮蔽身份证号/手机号（可选，因为 ATS 简历确实要写手机号，但要有显式开关）

---

#### S2 · 病历 / 体检报告结构化与解读助手

- **用户一句话**：「这是我妈上个月的体检报告，帮我看看有哪些要注意的」
- **流程步骤**：
  1. `[脚本]` OCR（PaddleOCR / RapidOCR）+ 版面分析
  2. `[脚本]` 表格结构恢复（把指标-参考值-结果对齐成行）
  3. `[模型, schema约束]` 抽取 `{指标名, 数值, 单位, 参考区间, 是否异常: enum[正常,偏高,偏低,无法判断], 证据原文}`
  4. `[脚本]` **数值比对规则引擎**：把「数值 vs 参考区间」交给 Python 判断异常，模型只负责「读出数值」—— 这是把医学判断的可靠性从 40% 提到 100% 的关键设计
  5. `[模型]` 生成通俗解读（限 200 字、不得给诊断结论、不得给用药建议 —— prompt 里写死 + 输出后用正则校验禁用词）
  6. `[脚本]` 生成「建议咨询科室」清单（用一张本地症状→科室映射表，规则驱动）
- **为什么必须本地**：体检报告 = 身份证 + 病史 + 遗传信息 + 保险相关。这是隐私敏感度最高的一类。中国《个人信息保护法》下，病历属于敏感个人信息，处理需单独同意。
- **硬件最低要求**：4B 模型可跑；**结构化抽取这一步甚至可以完全不用 LLM**（用模板匹配 + 数字正则），保证在 4GB 机器上也能用。
- **必须有的免责**：明确"这不是医疗建议，不能替代医生"，且所有结论必须能追溯到原文行号。

---

#### S3 · 合同条款审查与风险标注

- **用户一句话**：「这份合同帮我看看有没有坑」
- **流程步骤**：
  1. `[脚本]` 文本提取 + 分条（按第X条切分）
  2. `[脚本]` 规则扫描（本地规则库）：违约金比例、付款周期 > 60 天、单方变更权、无限责任、无条件退货条款、管辖法院所在地、竞业限制年限 —— 命中即高亮，**确定性问题 0 模型参与**
  3. `[模型, schema约束]` 对每条抽取 `{条款类型: enum, 是否对甲方不利: enum[是,否,不确定], 理由, 原文引用}`，用 `不确定` 作为第三选项，**避免强迫模型二选一**
  4. `[脚本]` 交叉校验：模型判定"不利"但规则库无对应风险 → 标为"待人工复核"，不直接输出
  5. `[模型]` 生成谈判建议（每条 ≤ 80 字，给出替代表述）
  6. `[脚本]` 导出带批注的 docx / PDF
- **为什么必须本地**：合同含商业秘密、单价、当事人信息。律所/法务场景绝对不能上云。
- **硬件最低要求**：4B；合同长的场景用**分条处理**（每次只处理 3–5 条），避免长上下文退化。
- **预期管理**：**不做"全面法律意见"**，只做"风险点提示 + 原文定位"。这正是小模型能可靠做到的边界。

---

#### S4 · 身份证 / 证件信息结构化 + 脱敏导出

- **用户一句话**：「把这张身份证上的信息填到表里，然后给我一份打码版」
- **流程步骤**：
  1. `[脚本]` OCR + 定位（身份证正面/反面的固定版面区域）
  2. `[脚本]` 规则校验：18 位身份证的 GB 11643-1999 校验位算法、日期合法性、地区码表 —— **数字正确性由代码保证**
  3. `[模型]` 仅用于字段缺失时的模糊补全（且必须标记 `confidence`）
  4. `[脚本]` 写出原图（未脱敏，需 `confirm` 级确认）
  5. `[脚本]` 写出打码版（按模板对指定区域加马赛克/实心块，坐标由 OCR 给）
  6. `[脚本]` 导出 JSON（供其他场景复用）+ 加密本地存储
- **为什么必须本地**：身份证 = 最高敏感级个人信息。这是最能体现"离线"价值、也最能被用户立刻理解的场景。
- **硬件最低要求**：**几乎不需要 LLM**。8GB 甚至 4GB 机器完全够。
- **差异化价值**：市面上有在线 OCR 网站，但"上传身份证到第三方服务器"本身就是风险。这是一个"用户愿意为此付费"且"免费云服务无法做"的场景。

---

#### S5 · 发票 / 报销单据批量整理

- **用户一句话**：「把这一个月的发票都整理成报销表」
- **流程步骤**：
  1. `[脚本]` 批量 OCR + 表格识别（Umi-OCR 已验证的 PaddleOCR/RapidOCR 双引擎路线）
  2. `[脚本]` 印章识别、金额/日期/开票人字段定位（固定版面 → 坐标模板）
  3. `[模型, schema约束]` 抽 `{金额, 日期, 销方, 税号, 类别: enum[餐饮,交通,办公,住宿,其他]}` —— 类别用 enum，消除了"分类幻觉"
  4. `[脚本]` 金额加总 + 交叉校验（合计 = 各行和，差值 > 0.01 元则报错重算）
  5. `[脚本]` 导出 Excel（带公式，透明可查）
- **为什么必须本地**：报销单含金额、商家、行程（等于行踪记录）。
- **硬件最低要求**：4B 可跑；**完全不用 LLM 也能跑通 80%**（用 OCR + 模板规则），这是很好的"降级路径"示范。

---

#### S6 · 论文 / 长文献精读助手（长文分段处理）

- **用户一句话**：「帮我把这篇论文读一下，讲讲它到底做了什么」
- **流程步骤**：
  1. `[脚本]` PDF 解析 + 章节切分（按标题层级）
  2. `[脚本]` **按章节而非按 token 切分**（避免 RoPE 中间退化）
  3. `[模型]` 逐节抽取：`{核心贡献, 使用方法, 数据集, 主要结果, 局限}`
  4. `[脚本]` 汇总 → 每节结论列表（结构化，可点击回跳原文）
  5. `[模型]` 基于汇总（而非全文）生成 300 字综述 —— **关键：不要把整篇论文塞进上下文**
  6. `[脚本]` 生成带页码引用的 Markdown 笔记
- **为什么必须本地**：未发表的研究数据、导师的评审意见、涉密课题。
- **硬件最低要求**：4B。**不适合**：一次性问答整篇 80 页论文 —— 必须在 UI 上明确说"分段精读，不做全文问答"。
- **诚实说明**：这个场景**不要承诺**"跟论文作者聊"级别的理解，只承诺"结构化的逐节摘要 + 带定位的引用"。

---

#### S7 · 会议录音转写与纪要

- **用户一句话**：「把这段录音整理成会议纪要」
- **流程步骤**：
  1. `[脚本]` whisper.cpp / faster-whisper 转写（内置 Silero VAD 跳过静音）
  2. `[脚本]` pyannote 说话人分离（可选，较重）
  3. `[模型, schema约束]` 抽 `{议题, 决策, 待办: [{事项, 负责人, 截止时间}], 悬而未决}` —— 负责人/时间抽取允许 `null`（**关键：schema 里必须允许 unknown，否则模型会编造负责人和日期**）
  4. `[脚本]` 校验：待办条数 > 决策条数 × 3 时告警（启发式异常检测）
  5. `[脚本]` 导出 Markdown 纪要 + 时间戳回链
- **为什么必须本地**：客户访谈、内部会议、法务取证 —— 音频是最高敏感度的媒体类型之一。
- **硬件最低要求**：whisper base/small 约 150MB，CPU 可跑（1 小时录音 CPU 约 10–15 分钟，GPU 约 5 分钟）；**LLM 侧 4B 可跑**。**但 8GB 机器同时跑 whisper + 4B LLM 会内存紧张** → 建议串行（先转写释放内存，再摘要）。
- **现实预期**：whisper 大模型在干净英文录音 WER <3%，中文口音/嘈杂环境明显下降，**人名和术语会错** —— UI 要提示"关键录音请保留原始音频"。

---

#### S8 · 长文改写 / 语气调整（邮件、汇报、朋友圈）

- **用户一句话**：「这段话帮我写得客气一点，别那么生硬」
- **流程步骤**：
  1. `[脚本]` 接收文本（粘贴/选中文本/文件）
  2. `[模型]` 改写（保留全部事实，只改表达）
  3. `[脚本]` **事实一致性校验**：抽取改写前后的数字/日期/人名/专有名词集合，diff 不一致则拒绝并回退
  4. `[脚本]` 提供 2–3 个风格候选（正式/友好/简短），并列展示
- **为什么必须本地**：邮件常含薪酬、内部评价、客户矛盾。**注意**：这个场景隐私价值相对弱，但**离线仍然有"断网可用 + 无 API 费 + 无内容被用于训练"的价值**。属于"高频低敏"场景，用来拉高日活。
- **硬件最低要求**：**1.7B–4B 足够**，这是最轻的场景，可在 4GB 机器上跑。
- **必须做的防幻觉**：第 3 步的事实一致性 diff 是这个场景的护城河 —— 大多数小模型改写时会"顺手优化"数字。

---

#### S9 · 表格数据问答（Excel 本地分析）

- **用户一句话**：「这个销售表里哪个地区最赚钱」
- **流程步骤**：
  1. `[脚本]` 读 xlsx（SheetJS / exceljs），识别表头、类型、数值列
  2. `[脚本]` **先用 pandas 算出候选指标**（各分组求和/均值/占比/同比）—— 模型不碰原始数据
  3. `[模型]` 把候选指标 + 表结构 → 自然语言回答（schema: `{答案, 涉及的行/列, 计算方式}`）
  4. `[脚本]` 校验：回答里出现的每个数字必须能在第 2 步的候选指标里找到（**数字白名单校验**）
  5. `[脚本]` 附上生成的图表（本地 matplotlib/echarts）
- **为什么必须本地**：财务、人事、销售数据。
- **硬件最低要求**：4B；**这个场景几乎不需要 LLM 计算**，LLM 只负责"把计算结果讲成人话"。
- **反面教训**：SheetAgent 论文明确指出，小模型在表格推理上"show high rates of improper function calls and inaccurate queries"，不适合直接操作表格 —— 所以必须"脚本算、模型说"。

---

#### S10 · 学习助手（错题本 / 知识点梳理 / 讲题）

- **用户一句话**：「这道题我不会，讲讲」
- **流程步骤**：
  1. `[脚本]` 读题（文本 or 拍照 OCR）
  2. `[模型]` 先给**提示**而非直接答案（prompt 约束 + 输出校验：必须包含"提示"字段才放行）
  3. `[模型, schema约束]` 抽 `{知识点, 解题思路步骤[], 易错点}` —— 知识点用本地教材目录做 enum/关键词约束
  4. `[脚本]` 写入本地错题本（SQLite），标签化
  5. `[脚本]` 每周生成复习清单（按遗忘曲线规则，不靠模型）
- **为什么必须本地**：学习数据 + 可能有未成年人。价值在于"断网可用"（自习室、地铁）和"不收费"。
- **硬件最低要求**：**1.7B–4B**；数学推导类需 8B（且效果有限，见下方"不适合"清单）。
- **必须有的机制**："先提示后答案"两级模式由脚本控制，不要靠 prompt 自觉。

---

#### S11 · 表格/长文翻译与本地校对

- **用户一句话**：「这段英文帮我翻译一下，顺便检查有没有语法错误」
- **流程步骤**：
  1. `[脚本]` 分段（按段落/表格单元格，长文分段避免上下文问题）
  2. `[模型]` 翻译（每段独立，携带前后 1 段作为上下文窗口）
  3. `[脚本]` **术语表一致性校验**：同一术语在全文的译法必须一致（维护本地 glossary，冲突则报告）
  4. `[模型]` 独立调用做语法检查（两个独立 prompt，互不参照，减少相关性偏差）
  5. `[脚本]` 导出双语对照
- **为什么必须本地**：合同、论文、内部文档的翻译不能上云；且离线可省 API 费。
- **硬件最低要求**：4B；**翻译是 4B 模型最稳的任务之一**（输出短、格式固定、不需要推理）。

---

#### S12 · 隐私体检 / 文件清理助手

- **用户一句话**：「帮我在这个文件夹里找出所有可能泄露身份信息的文件」
- **流程步骤**：
  1. `[脚本]` 遍历（用户选定目录，只读）
  2. `[脚本]` 规则匹配：文件名模式 + 内容正则（身份证号、手机号、银行卡号、护照号）+ 文件元数据（GPS EXIF）
  3. `[模型]` 对文本文件做语义级 PII 识别（用 Presidio 风格的实体识别，或小模型 NER）
  4. `[脚本]` 生成报告 + 一键批量脱敏（可选，输出到新目录）
- **为什么必须本地**：这本身就是"帮你保护隐私"的工具，云端处理等于把隐私交给云。
- **硬件最低要求**：规则部分 0 模型；语义部分 4B。
- **参考**：Presidio（本地 NER，340+ 实体类型，召回率约 85–92%）+ anonym.plus 桌面版（完全离线、加密本地 vault）是可参考的产品形态。**注意 Presidio 召回不是 100%**，UI 上不能写"完全脱敏"，要写"检测到 N 处疑似敏感信息，请人工复核"。

---

### 3.3 明确「看起来酷但不适合离线小模型」的场景

这些是社区里常见但**应该主动不做**的：

| 场景 | 为什么不适合 | 数据/理论依据 |
|---|---|---|
| **联网深度研究 / Deep Research** | 需要 web search + 多跳推理 + 长上下文 | RoPE 在 4K–8K 就退化到随机猜；多跳检索需要跨段整合，NIAH 式单点检索严重高估能力 |
| **自主编程 agent** | 需要长上下文 + 多步工具调用 + 错误恢复 | BFCL V4: Qwen3-8B 多轮 tool-call 仅 41.8%，3B 仅 4%；没有"任务完成"的可靠信号 |
| **实时视频理解 / 多模态流** | 需要视频模型 + 时序推理，8GB 跑不动 | 显存约束；VLM 量化后质量断崖 |
| **一次性读完 80 页论文并深度问答** | 长上下文陷阱 | "Lost in the middle" + 量化下 RoPE 相位漂移导致中间位置失效 |
| **复杂数学证明 / 代码调试多轮迭代** | 需要强推理链 | Qwen3 4B 工具任务 51.67% 且在两个任务中**编造了不存在的工具结果内容**（CrucibleMark 评测）—— 这直接否决了无人监督的 agent 用法 |
| **自动执行多步办公操作（订票、发邮件、改日程）** | 错误代价高 + 依赖可靠 tool-calling | AnythingLLM 官方明确劝小模型做 agent 层 |
| **高质量创意写作 / 长篇小说** | 需要长上下文连贯性 | 4B 模型在 8K 后"后半段开始偏离主题"（Qwen3-4B vs Llama3-8B 对比实测） |
| **作为"云端大模型的替代品"卖** | 期望管理失败 = 卸载 | 论坛常见劝退帖："别神话本地版 GPT-4，7B 够打草稿就够用" |

**一条通用判据（可以直接做成产品内的文案规则）**：

> 如果一个任务需要模型在 **4K token 以内的上下文**里完成，且输出是 **结构化或短文本**，它就适合本地小模型。
> 如果需要**超过 8K 上下文**、或需要**多步自主决策**、或需要**跨 3 次以上工具调用的链式推理**，它就不适合 —— 应该做成分段处理，或者明确引导用户用云端。

---

## 4. 「点击即用」的小白 UX 范式

### 4.1 现有产品的上手摩擦点

| 产品 | 上手路径 | 用户吐槽最多的环节 |
|---|---|---|
| **LM Studio** | 装 → Discover tab → 搜索模型 → 下载 → Load → 聊天（官方文档 4 步） | ① **模型选择困惑**：Discover 里几百个模型，用户不知道选哪个。官方教程只能给"按 VRAM 档位选"的建议（"在它标示能运行的版本中选最大的那个"）② **GPU Layers 滑块**：默认自动但经常没生效，用户看到 <5 tok/s 不知道要手动拉 ③ 不开源（HN 反复提的信任问题） |
| **Ollama** | `curl ... \| sh` → `ollama pull` → `ollama run` | ① **默认上下文只有 4096**，用户要手动改环境变量 ② **默认不用 GPU**（Windows 需下带 NVIDIA GPU 的安装包），用户装完跑在 CPU 上还不自知 ③ **默认模型目录在 C 盘**，14B 占 9GB 把 C 盘撑爆 ④ API 并非 100% OpenAI 兼容，某些参数不支持报错 |
| **Jan** | 装 → 自动下载默认模型 → 聊天（Quickstart 真的做到了零配置） | ① **模型导入路径**：内置 Hub 好用，但插件系统 + 手动导入路径增加了小白能感知的步骤（评价："Jan 的插件系统和手动模型导入路径增加了非技术用户能察觉的步骤"）② 与 Ollama/LM Studio 对接时踩 **CORS preflight OPTIONS** 报错（jan#5321，2025-06 至今未完全解决），错误信息"Failed to fetch models from Ollama"极具误导性 ③ **API Key 是必填字段**的误导设计 |
| **GPT4All** | 装 → 选内置列表模型 → 聊天（2 分钟） | ① 模型目录由 Nomic 策展，**不能像 LM Studio 那样浏览 Hugging Face** ② Windows 安装器报安全告警（证书签名问题）③ 不是 API 服务器，不适合接 agent 工作流 |
| **AnythingLLM** | 装 → 一键下载本地模型 → 工作区拖文档 → 问答 | ① **功能太重**：对只想聊天的人是"披着 ChatGPT 外壳的开发工具"（评价："界面基础、稳定性可疑、像开发工具而非商业应用"）② agent 功能在量化小模型上不可用（官方文档专门写了一页解释"为什么我的 agent 不调工具"）③ 大文件崩溃 |
| **Open WebUI** | Docker 部署 + Ollama | ① **要 Docker** —— 对小白是硬门槛 ② 功能过载 ③ 安全事件：2025-06 有报告攻击者利用配置错误的实例部署挖矿程序和信息窃取工具 |
| **Msty** | 装 → 指后端 | ① **闭源**（"你是在把文档、对话和 API key 交给一个闭源 app"）② 免费版不允许工作用途（商用需 $149/用户/年）③ 默认有遥测 |
| **各类 one-click 安装器（Pinokio 生态）** | 图标点击 | ① 依赖链地狱（Python 环境、版本冲突、CUDA 版本）② 无人负责的模型/节点版本漂移 |

**归纳起来，上手摩擦集中在 5 件事**：

1. **模型第一次下载**（体积、时间、来源、置信）
2. **模型选择**（几百个选项，无决策依据）
3. **不知道能干什么**（空聊天框 = 零价值感知）
4. **首次成功体验**（第一次回答慢/差 → 永久负面印象）
5. **静默降级**（跑在 CPU 上、上下文被截断、显存不足 → 用户只看到"很慢""很笨"，不知道原因）

### 4.2 四个关键摩擦的具体解决方案

#### 摩擦 1：模型首次下载

**问题**：模型文件 2–8GB，用户不知道要多久、会不会失败、失败了怎么办。

**方案**：
- **分档下载，不是全有全无**。提供三档，用户选（**或按硬件自动选，用户只确认**）：
  - 轻量档（~0.9GB）：Qwen3-1.7B Q4_K_M / Gemma 4 E2B —— 用于 S8 改写、S10 提示、S11 翻译、S4/S5 的规则部分。**这一档必须小到"用户不会放弃下载"**。
  - 标准档（~2.8GB）：Qwen3-4B / Gemma 4 E4B —— 默认，覆盖 90% 场景。
  - 增强档（~6GB）：Qwen3-8B —— 用户机器 ≥16GB 时提示可选。
- **下载前给确切数字**：LM Studio 的做法值得抄 —— 下载前就显示**这个模型在你的机器上能不能跑**、占用多大、预计下载时间（按当前网速实时估算）。
- **断点续传 + 后台下载 + 可暂停**。Windows 上用系统托盘进度条。
- **失败可恢复**：失败不清缓存，重试从断点开始。
- **首次启动即预取**：安装完成后后台静默开始下载标准档（用户可取消），用户填个人信息/注册的这段时间不浪费。
- **可选的"离线安装包"**：给企业/内网用户提供一个包含模型的完整离线包（类似 llamafile 的单文件分发思路），一键解压即用。

#### 摩擦 2：模型选择困惑

**问题**：模型商店是给极客的，不是给小白用户的。

**方案 —— 核心原则：小白永远不需要做模型选择，做"任务选择"**。

- **默认零选择**：应用自带**已验证的模型-场景组合**。用户看到的是「写邮件」「改简历」「读体检报告」这些任务卡片，不是模型名。
- **模型选择收进二级设置页**，且用**任务语言**而不是参数语言：
  - ❌ "Q4_K_M / 上下文 8192 / temperature 0.7 / GPU layers 42"
  - ✅ "更快（文件更小，质量略降）" / "更聪明（需要 16GB 内存）"
- **每个场景包在 manifest 里声明 `requires.minModelTier`**，编排层自动选配档位 → 场景卡上标"此功能需要 8GB 以上内存，你的电脑可以运行/建议升级"。
- **首次启动跑一次硬件体检**：读 RAM、GPU/VRAM（`nvidia-smi` / Apple unified memory）、CPU 核心数、磁盘可用空间 → 直接得出推荐档位，并展示一张"你的电脑 → 推荐配置"的图。**这一步消除了整个"选择"环节。**
- **给一张"三个模型的区别"的表，但默认选好**，用户可以改。就像手机预装运营商一样。

#### 摩擦 3：不知道能干什么

**问题**：空聊天框 + 通用模型 = 用户不知道边界，反而什么都试，什么都不满意。

**方案**：
- **首屏是任务卡，不是聊天框**。每张卡用一句人话 + 一个图标 + 一个耗时估计："把这段话改得更正式（~5 秒）"。
- **每个场景卡写清"能做什么/不能做什么"**（这既是 UX，也是 §3.3 的产品纪律）。例："简历定制：帮你改写措辞、按岗位打分。**不会**：编造你没做过的事。"
- **带样例输入**（"试试：把『明天下午三点开会』改成正式通知"），一键填入 —— 这是从"介绍功能"到"立刻成功"的最短路径。
- **上传区是第一公民**：用户拖进来一个 PDF，应用先扫本地已有场景，列出"这个文件可以用在：简历定制 / 合同审查 / 论文精读 / 票据整理"，**从文件反推场景**比从场景列表选更符合直觉。
- **不做通用聊天框的默认入口**（可作为"其他"折叠区）。这是与 LM Studio/Jan 的核心差异：**它们卖模型，你卖任务。**

#### 摩擦 4：首次成功体验

**问题**：第一次响应慢（模型冷启动 + prefill）或差（4B 模型答不好）→ 永久负面印象。

**方案**：
- **首启预热**：模型加载后立刻跑一次固定的小样本（预热的 token 会被 prefix cache 命中），让用户看到"正在准备"进度而不是卡死。冷启动阶段分解显示（读盘 → 载入显存 → 编译 shader → 预热），这四段在 NVMe 上合计可达 10–40 秒，**明确告知比假装快有用得多**。
- **保活**：Ollama 默认 5 分钟空闲卸载、LM Studio JIT 模型 60 分钟 TTL —— 都设成"应用运行期间永不卸载"，避免用户第二次用又等一遍。
- **首屏预置"30 秒内出结果"的任务**：选择"改写这段话"这类 4B 模型能一次做好的任务（几百 token 输入，输出 100–200 token），首 token 应在 1–2 秒内。
- **降低首屏的上下文长度**：不要一上来就塞 system prompt + 工具定义 + 长历史。工具定义对小模型是负担，首屏应该**零工具**。
- **首次成功后的"下一步建议"**：完成一个任务后立刻推荐下一个（"要不要顺便把结果导出成 Word？"），把单点成功变成习惯。
- **离线验证仪式**：提示用户在第一次成功后"断掉 Wi-Fi 再试一次"—— 有教程明确指出这是大多数非技术用户意识到"本地 AI 是真的"的那一刻。这是**极好的信任建设动作**，应该做成引导的一步。

### 4.3 一次性 vs 按需下载模型

**推荐：混合策略 —— 应用壳小而全，模型按需分档下载，首启预取默认档。**

| 方案 | 安装包 | 首启体验 | 判定 |
|---|---|---|---|
| **全内置**（安装包含 3GB 模型） | 3GB+ | 装完即用，零等待 | ❌ 下载完成率断崖。用户下载 3GB 的心理门槛 >> 下载 300MB + 之后点一次"下载标准模型（2.8GB）" |
| **完全按需**（壳不带任何模型） | ~10MB | 用户要自己找模型、认模型名 | ❌ 把"模型选择困惑"直接甩给小白 |
| ✅ **壳 + 首启预取默认档** | ~10MB + 模型另下 | 装完立刻后台预取，同时展示任务卡（模型未就绪时任务卡仍可见并可排队） | **推荐** |

**具体设计**：
1. 安装包 = 应用 + **推理引擎 sidecar**（llama.cpp 可执行文件，~30–80MB 跨平台）+ **无模型**。Tauri 2 安装包总计控制在 **100MB 以内**（含引擎）。
2. 首次启动：**自动硬件体检 → 推荐档位 → 立刻后台开始下载 → 同时展示任务卡**。
3. 下载不阻塞 UI：任务卡可点击，排队等模型就绪。
4. 提供"最小可用模式"：如果用户只有 4GB 内存/磁盘紧张，应用提供**纯规则模式**（S4 身份证、S5 发票的规则部分完全不需要 LLM），首次就能成功。
5. 场景包按需下载：内置 4 个最常用（简历/合同/改写/OCR），其余作为"场景市场"下载，每个场景包声明它需要的模型档位 —— **场景包和模型分离下载**，用户可能已有模型，不该重复下。

**为什么不能要求用户自装 Ollama**：
- Ollama 的默认上下文 4096、默认不用 GPU、模型目录占 C 盘、API 不完全兼容 —— 这些坑每一个都会变成"我们软件坏了"的工单。
- 用户预期是"装一个软件"，不是"装一个软件 + 装一个模型服务器 + 配置环境变量"。
- 结论：**推理引擎必须内置并由你的应用托管**（sidecar 进程，随应用启停，端口随机，应用内通信）。

### 4.4 桌面外壳选型

| 维度 | Electron | Tauri 2 | 判定 |
|---|---|---|---|
| 安装包 | 80–200MB（打包 Chromium） | **3–15MB**（用系统 WebView） | ✅ Tauri。8GB 老机器上，165MB vs 3.8MB 是 43 倍差距，直接影响下载完成率 |
| 空闲内存 | 100–400MB | **20–100MB** | ✅ Tauri。用户机器上同时要跑 4B 模型（~3GB），UI 占 300MB 是灾难 |
| 冷启动 | 1.5–3.0s | **0.3–0.8s** | ✅ Tauri |
| 生态 | 十年积累，最成熟 | 持续增长中，官方插件覆盖 dialog/notification/clipboard/autostart/tray | ⚠️ 如果团队纯 JS，Electron 上手更快 |
| 安全默认 | 需手动配 contextIsolation/sandbox/nodeIntegration | **默认 deny，capability 按窗口显式授权** | ✅ Tauri，对"第三方场景包"这类扩展机制至关重要 |
| 招聘 | JS 池最大（62.3% 开发者） | 需 Rust | ⚠️ 若团队已有 Rust/愿意学，Tauri 值得 |

**推荐 Tauri 2 + 一个小型 Rust sidecar（负责拉起 llama.cpp 子进程、管理模型文件、GPU 检测）**。原因：
1. 内存占用直接决定"8GB 机器能否同时跑 UI + 4B 模型"，这是本产品的生死线。
2. Tauri 的 capability 权限模型天然适合"第三方场景包"的分级授权。
3. 更新包小（几 MB），用户不会因为更新而流失。

**风险提示**：Tauri 用系统 WebView（Windows WebView2 / macOS WKWebView / Linux WebKitGTK），三引擎三套怪癖 —— 需要真机测试覆盖。若团队是纯 JS 且工期紧，Electron 也能跑通，但要在包体上做减法（去掉不必要的原生依赖、剥离 devDependencies）。

> **打包分发细节不在本报告范围**：代码签名与公证（macOS Developer ID + notarytool + stapling、Windows OV 签名与 Microsoft Store MSIX）、sidecar 二进制的签名坑、模型文件存放路径、自动更新清单格式、落地里程碑与风险登记册，全部见 [`offline-local-ai-desktop-architecture-report.md`](./offline-local-ai-desktop-architecture-report.md)。

---

## 5. 失败模式与信任建设

### 5.1 六种最常见的失望场景与产品层应对

#### ① 幻觉（编造事实）

**根因**：4B 模型的知识与推理能力有限；输出格式合法 ≠ 内容正确（*"a 7B model under a tight grammar will happily produce perfectly-formed nonsense"*）。

**产品层对策（从便宜到贵）：**
1. **让模型做它擅长的**：抽取（从给定文本抄）+ 改写（保事实）+ 分类（闭集）。**不让它做"根据我的知识回答"**。
2. **数字白名单校验**（S9）：回答中的每个数字必须来自脚本算出的候选集，否则拒绝输出。
3. **事实一致性 diff**（S8）：改写前后抽取事实集合比对，不一致则回退。
4. **证据锚定**：每个结论必须携带原文引用（字符偏移），UI 可点击跳回原文。**无法给出引用的结论不允许输出**（用 schema 强制 `evidence: string` 必填，且校验它确实是原文子串）。
5. **未知是合法答案**：schema 里必须有 `"unknown"` / `null` 选项。*"Nullable fields or an explicit 'unknown' enum member aren't optional niceties; they're the difference between missing data and fabricated data."*
6. **规则优先**：能用规则判定的（身份证校验位、金额加总、异常值）永远用规则。

#### ② 答非所问

**根因**：意图理解失败；路由错误；上下文丢失。

**对策：**
- **用户点选 > 模型分类**。主路径是任务卡点击，不是自然语言。
- LLM 分类必须带 `minConfidence`，低置信度 → 列出所有候选项让用户点，**不猜**。
- **每步显示"我现在在做什么"**（对应上面的 `title` 字段），用户随时能看出它跑偏了并一键终止。
- 场景包的 prompt 要**包含"不确定时说明"**的显式指令。

#### ③ 格式乱（Markdown 乱码、表格错位、代码块不闭合）

**根因**：小模型 JSON 输出的 content bleeding（`{"result":"Paris"}\n\nThe capital...`）、markdown fence 包裹、表格列数不齐。

**对策：**
- **约束解码兜底**：能传 schema 的地方一定传（Ollama `format` / llama.cpp GBNF / vLLM structured output）。这从根上消灭"JSON 不合法"。
- **三段式解析兜底**：直接解析 → 剥离 fence → 提取首个合法 JSON 块（因为不同推理后端的约束解码实现不一致，不能只依赖它）。
- **输出侧再规范化**：模型只输出结构化 JSON，**渲染由前端模板负责**（用固定模板渲染 Markdown/表格），不依赖模型自己输出完美的 Markdown。这是最有效的一条：**永远不要让模型输出你随后还要解析的富文本**。
- **schema 设计纪律**：扁平、无 oneOf、无递归、`additionalProperties: false`、字段描述写清楚（描述是模型在正确时机读到的指令）、推理字段在前结论在后。

#### ④ 速度慢

**根因与对策**（要把 TTFT 和 tok/s 分开诊断，这是两个不同问题）：

| 症状 | 根因 | 对策 |
|---|---|---|
| 按回车后等很久才出第一个字（TTFT 高） | prefill 阶段，受上下文长度/算力影响；或模型在 CPU 上 | 缩短上下文（把 num_ctx 降到实际需要，如 2048，KV Cache 直接减半）；确认模型在 GPU 上（`nvidia-smi` 看显存占用）；开 Flash Attention |
| 出字慢（tok/s 低） | decode 阶段，受显存带宽限制 | Q4_K_M 量化；减少上下文；GPU 层全卸载；减少输出长度 |
| 第一次慢，之后正常 | 模型被卸载 / 冷启动 | 保活（永不卸载）+ 启动预热 |
| 用久变慢 | 对话历史太长，每 token 重算 attention | 摘要压缩历史；限制轮数 |

**UI 层**：显示"预计 xx 秒"、显示实时 tok/s、显示"当前模型在你的电脑上以 CPU 运行，速度约 X tok/s（可关闭以加速）"。**把静默降级显式化是消除工单最有效的手段。**

#### ⑤ 显存/内存不足

**根因**：用户选了超配模型，或并发占用（UI + 模型 + OCR + embedding）。

**对策**：
- 安装后**必做硬件体检**，并**主动推荐档位**，而不是等用户下载完 6GB 模型才发现跑不动。
- 场景卡上标注"需要 16GB 内存"，8GB 机器上显示为灰色 + "你的电脑内存较小，此功能建议用 16GB 以上的电脑"—— **提前告知，而不是下载后崩溃**。
- **内存预算管理器**：并发限制（OCR 和 LLM 不并行）、模型卸载策略（空闲 10 分钟卸载超配模型）、embedding 模型常驻但可换更小的。
- **降级链**：4B → 1.7B → 纯规则。每一步都要有明确的用户可见提示（"已切换到快速模式，准确率略低"）。
- 显存不足时**给具体数字**：Q4_K_M 模型约需 0.55–0.7GB/十亿参数 + 上下文开销。

#### ⑥ 首次体验"很笨"

**根因**：用户期望云端大模型水平。

**对策 —— 期望管理是产品功能，不是免责声明**：
- **首屏显式说明**："本应用在你的电脑上离线运行，回答由本地小模型生成。它擅长：改写、摘要、抽取、翻译、分类。它不擅长：需要大量知识的开放问答、复杂推理、长文档深度理解。"
- **用"任务"语言而不是"AI"语言**：不说"AI 助手"，说"离线改写工具"。
- **给出可验证的成功**：每完成一个任务，附上"本次调用了哪个模型 / 处理了多少字 / 用时多久"—— 具体信息比笼统的免责声明更能建立信任。
- **对比锚点**：明确"这相当于把一台 3B 的模型放在你桌面上"。让用户有合理预期。
- **失败要有出路**：解析失败时提供"换个说法"（列出可用的场景卡）而不是只显示错误码。

### 5.2 信任建设的具体机制

| 机制 | 做法 | 依据 |
|---|---|---|
| **离线可视化** | 常驻状态条："● 完全离线运行 · 无网络请求 · 本地模型 Qwen3-4B"。提供"查看网络活动"的证明页（应始终为空） | 隐私是这个产品的唯一差异化，必须可见 |
| **数据流向可视化** | 每个结果显示"本次读取了哪些文件 / 哪几段文本被送入模型"，可展开原文 | Data Daily：区分"从记忆回答" / "读了片段" / "只检索到片段" |
| **证据锚定** | 每个结论可点击跳到原文位置 | 离线场景没有"更大模型兜底"，追溯性是唯一的质量保证 |
| **不确定性显式化** | 模型输出置信度；低置信度用不同样式标注；提供"我不知道"按钮 | FamiliaSync：诚实比全能更能建立信任 |
| **审计日志** | 本地 JSONL，记录每次运行的完整决策链；可导出给用户/医生/律师看 | 政务、医疗、法律场景的刚需 |
| **可验证的隔离** | 提供一个"断网测试"按钮，一键验证当前无外发行为 | 承诺需要被验证 |
| **不做的承诺** | 不宣传"替代 ChatGPT"，只宣传"你的文件不出本机，且不需要付费" | 避免期待落差 |

---

## 6. 架构蓝图建议

### 6.1 整体分层

> **注**：编排层用 **TypeScript**，与《离线本地 AI 桌面应用架构报告》§8.1 保持一致。编排层是**纯逻辑**（解释步骤图、路由分支、校验 schema），跑在 WebView 内、**零系统权限**；工具层与能力层的落地（Rust sidecar、沙箱、签名）见配套报告。分层图按"逻辑职责"划分，实际部署时 **UI 层与编排层同处 WebView**，二者之间不跨进程。

```
┌─────────────────────────────────────────────────────────┐
│  UI 层（Tauri 2 + React/TS，跑在 WebView 内）             │
│  任务卡首屏 · 场景工作台 · 结果/证据视图 · 设置        │
└──────────────────────┬──────────────────────────────────┘
                       │  IPC（capability 白名单）
┌──────────────────────▼──────────────────────────────────┐
│  场景包层（用户可扩展）                                   │
│  manifest.yaml · steps.yaml · prompts/ · schemas/ · hooks/ │
└──────────────────────┬──────────────────────────────────┘
┌──────────────────────▼──────────────────────────────────┐
│  编排层（自研，~2k 行 TS，纯逻辑，零系统权限）             │
│  Runner · NodeExecutor · Context · Checkpoint           │
│  Route（constrained enum）· ApprovalGate · Trace        │
│  ※ 模型不决定"下一步做什么"，只做节点内 NLP 与受限分支    │
└──────┬───────────────────────────────┬──────────────────┘
       │                               │
┌──────▼─────────────────┐   ┌─────────▼───────────────────┐
│  能力层（可复用积木）    │   │  工具层                      │
│  · LlmStep（生成/改写） │   │  · FileIO（范围受限）        │
│  · ExtractStep（抽取）  │   │  · OcrStep（PaddleOCR）      │
│  · ClassifyStep（分类） │   │  · TableStep（SheetJS）      │
│  · SummarizeStep        │   │  · ExportStep（docx/pdf/xlsx）│
│  · GuardStep（校验）    │   │  · PiiStep（Presidio风格）   │
└──────┬─────────────────┘   │  权限：safe/confirm/privileged│
       │                     │  ★ 默认 modelCallable:false     │
       │                     └─────────┬───────────────────┘
       │                               │ 经 IPC 调 Rust 能力层
┌──────▼───────────────────────────────▼──────────────────┐
│  模型层：LocalModelClient（OpenAI 兼容 / 约束解码）       │
│  llama.cpp sidecar（内置，随包分发）· GGUF · GBNF         │
│  嵌入模型：bge-small-zh-v1.5 / embeddinggemma-300m      │
│  向量库：sqlite-vec（本地文件）                          │
└─────────────────────────────────────────────────────────┘
```

**关键边界**：
1. **编排层 → 工具层** 的调用是**唯一**的副作用入口，全部经过 IPC 与 Rust 侧的 capability gate + permission broker；模型永远不直接触达工具。
2. **编排层 → 模型层** 的调用是纯 HTTP，且端点是应用自托管的 localhost（随机端口 + 随机 api-key）。
3. **约束解码发生在模型层**（llama.cpp GBNF），**语义校验发生在编排层**（schema 校验 + 有限重试 + `unknown` 合法值）。两层职责不可合并。

### 6.2 核心抽象伪代码（完整版）

```typescript
// ============================================================
// 1) 模型访问层 —— 唯一允许触碰模型的代码
// ============================================================

export type JSONSchema = Record<string, any>;

export interface CompleteOptions {
  system?: string;
  prompt: string;
  schema?: JSONSchema;          // 提供则启用约束解码
  temperature?: number;          // 默认 0.2
  maxTokens?: number;
  reasoningBudget?: number;
  signal?: AbortSignal;
}

export interface CompleteResult {
  text: string;
  raw: string;
  inputTokens: number;
  outputTokens: number;
  truncated: boolean;
  ms: number;
}

export interface LocalModelClient {
  complete(opts: CompleteOptions): Promise<CompleteResult>;
  /** 约束解码下返回已校验对象；失败抛 SchemaError */
  structured<T>(opts: CompleteOptions & { schema: JSONSchema }): Promise<{ value: T; raw: string; ms: number }>;
  health(): Promise<{ ok: boolean; model: string; tier: ModelTier; backend: string; gpu: string }>;
}

export type ModelTier = 'tiny' | 'small' | 'medium';

// 后端实现要点（伪代码）
export function createLlamaCppClient(cfg: {
  endpoint: string;             // http://127.0.0.1:<random>/v1
  model: string;                // 实际 GGUF 路径
  tier: ModelTier;
}): LocalModelClient {
  const buildRequest = (o: CompleteOptions) => {
    const body: any = {
      model: cfg.model,
      messages: [
        ...(o.system ? [{ role: 'system', content: o.system }] : []),
        { role: 'user', content: o.prompt },
      ],
      temperature: o.temperature ?? 0.2,
      max_tokens: o.maxTokens ?? 1024,
      stream: false,
    };
    if (o.schema) {
      // Ollama: format 直接吃 JSON Schema；llama.cpp: 转 GBNF
      body.format = o.schema;
      // 或 body.grammar = jsonSchemaToGbnf(o.schema)
    }
    return body;
  };

  return {
    async complete(o) { /* fetch + 计时 + 解析 usage */ },
    async structured(o) {
      const res = await this.complete(o);
      const parsed = parseLenientJson(res.raw);   // 三层解析兜底
      const v = validateAgainstSchema(parsed, o.schema);
      if (!v.ok) throw new SchemaError(v.errors, res.raw);
      return { value: v.value, raw: res.raw, ms: res.ms };
    },
    async health() { /* GET /v1/models + 探测 tier */ },
  };
}

// ============================================================
// 2) 校验与重试 —— 每个 LLM 步骤的通用包装
// ============================================================

export interface ValidationResult<T> { ok: boolean; value?: T; errors: string[]; }

export async function runLlmStep<T>(
  ctx: RunContext,
  node: LlmNode,
  input: Record<string, unknown>
): Promise<{ value: T; degraded: boolean }> {
  const maxRetries = node.retries ?? 2;
  let lastErrors: string[] = [];

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const prompt = renderPrompt(node.prompt, { ...input, ...ctx.vars });
    const res = await ctx.llm.complete({
      system: node.system,
      prompt,
      schema: node.schema,
      temperature: node.temperature ?? 0.2,
      maxTokens: node.maxTokens,
      reasoningBudget: node.reasoningBudget,
      signal: ctx.cancelSignal,
    });

    const parsed = parseLenientJson(res.raw);
    const v = validateAgainstSchema(parsed, node.schema);
    if (v.ok) {
      ctx.trace.record({ node: node.id, attempt, ms: res.ms, ok: true, tokens: res.outputTokens });
      return { value: v.value as T, degraded: false };
    }

    lastErrors = v.errors;
    ctx.trace.record({ node: node.id, attempt, ms: res.ms, ok: false, errors: v.errors });

    // 把具体错误回灌，让模型自我纠正（pydantic 经验）
    // 注意：重试上限 2 —— 第 3 次失败说明 schema/prompt 本身有问题
  }

  // 降级链
  if (node.fallback) {
    ctx.trace.record({ node: node.id, degraded: true, reason: lastErrors });
    ctx.notifyUser(`「${node.title}」的标准处理未通过校验，已切换到${node.fallback.label}`);
    return { value: await node.fallback.run(ctx, input, lastErrors), degraded: true };
  }
  throw new StepFailed(node.id, lastErrors);
}

// ============================================================
// 3) 工具层 —— 注册、校验、权限
// ============================================================

export type RiskLevel = 'safe' | 'confirm' | 'privileged';

export interface ToolSpec {
  name: string;
  description: string;
  params: JSONSchema;
  risk: RiskLevel;
  scope?: { roots: string[]; allowWrite: boolean; allowDelete: boolean };
  modelCallable: boolean;        // 默认 false
}

export class ToolRegistry {
  private tools = new Map<string, { spec: ToolSpec; impl: Function }>();
  private grants = new Map<string, Grant>();     // 用户授权记录

  register(spec: ToolSpec, impl: Function) { this.tools.set(spec.name, { spec, impl }); }

  /** 节点级最小可见性：只有显式允许 modelCallable 且该节点在白名单里才可见 */
  visibleTo(nodeId: string): ToolSpec[] {
    return [...this.tools.values()]
      .filter(t => t.spec.modelCallable && NODE_TOOL_ALLOWLIST[nodeId]?.includes(t.spec.name))
      .map(t => t.spec);
  }

  async invoke(name: string, args: unknown, ctx: RunContext) {
    const entry = this.tools.get(name);
    if (!entry) throw new Error(`unknown tool: ${name}`);

    // 1) 参数校验（防御性：即使约束解码保证过，也再校验一次）
    const v = validateAgainstSchema(args, entry.spec.params);
    if (!v.ok) throw new ToolArgError(name, v.errors);

    // 2) 范围校验
    if (entry.spec.scope) enforceScope(entry.spec, args, ctx);

    // 3) 权限门
    if (entry.spec.risk === 'confirm' || entry.spec.risk === 'privileged') {
      const grant = this.grants.get(name);
      if (!grant?.approvedForCurrentCall) {
        const decision = await ctx.raiseApproval({
          tool: name,
          args,
          risk: entry.spec.risk,
          preview: await renderPreview(entry.spec, args, ctx),
        });
        if (decision !== 'approve') throw new ApprovalDenied(name);
      }
    }

    // 4) 执行 + 追踪
    const t0 = performance.now();
    const out = await entry.impl(args, ctx);
    ctx.trace.record({ tool: name, ms: performance.now() - t0, argsHash: hash(args) });
    return out;
  }
}

// ============================================================
// 4) 编排层 —— Runner
// ============================================================

export class ScenarioRunner {
  constructor(
    private pack: ScenarioPack,
    private ctx: RunContext,
    private tools: ToolRegistry
  ) {}

  async run(entryInput: Record<string, unknown>): Promise<RunResult> {
    const g = new Graph(this.pack.steps);
    let nodeId = this.pack.steps.entry;
    this.ctx.vars = { ...entryInput };
    let steps = 0;
    const MAX_STEPS = 64;                    // 硬上限：防止任何循环失控

    while (nodeId) {
      if (++steps > MAX_STEPS) {
        await this.ctx.raiseApproval({
          tool: '__abort__',
          args: {},
          risk: 'privileged',
          preview: '此流程执行步数异常，已中止。请联系反馈。',
        });
        throw new AbortReason('max_steps_exceeded');
      }

      const node = g.node(nodeId);
      this.ctx.notifyStep(node.title);        // UI 显示"我现在在做什么"

      switch (node.kind) {
        case 'script': {
          this.ctx.vars[node.id] = await node.run(this.ctx);
          break;
        }
        case 'llm': {
          const { value, degraded } = await runLlmStep(this.ctx, node, this.ctx.vars);
          this.ctx.vars[node.id] = value;
          if (degraded) this.ctx.vars[`${node.id}__degraded`] = true;
          break;
        }
        case 'route': {
          const { branch, confidence, reason } = await this.route(node, this.ctx);
          this.ctx.vars[`${node.id}__decision`] = { branch, confidence, reason };
          if (confidence < node.route!.minConfidence) {
            nodeId = node.route!.fallback;     // 低置信度 → 让用户选，而不是猜
            break;
          }
          nodeId = node.route!.branches[branch];
          break;
        }
        case 'parallel': {
          const results = await Promise.all(
            node.parallel!.tasks.map(t => this.runSub(t, this.ctx))
          );
          this.ctx.vars[node.id] = results;
          break;
        }
        case 'gate': {
          const pass = await node.gate!(this.ctx);
          if (!pass.ok) {
            this.ctx.vars[node.id] = pass;
            nodeId = node.onFail ?? g.next(node.id);
            break;
          }
          this.ctx.vars[node.id] = pass;
          break;
        }
        case 'human': {
          const choice = await this.ctx.raiseApproval({
            tool: '__ask_user__',
            args: {},
            risk: 'confirm',
            preview: node.human!.prompt,
            choices: node.human!.choices,
          });
          this.ctx.vars[node.id] = choice;
          break;
        }
      }
      nodeId = g.next(nodeId, this.ctx.vars);
    }

    return { outputs: this.ctx.vars, trace: this.ctx.trace };
  }

  /** 受限自主的唯一实现：constrained enum + 置信度门槛 */
  private async route(node: Node, ctx: RunContext) {
    const r = await ctx.llm.structured<{ branch: string; confidence: number; reason: string }>({
      system: ROUTE_SYSTEM_PROMPT,
      prompt: renderPrompt(node.route!.prompt, ctx.vars),
      schema: node.route!.schema,     // branch 是 enum → 模型无法发明分支
      temperature: 0,
      maxTokens: 128,
    });
    return r.value;
  }
}

// ============================================================
// 5) 审批挂起与恢复（不依赖进程常驻）
// ============================================================

export interface Checkpoint {
  runId: string;
  scenarioId: string;
  scenarioVersion: string;
  vars: Record<string, unknown>;
  pendingApproval?: {
    tool: string;
    args: unknown;
    preview: string;
    choices?: string[];
  };
  tracePath: string;
  promptHashes: Record<string, string>;   // 检测场景包版本变更
}

export async function resumeFromCheckpoint(
  cp: Checkpoint,
  decision: string,
  pack: ScenarioPack,
  tools: ToolRegistry
): Promise<RunResult> {
  // 版本漂移检测：prompt 变了就提示用户是否重跑
  const drift = detectDrift(cp.promptHashes, pack);
  if (drift.length) throw new VersionDrift(drift);

  const ctx = makeContext({ ...cp.vars, __approval: decision });
  const runner = new ScenarioRunner(pack, ctx, tools);
  return runner.run({});
}
```

### 6.3 场景包 Manifest JSON Schema 示例

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://your-domain/schema/scenario-manifest-v1.json",
  "title": "ScenarioPack Manifest",
  "type": "object",
  "required": ["id", "version", "name", "description", "category", "requires", "permissions", "steps"],
  "additionalProperties": false,
  "properties": {
    "id": { "type": "string", "pattern": "^[a-z][a-z0-9-]{2,40}$" },
    "version": { "type": "string", "pattern": "^\\d+\\.\\d+\\.\\d+$" },
    "name": { "type": "string", "description": "UI 展示的中文名，如「简历定制」" },
    "description": {
      "type": "string",
      "maxLength": 200,
      "description": "渐进式披露用的短描述，仅在启动时载入。必须写清「能做什么」和「不能做什么」"
    },
    "triggers": {
      "type": "array",
      "items": { "type": "string" },
      "maxItems": 30,
      "description": "脚本层匹配的触发词/同义句"
    },
    "category": { "enum": ["student", "office", "senior", "legal", "health", "personal"] },
    "icon": { "type": "string" },
    "sampleInputs": {
      "type": "array",
      "items": { "type": "string" },
      "maxItems": 5,
      "description": "首屏一键填入的样例"
    },
    "source": { "enum": ["builtin", "bundled-extra", "community", "user"] },
    "signature": { "type": "string", "description": "community/user 来源必填" },

    "requires": {
      "type": "object",
      "required": ["minModelTier", "minRamGB", "structuredOutput"],
      "additionalProperties": false,
      "properties": {
        "minModelTier": { "enum": ["tiny", "small", "medium"] },
        "minRamGB": { "type": "number", "minimum": 2, "maximum": 64 },
        "structuredOutput": { "type": "boolean" },
        "optional": { "type": "boolean", "default": false }
      }
    },

    "modelRoles": {
      "type": "object",
      "description": "步骤角色 → 模型档位。缺省用 requires.minModelTier",
      "additionalProperties": { "enum": ["tiny", "small", "medium"] }
    },

    "permissions": {
      "type": "object",
      "required": ["reads", "writes", "network"],
      "additionalProperties": false,
      "properties": {
        "reads": { "enum": ["none", "scoped", "user-selected", "whole-folder"] },
        "writes": { "enum": ["none", "scoped", "user-selected"] },
        "network": { "enum": ["never", "optional"] },
        "clipboard": { "type": "boolean" },
        "inputKinds": {
          "type": "array",
          "items": { "enum": ["pdf", "image", "docx", "xlsx", "csv", "txt", "md", "audio"] }
        }
      }
    },

    "steps": {
      "type": "object",
      "required": ["entry", "nodes", "edges"],
      "additionalProperties": false,
      "properties": {
        "entry": { "type": "string" },
        "nodes": {
          "type": "array",
          "minItems": 1,
          "items": {
            "type": "object",
            "required": ["id", "kind", "title"],
            "additionalProperties": false,
            "properties": {
              "id": { "type": "string" },
              "kind": { "enum": ["script", "llm", "route", "parallel", "gate", "human"] },
              "title": { "type": "string", "description": "UI 显示的中文步骤名" },
              "dependsOn": { "type": "array", "items": { "type": "string" } },
              "prompt": { "type": "string", "description": "prompts/ 目录下的模板名" },
              "vars": { "type": "object", "description": "模板变量映射" },
              "schema": { "type": "string", "description": "schemas/ 下的 schema 文件名" },
              "retries": { "type": "number", "minimum": 0, "maximum": 3, "default": 2 },
              "temperature": { "type": "number", "minimum": 0, "maximum": 1 },
              "maxTokens": { "type": "number" },
              "reasoningBudget": { "type": "number" },
              "fallback": {
                "type": "object",
                "additionalProperties": false,
                "properties": {
                  "label": { "type": "string" },
                  "mode": { "enum": ["smallerModel", "ruleBased", "askUser", "skip"] }
                }
              },
              "minConfidence": { "type": "number", "minimum": 0, "maximum": 1 },
              "branches": { "type": "object", "additionalProperties": { "type": "string" } },
              "fallbackBranch": { "type": "string" },
              "tools": {
                "type": "array",
                "items": { "type": "string" },
                "description": "该节点可调用的工具（最小授权）"
              },
              "choices": { "type": "array", "items": { "type": "string" } }
            }
          }
        },
        "edges": {
          "type": "array",
          "items": {
            "type": "object",
            "required": ["from", "to"],
            "additionalProperties": false,
            "properties": {
              "from": { "type": "string" },
              "to": { "type": "string" },
              "when": { "type": "string", "description": "取自 ctx.vars 的条件表达式" }
            }
          }
        }
      }
    }
  }
}
```

**一个真实的 manifest 示例（简历定制，`resume-tailor`）：**

```yaml
id: resume-tailor
version: 1.0.0
name: 简历定制
description: 按目标岗位改写简历措辞并给出 ATS 匹配度。不会编造你没做过的事，不会替你投递。
triggers: ["简历", "投递", "岗位", "JD", "求职", "简历优化"]
category: office
icon: resume
sampleInputs:
  - "帮我把简历改一下，投这个岗位"
source: builtin

requires:
  minModelTier: small        # 4B
  minRamGB: 8
  structuredOutput: true
modelRoles:
  extract: small
  rewrite: small
  verify: tiny              # 校验用 1.7B 即可

permissions:
  reads: user-selected      # 用户选文件夹
  writes: user-selected
  network: never
  clipboard: true
  inputKinds: ["pdf", "docx", "txt", "image"]

steps:
  entry: parse_resume
  nodes:
    - id: parse_resume
      kind: script
      title: 读取简历文件
    - id: segment_resume
      kind: script
      title: 切分简历段落
    - id: extract_jd
      kind: llm
      title: 提取岗位要求
      prompt: extract-jd
      schema: jd-fields
      retries: 2
      temperature: 0
    - id: ats_score
      kind: script
      title: 计算岗位匹配度
    - id: rewrite_projects
      kind: llm
      title: 按岗位改写项目经历
      prompt: rewrite-projects
      schema: rewritten-projects
      retries: 2
      temperature: 0.3
      fallback: { label: "原文呈现（不改写）", mode: "ruleBased" }
    - id: verify_facts
      kind: gate
      title: 核对事实一致性
    - id: export
      kind: script
      title: 导出简历文件
      tools: ["export_docx", "export_pdf", "write_file"]
  edges:
    - { from: parse_resume, to: segment_resume }
    - { from: segment_resume, to: extract_jd }
    - { from: extract_jd, to: ats_score }
    - { from: ats_score, to: rewrite_projects }
    - { from: rewrite_projects, to: verify_facts }
    - { from: verify_facts, to: export }
```

### 6.4 端到端场景完整调用时序（S1 简历定制）

以用户拖入 `简历.pdf` + `岗位描述.txt`，点击「帮我改一下，投这个岗位」为例：

```
用户                UI                Runner            能力层(脚本)        模型层(llama.cpp)
 │                   │                  │                    │                   │
 │ 拖入2个文件        │                  │                    │                   │
 │──────────────────▶│ 调 hardwareScan()│                    │                   │
 │                   │─────────────────▶│                    │                   │
 │                   │                  │  读RAM/VRAM/CPU    │                   │
 │                   │                  │───────────────────▶│                   │
 │                   │                  │  {ram:8GB, gpu:null, tier:'small'}  │
 │                   │◀─────────────────│                    │                   │
 │                   │ 查表选模型档位 → 场景卡显示「需要 8GB 内存 ✓」          │
 │                   │                  │                    │                   │
 │ 点击「简历定制」   │                  │                    │                   │
 │──────────────────▶│ 匹配触发词 → 命中 resume-tailor（脚本层，未调模型）      │
 │                   │─────────────────▶│                    │                   │
 │                   │                  │ 加载 pack（渐进式披露第二段）         │
 │                   │                  │ 建 RunContext + Checkpoint            │
 │                   │                  │ 拉起/复用 llama.cpp sidecar           │
 │                   │                  │──────────────────────────────────▶│ 加载 Qwen3-4B Q4
 │                   │                  │                                    │ (预热，~15s)
 │                   │ 步骤条："读取简历文件"                              │
 │                   │                  │  node: parse_resume                 │
 │                   │                  │───────────────────▶│ pypdf 抽取文本    │
 │                   │                  │                    │ 失败→OCR(Paddle) │
 │                   │                  │◀───────────────────│ {raw: "...", lines:[...]} │
 │                   │                  │  node: segment_resume               │
 │                   │                  │───────────────────▶│ 规则切分4段      │
 │                   │                  │◀───────────────────│ {edu, exp, proj, skill}
 │                   │                  │                                    │
 │                   │ 步骤条："提取岗位要求"                              │
 │                   │                  │  node: extract_jd (llm, schema约束)  │
 │                   │                  │──────────────────────────────────▶│ prompt+schema
 │                   │                  │                                    │ GBNF 约束解码
 │                   │                  │                                    │ 生成 JSON
 │                   │                  │◀──────────────────────────────────│ {skills:[...], seniority:"mid",
 │                   │                  │   校验 schema ✓ 记录 trace          │  must_haves:[...], gaps:[...]}
 │                   │                  │                                    │
 │                   │ 步骤条："计算匹配度"                                │
 │                   │                  │  node: ats_score (script)            │
 │                   │                  │───────────────────▶│ 关键词覆盖/硬技能/  │
 │                   │                  │                    │ 章节结构/量化/格式 │
 │                   │                  │                    │ → score: 62/100  │
 │                   │                  │◀───────────────────│ + 缺失项清单      │
 │                   │                  │                                    │
 │                   │ 步骤条："改写项目经历"                              │
 │                   │                  │  node: rewrite_projects             │
 │                   │                  │──────────────────────────────────▶│ prompt+schema
 │                   │                  │                                    │ 约束解码
 │                   │                  │◀──────────────────────────────────│ {projects:[{original, rewritten, ...}]}
 │                   │                  │   schema ✓                          │
 │                   │                  │                                    │
 │                   │ 步骤条："核对事实一致性"                             │
 │                   │                  │  node: verify_facts (gate, 纯脚本)    │
 │                   │                  │───────────────────▶│ 抽取改写前后      │
 │                   │                  │                    │ 数字/日期/人名    │
 │                   │                  │                    │ 集合并 diff       │
 │                   │                  │                    │ → 不一致项 1 处  │
 │                   │                  │◀───────────────────│ {ok:false, item:"3年→5年"}
 │                   │                  │   触发：回灌错误，重写（attempt 2）    │
 │                   │                  │──────────────────────────────────▶│ 修正后重写
 │                   │                  │◀──────────────────────────────────│ diff ok ✓
 │                   │                  │                                    │
 │                   │ 步骤条："导出" → 弹确认框                          │
 │                   │  预览：将要写入 resume_tailored.docx                │
 │                   │  确认 ◉ 覆盖原文件 / ○ 另存为 / ○ 取消              │
 │◀──────────────────│                  │  写入 Checkpoint.pendingApproval     │
 │  点「另存为」      │─────────────────▶│  恢复 → ToolRegistry.invoke(export) │
 │                   │                  │  → scope 校验（必须在用户选定目录内）│
 │                   │                  │  → 写入 → trace 记录                │
 │◀──────────────────│ 结果页：                                          │
 │  匹配度 62→78     │                  │                                    │
 │  [查看改写对照]    │                  │                                    │
 │  [原文定位]        │                  │                                    │
 │  [导出 Word/PDF]   │                  │                                    │
 │  ● 完全离线，无网络请求                  │
```

**关键观察点**：
1. **模型只被调用了 3 次**（JD 抽取、项目改写、重写修正）。其余全是脚本。
2. **模型的每次输出都有 schema 约束**（GBNF 约束解码），不需要正则兜底 JSON 解析。
3. **第 5 步的 gate 是纯代码**，它捕获了模型编造的数字（"3年→5年"）并触发了重写。**这是"事实一致性由脚本保证"的具体体现** —— 如果这里靠模型自查，小模型几乎必然漏。
4. **审批发生在写文件前**，展示的是"将要做什么 + 对哪些文件"。
5. **全程零网络请求**，且 UI 底部有可验证的离线状态条。

### 6.5 关键工程指标（建议写进验收标准）

| 指标 | 目标 | 依据 |
|---|---|---|
| 单次模型调用延迟（4B Q4，8GB CPU，输入 500 token） | TTFT < 2s，生成 ≥ 15 tok/s | Phi-4-mini 3.8B 在 8GB 机器 CPU 上 15–25 tok/s；Qwen3-4B ~22 tok/s |
| 约束解码开销 | < 10% 延迟增加 | CPU 1–3%，Metal 3–8% |
| 结构化输出解析失败率 | < 0.5% | 有约束解码时语法失败应当为 0；>0.5% 说明后端未生效 |
| schema 校验重试率 | < 5% | 超过 5% 是 schema 设计不当的早期信号 |
| 安装包大小 | < 100MB（含 llama.cpp sidecar） | Tauri 2: 3–15MB + sidecar 30–80MB |
| 应用空闲内存 | < 100MB | Tauri 2: 20–100MB（Electron 会是 100–400MB，直接吃掉模型的预算） |
| 冷启动到可交互 | < 2s（模型已下载） | Tauri 冷启动 0.3–0.8s |
| 首启后首次成功结果 | < 60s（含模型下载的最快档） | 轻量档 ~0.9GB |
| 场景包安装体积 | < 5MB（不含模型） | 场景包与模型分离 |

---

## 7. 结论与下一步建议

### 明确的技术决策（可直接写入 ADR）

1. **架构模式**：固定 workflow + 受限分支（constrained enum routing）。不采用完全自主 agent。**依据**：BFCL V4 多轮 tool-call 数据（Qwen3-8B 41.8% / 3B 4.0%）+ AnythingLLM 官方对小模型 agent 层的劝退 + RoPE 在 4K–8K 的位置编码退化。
2. **编排层自研**（TypeScript，~2k 行，跑在 WebView 内、零系统权限）。**依据**：框架依赖重量（CrewAI 720MB/143 包）与"一个 exe 分发给小白"的目标直接冲突；框架的自主编排能力恰好是小模型最弱的部分；编排层是纯逻辑、不需要 Rust 的能力，Rust 只写能力层（sidecar 托管 / 沙箱 / 签名）。
3. **结构化输出靠约束解码**（GBNF / Ollama `format`），不靠 prompt 祈祷。**依据**：语法合法性可被完全消除；语义正确性靠"规则校验 + 重试≤2 + unknown 合法"补足。
4. **外壳 Tauri 2 + 内置 llama.cpp sidecar**。**依据**：8GB 机器上 UI 内存占用与模型内存预算直接竞争（Electron 150–400MB vs Tauri 20–100MB）。
5. **场景包用声明式 manifest + 受控 hook**，采用 Agent Skills 的渐进式披露。**依据**：50 个场景包不能全量载入上下文；小白不能写代码；第三方代码必须有沙箱边界。
6. **场景清单聚焦隐私敏感 + 可枚举 + 短上下文**。**依据**：小模型的可信能力边界是"抽取/改写/分类/摘要/格式化"；简历、病历、合同、证件、票据、论文是这些能力的高价值载体，且天然有隐私支付意愿。
7. **工具默认不可被模型调用**（`modelCallable: false`），工具由固定步骤调用，模型只在 `route` 节点内于声明的 enum 分支中选择，低于 `minConfidence` 时让用户选。**依据**：这是把"模型不擅长的事"从架构层彻底移出的唯一可靠方式。

### 建议的推进顺序

| 阶段 | 目标 | 交付 |
|---|---|---|
| **P0（4 周）** | 跑通"脚本 + 受约束模型 + 任务卡"最小闭环 | 硬件体检 → 档位推荐 → 下载轻量模型 → 3 个场景卡（改写 S8 / 身份证 S4 / 简历 S1）→ 结果带证据定位 |
| **P1（6 周）** | 场景包机制成型 + 审批/挂起 | manifest schema + 渐进式披露 + ToolRegistry + Checkpoint + 审批 UI + 离线状态条 |
| **P2（8 周）** | 扩场景 + 信任机制 | 合同 S3 / 论文 S6 / 表格 S9 / 票据 S5 + 事实一致性 diff + 数字白名单 + 断网验证 |
| **P3** | 生态 | 场景包签名与市场 + 第三方包安全检查表 + 硬件适配矩阵扩展 |

### 三个需要产品负责人亲自拍板的问题

1. **商业模式的隐私张力**：产品卖点是"数据不出本机"，但如果未来引入可选的云模型（Jan 就是把本地和云模型放在同一个选择器里），会削弱核心叙事。建议：**云端能力做成独立的、默认关闭的、明确标注的"进阶"模块**，并且 UI 上永远显示当前请求走的是本地还是云。
2. **模型由谁解决**：是内置下载源（需要自建镜像，模型分发有版权与合规成本）还是引导用户用 Ollama/LM Studio？**强烈建议前者** —— 用户吐槽 Ollama 的那些点（默认 4096 上下文、默认不用 GPU、C 盘占满）每一个都会变成你的工单。
3. **场景包的第三方开放节奏**：建议 **P0/P1 阶段只支持内置 + 用户自写**，等 P3 再开放社区分发。因为第三方包的安全审查（Anthropic 的风险分级表）需要基础设施支撑（签名、静态扫描、沙箱运行），早期开放会毁掉信任。

---

### 主要参考来源

**架构与模式**
- Anthropic, [Building effective agents](https://www.anthropic.com/engineering/building-effective-agents)（2024-12，2026 更新版：Building Effective AI Agents）
- AgentRQ, [Autonomous Agents vs. Agentic Workflows](https://agentrq.com/blog/autonomous-agents-vs-agentic-workflows-the-real-difference)
- Gurkan Ozkan, [The Hidden Cost of 'Agentic' AI](https://www.linkedin.com/pulse/hidden-cost-agentic-ai-tale-two-architectures-gurkan-ozkan-xkbqf)
- ZOOZ Engineering, [LangGraph is Not a True Agentic Framework](https://engineering.zooz.com/@saeedhajebi/langgraph-is-not-a-true-agentic-framework-3f010c780857)

**小模型能力边界**
- Berkeley Function Calling Leaderboard V4（经 [Promptise: Small Local Models for Tool Calling](https://www.promptise.com/guides/view/small-local-models-tool-calling) 转引，2026-04-12 更新）
- AnythingLLM 官方文档, [Why is my AI Agent not using tools!](https://github.com/Mintplex-Labs/anythingllm-docs/blob/69488126f2fef4c4ff95d49cba552bf4dff0acd5/pages/agent-not-using-tools.mdx)
- [InsiderLLM, The Local AI Complexity Cliff](https://insiderllm.com/blog/local-ai-complexity-cliff/)
- [CrucibleMark, Qwen3 4B 评测报告](https://www.cruciblemark.com/reports/qwen3-4b/review/)（tool-use 编造工具结果，触发 hallucination cap）
- [RoPE 位置编码缺陷分析（paper 2605.15514）](https://xiejiayun.github.io/post/paper-2605.15514)
- [128k 上下文幻觉与"迷失在中间"测试](https://ai.lzw.me/best-blogs/article/061f3e5bf6)

**结构化输出**
- [selfhostindex, Structured Output From LLMs](https://selfhostindex.com/blog/structured-output-llms)（三层阶梯、schema 设计纪律、重试上限）
- [Sapirex, Ollama Structured Outputs with Pydantic](https://sapirex.com/en/building-reliable-local-llm-agent-pipelines-ollama-structured-outputs-and-pydantic-type-enforcement-workflows)
- [D-Central, Grammar-Constrained Decoding](https://d-central.tech/mining-glossary/grammar-constrained-decoding)

**框架对比**
- [Cynoteck, LangChain vs AutoGen vs CrewAI](https://www.cynoteck.com/blog-post/langchain-vs-autogen-vs-crewai-framework-guide)（2026-10-14 安装体积实测）
- [AgentMail, 9 Best AI Agent Frameworks 2026](https://agentmail.to/blog/best-ai-agent-frameworks-2026)（7 月实测）
- [Microsoft Agent Framework 1.0 GA](https://niteagent.com/blog/microsoft-agent-framework-v1-production-guide)（2026-04-03）
- [Microsoft Learn, Phi Silica](https://learn.microsoft.com/en-us/windows/ai/apis/phi-silica)；[NPU 支持现状](https://arte.itlibra.com/en/articles/what-is-npu)
- [Vercel AI SDK 6 深度解析](https://huggingface.co/PYTHAI/mindXtrain/blob/main/docs/Vercel%20AI%20SDK%206_%20A%20Framework-Agnostic%20Deep%20Dive%20(June%202026).md)
- [Pydantic AI Production Guide](https://pydantic.dev/docs/ai/production)（DeferredToolRequests / requires_approval）
- [Developers Digest, Durable AI Agent Frameworks Compared](https://www.developersdigest.tech/blog/durable-ai-agent-frameworks-compared-2026)

**扩展机制**
- [Agent Skills 标准（agentskills.io）](https://skill.md/)；[Anthropic 第三方 skill 风险分级](https://safeguard.sh/resources/blog/agent-skills-explained-skill-md-format-progressive-disclosure-and-how-to-vet-third-party-skills)
- [Anthropic Claude Code Plugins 布局](https://lucaberton.com/blog/claude-code-skills-plugins-2026)

**UX 与竞品**
- [LM Studio 官方入门文档](https://lmstudio.ai/docs/basics)；[Jan Quickstart](https://www.jan.ai/docs/desktop/quickstart)
- [Msty vs Jan vs GPT4All 对比（2026）](https://www.local-llm.net/compare/msty-vs-jan-vs-gpt4all)
- [Ollama Reddit 讨论汇总（trustmebro）](https://www.trustmebro.reviews/p/ollama-cfc68a2a)
- [Jan #5321：Ollama CORS preflight 问题](https://gitmemories.com/janhq/jan/issues/5321)
- [AnythingLLM 隐私政策](https://docs.anythingllm.com/installation-desktop/privacy)
- [Electron vs Tauri 2026（New Stack）](https://newstack.dev/compare/tauri-vs-electron)
- [本地 AI 复杂性与"劝退帖"实况](https://bbs.pcbeta.com/viewthread-2073243-1-1.html)

**场景相关实现参考**
- [HireReady-AI](https://github.com/prasanta10/HireReady-AI)（dense+BM25 RRF 混合检索 + cross-encoder 重排 + 启发式 ATS 打分）
- [Umi-OCR](https://umi-ocr.com/)（PaddleOCR/RapidOCR 双引擎，离线批量）
- [Presidio + 本地脱敏参考实现](https://github.com/icporcincula/ai-document-analyzer)；[anonym.plus 离线 PII 桌面应用](https://anonym.plus/)
- [whisper.cpp / faster-whisper 本地转写](https://www.logeshwaran.org/2026/10/run-whisper-locally.html)
- [LocalAI（一二进制多引擎）](https://www.localai.io/)

**产品层失败模式与信任**
- [Data Daily, Offline-First AI 架构](https://datadaily.news/offline-first-ai-llm-architecture)（模式溯源、推理预算、失败可恢复）
- [FamiliaSync：教设备端助手说"我不知道"](https://www.clawdbytes.com/article/2026-09-20-teaching-our-on-device-assistant-to-say-i-dont-know)
- [Tasking.Space, Local AI for field engineers](https://tasking.space/local-ai-for-field-engineers-building-performant-offline-uti)（透明不确定性、有界动作、可回滚更新）
