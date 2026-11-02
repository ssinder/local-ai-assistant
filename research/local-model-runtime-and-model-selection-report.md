# 完全离线本地 AI 助手：推理运行时与模型选型调研报告

> 调研时间：2026 年 11 月 2 日 ｜ 受众：懂工程、但要为一个「非技术用户产品」做决策的开发者
> 产品定位：100% 离线、面向电脑小白、点击即用、可分发给普通家用电脑的本地 AI 助手桌面应用
> 覆盖平台：Windows 10/11 x64、macOS（Intel + Apple Silicon）
> 目标机器内存分层：8GB / 16GB / 24–32GB+ 统一内存

---

## 0. 阅读说明：来源标注约定与一处前提纠正

### 0.1 来源标注约定

本报告所有具体数字都标注来源等级。请按以下标记阅读：

| 标记 | 含义 | 可信度 |
|---|---|---|
| 【官方文档】 | 官方文档 / 官方 LICENSE 原文 / 官方 model card / GitHub Releases | 可直接作为决策依据 |
| 【仓库实测】 | HuggingFace API `blobs=true` 返回的**精确字节数**，或官方 GGUF 仓库文件列表 | 精确值，可直接引用 |
| 【社区实测】 | 个人博客 / 论坛 / Reddit / 第三方跑分站 | 数量级可信，个体差异大 |
| 【社区聚合】 | 把多个来源拼在一起的第三方目录站（如 localmodel.run） | 仅供参考，需二次核实 |
| 【推断】 | 我基于公式、架构或同族数据做的推算 | **不是实测**，需自行验证 |
| 【不确定】 | 来源互相矛盾、或无法从一手来源确认 | 明确标注为不确定 |

**关于体积单位**：本报告的 GB 统一指 GiB（1024³ 字节），因为 `[仓库实测]` 给出的是字节数，HF 页面显示的 "GB" 实际也是 GiB。若你看到的来源写 "5.03 GB"，对应的就是 5,027,784,512 字节 ≈ 4.68 GiB。本报告在需要精确处一律给出字节数。

### 0.2 ⚠️ 前提纠正：Ollama 不是 AGPL

**你的原始问题里断言「Ollama 有 AGPL 和商业授权双轨」，这个前提是错的。** 我直接抓取了 Ollama 仓库的 LICENSE 原文：

> **【官方文档】** `https://github.com/ollama/ollama/blob/main/LICENSE` 全文：
> ```
> MIT License
>
> Copyright (c) Ollama
>
> Permission is hereby granted, free of charge, to any person obtaining a copy
> of this software and associated documentation files (the "Software"), to deal
> in the Software without restriction, including without limitation the rights
> to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
> copies of the Software, and to permit persons to whom the Software is
> furnished to do so, subject to the following conditions:
>
> The above copyright notice and this permission notice shall be included in all
> copies or substantial portions of the Software.
>
> THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
> IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
> FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
> AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
> LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
> OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
> SOFTWARE.
> ```

补充核实：
- **【官方文档】** `https://ollama.com/license` 返回 **404**（不存在这个页面）。
- 搜索结果中把 Ollama 说成 AGPL 的来源全部是低质量聚合站或过时博客，**不要采信**。

**这对打包分发意味着什么？**

**好消息**：Ollama 的运行时可以像 llama.cpp 一样随产品打包分发，没有 copyleft 传染风险，唯一义务是保留版权声明与 MIT 许可文本（放进安装包的 licenses 目录即可）。从许可证角度，它和 llama.cpp **是同一档**。

**但是**，「MIT」不等于「零风险」。Ollama 仓库里还有一份 **Terms of Service**（Last updated: May 2026），那是你**使用 Ollama 云服务**时的服务条款，其中含 *"Use the services to develop competing products"* 之类的禁令。**这条只约束 Ollama 托管的云服务，不约束你打包进产品的 MIT 版二进制。** 只要你的产品不调用 `ollama.com` 的任何云端能力，就不受这条约束。

**真正需要盯的再分发风险不在运行时，而在另外三处**（详见 §2.4）：
1. **LM Studio** —— 专有 EULA **明确禁止**再分发/SaaS，直接排除；
2. **Meta Llama Community License** —— Llama 3.x 系模型的权重有「Built with Llama」署名 + 7 亿 MAU 门槛；
3. **NVIDIA CUDA Toolkit EULA** —— Windows 上带 GPU 加速的 llama.cpp 发行版需要遵守。

**结论：你的直觉方向是对的（llama.cpp 的 MIT 确实更「干净」），但原因不是 Ollama 是 AGPL，而是 (a) Ollama 本来就是 MIT，(b) 真正排除的是 LM Studio，(c) 真正有附加义务的是 Llama 权重和 CUDA 运行时。**

### 0.3 与同目录其他报告的关系

本报告负责 **运行时 / 模型 / 量化 / 可靠性 / 选型** 这一层。桌面外壳（Tauri vs Electron）、sidecar 进程托管、模型文件存放路径、代码签名与公证、自动更新、沙箱隔离，见同目录：

- [`offline-local-ai-desktop-architecture-report.md`](./offline-local-ai-desktop-architecture-report.md) —— 工程架构与打包分发
- [`local-ai-assistant-architecture-research.md`](./local-ai-assistant-architecture-research.md) —— Agent 编排与场景设计

本报告与前两份在「结构化输出用约束解码」「工具调用可靠性靠分层防御」「llama.cpp 作为内置 sidecar」三点上保持一致。

---

## 1. 结论速览（TL;DR）

### 1.1 一句话推荐

> **运行时用 llama.cpp（llama-server）自建 sidecar，MIT 许可、跨平台、API 面最完整、唯一能同时提供「OpenAI 兼容 + Anthropic 兼容 + 原生 grammar 约束 + MCP」的后端；模型按内存分三档固定绑定、不让用户选；结构化输出靠 GBNF grammar + schema 校验双保险，而不是指望模型自觉。**

### 1.2 核心决策速查

| 维度 | 结论 |
|---|---|
| **主运行时** | **llama.cpp / llama-server**（MIT）。理由：许可证最干净、headless 一等公民、Windows/macOS 双平台一等公民、API 面最全、支持 `--json-schema` 约束解码、支持 `--jinja` 原生 tool calling |
| **可选后端** | **MLX**（Apple Silicon 加速，MIT）作为 macOS 的可选加速路径；**Ollama**（MIT）作为「用户已装」的便利后端，但不是默认 |
| **排除** | **LM Studio**（专有 EULA 禁止再分发）、**Jan**（0.8.5 起 Intel Mac 不再跑本地模型，且已是 llama.cpp 封装）、**GPT4All**（API 面太窄，无 tool calling / 无 grammar） |
| **模型策略** | 场景包声明式绑定「模型档位」，默认三档：**8GB → Qwen3.5-4B**、**16GB → Qwen3.5-9B**、**24GB+ → Gemma 4 12B / Qwen3.6-27B** |
| **工具调用** | **不要指望模型**。用「grammar 约束（语法合法）→ schema 校验（结构合法）→ 业务校验（语义合法）→ read-after-write（状态真实）」四层防御 |
| **Embedding** | 8GB 档 **Qwen3-Embedding-0.6B**（Q8_0 639 MB）；16GB+ 档 **bge-m3**（MIT，1024 维，dense+sparse+ColBERT） |
| **最大风险** | 不是模型能力，是 **(1) 首次运行体验**（下载 3–17 GB 模型）与 **(2) 小模型 tool calling 的 schema misalignment**（论文实测该类错误占主导，可降低 80%） |
| **最容易被低估的架构红利** | **Qwen3.5/3.6/3.8 的 Gated DeltaNet 混合注意力把 KV cache 压到全注意力模型的 1/4 ~ 1/8** —— 这直接决定了你能在 8GB 机器上开多大的上下文 |

### 1.3 三个最反直觉的结论

1. **Ollama 是 MIT，不是 AGPL**（§0.2）—— 你如果按 AGPL 的谨慎程度去对待它，会做出错误的架构决策。
2. **MoE 省的是计算，不是内存**。Gemma 4 26B-A4B 只有 3.8B 激活参数，但 4-bit 权重仍有 16.9 GB（【仓库实测】），和 31B dense 的 18.3 GB 差距只有 1.4 GB。**别指望 MoE 能塞进 8GB。**
3. **Qwen3.5 的 4B 比 Qwen3 的 8B 更值得放进 8GB 机器**：Qwen3.5-4B Q4_K_M 只有 2.74 GB（【仓库实测】），KV cache 只有约 32 KiB/token（【推断】，基于官方 model card 的层布局），而 Qwen3-8B Q4_K_M 是 5.03 GB、KV cache 128 KiB/token（【官方文档】+【推断】）。

---

## 2. 推理运行时选型对比

### 2.1 六家运行时总表

| | llama.cpp<br>(llama-server) | Ollama | LM Studio | MLX<br>(mlx-lm) | Jan | GPT4All |
|---|---|---|---|---|---|---|
| **许可证** | **MIT**【官方文档】 | **MIT**【官方文档】 | **专有 EULA**【官方文档】 | MIT【官方文档】 | **Apache 2.0**【官方文档】 | **MIT**【官方文档】 |
| **可随产品再分发** | ✅ | ✅ | ❌ **明确禁止** | ✅ | ✅ | ✅ |
| **Windows 一等公民** | ✅ 官方预编译含 x64 CPU / CUDA 12 / CUDA 13 / Vulkan / OpenVINO / SYCL【官方文档】 | ✅ | ✅ | ❌ 非 Apple Silicon | ✅ 但已弃 | ✅ |
| **macOS Intel** | ✅ 官方预编译含 macOS Intel (x64)【官方文档】 | ✅ **仅 CPU**（macOS 文档明确列 x86 仅 CPU）【官方文档】 | ❌ 系统要求仅 Apple Silicon【社区聚合】 | ❌ 仅 Apple Silicon | ❌ **0.8.5 起不支持**【官方文档】 | ✅ |
| **macOS Apple Silicon** | ✅ Metal | ✅ CPU+GPU | ✅ | ✅ 原生 | ✅ | ✅ |
| **无 GUI HTTP 服务** | ✅ `llama-server` 原生就是 server | ✅ `ollama serve` | ⚠️ `lms daemon up` | ⚠️ `mlx_lm.server`，**官方明说不推荐生产**【官方文档】 | ✅ Local API Server | ✅ 需 GUI 应用内开启 |
| **OpenAI 兼容 `/v1/chat/completions`** | ✅ | ✅（**子集**）【官方文档】 | ✅ | ✅ | ✅ | ✅（仅子集） |
| **Anthropic 兼容 `/v1/messages`** | ✅ | ❌ | 部分 | ❌ | ❌ | ❌ |
| **原生端点（非 OpenAI 层）** | ✅ `/completion` `/tokenize` `/apply-template` `/slots` `/props` `/metrics` 等 20+ 个【官方文档】 | ❌ | ❌ | ❌ | ❌ | ❌ |
| **严格 JSON Schema 约束解码** | ✅ `--json-schema` / `--grammar` + `response_format`【官方文档】 | ✅ `format` 字段【官方文档】 | ⚠️ 依赖其后端 | ❌ 文档未列 | ❌ | ❌ |
| **原生 tool calling** | ✅ 需 `--jinja`【官方文档】 | ✅ | ✅ | ❌ 文档未列 | 部分 | ❌ |
| **MCP 支持** | ✅ `--mcp-servers-config`（仅 stdio）【官方文档】 | ⚠️ 有限 | ⚠️ | ❌ | ✅ 0.8.5 加固 MCP | ❌ |
| **连续批处理 / 多 slot** | ✅ 默认开，`-np` 并行 slot，`--kv-unified`【官方文档】 | ✅ | ✅ | ⚠️ **量化 KV 不支持 batching**【官方文档】 | ✅ | 有限 |

### 2.2 逐个详解

#### 2.2.1 llama.cpp（llama-server）—— ✅ 唯一推荐

**【官方文档】** `tools/server/README.md` 确认的 API 面：

```
GET  /health              GET  /v1/models           GET  /props
POST /v1/completions      POST /v1/chat/completions  POST /v1/embeddings
POST /v1/responses        POST /v1/messages  ← Anthropic 兼容
POST /completion          POST /tokenize  /detokenize  /apply-template
POST /embedding  /embeddings  /reranking  /v1/rerank  /v1/reranking
POST /tts  /infill         GET  /slots  /metrics  /lora-adapters  /tools
WS   /v1/realtime
```

**为什么它是这个场景的最优解：**

1. **许可证最干净**：MIT，`Copyright (c) 2023-2026 The ggml authors`，保留版权声明即可。
2. **headless 是第一公民**：`llama-server` 本身就是 server，没有 GUI 概念，不存在「怎么藏掉界面」的问题。
3. **平台覆盖最完整**：【官方文档】llama.cpp Releases 的预编译资产包含 macOS Apple Silicon (arm64)、**macOS Intel (x64)**、Linux 全套、Android、**Windows x64 (CPU) / arm64 / Windows x64 (CUDA 12) / Windows x64 (CUDA 13) / Vulkan / OpenVINO / SYCL / ROCm 10.0**。Intel Mac 与 Windows CPU-only 是你的两个「最难搞」的平台，llama.cpp 都有一等公民预编译。
4. **约束解码是一等公民**：`response_format: {type: "json_schema", schema: {...}}` 直接在 OpenAI 层可用；原生 `/completion` 端点还有 `json_schema` 字段；命令行 `--json-schema` / `--grammar`。
5. **原生 tool calling**：需 `--jinja` 启用模型自带 chat template（**这是最容易踩的坑，见 §5.4**），可能还需 `--chat-template-file`。
6. **模型加载灵活**：`-m` 本地 GGUF、`-hf`（默认 `Q4_K_M`）、`--model-url`、`--docker-repo`、`--offline`。
7. **后端覆盖广**：CUDA / HIP / Metal / Vulkan / OpenVINO / SYCL / OpenCL / BLAS / RPC / WebGPU / x86 AVX-512 / AMX。

**已知限制（来自官方文档，非猜测）**：
- `--mcp-servers-config` **仅支持 stdio 传输**。
- OpenAI 兼容层的 `/v1/responses` 在 Ollama 那边是无状态的；llama-server 这边也有 `/v1/responses`，具体状态语义建议实测。
- Windows 上带 CUDA 的发行版受 NVIDIA CUDA EULA 约束（见 §2.4.3）。

#### 2.2.2 Ollama —— ✅ 可作为可选后端，但不是默认

**【官方文档】** `docs.ollama.com/api/openai-compatibility`：Ollama 支持 OpenAI API 的**子集**。`/v1/chat/completions` 支持 streaming、JSON mode、vision、tools、`response_format`、`reasoning_effort`、`tool_choice`、`logprobs`。`/v1/responses` 是**无状态**的（不支持 `previous_response_id` / `conversation`）。

**【官方文档】** `docs.ollama.com/capabilities/structured-outputs`：`format` 字段支持 `"json"` 或完整 JSON Schema；建议用 Pydantic / Zod 生成 schema；temperature 设为 0。同一文档注明：**"Ollama's cloud currently does not support structured outputs."**（云端不支持，**本地支持**）。

**【官方文档】** `docs.ollama.com/macos`：要求 Sonoma (v14)+；支持 **Apple M 系列（CPU+GPU）或 x86（仅 CPU）** → 官方支持 Intel Mac，但只能纯 CPU 跑。

**【官方文档】** `docs.ollama.com/faq`：模型存放路径 macOS `~/.ollama/models`、Linux `/usr/share/ollama/.ollama/models`、Windows `C:\Users\%username%\.ollama\models`；`OLLAMA_MODELS` 可改路径；`OLLAMA_HOST` 控制监听地址（默认 127.0.0.1:11434）。

**定位建议**：Ollama 的核心价值是「模型拉取和管理的易用性」，而不是「嵌入自己应用的适配性」。对一个自写 UI 的产品：
- ✅ 可以支持「检测到用户已装 Ollama → 复用其模型目录 / 直接连它的 11434 端口」，省一次几 GB 的下载；
- ❌ 不要把它做成运行时依赖（引入安装步骤 = 破坏「点击即用」）；
- ❌ 不要用它的 GUI（违反你的核心约束）；
- ⚠️ 如果走这条路，**结构化输出要显式测**：Ollama 的 `format` 与 llama.cpp 的 `--json-schema` 是两套实现，grammar 覆盖度不同。

#### 2.2.3 LM Studio —— ❌ 法律上直接排除

**【官方文档】** `lmstudio.ai/terms` 的 Desktop App Terms of Service：
- 专有闭源，许可仅限 "personal and / or internal business purposes"；
- **明确禁止**："sublicense, distribute, sell, use for service bureau use, as an application service provider, or as a software-as-a-service, lease, rent, loan, or otherwise transfer the Software"；
- 需要 Enterprise 协议才能再分发。

**结论**：它技术上支持 `llmster` / `lms daemon up` 做 headless 服务，**但你不能把它打包进你的产品**。这是一个**法律排除项，不是技术排除项**——不要在技术对比里浪费更多笔墨。

顺带一提：LM Studio 的系统要求只列 Apple Silicon，不支持 Intel Mac。

#### 2.2.4 MLX / mlx-lm —— ⚠️ 仅作 Apple Silicon 加速后端

**【官方文档】** `mlx_lm/SERVER.md`：
- `mlx_lm.server` 监听 `localhost:8080`，提供 `/v1/chat/completions` 与 `/v1/models`；
- **原文警告**："The MLX LM server is **not recommended for production** as it only implements basic security checks."；
- `max_tokens` **默认 512**（这是很容易踩的坑：你会发现模型「总是话说一半」）；
- `--kv-bits` / `--kv-group-size` / `--quantized-kv-start`（默认 5000）；
- **量化 KV 不支持 batching**（一次只处理一个请求）。

**文档中未列出**：tool calling、structured outputs、Anthropic 兼容。

**定位建议**：**不要用 mlx-lm 做主运行时**。但值得注意的一个事实是：**llama.cpp 的 Metal 后端在 Apple Silicon 上已经足够快**（§4.2 的实测数据），mlx-lm 的边际收益主要在「用 MLX 原生权重而非 GGUF 转换」和「Apple 生态一致性」，不足以抵消它「不推荐生产 + 无约束解码 + 无 tool calling」的代价。

如果你确实想用 MLX，就把它定位成**一个可选加速后端**，并且只在 Apple Silicon + 用户显式开启时使用，同时补齐：
- 显式设置 `max_tokens`（不要依赖默认 512）；
- 自己做 grammar/JSON 约束（在客户端侧用 `lm-format-enforcer` 之类的库，或者干脆只在这个后端上禁用 tool calling）；
- 不要依赖并发。

#### 2.2.5 Jan —— ❌ 平台淘汰

**【官方文档】** Jan v0.8.5 changelog（2026-10-08）：
- **「Local models no longer run on Intel Macs.」** 内置的 llama.cpp 引擎（0.5.0, build b11146）**只针对 Apple Silicon 构建**。Intel Mac 上 Jan 仍能打开、能用远程/自定义 provider，但 **llama.cpp 模型不会加载**。如果依赖 Intel Mac 上的本地模型，需停留在 v0.8.4。
- 引擎现在随安装器一起分发，不再首启下载后端。
- Local API Server 绑 0.0.0.0 时会检查 Trusted Hosts，非 localhost / 私有 LAN IP 的 Host 头返回 403。
- 桌面可执行文件重命名为 `Jan-Desktop`；`jan` CLI 从桌面应用分离。

**许可证**是 Apache 2.0（【官方文档】`janhq/jan/LICENSE`，Copyright 2025 Menlo Research），额外要求 "Attribution is requested in user-facing documentation and materials, where appropriate."

**关键判断**：Jan 现在**就是 llama.cpp 的封装**。你直接用 llama.cpp 就同时拿到了 Jan 的功能（甚至更多，因为 Jan 的 API 面更窄）、更宽的平台覆盖、更干净的 MIT 许可。**没有理由引入这一层抽象。**

#### 2.2.6 GPT4All —— ❌ API 面太窄

**【官方文档】** GPT4All Wiki「Local API Server」：只实现了 **4 个端点** —— `GET /v1/models`、`GET /v1/models/`、`POST /v1/completions`、`POST /v1/chat/completions`；默认端口 4891；**仅 HTTP、仅监听 127.0.0.1**（不支持 IPv6 localhost）。

**致命短板**：
- **没有 `/v1/embeddings`**（虽然 GUI 里有 LocalDocs 功能，但 API 无法激活）→ 你得自己另外起一个 embedding 服务，多一个进程；
- **没有 tool calling、没有 grammar、没有 JSON Schema 约束**；
- 必须在 GUI 应用内手动勾选 "Enable Local API Server" → 违背 headless 要求；
- API 只在桌面应用运行时才在后台运行。

对「重度依赖结构化输出 + 工具调用」的产品，这是**架构上不可用**。

### 2.3 运行时选型结论

```
主运行时：llama.cpp (llama-server)  ── MIT，跨平台，API 面最全，约束解码一等公民
   │
   ├── macOS Apple Silicon：可选叠加 MLX 后端（注意 max_tokens=512 / 无 batching）
   │
   └── 兼容层：若用户已装 Ollama，检测并复用（可选便利，非依赖）
   
排除：LM Studio（法律）· Jan（平台 + 已是 llama.cpp 封装）· GPT4All（API 面不足）
```

**给实现者的具体建议**：

1. 应用启动时 spawn `llama-server` 作为 sidecar，用一个**随机空闲端口**（避免端口冲突），绑定 `127.0.0.1`，并设置 `OLLAMA_HOST`/`--host` 等价参数只监听回环。
2. 启动后轮询 `GET /health` 直到 ready，超时则给出「模型正在加载」的状态提示（**首次加载 3–17 GB 权重可能要几十秒到几分钟**，这是小白体验的第一道坎）。
3. 你的所有模型调用统一走 `/v1/chat/completions`，用 `response_format` 传 JSON Schema（**走 OpenAI 层而不是原生 `/completion`**，这样换后端时不用改代码）。
4. 工具调用时确保 `--jinja` 在启动参数里，并**在应用启动时做一次自检**：发一个带 1 个工具的最小请求，验证 `tools` 字段被正确解析。这比在生产环境里发现格式错乱便宜得多。
5. 多模型场景用 `-np` 开多个 slot 或多进程实例；注意每个 slot 都会占一份 KV cache 内存。

### 2.4 模型再分发的许可证风险链（真正要盯的三处）

#### 2.4.1 Meta Llama Community License（Llama 3.x 系列）

**【官方文档】** `meta-llama/Llama-3.2-3B-Instruct` 模型卡：
- 可商用；
- **分发时须附协议、显著标注 "Built with Llama"**、保留 Notice 文件；
- **发布月前一月 MAU > 7 亿须另行向 Meta 申请授权**；
- 含 EU 居民权利限制（最终用户产品除外）+ AUP。

**判断**：Llama 3.2 3B 的条款其实**比多数人以为的宽松**（"Built with Llama" 署名义务是可控的，7 亿 MAU 门槛对一个桌面应用短期内不可能触及）。但它比 Apache 2.0 多出三层义务，**在产品里署名位置必须提前设计好**（不能等上架前才发现要改 UI）。

**给产品决策者的建议**：**优先选 Apache 2.0 的模型**（Qwen 系、Gemma 4 系、gpt-oss、Phi-4-mini、Qwen3-Embedding），只有在质量或体积上确有不可替代优势时才用 Llama 系。Apache 2.0 只有两个义务：保留版权声明 + 标注修改。

#### 2.4.2 LM Studio（已在 §2.2.3 排除）

专有 EULA 明确禁止再分发 / SaaS / 服务局用途。除非签 Enterprise 协议，否则**连"作为可选依赖让用户自己装"都要谨慎**（你不能分发它的二进制）。

#### 2.4.3 NVIDIA CUDA Toolkit EULA

**【官方文档】** NVIDIA CUDA Toolkit EULA 的 Attachment A 列出了**可再分发组件**（cudart、cufft、cublas 等），要求：
- 端用户需同意 EULA；
- 不得移除版权声明；
- **SDK 不得作为独立产品分发**；
- 应用须有「实质附加功能」（substantial additional functionality）。

**【官方文档】** llama.cpp Releases 提供 `Windows x64 (CUDA 12) - CUDA 12.4 DLLs` 与 `Windows x64 (CUDA 13) - CUDA 13.4 DLLs` 两个预编译资产。

**判断**：这是**可控但真实**的义务链。可行的做法：
- 随包分发 llama.cpp 的 CUDA 12 构建 + 必需的 CUDA runtime DLL，把 NVIDIA 的许可文件放进 `licenses/`，在用户可见的「关于」页面里有一段说明；
- 或者更简单：**Windows 版只发 CPU-only 构建**，让有 NVIDIA 卡的用户自己从 NVIDIA 官网装驱动 + CUDA runtime。这对你的目标用户群（普通家用电脑，很多是核显或 Intel 核显）其实是更合理的默认——核显用户用 Vulkan 后端，N 卡用户自己装 CUDA。
- 注意 Pascal 架构（GTX 10 系）不支持 CUDA 13，llama.cpp 提供了 Vulkan 构建作为通用 GPU 路径。

#### 2.4.4 运行时许可 vs 权重许可是**两件事**

这是最常见的混淆点，务必分开看：

| 层 | 决定什么 | 典型许可 |
|---|---|---|
| **运行时** | 你能不能把推理引擎打包进安装包 | llama.cpp=MIT, Ollama=MIT, Jan=Apache-2.0, LM Studio=专有 |
| **模型权重** | 你能不能把模型文件放进安装包、或让用户下载后商用 | Apache-2.0 / MIT / Llama Community License / Gemma Terms / CC-BY-NC |
| **GPU 驱动栈** | 你能不能分发 NVIDIA 的二进制 | NVIDIA CUDA EULA Attachment A |

**最容易踩的坑**：你选了 MIT 的 llama.cpp，就以为模型也能随便分发 —— 但 Llama 3.1 的权重带额外义务；或者你选了 Apache-2.0 的模型，就以为没有署名问题 —— 但 Gemma 4 的 license 链接指向 Google 的 Gemma 条款（虽然 Gemma 4 已经是 Apache 2.0，**【仓库实测】`unsloth/gemma-4-12b-it-GGUF` 的 license 元数据为 `apache-2.0`，license 链接是 `https://ai.google.dev/gemma/docs/gemma_4_license`**）。

**本报告的所有模型推荐都已标注 license 元数据，凡是非 Apache-2.0 / MIT 的都会显式标出额外义务。**

### 2.5 模型权重：随包分发 vs 首次运行下载 vs 用户手动导入

这是「离线 + 小白 + 大文件」三者不可同时满足的经典三角。三种策略的实际取舍：

| 策略 | 安装包体积 | 离线可用性 | 小白友好度 | 适用场景 |
|---|---|---|---|---|
| **A. 随包分发**（模型进安装包） | **+3 ~ +20 GB**（每个模型） | ✅ 完全离线，开箱即用 | ⭐⭐⭐⭐⭐ | **离线是产品核心卖点时的唯一正确答案**；但安装包体积会成为下载/分发的主要瓶颈 |
| **B. 首次运行下载** | 运行时 +0 | ⚠️ 首次需要联网 | ⭐⭐（要等） | 模型 >5 GB 或需要多模型时；用「下载器 + 进度条 + 断点续传」缓解 |
| **C. 用户手动导入** | +0 | ⚠️ 依赖用户有 GGUF | ⭐ | 只作为逃生舱/高级模式 |

**推荐做法：A + B 混合，按内存分档**：

```
安装包只含：应用本体(3–10MB) + llama.cpp sidecar(约 30–100MB/平台) + 最小模型(约 0.6–2.7GB)
   │
   ├── 8GB 档：主模型 Qwen3.5-4B Q4_K_M (2.74 GB) 随包 → 安装包共约 3 GB
   ├── 16GB 档：主模型 Qwen3.5-9B Q4_K_M (5.68 GB) 首次运行下载
   └── 24GB+ 档：Gemma 4 12B Q4_K_M (7.12 GB) / Qwen3.6-27B Q4_K_M (16.8 GB) 首次运行下载
```

**关键工程细节**：
- **【官方文档】** Ollama 用 `OLLAMA_MODELS` 改模型目录；llama.cpp 用 `-m` 直接指绝对路径。你的 sidecar 应该用**自己的应用数据目录**（macOS: `~/Library/Application Support/<app>/models/`，Windows: `%LOCALAPPDATA%\<app>\models\`），**不要污染用户的 Ollama 目录**。
- **模型包要带 SHA-256 校验**：GGUF 是单个大文件，下载中断/损坏会导致 llama-server 加载失败。建议模型分发成「GGUF + 一个 JSON manifest（含 sha256、大小、量化类型、上下文长度、license）」。
- **版本化管理**：模型文件按 `<model_id>@<quant>@<revision>/` 分目录存放，这样升级运行时不会破坏已下载的模型，反之亦然。
- **模型许可证随包**：把每个模型的 LICENSE 原文与 NOTICE 一起放在 `models/<id>/LICENSES/`，并在「关于」页面汇总展示（这是 Apache-2.0 与 Llama 协议的硬义务）。

---
## 3. 模型矩阵（2026 年 11 月状态）

### 3.0 阅读说明与体积换算

- **体积一律给出字节数**（来源：HuggingFace API `?blobs=true`，返回 LFS 对象的精确字节数），并换算为 GiB。这是本报告中精度最高的一类数字。
- **来源区分**：
  - `Qwen/Qwen3-*-GGUF`、`Qwen/Qwen2.5-Coder-7B-Instruct-GGUF`、`Qwen/Qwen3-Embedding-*-GGUF` → **【官方文档】官方 GGUF 仓库**
  - `unsloth/*`、`bartowski/*` → **【仓库实测】社区量化仓库**（Unsloth Dynamic / 标准 K-quant 量化器）。**注意**：Unsloth 的 `UD-*` 是动态量化，与 `ggml-org` 的同名标准量化体积会有几百 MB 差异，且部分 `UD-Q4_K_XL` 比标准 `Q4_K_M` **更大**但质量更好。
- **上下文长度**：Qwen3.5/3.6/3.8 均为**原生 262,144 tokens，YaRN 可扩展到约 1,010,000**；Qwen3（4B/8B）为**原生 32,768，YaRN 131,072**；Gemma 4 E2B/E4B 为 128K，12B/26B/31B 为 256K。
- **⚠️ 上下文长度不是免费的能力**：模型「支持」262K 不代表你的机器能开 262K。实际可开上下文受内存约束，见 §4.3。

### 3.1 全景表：按能力分类

#### 类别 A —— 通用对话 / 写作 / 总结 / 翻译（中文为主）

| 模型 | 参数 | 量化 | 磁盘体积（字节 → GiB）【仓库实测】 | 上下文 | License | 8GB 机器 |
|---|---|---|---|---|---|---|
| **Qwen3-5-4B** | 4B | Q4_K_M | 2,740,937,888 → **2.55** | 262K / 1.01M | Apache-2.0 | ✅ **首选** |
| Qwen3-5-4B | 4B | Q8_0 | 4,482,403,488 → 4.17 | 同上 | Apache-2.0 | ⚠️ 紧 |
| Qwen3-5-4B | 4B | UD-IQ2_XXS | 1,520,217,248 → 1.42 | 同上 | Apache-2.0 | ✅ 极省 |
| **Qwen3.5-9B** | 9B | Q4_K_M | 5,680,522,464 → **5.29** | 262K / 1.01M | Apache-2.0 | ❌ 需 16GB |
| Qwen3.5-9B | 9B | Q5_K_M | 6,577,841,376 → 6.13 | 同上 | Apache-2.0 | ❌ 需 16GB |
| Qwen3.5-9B | 9B | Q8_0 | 9,527,502,048 → 8.87 | 同上 | Apache-2.0 | ❌ |
| **Gemma 4 E4B-it** | 4.5B eff / 8B tot | Q4_K_M | 4,977,171,584 → **4.64** | 128K | Apache-2.0 | ❌ 需 16GB |
| Gemma 4 E4B-it | 同 | Q8_0 | 8,192,953,472 → 7.63 | 128K | Apache-2.0 | ❌ |
| **Gemma 4 E2B-it** | 2.3B eff / 5.1B tot | Q4_K_M | ≈3.11 GB（3.36e9）【社区聚合】 | 128K | Apache-2.0 | ✅ |
| Gemma 4 E2B-it | 同 | Q8_0 | ≈5.05 GB（5.42e9）【社区聚合】 | 128K | Apache-2.0 | ⚠️ 紧 |
| **Qwen3-4B**（上一代） | 4B | Q4_K_M | 2,497,281,312 → **2.33** | 32K / 128K | Apache-2.0 | ✅ |
| Qwen3-4B | 4B | Q8_0 | 4,280,405,792 → 3.99 | 同上 | Apache-2.0 | ⚠️ |
| Qwen3-1.7B | 1.7B | Q4_K_M | 1,107,409,472 → 1.03 | 32K / 128K | Apache-2.0 | ✅✅ |
| Qwen3-1.7B | 1.7B | Q8_0 | 1,834,426,944 → 1.71 | 同上 | Apache-2.0 | ✅ |
| Qwen3-0.6B | 0.6B | Q8_0（官方仅此一档） | 639,150,592 → 0.60 | 32K / 128K | Apache-2.0 | ✅✅✅ |

> **【官方文档】** Qwen3 官方 GGUF 仓库只提供 `Q8_0`（0.6B / 1.7B 各一档）；要 Q4_K_M 得用社区仓库（Unsloth / Bartowski）。

**关于 Gemma 4 E2B/E4B 的参数口径（重要）**：【官方文档】`google/gemma-4-12b-it` 模型卡：
- E2B：**2.3B effective / 5.1B total**，35 层，128K 上下文
- E4B：**4.5B effective / 8B total**，42 层，128K 上下文
- 12B：11.95B，48 层，256K
- 26B-A4B：25.2B total / 3.8B active（128 专家，8 活跃 + 1 共享），30 层，256K
- 31B：30.7B dense，60 层，256K

`E` = effective parameters，用了 **Per-Layer Embeddings**，所以 effective < total。**这直接导致 E 系列的量化压缩比看起来比同体积 dense 模型差**：E2B 的 4-bit 是 3.11 GB，而不是像普通 2B 模型那样落到 1.5 GB。

**关于 Qwen3.5-9B 的官方 GGUF 仓库**：【不确定】`https://huggingface.co/Qwen/Qwen3.5-9B-GGUF` 存在性我未直接验证（抓取被内容安全策略拦截），表中数据来自 `unsloth/Qwen3.5-9B-GGUF`（【仓库实测】）。发布前请以官方仓库为准重新核对。

#### 类别 B —— 工具调用 / function calling / 严格 JSON（**最关键**）

这一类是选型的真正战场。判断依据分三层：**模型卡是否声明支持 → 架构是否适合 → 社区 agentic 跑分**。

| 模型 | 参数 | 量化 | 体积（字节 → GiB）【仓库实测】 | 上下文 | License | 工具调用证据 |
|---|---|---|---|---|---|---|
| **Qwen3.5-4B** ⭐ | 4B | Q4_K_M | 2,740,937,888 → **2.55** | 262K / 1.01M | Apache-2.0 | 【官方文档】model card 明列 tool calling，**BFCL-V4: 50.3**、**TAU2-Bench: 79.9** |
| **Qwen3.5-9B** ⭐ | 9B | Q4_K_M | 5,680,522,464 → **5.29** | 262K / 1.01M | Apache-2.0 | 【官方文档】支持 tool calling，vLLM/SGLang 需 `--tool-call-parser qwen3_coder` |
| **Gemma 4 12B-it** | 11.95B | Q4_K_M | 7,121,861,440 → **6.63** | 256K | Apache-2.0 | 【官方文档】model card 明列 "Function Calling – Native support for structured tool use" |
| **Qwen3-8B** | 8.2B | Q4_K_M | 5,027,784,512 → **4.68** | 32K / 128K | Apache-2.0 | 【官方文档】有独立 "Agentic Use" 章节；思考/非思考双模式均支持工具调用 |
| **Gemma 4 E4B-it** | 4.5B/8B | Q4_K_M | 4,977,171,584 → **4.64** | 128K | Apache-2.0 | 同 12B 家族，支持 FC |
| **Qwen3-4B** | 4B | Q4_K_M | 2,497,281,312 → 2.33 | 32K / 128K | Apache-2.0 | ✅ 支持 |
| Qwen3-1.7B | 1.7B | Q4_K_M | 1,107,409,472 → 1.03 | 32K / 128K | Apache-2.0 | ✅ 支持（但能力有限） |
| **Qwen3.6-27B** | 27.8B dense | Q4_K_M | 16,817,244,384 → **15.67** | 262K / 1.01M | Apache-2.0 | 【社区实测】agentic coding 定位；thinking 可保留历史 |
| **Qwen3.8-27B** | 27B dense | UD-Q4_K_M | 16,464,440,224 → **15.33** | 262K / 1.01M | Apache-2.0 | Qwen3.6 的继任者，能力更强 |
| **gpt-oss-20b** | 21B MoE | UD-Q4_K_XL | ≈11.9 GB（12.8e9）【社区聚合】 | 128K | Apache-2.0 | Harmony 格式，原生工具调用 |
| **DeepSeek-R1-Distill-Qwen-7B** | 7B | Q4_K_M | ≈4.68 GB（5.03e9）【社区实测】 | 32K / 128K | MIT | ❌ **不支持工具调用** |
| **Phi-4-mini-instruct** | 3.8B | Q4_K_M | ≈2.49 GB（2.67e9）【社区实测】 | 16K | MIT | ⚠️ 支持但非主打 |

**社区 agentic 跑分对照**（【社区实测】`luxand.com/llm-sdk/benchmarks`，约 40,000 条 BFCL V4 agentic 子集任务的离线自测）：

| 模型 | Agentic Score | 量化体积 |
|---|---|---|
| Qwen3.6 35B-A3B Q4 | 73.4% | 22.1 GB |
| Gemma 4 26B-A4B Q2 | 71.8% | 10.5 GB |
| Gemma 4 26B-A4B Q4 | 67.5% | 16.8 GB |
| **Qwen3.5 4B Q4_K_M** | **67.0%** | **2.7 GB + 0.4 GB mmproj** |
| Mellum2 12B | 63.2% | — |
| LFM2.5-8B | 62.3% | — |
| Gemma 4 E4B | 53.7% | — |
| Gemma 4 E2B | 51.1% | — |

> **【社区实测】口径警告**：这是第三方自测，任务集与官方 BFCL V4 不完全一致，**不能直接与官方榜单数字比较**。但它给出了一个极有价值的横向信号：**Qwen3.5-4B（2.7 GB）在 agentic 分数上打平了 Gemma 4 26B-A4B 的 Q4 版本（16.8 GB）**。也就是说，**在「工具调用」这件事上，4B 模型的性价比远超参数量**。

**关键判断（这是本报告最重要的结论之一）：**

> **工具调用能力 ≠ 参数量。** 决定小模型能不能可靠调工具的是：(1) 训练时是否把工具调用作为一等公民数据混入；(2) chat template 是否正确；(3) 你是否用约束解码兜底。
> Qwen3.5 系列的 **hybrid-thinking 架构 + 默认 thinking 模式 + 官方 BFCL-V4 50.3** 让它成为 8GB 档的最优工具调用模型；DeepSeek-R1 蒸馏系列虽然推理强，但**官方明确不支持工具调用**（【官方文档】DeepSeek-R1-0528-Qwen3-8B 模型卡），推理强 ≠ 工具强。

#### 类别 C —— 代码（生物信息学脚本场景）

| 模型 | 参数 | 量化 | 体积（字节 → GiB） | License | 8GB 机器 | 备注 |
|---|---|---|---|---|---|---|
| **Qwen2.5-Coder-7B-Instruct** | 7B | Q4_K_M | 4,683,073,536 → **4.36**【官方文档·官方 GGUF】 | Apache-2.0 | ❌ 需 16GB | 官方 GGUF 仓库，质量可考 |
| Qwen2.5-Coder-7B-Instruct | 7B | Q3_K_M | 3,808,391,104 → 3.55【官方文档】 | Apache-2.0 | ⚠️ 紧 | 牺牲精度换空间 |
| Qwen2.5-Coder-7B-Instruct | 7B | Q8_0 | 8,098,525,184 → 7.54【官方文档】 | Apache-2.0 | ❌ | |
| **Qwen3-Coder-30B-A3B-Instruct** | 30.5B tot / 3.3B act | Q4_K_M | 18,556,689,568 → **17.28**【仓库实测】 | Apache-2.0 | ❌ | 48 层，GQA 32Q/4KV，262K 原生 / 1M YaRN |
| Qwen3-Coder-30B-A3B-Instruct | 同 | UD-TQ1_0 | 8,005,213,344 → 7.46【仓库实测】 | Apache-2.0 | ❌ 质量损失大 | 极限压缩档 |
| **Qwen3.6-27B / Qwen3.8-27B** | 27B dense | Q4_K_M | 16.8e9 / 16.5e9 → ≈15.6【仓库实测】 | Apache-2.0 | ❌ | 2026 年的「代码 + 工具」主力，24GB+ 档位 |
| Qwen3-Coder-Next | 80B tot / 3B act | 4-bit | ≈45–52 GB【社区实测】 | Apache-2.0 | ❌ | **2026-02-03 发布，超出本产品硬件范围** |

**代码类的现实判断**：
- 8GB 机器上**不要单独放代码模型**。7B Q4_K_M 是 4.36 GB 权重，8GB 总内存里塞不下（系统 + 应用已占 3–4 GB）。**结论：8GB 档用通用模型 + 场景包里的确定性脚本来替代写代码。**
- 16GB 档：Qwen2.5-Coder-7B Q4_K_M（4.36 GB）可行，但注意它在 2026 年已经被 Qwen3.6/3.8-27B 超越一代。
- 24GB+ 档：Qwen3.8-27B 是最佳选择（hybrid attention 让 32K 上下文只占 2.0 GB KV cache）。
- **生物信息学场景的特别提示**：这类任务更多是「写一段 pandas/R/Bioconductor 脚本 + 解释报错」，而不是「重构大型代码库」。**通用模型的代码能力 + 你自己的确定性脚本框架，比一个大代码模型更划算。** 大代码模型的价值在仓库级推理（读几十个文件、跨文件一致性），这恰好是本地小模型的弱项 —— 诚实评估，如果这个场景是核心，应该考虑 24GB+ 档。

### 3.2 关键模型的补充规格

#### Qwen3.5-4B（8GB 档首选，详细）

**【官方文档】** `Qwen/Qwen3.5-4B`：
- License **Apache-2.0**
- 原生 **262,144 tokens**，YaRN 扩展至 **1,010,000**
- **默认开启 thinking mode**，**不支持** `/think` / `/nothink` 软切换，必须用 `enable_thinking=False` 关闭
- 采样参数：thinking 模式 temp 1.0 / top_p 0.95 / top_k 20；**精确编码用 temp 0.6**；instruct 通用 temp 0.7 / top_p 0.8 / top_k 20
- **架构：32 层 = 8 × (3×Gated DeltaNet → FFN → 1×Gated Attention → FFN)**；Gated Attention 16 个 Q 头 / 4 个 KV 头 / head_dim 256
- 工具调用：**BFCL-V4: 50.3**，**TAU2-Bench: 79.9**
- **【不确定】** 模型卡未声明原生 JSON Schema 约束输出能力（只演示了 prompt 约束 JSON）→ **这正是必须靠运行时 grammar 兜底的原因**

**【仓库实测】** 量化阶梯（含 mmproj）：

```
Qwen3.5-4B-Q4_K_M.gguf        2,740,937,888  (2.55 GiB)  ← 8GB 档推荐
Qwen3.5-4B-Q5_K_M.gguf        3,143,656,608  (2.93 GiB)
Qwen3.5-4B-Q8_0.gguf         4,482,403,488  (4.17 GiB)
Qwen3.5-4B-BF16.gguf         8,424,393,632  (7.85 GiB)
Qwen3.5-4B-UD-IQ2_XXS.gguf   1,520,217,248  (1.42 GiB)
Qwen3.5-4B-UD-IQ4_K_XL.gguf   2,912,109,728  (2.71 GiB)  ← Unsloth 推荐
mmproj-BF16.gguf               675,569,344  (0.63 GiB)  ← 仅在需要视觉时才装
```

**KV cache 推算**（**【推断】**，公式见 §4.3，架构参数来自官方 model card）：
`2 × 8 层 × 4 KV 头 × 256 head_dim × 2 字节 = 32,768 字节 = 32 KiB/token`
→ 32K 上下文 ≈ **1.0 GB**；128K ≈ 4.0 GB。

#### Qwen3.5-9B（16GB 档首选）

**【官方文档】** `Qwen/Qwen3.5-9B`：Apache-2.0；9B；**原生 262,144**，YaRN 至 **1,010,000**；**201 种语言及方言**；明确支持 tool calling。

**【仓库实测】**：
```
Qwen3.5-9B-Q4_K_M.gguf       5,680,522,464  (5.29 GiB)  ← 16GB 档推荐
Qwen3.5-9B-Q5_K_M.gguf       6,577,841,376  (6.13 GiB)
Qwen3.5-9B-Q8_0.gguf        9,527,502,048  (8.87 GiB)
Qwen3.5-9B-BF16.gguf       17,920,697,312 (16.69 GiB)
Qwen3.5-9B-UD-Q4_K_XL.gguf   5,966,095,584  (5.56 GiB)
mmproj-BF16.gguf               921,705,024  (0.86 GiB)
```

**【官方文档】** 明确支持 tool calling，但在 vLLM/SGLang 上需要 `--tool-call-parser qwen3_coder` —— **在 llama.cpp 上这个开关不存在**，对应的是 `--jinja`（用模型自带模板）。这是迁移时最容易踩的坑。

#### Qwen3.8-27B（24GB+ 档首选，2026-08-14 发布）

**【社区实测】**（HuggingFace 模型卡 + 社区核实）：
- Apache-2.0；27B dense；64 层，hidden 5120，vocab 248,320
- **Hybrid 注意力：每 4 层 = 3 层 Gated DeltaNet + 1 层全注意力** → **只有 16 层产生 KV cache**
- 上下文 **262,144 原生**，可扩展至约 1M
- 原生视觉-语言（文本 / 图像 / 视频），thinking 可开关，带 `reasoning_effort` 三档
- 官方 BF16 55.6 GB、官方 FP8 30.9 GB

**【仓库实测】** `unsloth/Qwen3.8-27B-GGUF`：
```
Qwen3.8-27B-UD-Q4_K_M.gguf  16,464,440,224  (15.33 GiB)  ← 24GB 档推荐
Qwen3.8-27B-UD-Q4_K_XL.gguf  17,559,178,144  (16.35 GiB)
Qwen3.8-27B-UD-Q5_K_M.gguf  19,771,509,664  (18.41 GiB)
Qwen3.8-27B-Q8_0.gguf       29,047,086,048  (27.05 GiB)
Qwen3.8-27B-UD-IQ2_XXS.gguf  7,266,070,528  ( 6.77 GiB)  ← 16GB 勉强，24GB 舒适
Qwen3.8-27B-Q4_0.gguf      16,056,478,688  (14.96 GiB)
mmproj-BF16.gguf              931,146,432  ( 0.87 GiB)
MTP/mtp-Qwen3.8-27B-Q4_0.gguf 1,369,590,656  ( 1.28 GiB)  ← 推测解码草稿模型
```

**KV cache**（**【推断】**）：`2 × 16 层 × 4 KV 头 × 256 head_dim × 2 字节 = 65,536 字节 = 64 KiB/token`
→ 8K = 0.5 GB；32K = **2.0 GB**；128K = 8.0 GB；262K = 16.4 GB。

> **【不确定】体积口径差异**：社区站点对 Qwen3.8-27B 的 Q4_K_M 有 15.33 GB / 17.1 GB 两个数字。我的字节数来自 `unsloth/Qwen3.8-27B-GGUF` 的 `UD-Q4_K_M` = 16,464,440,224 字节（= 15.33 GiB）。**17.1 GB 很可能是 `ggml-org` 的标准 Q4_K_M 打包，或把 GiB 当成 GB 的换算误差。发布前请以你实际选定的仓库字节数为准。**

**MTP 推测解码**：llama.cpp 已合入 MTP 推测解码（**【社区实测】** PR #22673, 2026-05-16；`--spec-type` 于 2026-05-13 改名 `--spec-type draft-mtp`），约 1.5–2× 生成提速。Gemma 4 和 Qwen3.8 都有配套的 MTP 草稿模型文件（E4B 的 mtp 只有 98 MB，性价比不错）。

#### Gemma 4 12B-it（24GB+ 档备选，多模态强）

**【官方文档】** `google/gemma-4-12b-it`：
- Apache-2.0；**11.95B**；48 层；**256K** 上下文；滑动窗口 1024；词表 262K
- **encoder-free 统一多模态**：文本 / 图像 / 音频直接投影进 LLM embedding 空间，无独立视觉编码器（降低本地部署延迟）
- **明确支持原生 function calling 与结构化工具调用**；但**未承诺任意 JSON Schema 的严格约束输出**（需靠运行时）
- 多轮对话中「工具调用轮次应保留 thinking 内容」

**【仓库实测】** `unsloth/gemma-4-12b-it-GGUF`：
```
gemma-4-12b-it-Q4_K_M.gguf     7,121,861,440  (6.63 GiB)
gemma-4-12b-it-Q5_K_M.gguf     8,413,576,000  (7.84 GiB)
gemma-4-12b-it-Q8_0.gguf      12,669,647,680  (11.80 GiB)
gemma-4-12b-it-BF16.gguf      23,832,066,656  (22.19 GiB)
gemma-4-12b-it-UD-Q4_K_XL.gguf 7,366,423,360  (6.86 GiB)
mmproj-BF16.gguf                 175,115,840  ( 0.16 GiB)  ← 比 Qwen 的 mmproj 小 5 倍
mtp-gemma-4-12b-it-Q8_0.gguf     465,109,248  ( 0.44 GiB)
```

#### 其他值得知道但不推荐进本产品的模型

| 模型 | 体积 | 为什么排除 |
|---|---|---|
| **Qwen3-Coder-Next** | 4-bit ≈45–52 GB【社区实测】 | 超出 8–32GB 硬件范围 |
| **gpt-oss-20b** | Q4_K_M ≈11.6 GB【社区聚合】 | MoE 但权重仍 11.6 GB；Harmony 格式需要专门 parser；Apache-2.0 ✅ 但性价比不如 Qwen3.8-27B |
| **DeepSeek-R1-Distill-Qwen-7B / 8B** | Q4_K_M ≈4.68 / 5.03 GB | MIT ✅，推理强，但**官方不支持工具调用**；蒸馏版的长思考对交互式助手是负担（延迟高） |
| **Llama 3.1 8B Instruct** | Q4_K_M 4.92 GB【社区聚合】 | Llama Community License 有额外义务（§2.4.1）；2026 年已被 Qwen3.5 完全超越；中文能力弱于 Qwen 系 |
| **Phi-4-mini-instruct** | Q4_K_M ≈2.49 GB【社区实测】 | MIT ✅，体积友好，但中文能力与工具调用生态都弱于 Qwen3.5-4B；仅 16K 上下文 |

### 3.3 模型矩阵的三个决策要点

1. **优先 Apache-2.0**：Qwen3.5/3.6/3.8 系、Gemma 4 全系、Qwen3-Embedding、gpt-oss、Phi-4-mini 都是 Apache-2.0 或 MIT。只有 Llama 3.x 系（Llama Community License）需要额外的署名设计。
2. **混合注意力（Qwen3.5/3.6/3.8）是本轮最重要的架构红利**：它把 KV cache 压到全注意力模型的 1/4 ~ 1/8。**这是「8GB 机器上开 32K 上下文」成为可能的原因**，也是为什么 Qwen3.5-9B 比 Qwen3-9B 类模型更适合本地。
3. **MoE 不要指望它省内存**：Gemma 4 26B-A4B（25.2B 总参 / 3.8B 激活）4-bit 仍有 16.9 GB【社区聚合】，和 31B dense 的 18.3 GB 只差 1.4 GB。MoE 省的是**算力**（更快），不是**显存/内存**。

---

## 4. 量化与速度的实测规律

### 4.1 内存带宽是硬天花板：估算公式

**【推断，基于物理事实】** decode（生成 token）阶段，每生成一个 token 需要把**全部权重**从内存读一遍。所以：

```
理论 tok/s  ≈  内存带宽 (GB/s)  ÷  权重文件大小 (GB)
实测 tok/s  ≈  理论值 × 0.6 ~ 0.8
```

**用实测数据反推验证这个公式**（**【社区实测】** llama.cpp Discussion #4167 的 M4 Pro / M4 Max 跑分）：

| 机器 | 内存带宽 | 模型 | 量化 | 权重体积 | 理论 tok/s | **实测 tok/s** | 利用率 |
|---|---|---|---|---|---|---|---|
| M4 Pro | 273 GB/s | LLaMA 7B | Q4_0 | ≈3.8 GB | 71.9 | **50.74** | 71% |
| M4 Pro | 273 GB/s | LLaMA 7B | Q8_0 | ≈7.5 GB | 36.4 | **30.69** | 84% |
| M4 Pro | 273 GB/s | LLaMA 7B | F16 | ≈13.5 GB | 20.2 | **17.18** | 85% |
| M4 Max 40c | 546 GB/s | LLaMA 7B | Q4_0 | ≈3.8 GB | 143.7 | **83.06** | 58% |
| M4 Max 40c | 546 GB/s | LLaMA 7B | Q8_0 | ≈7.5 GB | 72.8 | **54.05** | 74% |
| M4 Max 40c | 546 GB/s | LLaMA 7B | F16 | ≈13.5 GB | 40.4 | **31.64** | 78% |

**结论（可作为你的估算规则）**：
- **利用率在 60%–85% 之间**，不是常数。**保守取 60%，乐观取 75%** 做容量规划。
- **⚠️ M4 Max 40-core 的 Q4_0 利用率只有 58%** —— 说明当带宽极高时，**瓶颈会转移到其他环节**（量化张量解包开销、内存访问模式）。**不要假设「换更快的芯片就线性提速」**。
- **Q4_0 在高带宽机器上利用率反而更低**（71% vs 84%），说明小量化需要更多 CPU 侧解包工作。**Q4_K_M 是更好的平衡点**（llama.cpp 的 K-quant 系列在同体积下解包开销更低）。

**prefill（prompt 处理）是另一种瓶颈**：它是**计算受限**的，不是带宽受限。**【推断】** 长上下文的首 token 延迟主要取决于 GPU/CPU 的 FLOPS 与 batch 效率，通常 10k tokens 的 prompt 处理在 M4 Pro 上是秒级，在纯 CPU Windows 上是**十秒级**。这对「上传一份 50 页 PDF 问问题」的 UX 至关重要（§7 降级策略里会用到）。

### 4.2 各平台的 token/s 量级（**全部为社区实测，请自行复测**）

#### Apple Silicon（M4 Pro，273 GB/s）

**【社区实测】** M4 Pro 实测：

| 模型 | 量化 | tok/s |
|---|---|---|
| Qwen3.5-9B | Q4_K_M | **≈42** |
| Mistral 7B | — | ≈42.8 |
| Llama 3.1 8B | — | ≈38.5 |
| Qwen3.6 14B | — | ≈24.1 |
| Gemma 4 26B-A4B | — | ≈18.6 |

**【推断】** 用带宽公式外推到本报告推荐的模型（M4 Pro, 273 GB/s，利用率 70%）：

| 模型 | 量化 | 权重体积 | 【推断】tok/s |
|---|---|---|---|
| Qwen3.5-4B | Q4_K_M | 2.55 GiB | **≈75** |
| Qwen3.5-4B | Q8_0 | 4.17 GiB | ≈46 |
| Qwen3.5-9B | Q4_K_M | 5.29 GiB | ≈36 |
| Gemma 4 E4B | Q4_K_M | 4.64 GiB | ≈41 |
| Gemma 4 12B | Q4_K_M | 6.63 GiB | ≈29 |
| Qwen3.8-27B | UD-Q4_K_M | 15.33 GiB | ≈12 |

> **注意 M4 Pro 上 4B 与 9B 的速度差只有约 2×**，而不是 4×/8× 的参数量比。**这直接改变选型结论：在 Apple Silicon 上，16GB 档升到 9B 的速度代价远小于在 Windows CPU 上。**

#### Windows x86 CPU（这是你最难搞的平台）

**【社区实测】** 典型 DDR5 桌面/笔记本（8 核 AVX2 起）：

| CPU | 内存配置 | 模型 | 量化 | tok/s |
|---|---|---|---|---|
| i7-12700K | DDR5-5200 | 7–8B | Q4_K_M | **8–11** |
| 通用 8 核 AVX2 | DDR5 | 7–8B | Q4_K_M | **10–15** |
| Ryzen 9 7950X | DDR5 | 7–8B | Q4_K_M | **14–18** |
| Ryzen 9 9950X | DDR5 | 7–8B | Q4_K_M | **18–24** |
| AMD（8B） | DDR5 | 8B | Q4 | **8–12** |
| 同上但**单通道 DDR4** | DDR4 | 同上 | 同上 | **约减半** |

**关键结论**：
1. **Windows CPU 上 8B Q4 大约 8–15 tok/s**。这个速度对「日常问答」是够的（人的阅读速度约 200–400 字/分钟，10 tok/s ≈ 600 字/分钟），但对「长输出」（写 2000 字总结）需要 **2–4 分钟**，UX 上必须**流式输出 + 可中断**。
2. **单通道内存是隐形杀手**。很多家用笔记本是双通道，但如果用户插错槽位或用 DDR4，**性能直接减半**。产品里应该做一次**启动自检**（跑一个 100 token 的基准并把 tok/s 显示给用户），这比任何说明书都有效。
3. **Windows CPU 的 prefill 更慢**。长文档处理（10k tokens）可能需要 30–60 秒。**这是产品设计的硬约束**，不是优化项。

#### Intel Mac（仅 CPU，无 Metal 加速）

**【社区聚合】** llmcheck.net 的带宽模型估算（**注意是估算不是实测**）：
- i7/i9 MacBook Pro 16"（2019）上 8B 4-bit 约 **7 tok/s**；
- 3–4B 模型约 **15 tok/s**（估算）；
- 对比：M1 上 8B 约 **11 tok/s**。

**【官方文档】** macOS Tahoe 26 是 Intel Mac 的最后一个 macOS 版本 —— **Intel Mac 的生态在萎缩**，这影响你的支持策略：Intel Mac 应该定位为「能跑但降级」，不作为重点优化平台。

### 4.3 量化格式的取舍：体积 vs 速度 vs 质量

**【社区实测】** 量化升级的代价（同一模型 Q4_K_M 为基准）：

| 目标量化 | 体积变化 | **速度损失** | 质量 |
|---|---|---|---|
| Q4_K_M | 基准 | 基准 | 基准 |
| Q5_K_M | +15% | 约 -10~15% | 明显更好 |
| Q8_0 | **+42%** | **约 -29%** | 接近无损 |
| FP16 | **+69%** | **约 -59%** | 无损 |

**这个数据反直觉，值得强调**：**你花了 42% 的体积只换回 0 个百分点的速度**（速度反而掉 29%）。原因是更激进的量化需要更多 CPU 侧解包工作，抵消了带宽收益。

**决策规则**：
- **Q4_K_M 是消费级硬件的默认档**。在 M4 Pro 上 Q4_K_M → Q8_0 速度损失 29%，而 Apple Silicon 的带宽充裕，**你更该用省下的内存去开更长的上下文**，而不是换更高量化。
- **Q5_K_M 值得在 16GB+ 档用**：+15% 体积换明显质量提升，速度代价可接受。**结构化输出和工具调用对量化误差更敏感，Q5_K_M 更稳。**
- **Q8_0 / FP16 只在 32GB+ 且特定场景用**（如需要精确复现某次输出、或做嵌入模型）。
- **Q6_K / Q8_0 适合 Embedding**：嵌入向量对量化误差更敏感（检索质量下降会直接体现为召回变差）。Qwen3-Embedding-0.6B 官方只出 Q8_0 和 f16 —— **这是有道理的**。

**GGUF 量化家族速查**：
- **Q2_K / Q3_K_S / Q3_K_M**：极致压缩，质量损失明显，仅在极端内存约束下用。
- **Q4_K_S / Q4_K_M / Q4_K_XL**：**消费级甜点区**。`_M` = 中间混合精度（部分张量 Q6_K），`_XL` = 更多张量用 Q6_K。
- **Q5_K_S / Q5_K_M**：高质量档。
- **Q6_K**：近无损。
- **Q8_0**：基本无损。
- **IQ1_S / IQ2_XXS / IQ3_XXS / IQ4_XS / IQ4_NL**：I-quants，精度/体积比更优（`IQ4_XS` 是个体量下质量最好的 4-bit 档之一）。
- **UD-\*（Unsloth Dynamic）**：动态量化，按张量重要性分配位宽。**同名字号体积常比标准 K-quant 大**（因为它把更多张量留在更高精度），但**质量更好**。Unsloth 官方推荐 `UD-Q4_K_XL` 作为起点。
- **MXFP4**：gpt-oss 使用的格式，llama.cpp 的 GGUF 侧目前没有以 MXFP4 命名的文件（【仓库实测】`unsloth/gpt-oss-20b-GGUF` 的 16 个文件里没有任何 MXFP4 文件名）。

### 4.4 上下文长度对速度与内存的影响

#### KV cache 内存公式

```
KV 字节 = 2 × n_layers × n_kv_heads × head_dim × seq_len × bytes_per_element
```

其中 `2` 是 K 和 V 各一份，`bytes_per_element` = 2（f16）/ 1（q8_0）/ 0.5（q4_0）。

#### 实测对照表

**【推断】**（架构参数来自官方 model card，公式为标准 KV cache 布局）：

| 模型 | 层 × KV头 × head_dim | 每 token KV | 4K | 8K | 32K | 128K |
|---|---|---|---|---|---|---|
| Llama 3.1 8B | 32 × 8 × 128 | **128 KiB** | 0.5 GiB | 1.0 | 4.0 | 16.0 |
| Qwen2.5-7B | 28 × 4 × 128 | 56 KiB | 0.28 | 0.56 | 2.2 | 9.0 |
| **Qwen3.5-4B**（hybrid） | 8×(仅 1 层全注意力) × 4 × 256 | **32 KiB** | 0.125 | 0.25 | **1.0** | 4.0 |
| **Qwen3.5-9B**（hybrid） | 同上 | **32 KiB** | 0.125 | 0.25 | **1.0** | 4.0 |
| **Qwen3.8-27B**（hybrid） | 16 × 4 × 256 | **64 KiB** | 0.25 | 0.5 | **2.0** | 8.0 |
| 传统全注意力 9B（对照） | 36 × 8 × 128 | 72 KiB | 0.28 | 0.56 | 2.25 | 9.0 |

**这张表是本报告最重要的技术资产之一。** 三个结论：

1. **Qwen3.5 系列的 KV cache 只有 Llama 3.1 8B 的 1/4**。同样 32K 上下文，Llama 要 4 GB，Qwen3.5-9B 只要 1 GB。**这直接决定 8GB 机器能开多大上下文。**
2. **KV cache 量化（q8_0）可以再砍一半**。llama.cpp 支持 `-ctk q8_0 -ctv q8_0`。**【推断】** 这会损失一点长上下文质量，但换 2 倍的上下文长度。**对「长文档问答」场景，这比从 Q4 升到 Q8 划算得多**（后者只涨质量不涨长度）。
3. **上下文长度对 decode 速度的影响远小于对内存的影响**。**【推断】** decode 速度主要由权重读取决定，KV cache 增大只是让 attention 计算变多（这部分是计算受限的，增加的量在几十 K token 尺度上通常 < 15%）。**真正的痛点是内存不够装下，不是速度。**

#### 实际可开上下文的估算

**【推断】** 总内存需求 ≈ 权重体积 + KV cache（目标上下文）+ 计算缓冲（约 0.5–1.5 GB）+ 运行时开销。

**8GB 机器**（系统 + 应用已占 3–4 GB，**可用约 4–5 GB**）：

| 模型 | 权重 | 8K ctx | 16K ctx | 32K ctx |
|---|---|---|---|---|
| Qwen3.5-4B Q4_K_M | 2.55 | **3.6** ✅ | 3.9 ✅ | 4.6 ⚠️ |
| Qwen3.5-4B UD-IQ2_XXS | 1.42 | 2.5 ✅ | 2.8 ✅ | 3.5 ✅ |
| Qwen3.1.7B Q4_K_M | 1.03 | 2.1 ✅ | 2.3 ✅ | 3.0 ✅ |
| Qwen3-4B Q4_K_M | 2.33 | 3.4 ✅ | 3.6 ✅ | 4.3 ⚠️ |
| Qwen2.5-Coder-7B Q4_K_M | 4.36 | 5.4 ❌ | 5.7 ❌ | 6.4 ❌ |
| Gemma 4 E4B Q4_K_M | 4.64 | 5.7 ❌ | 6.0 ❌ | 6.7 ❌ |

**结论：8GB 机器上 4B 是硬上限，且实际上下文建议开 8K–16K。**

**16GB 机器**（可用约 11–12 GB）：

| 模型 | 权重 | 8K | 32K | 64K |
|---|---|---|---|---|
| Qwen3.5-9B Q4_K_M | 5.29 | 6.4 ✅ | 7.4 ✅ | 8.4 ✅ |
| Qwen3.5-9B Q5_K_M | 6.13 | 7.2 ✅ | 8.2 ✅ | 9.2 ✅ |
| Gemma 4 12B Q4_K_M | 6.63 | 7.7 ✅ | 8.8 ✅ | 10.3 ✅（紧） |
| Qwen3.8-27B UD-Q4_K_M | 15.33 | 16.5 ❌ | 17.5 ❌ | ❌ |
| Qwen3.8-27B UD-IQ2_XXS | 6.77 | 7.9 ✅ | 8.9 ✅ | 10.4 ✅（质量损失大） |

**24–32GB 机器**（可用约 19–26 GB）：

| 模型 | 权重 | 32K | 128K |
|---|---|---|---|
| Qwen3.8-27B UD-Q4_K_M | 15.33 | **17.5** ✅ | 23.5 ✅（32GB 档） |
| Qwen3.8-27B UD-Q5_K_M | 18.41 | 20.6 ✅ | 26.6 ✅（32GB 档，紧） |
| Gemma 4 12B Q8_0 | 11.80 | 13.9 ✅ | 17.9 ✅ |

### 4.5 内存预算的完整公式（给实现者）

```
总需求 = 权重体积
       + KV cache = 2 × n_layers × n_kv_heads × head_dim × ctx × kv_quant_bytes
       + 计算缓冲 ≈ 0.5 ~ 1.5 GB（与 batch size、并发 slot 数正相关）
       + 运行时开销 ≈ 0.2 ~ 0.5 GB（llama-server 自身 + 映射）
```

**给 8GB 用户的默认值建议**：
```
--ctx-size 8192
--kv-unified                     # 单 slot 时共享 KV，减少碎片
--parallel 1                     # 不要多 slot，每个 slot 一份 KV
--batch-size 512                 # 别太大，prefill 缓冲吃内存
-m <model>.gguf
```
**给 16GB 用户**：`-c 32768`；**给 32GB 用户**：`-c 131072`（Qwen3.8-27B）或 `-c 262144`（Gemma 4 12B，12.7 GB + 权重）。

---
## 5. 小模型做工具调用的可靠性：工程方案

### 5.1 先看数据：问题有多大

**【社区实测】** BFCL（Berkeley Function Calling Leaderboard）v4 的核心发现是 **single-call AST 准确率与 multi-turn 准确率之间存在巨大落差** —— 单轮调对，不代表多轮对话里不跑偏。

**【社区实测】** luxand 跑分（§3.1）：即使是最强的本地小模型，agentic score 也在 50%–73% 区间。**换句话说：大约每 4 次 agentic 任务就有 1 次失败。**

**如果你的产品假设「模型每次都调对工具」，这个假设是错的。** 好消息是：这些失败高度可预测、可拦截、可重试。

### 5.2 失败模式分类（按你的架构逐条对照）

| # | 失败模式 | 症状 | 你的架构里最可能出现在哪 |
|---|---|---|---|
| **F1** | **schema misalignment**（幻觉工具名） | 调用了不存在的工具，或把工具名拼错/改写 | **最常见**。模型从训练语料里"创造"了一个听起来合理的工具名 |
| **F2** | **工具选择错误** | 工具存在、名字对，但选错了工具（该用 `read_file` 用了 `list_dir`） | 参数提取层难捕捉，需要业务校验 |
| **F3** | **参数值幻觉** | 工具对、参数名对，但值是编的（引用不存在的文件 ID、不存在的列名） | **最危险**：可能"看起来成功" |
| **F4** | **枚举值幻觉** | 参数要求 `mode: "fast" \| "thorough"`，模型输出了 `"quick"` | **可 100% 拦截**（枚举校验） |
| **F5** | **类型错误** | 数字传成字符串、布尔传成 `"true"` | **可 100% 拦截**（schema 校验） |
| **F6** | **缺必填字段** | 少传参数 | **可 100% 拦截** |
| **F7** | **content bleeding**（内容渗漏） | 模型的解释性文字混进了工具调用参数里 | 常见于 thinking 模式未正确关闭或模板不对 |
| **F8** | **schema drift**（schema 漂移） | 同一 schema 在不同轮次被模型理解成不同形状（数组 vs 对象） | 多轮对话中常见 |
| **F9** | **提前终止** | 该调 3 个工具，只调了 1 个就回答了 | 长流程的主要失败模式 |
| **F10** | **无限循环** | 反复调同一个工具、参数不变 | 必须有硬性重试预算 |
| **F11** | **grammar 违规** | 有约束解码时不该发生；无约束时输出非法 JSON | **由 grammar 彻底消灭** |

**【社区实测】** 关于 F1 有一篇关键论文值得读：
> **Don't Adapt Small Language Models for Tools; Adapt Tool Schemas to the Models**（PA-Tool, **ACL 2026 Main**, arXiv:2510.07248）
> 核心发现：SLM 工具调用失败的主因是 **schema misalignment**（幻觉不存在的工具名）；提出 PA-Tool（training-free，用 pretraining peakedness 重命名工具组件）；在 MetaTool / RoTBench 上提升最高 **17%**，schema misalignment 类错误降低 **80%**。

**这对你的直接含义**：**工具命名不是随便起的。** 工具名应该贴近模型的预训练分布（用训练语料里常见的名词短语），而不是你的内部代码命名习惯。这是一个几乎零成本、收益可观的优化点。

### 5.3 分层防御架构（核心方案）

**不要指望模型自觉。** 用四层递进的防御，每层拦住不同类型的失败：

```
┌─ 第 4 层：read-after-write 验证 ────────────────┐
│  执行工具后，重新读取状态确认变更真的生效        │
│  拦截 F3（值幻觉导致"看起来成功"）              │
└──────────────────────────────────────────────────┘
┌─ 第 3 层：业务语义校验 ─────────────────────────┐
│  业务规则：参数值是否在真实语料里存在              │
│  拦截 F3 / F9（流程完整性）                      │
└──────────────────────────────────────────────────┘
┌─ 第 2 层：JSON Schema 结构校验 ─────────────────┐
│  Pydantic / Zod 校验：类型、必填、枚举、范围      │
│  拦截 F4 / F5 / F6 / F8                         │
└──────────────────────────────────────────────────┘
┌─ 第 1 层：Grammar 约束解码（语法层）────────────┐
│  GBNF 语法强制输出合法 JSON 且字段齐全            │
│  拦截 F11（非法 JSON）                          │
└──────────────────────────────────────────────────┘
```

**关键认知：第 1 层保证「语法上不可能错」，但完全不保证「语义上对」。** 很多人只做第 1 层就以为解决了问题——这是最常见的误判。**F3（参数值幻觉）只有第 3、4 层能拦。**

### 5.4 第 1 层：Grammar 约束解码（具体配置）

#### llama.cpp 侧

**【官方文档】** `tools/server/README.md`：
- OpenAI 兼容层：`response_format: {type: "json_schema", schema: {...}}`
- 原生 `/completion` 端点：`json_schema` 字段
- 命令行：`--json-schema` / `--grammar`

```bash
# 推荐：OpenAI 兼容层 + response_format
curl http://127.0.0.1:8080/v1/chat/completions \
  -d '{
    "model": "local",
    "messages": [...],
    "response_format": {
      "type": "json_schema",
      "schema": {
        "type": "object",
        "properties": {
          "action": {"type":"string","enum":["read","summarize","translate"]},
          "path":   {"type":"string"},
          "flags":  {"type":"array","items":{"type":"string"}}
        },
        "required": ["action"],
        "additionalProperties": false
      }
    }
  }'
```

**要点**：
- **务必加 `"additionalProperties": false`**。llama.cpp 的 grammar 会严格遵守它，模型不能塞进额外字段（这是防 content bleeding 的关键）。
- **枚举用 `enum` 而不是 `description` 里描述**。grammar 能保证枚举值合法；description 只是提示。
- **每个必填字段都列进 `required`**。

#### Ollama 侧（如果用 Ollama 做后端）

**【官方文档】** `docs.ollama.com/capabilities/structured-outputs`：`format` 字段支持 `"json"` 或完整 JSON Schema。建议用 Pydantic / Zod 生成 schema，temperature 设为 0。

#### 关于「约束解码 vs 自由生成」的权衡

**【工程建议】** 分场景决定，不要一刀切：

| 场景 | 建议 |
|---|---|
| 抽取、分类、格式化（简历字段、发票信息、标签） | **强制 grammar**。错误成本低、可枚举、可校验 → grammar 让它 100% 正确 |
| 工具调用参数 | **强制 grammar**（把 tool schema 转成 grammar） |
| 自由写作、解释、总结 | **不用 grammar**。约束会伤害表达力 |
| 创意类、需要多种形态的输出 | **不用 grammar**，用宽松 JSON + schema 校验 + 重试 |

**注意 grammar 的代价**：约束解码会**限制采样空间**，在某些模型上会略微降低语义质量（模型被逼着填一个它本来想用自然语言表达的值）。**【推断】** 对抽取类任务这个代价可忽略；对推理类任务不要用。

### 5.5 第 2 层：Schema 校验 + 重试（具体工程建议）

```python
# 伪代码：完整的校验 + 重试循环
from pydantic import BaseModel, ValidationError

class ToolCall(BaseModel):
    action: Literal["read", "summarize", "translate"]
    path: str
    flags: list[str] = []

MAX_RETRY = 3          # 重试预算硬上限（对应 F10）
retry_count = 0

while retry_count < MAX_RETRY:
    resp = llm.chat(
        messages=messages,
        response_format={"type": "json_schema", "schema": ToolCall.model_json_schema()},
        temperature=0,                       # 结构化输出：temperature 必须 0
    )
    try:
        call = ToolCall.model_validate_json(resp.content)   # 第 2 层
        break
    except ValidationError as e:
        # 把具体的校验错误回灌给模型，让它自己改
        messages.append({"role": "assistant", "content": resp.content})
        messages.append({
            "role": "user",
            "content": f"上一次调用参数不合法，具体错误：\n{e}\n请只输出修正后的 JSON。"
        })
        retry_count += 1
else:
    return graceful_fallback()   # 降级：告知用户 / 走确定性分支
```

**要点**：
1. **`temperature = 0`** —— 这是结构化输出的第一原则。
2. **错误信息要具体**。「JSON 解析失败」没用；「`action` 必须是 'read'/'summarize'/'translate' 之一，你输出了 'quick'」才有用。
3. **重试上限 2–3 次**，超过就降级。**无限重试是小模型 agent 的头号自杀方式**（F10）。
4. **重试时把上一轮的错误输出留在对话里**（assistant + user 两条），否则模型不知道自己错在哪。

### 5.6 第 3、4 层：业务校验与 read-after-write

**这一层是"固定脚本 + 模型"架构的最大价值所在** —— 因为你手上有确定的业务逻辑，可以做模型做不到的校验。

#### 业务校验（第 3 层）

```python
# 校验参数值是否指向真实存在的资源
def validate_business(call: ToolCall, fs: FileSystem) -> list[str]:
    errors = []
    if call.action == "read":
        if not fs.exists(call.path):
            errors.append(f"文件不存在：{call.path}。可用文件：{fs.suggest(call.path)}")
        elif not fs.is_allowed(call.path):
            errors.append(f"无权访问：{call.path}")   # 路径越界防护
    return errors
```

**通用原则**：**模型负责"意图→参数的映射"，确定性代码负责"参数是否合法、是否有权限、是否有前置条件"。**

#### read-after-write（第 4 层）

```python
def execute(call: ToolCall) -> ToolResult:
    result = dispatch(call)                    # 执行
    # read-after-write：写操作后重新读取状态
    if call.action in WRITE_ACTIONS:
        actual = read_state(call.target)
        if not matches(actual, result.expected):
            return ToolResult(ok=False, error="写入结果与预期不符，请检查权限或磁盘状态")
        result.verified = True
    return result
```

**为什么这层最重要**：F3（参数值幻觉）如果模型编了一个不存在的文件 ID，通常会报错；但如果模型编了一个**存在但语义错误**的路径（比如把 `data/raw` 写成 `data/raw_2`），工具会"成功"返回一个空结果或错误数据，模型就会基于错误数据给出错误答案。**read-after-write 是唯一能发现"静默失败"的手段。**

### 5.7 Prompt 与工具描述的写法（免费的质量提升）

#### 工具数量控制

**【工程建议】** **同时暴露的工具数量 ≤ 5–6 个**。

**理由（【推断，基于已知现象】）**：工具数量增加时，模型的选择准确率下降，且**幻觉工具名（F1）的概率上升** —— 更多的工具名进入了模型的"混淆空间"。这与「schema misalignment 是主因」的论文结论一致（【社区实测】arXiv:2510.07248）。

**做法**：不要把 30 个工具一次性塞进 system prompt。用**两级路由**：
```
用户意图 → 粗分类（3–5 个工具的分类器）→ 选定工具组（3–5 个具体工具）→ 执行
```
这正是你的「固定脚本 + 模型」架构天然擅长的 —— 路由这一步用确定性脚本做。

#### 工具描述写法

```json
{
  "name": "read_csv_columns",
  "description": "读取一个 CSV 文件的列名和前 3 行数据，用于确定该文件的结构。",
  "parameters": {
    "type": "object",
    "properties": {
      "file_path": {
        "type": "string",
        "description": "CSV 文件的绝对路径，例如 /home/user/data/expression.csv"
      },
      "n_preview_rows": {
        "type": "integer",
        "description": "预览行数，默认 3，最大 20",
        "minimum": 1,
        "maximum": 20
      }
    },
    "required": ["file_path"]
  }
}
```

**具体规则（每一条都有已知失败模式支撑）**：
1. **描述里写清楚「什么时候用这个工具」**，不只是「这个工具做什么」。模型选择工具靠的是 use-case 匹配。
2. **参数描述里给一个具体例子**（如 `例如 /home/user/data/expression.csv`）→ 直接降低 F3（值幻觉）。
3. **数值参数给 `minimum` / `maximum`** → grammar 能强制，模型不会传 999999。
4. **工具名用常见的名词短语**（`read_csv_columns` 而不是 `fetchDatasetSchema`）→ 对齐 PA-Tool 的发现。
5. **不要在 description 里写实现细节**（"底层用 pandas"），模型不需要这个，且会干扰选择。
6. **同名工具不要有语义重叠**。`read_file` 和 `read_text_file` 同时存在会让模型 50/50 猜。

#### 系统提示模板

```
你是一个本地 AI 助手的执行引擎。你只能通过调用工具来获取信息或执行操作。

规则：
1. 每次只调用一个工具，等待结果返回后再决定下一步。
2. 调用工具时只输出符合给定 schema 的 JSON，不要输出任何解释文字。
3. 如果工具返回的错误信息，修正参数后重试，最多 2 次。
4. 如果信息不足，先调用只读工具获取信息，不要猜测。
5. 完成所有必要调用后，用简洁的中文回答用户。
```

**要点**：
- 规则 2 直接对治 F7（content bleeding）。
- 规则 3 给了模型**自行控制的重试预算**（配合你的硬上限）。
- 规则 4 对治 F3。

#### Chat template：最容易踩的坑

**【官方文档】** llama.cpp 的 OpenAI-style tool calling **依赖 Jinja 模板**，必须启动时加 `--jinja`。

**如果不加 `--jinja`**，llama.cpp 会用内置的通用模板，**模型看到的是自己没见过的工具调用格式** → 工具调用几乎必然失败，而且失败得很隐蔽（不会报错，只是模型用自然语言描述它想调什么）。

**其它相关事实**：
- **【社区实测】** 社区有修正版模板项目（Qwen-Fixed-Chat-Templates）—— 说明官方模板与部分模型的训练格式存在偏差。**【工程建议】** 启动时做一次自检（§2.3 第 4 点）。
- **【官方文档】** Qwen3.5 系列的 thinking 默认开启，且**不支持** `/think` / `/nothink` 软切换，必须用 `enable_thinking=False` 关闭。在 llama.cpp 里对应 `--chat-template-kwargs '{"enable_thinking":false}'`。
- **【工程建议】** **工具调用场景一律关闭 thinking**。原因：(a) thinking 会显著增加延迟和 token 消耗；(b) thinking 块容易造成 F7（内容渗漏）；(c) 官方采样建议是 temp 0.6（thinking）/ 0.7（instruct），但**结构化输出你应该用 temp 0**。
- **【官方文档】** Qwen3.5-4B 的采样参数：thinking 通用 temp 1.0/top_p 0.95/top_k 20；**精确编码 temp 0.6**；instruct 通用 temp 0.7/top_p 0.8/top_k 20。**【工程建议】** 工具调用场景用 temp 0（配合 grammar）或 0.2（不用 grammar）。

### 5.8 Few-shot 的用法

**【工程建议】** 在工具调用场景，few-shot **只放 1–2 个例子，且必须紧邻当前请求**。

**为什么不是更多**：
- 上下文越长，prefill 越慢（Windows CPU 上 10k token 的 prompt 可能要 30–60 秒）；
- 每个 token 都占 KV cache；
- **模型会模仿示例里的具体参数值**（这是 few-shot 的经典副作用：你给它 `"path": "/data/example.csv"`，它可能把用户的真实路径也写成 `/data/example.csv`）→ 反而加剧 F3。

**好的 few-shot 应该展示「结构与边界」，不展示「具体值」**：

```
❌ 错误示例（会诱导参数幻觉）：
{"action":"read","path":"/home/user/data/example.csv"}

✅ 正确示例（展示结构，具体值用占位符）：
{"action":"read","path":"<用户的文件绝对路径>"}
```

### 5.9 运行时配置清单（把上面的都落地）

**llama-server 启动参数（8GB 档推荐）**：
```bash
llama-server \
  -m <models>/Qwen3.5-4B-Q4_K_M.gguf \
  --host 127.0.0.1 --port <random> \
  --ctx-size 8192 \
  --jinja \                              # ← 必需：启用 tool calling
  --chat-template-kwargs '{"enable_thinking":false}' \
  --parallel 1 \
  --batch-size 512 \
  --kv-unified
```

**【官方文档】** 相关参数的存在性已确认：`--jinja`、`--chat-template-file`、`--chat-template-kwargs`、`--ctx-size`/`-c`、`-np`/`--parallel`、`--batch-size`、`--kv-unified`、`--tools all`、`--json-schema`、`--grammar`、`-m`、`-hf`、`--offline`、`--mcp-servers-config`。

**运行时行为**：
- **【官方文档】** Continuous batching 默认启用。
- **【官方文档】** `/v1/responses` 端点存在；**【不确定】** 其状态语义（是否支持 `previous_response_id`）建议实测。

### 5.10 可靠性检查清单（给实现者的 10 条）

1. ✅ 启动必须带 `--jinja`
2. ✅ 启动必须带 `--chat-template-kwargs '{"enable_thinking":false}'`（Qwen3.5/Gemma 4 系）
3. ✅ 启动时做一次自检请求（1 个工具 + 1 个最小 prompt），验证工具被正确解析
4. ✅ 结构化输出 `temperature = 0`
5. ✅ 所有 schema 加 `"additionalProperties": false`
6. ✅ 所有枚举用 `enum` 字段声明
7. ✅ 同时暴露的工具 ≤ 5–6 个（用路由分层）
8. ✅ 重试预算硬上限 2–3 次，超出走确定性降级分支
9. ✅ 校验错误信息要**具体**，并回灌给模型
10. ✅ 写操作后做 read-after-write 验证

---

## 6. 本地嵌入模型（Embedding）

### 6.1 选型对比

| 模型 | 参数量 | 维度 | 上下文 | License | 体积 | 中文 | 适合场景 |
|---|---|---|---|---|---|---|---|
| **Qwen3-Embedding-0.6B** | 596M | **1024**（MRL 可截断至 32–1024） | 32K | **Apache-2.0** | **639 MB**（Q8_0）【官方文档】 | ⭐⭐⭐⭐⭐ | **8GB 档首选** |
| Qwen3-Embedding-0.6B | 同 | 同 | 同 | 同 | 1,197,629,632 → 1.12 GiB（f16）【官方文档】 | 同 | 质量优先 |
| **bge-m3** | 568M | **1024** | **8192** | **MIT** | ≈1.16 GB（f16）【社区聚合】 | ⭐⭐⭐⭐ | **16GB+ 档首选**：dense + sparse + ColBERT 三合一 |
| **Qwen3-Embedding-4B** | 4B | 1024（MRL 32–4096） | 32K | **Apache-2.0** | 2.5 GB (Q4_K_M) / 4.28 GB (Q8_0)【官方文档】 | ⭐⭐⭐⭐⭐ | 24GB+ 档，质量最优 |
| **Qwen3-Embedding-8B** | 8B | 1024（**MRL 32–4096**） | 32K | **Apache-2.0** | 【官方文档·模型卡】 | ⭐⭐⭐⭐⭐ | 高精度检索，24GB+ 档 |
| gpt-oss-20b | 21B MoE | — | — | Apache-2.0 | ≈11.6 GB【社区聚合】 | — | ❌ 太重，且主要是 LM |

**【官方文档】** 核实细节：
- `Qwen/Qwen3-Embedding-0.6B-GGUF` 官方仓库**只有两个文件**：`Qwen3-Embedding-0.6B-Q8_0.gguf`（639,150,592 字节）和 `-f16.gguf`（1,197,629,632 字节）。**没有 Q4_K_M。**
- `Qwen/Qwen3-Embedding-4B-GGUF` 官方仓库提供完整阶梯：Q4_K_M 2.5 GB / Q5_K_M 2.89 GB / Q6_K 3.31 GB / Q8_0 4.28 GB / f16 8.05 GB。
- `BAAI/bge-m3` 模型卡：**1024 维**，**8192** seq length，100+ 语言，dense + sparse + multi-vector(ColBERT) 三合一，**MIT**。

### 6.2 中文效果与选型建议

**中文效果**：
- **Qwen3-Embedding 系**：在中文检索上通常优于 bge 系（训练数据里中文占比更高，且是 Qwen 系的 instruction-aware 设计）。**【社区聚合】** 具体排名依评测集而异，我**不给具体 MTEB 分数** —— 那类数字在不同版本/子集间差异大且易过时。
- **bge-m3**：多语言强、支持 sparse（可以走 BM25 融合），对中英混合文档表现稳。

**选型规则**：

| 场景 | 推荐 | 理由 |
|---|---|---|
| **中文为主、8GB 机器** | **Qwen3-Embedding-0.6B Q8_0 (639 MB)** | Apache-2.0、1024 维可截断、中文强、体积可忽略 |
| **中英混合、需要 sparse 检索** | **bge-m3 f16** | MIT、三合一、可与 BM25 融合 |
| **24GB+、追求最高检索质量** | **Qwen3-Embedding-4B Q8_0** | 中文最优、体积仍可接受 |
| **需要极低延迟** | 0.6B + 维度截断到 256/512 | MRL 运行时截断，**无需重新训练** |

### 6.3 三个关键技术点

#### ① Matryoshka（运行时截断维度）

**【官方文档】** Qwen3-Embedding 支持 MRL（Matryoshka Representation Learning），用户可自定义输出维度 **32–4096**。

**这意味着**：你可以先用一个模型，用**不同维度**跑不同的索引 —— 小索引用 256 维（存储和检索都快 4 倍），高精度索引用 1024 维。**同一模型，一套权重，多种索引配置。** 这是给小内存产品的关键杠杆。

**【工程建议】** 索引维度一旦确定就**不要改**（改了要全量重建）。建议：
- 8GB 档：256 维（1 万条文档 ≈ 10 MB）
- 16GB 档：512 维
- 24GB+ 档：1024 维

#### ② instruction-aware 查询侧前缀

**【官方文档】** Qwen3-Embedding 支持在**查询侧**加 instruction 前缀（文档侧不加）。

**【工程建议】** 按任务类型给不同前缀，例如：
```
"Given a user query, retrieve relevant passages that answer the query"
```
不同任务类型（事实问答 / 代码检索 / 摘要）用不同指令前缀，能显著提升召回。**这是免费的质量提升，成本只是几行代码。**

#### ③ dense / sparse / multi-vector 混合检索

**【官方文档】** bge-m3 同时提供 dense（稠密向量）、sparse（稀疏权重，可当 BM25 替代）、multi-vector（ColBERT 式细粒度）。

**【工程建议】** 混合检索的收益/复杂度比：
- **8GB 档：只用 dense。** 简单、快、够用。加 sparse 会引入额外的 tokenizer/索引复杂度，对小语料收益有限。
- **16GB+ 档：dense + sparse 融合**（`score = α × dense_score + (1-α) × sparse_score`，α ≈ 0.7 起调）。**【推断】** 这在中文上的召回提升通常比单纯换更大的 embedding 模型更明显。

### 6.4 嵌入模型的运行时接入

**llama.cpp**：
```bash
# 【官方文档】/v1/embeddings 端点存在
curl http://127.0.0.1:8080/v1/embeddings \
  -d '{"model":"local","input":["要嵌入的文本"]}'
```
**【官方文档】** llama-server 还提供原生 `/embedding`、`/embeddings`、`/reranking`、`/v1/rerank`、`/v1/reranking` 端点。

**⚠️ 部署注意（关键）**：
1. **embedding 模型和对话模型是两个不同的模型文件** → **必须跑两个 llama-server 实例**（两个进程，各占一份内存）。或者用 llama-server 的多模型支持（`-m` 多次 / `--models`），但显存和 KV 预算要分开算。
2. **【官方文档】** embedding 端点**不需要 `--jinja`**（没有 chat template 概念）。
3. **Qwen3-Embedding-0.6B 官方只有 Q8_0** → 正好，嵌入模型对量化敏感，用 Q8_0 是对的。

### 6.5 Embedding 档位建议

| 内存档 | Embedding 选择 | 体积 | 索引维度 | 备注 |
|---|---|---|---|---|
| **8GB** | Qwen3-Embedding-0.6B Q8_0 | 639 MB | 256 | 全部模型加起来约 3.4 GB，留足系统空间 |
| **16GB** | bge-m3 f16 **或** Qwen3-Embedding-0.6B Q8_0 | 0.64–1.16 GB | 512 | 想省内存就用 0.6B；想用混合检索就用 bge-m3 |
| **24GB+** | Qwen3-Embedding-4B Q8_0 | 4.28 GB | 1024 | 中文检索质量最优 |

**8GB 档的内存总账（【推断】）**：
```
Qwen3.5-4B Q4_K_M     2.55 GiB  (权重)
+ KV cache 8K         0.25 GiB
+ 计算缓冲            ~0.8 GiB
+ llama-server 开销   ~0.3 GiB
= 约 3.9 GiB
+ Qwen3-Embedding-0.6B 0.60 GiB
= 约 4.5 GiB
+ 应用本体 + OS        ~3.0 GiB
= 约 7.5 GiB  ← 8GB 机器的紧张上限
```
**这解释了为什么 8GB 档必须用 4B 而不是 8B**，也解释了为什么 8GB 档的上下文只能开 8K–16K。

---

## 7. 推荐组合与降级策略

### 7.0 三个档位的总览

| | **8GB 档** | **16GB 档** | **24–32GB+ 档** |
|---|---|---|---|
| **主模型（通用）** | **Qwen3.5-4B** Q4_K_M (2.55 GiB) | **Qwen3.5-9B** Q4_K_M (5.29 GiB) | **Qwen3.8-27B** UD-Q4_K_M (15.33 GiB)<br>*或* Gemma 4 12B Q4_K_M (6.63 GiB) |
| **轻量模型（路由/分类/摘要头）** | **Qwen3-1.7B** Q4_K_M (1.03 GiB)<br>*或* 直接用主模型 | **Qwen3.5-4B** Q4_K_M (2.55 GiB) | **Qwen3.5-9B** Q4_K_M (5.29 GiB) |
| **Embedding** | **Qwen3-Embedding-0.6B** Q8_0 (0.60 GiB)<br>维度 256 | **bge-m3** f16 (1.16 GiB)<br>*或* Qwen3-Embedding-0.6B，维度 512 | **Qwen3-Embedding-4B** Q8_0 (4.28 GiB)<br>维度 1024 |
| **代码模型** | ❌ 不单独装，用确定性脚本替代 | Qwen2.5-Coder-7B Q4_K_M (4.36 GiB) *按需下载* | 复用主模型（Qwen3.8-27B 代码能力更强） |
| **默认上下文** | **8K**（最大 16K） | **32K**（最大 64K） | **128K**（Qwen3.8-27B）/ 256K（Gemma 4 12B） |
| **安装包内含** | 应用 + sidecar + **主模型 + embedding** | 应用 + sidecar + **主模型** | 应用 + sidecar + **主模型** |

**三档共同的固定配置**：
```
llama-server --jinja --chat-template-kwargs '{"enable_thinking":false}'
```
**代码模型和轻量模型一律「按需下载」**（不进安装包、不预下载），由场景包声明式触发。

### 7.1 8GB 档详案

**目标机器**：4–8GB 内存的家用 Windows 笔记本 / 老 MacBook Air，核显或 Intel 核显，CPU-only 推理。

**主模型：Qwen3.5-4B Q4_K_M**（2.55 GiB）

**为什么是它**：
- 【官方文档】**BFCL-V4 50.3 / TAU2-Bench 79.9** —— 4B 尺寸里工具调用最强的一档；
- 【官方文档】**262K 原生上下文 + 1.01M YaRN** —— 但实际只开 8–16K；
- 【官方文档】hybrid 架构（32 层中只有 8 层全注意力）→ **KV cache 仅 32 KiB/token**，32K 上下文只要 1 GB；
- 【官方文档】Apache-2.0；
- 【社区实测】社区 agentic 跑分 67.0%，**打平 Gemma 4 26B-A4B Q4（16.8 GB）**。

**为什么不用 Gemma 4 E2B**（2.3B eff / 5.1B tot，Q4_K_M ≈3.11 GB）：
- 【社区实测】agentic score 51.1%，**比 Qwen3.5-4B 低 16 个百分点**；
- 【社区实测】体量反而更大（E2B 的 per-layer embeddings 让压缩比差）。
**→ 不推荐。**

**8GB 档的具体配置**：
```bash
llama-server -m Qwen3.5-4B-Q4_K_M.gguf \
  --ctx-size 8192 --parallel 1 --batch-size 512 --kv-unified \
  --jinja --chat-template-kwargs '{"enable_thinking":false}'
```

**轻量模型**：**Qwen3-1.7B Q4_K_M**（1.03 GiB）【仓库实测】
- 用途：意图分类、路由判断、标题生成、简单改写；
- 【官方文档】支持工具调用但能力有限 → **只用于「从 3–5 个固定类别里选一个」**这类任务；
- ⚠️ 注意：装它意味着总内存 +1.03 GiB。**如果内存吃紧，优先用主模型 + 更短的输出长度，不要装轻量模型。**

**Embedding**：Qwen3-Embedding-0.6B Q8_0（0.60 GiB），索引维度 **256**。

**8GB 的实际表现预期**（**【推断】**，基于 §4.2 的带宽公式）：
| 硬件 | 预期 tok/s | 用户感知 |
|---|---|---|
| M1 / M2 MacBook Air（Apple Silicon，8GB） | **30–50** | 很流畅 |
| M4 / 基础款 M 系列 Mac mini（8GB） | **50–70** | 非常流畅 |
| Intel Mac（i7，8GB，仅 CPU） | **8–12** | 能用，需流式输出 |
| Windows N100 / N305 小主机 | **8–15** | 能用，需流式输出 |
| Windows 8 核 AVX2 + DDR5 | **12–20** | 尚可 |
| Windows 8 核 AVX2 + **单通道 DDR4** | **6–10** | 明显慢 → 需提示用户插双通道 |

### 7.2 16GB 档详案

**主模型：Qwen3.5-9B Q4_K_M**（5.29 GiB）

**为什么是它**：
- 【官方文档】Apache-2.0；原生 262K / YaRN 1.01M；**201 种语言及方言**（多语言能力强）；
- 【官方文档】明确支持 tool calling；
- 【官方文档】hybrid 架构 → **KV cache 仍只有 32 KiB/token**（与 4B 相同！），32K 上下文仅 1 GB；
- 【推断】比 Qwen3-8B（同为 5.03 GB）好一代：更长上下文、更强工具调用、中文更强。

**16GB 的内存总账**（**【推断】**）：
```
Qwen3.5-9B Q4_K_M     5.29 GiB
+ KV cache 32K        1.00 GiB
+ 计算缓冲            ~1.0 GiB
+ llama-server 开销   ~0.4 GiB
= 约 7.7 GiB
+ OS + 应用            ~3.5 GiB
= 约 11.2 GiB  ← 16GB 机器 comfortable
+ 若装轻量模型 Qwen3.5-4B (2.55) = 13.8 GiB  ← 仍 OK 但要注意
+ 若装 bge-m3 (1.16)     = 14.9 GiB  ← 16GB 机器接近上限
```

**轻量模型**：**Qwen3.5-4B Q4_K_M**（2.55 GiB）—— 同系列，模板一致（同一个 `--jinja` 配置），质量好于 Qwen3-1.7B。

**Embedding**：bge-m3 f16（1.16 GiB），维度 512，**启用 dense + sparse 混合检索**。

**代码模型（按需）**：Qwen2.5-Coder-7B Q4_K_M（4.36 GiB），用户主动下载。⚠️ 加上它总内存到 ~15.5 GiB，**必须在 UI 里提示**。

### 7.3 24–32GB+ 档详案

**主模型（首选）：Qwen3.8-27B UD-Q4_K_M**（15.33 GiB）

**为什么**：
- 【社区实测】2026-08-14 发布，Apache-2.0，是 Qwen3.6 的继任者；
- 【社区实测】27B dense，64 层，**只有 16 层产生 KV cache** → **64 KiB/token**，32K 上下文仅 2.0 GB；
- 【社区实测】原生视觉-语言（文本/图像/视频），thinking 可开关 + `reasoning_effort` 三档；
- 【社区实测】代码能力是 2026 年开源模型第一梯队（SWE-bench Verified 官方自报 77.2%）；
- 【仓库实测】UD-IQ2_XXS 版本只有 6.77 GiB → **如果用户的卡/内存吃紧，降到 2-bit 也能跑**。

**备选主模型：Gemma 4 12B-it Q4_K_M**（6.63 GiB）
- 【官方文档】Apache-2.0；256K 上下文；**encoder-free 统一多模态**（文本/图像/音频）；**明确支持原生 function calling**；
- 【仓库实测】mmproj 只有 175 MB（Qwen 的 1/5）→ **多模态场景的内存效率明显更好**；
- 内存友好得多（6.63 vs 15.33 GiB），**如果用户只有 24GB 统一内存又想要多模态，选它**。

**24GB 机器的两个选项对比**：
| | Qwen3.8-27B UD-Q4_K_M | Gemma 4 12B Q4_K_M |
|---|---|---|
| 权重 | 15.33 GiB | 6.63 GiB |
| 32K 上下文总内存 | **17.5 GiB** | 8.8 GiB |
| 128K 上下文总内存 | 23.5 GiB | 17.9 GiB |
| 代码能力 | ⭐⭐⭐⭐⭐ | ⭐⭐⭐⭐ |
| 工具调用 | ⭐⭐⭐⭐ | ⭐⭐⭐⭐⭐（官方明列 FC） |
| 多模态（含音频） | ❌ | ✅ |
| 视觉成本 | mmproj 0.87 GiB | mmproj 0.16 GiB |

**【工程建议】**：32GB+ 机器默认给 **Qwen3.8-27B**；如果场景包里有 OCR/听写类需求，给 **Gemma 4 12B**。**两者不共存**（15.33 + 6.63 = 22 GiB 权重 + KV，在 32GB 上勉强但没必要）。

**轻量模型**：Qwen3.5-9B Q4_K_M（5.29 GiB）。

**Embedding**：Qwen3-Embedding-4B Q8_0（4.28 GiB），维度 1024。

**可选附加**：Qwen3-Embedding-4B + 一个 reranker 做两阶段检索。**【不确定】** Qwen3-Reranker 的 GGUF 体积我未核实，若要用请自行确认。

### 7.4 优雅降级策略（核心章节）

**降级的四个层次，从轻到重**：

#### 层次 1：上下文降级（最轻，用户几乎无感）

| 触发条件 | 动作 |
|---|---|
| 用户上传长文档，总内存不够 | **先做检索裁剪**（embedding 召回 top-k 段落）而不是直接降上下文 |
| KV cache 会撑爆内存 | 启用 **KV cache 量化** `-ctk q8_0 -ctv q8_0` → 上下文长度翻倍，内存减半（【推断】质量略降） |
| 仍然不够 | 逐级降 `-c`：32K → 16K → 8K → 4K |
| 仍然不够 | 切换到更小的模型档位（见层次 2） |

**优先级**：**裁剪上下文 > KV 量化 > 减上下文长度 > 换小模型**。前两者对体验伤害最小。

#### 层次 2：模型档位降级

```
检测到内存不足 →
  ① 同一模型换更低量化（Q4_K_M → UD-Q3_K_XL → UD-IQ2_XXS）
  ② 换同代更小尺寸（Qwen3.5-9B → Qwen3.5-4B → Qwen3-1.7B）
  ③ 换更旧但更省内存的模型（Qwen3.5-4B → Qwen3-4B Q4_K_M，2.33 GiB）
  ④ 进入「无 LLM 降级模式」（见层次 4）
```

**具体的量化降级阶梯**（**【仓库实测】**，全部同架构同系列，质量递减）：
```
Qwen3.5-4B: Q4_K_M (2.55) → UD-Q3_K_XL (2.27) → UD-Q2_K_XL (1.81) → UD-IQ2_XXS (1.42)
Qwen3.5-9B: Q4_K_M (5.29) → UD-Q4_K_XL (5.56) → UD-Q3_K_XL (4.71) → UD-IQ2_XXS (2.97)
```
**注意**：不是所有「更小的量化」都更小（Qwen3.5-9B 的 UD-Q4_K_XL 5.56 > 标准 Q4_K_M 5.29），因为 Unsloth Dynamic 把更多张量留在高精度。

#### 层次 3：功能降级（关闭重功能）

当内存不足以支撑完整功能时，**明确告诉用户「已切换到轻量模式」**，而不是让功能悄悄变差：

| 关闭的功能 | 省下的资源 | 用户的替代路径 |
|---|---|---|
| **RAG / 文件记忆** | embedding 模型 0.6–4.3 GiB + 索引内存 | 只处理当前对话 |
| **视觉能力**（mmproj） | 0.16–0.87 GiB | 提示「该功能需要更多内存」 |
| **多模型并行**（轻量模型） | 1.0–5.3 GiB | 主模型承担全部任务（接受更慢） |
| **长上下文** | KV cache | 提示「文档太长，已只分析前 N 页」 |
| **MTP 推测解码** | 草稿模型 0.09–1.28 GiB | 速度略降，质量不变 |

**MTP 是最容易被忽略的降级项**：Gemma 4 E4B 的 mtp 只有 **98,653,248 字节（94 MiB）**，Qwen3.8-27B 的 mtp 是 1.28 GiB。**内存紧张时先关 MTP**（质量不变，只掉速度）。

#### 层次 4：无 LLM 降级模式（最后的兜底）

**这是「固定脚本 + 模型」架构的最大优势**：即使模型完全跑不起来，产品仍然有可用价值。

```
模型不可用（加载失败 / 内存不足 / 用户禁用）→
  ① 纯确定性功能全部照常工作：
     - 文本清理、格式转换、大小写/日期/单位换算
     - 正则抽取、字段映射、CSV/Excel 读写
     - 文件重命名、分类、批量操作
     - 模板套用、清单核对、差异比对
  ② 需要 LLM 的功能降级为：
     - 「返回候选供你选择」而不是「返回唯一答案」
       （例如摘要 → 抽取每段首句作为候选）
     - 「关键词匹配」而不是「语义理解」
  ③ 明确告知用户：「当前处于离线无模型模式，以下功能受限」
```

**【工程建议】** 把「无模型模式」做成一个**显式的产品状态**，而不是异常处理。这既是降级方案，也是隐私用户的一种真实需求（有些用户根本不想加载模型）。

### 7.5 内存不足的自动检测

**【工程建议】** 不要让用户手动选模型。应用启动时自动探测：

```python
def detect_tier() -> Tier:
    total_ram = get_total_physical_memory()          # Windows: GlobalMemoryStatusEx / macOS: sysctl hw.memsize
    free_ram  = get_available_memory()
    gpu_vram   = get_gpu_memory() if has_nvidia_gpu() else 0
    
    usable = total_ram - RESERVED_FOR_OS_AND_APP      # 预留约 3.5 GB
    if usable >= 19: return Tier.HIGH                # 24GB+ 档
    if usable >= 9:  return Tier.MEDIUM              # 16GB 档
    return Tier.LOW                                   # 8GB 档
```

**三个必须做的探测项**：
1. **总内存** —— 决定档位。
2. **GPU 加速能力** —— 有 NVIDIA 卡则开 CUDA/Vulkan；Apple Silicon 走 Metal；Intel 核显走 CPU 或 Vulkan。**【工程建议】** 启动时跑一个 50 token 的基准测速，**把 tok/s 显示给用户**。这比说明书有效 10 倍，也顺便能发现「用户内存插错槽位」这类问题。
3. **可用磁盘空间** —— 模型还没下载完就磁盘满了，是最难排查的崩溃。

### 7.6 三个档位的最终检查清单

#### 8GB 档
- [ ] 主模型 Qwen3.5-4B Q4_K_M（2.55 GiB）**随安装包分发**
- [ ] Embedding Qwen3-Embedding-0.6B Q8_0（0.60 GiB）随包分发
- [ ] 运行时 `--ctx-size 8192 --parallel 1 --batch-size 512 --kv-unified --jinja --chat-template-kwargs '{"enable_thinking":false}'`
- [ ] **不预装**轻量模型和代码模型（内存不够）
- [ ] 上下文超限时优先「检索裁剪」而非直接截断
- [ ] 视觉功能（mmproj）标为「需额外内存」

#### 16GB 档
- [ ] 主模型 Qwen3.5-9B Q4_K_M（5.29 GiB）**随包或首启下载**
- [ ] 轻量模型 Qwen3.5-4B Q4_K_M（2.55 GiB）**按需下载**
- [ ] Embedding bge-m3 f16（1.16 GiB）+ dense/sparse 混合
- [ ] 运行时 `--ctx-size 32768`
- [ ] 代码模型 Qwen2.5-Coder-7B Q4_K_M（4.36 GiB）**按需下载 + 内存提示**

#### 24–32GB+ 档
- [ ] 主模型 Qwen3.8-27B UD-Q4_K_M（15.33 GiB）；多模态需求则 Gemma 4 12B Q4_K_M（6.63 GiB）
- [ ] 轻量模型 Qwen3.5-9B Q4_K_M（5.29 GiB）
- [ ] Embedding Qwen3-Embedding-4B Q8_0（4.28 GiB），维度 1024
- [ ] 运行时 `--ctx-size 131072`（Qwen3.8-27B）
- [ ] MTP 推测解码**默认开启**（Qwen3.8-27B：1.28 GiB；Gemma 4 12B：0.44 GiB）→ 内存紧张时优先关它

---

## 8. 落地建议：按优先级排序的行动项

### P0 —— 决定成败的（不做这些，其它都白搭）

| # | 行动 | 理由 |
|---|---|---|
| **1** | **运行时用 llama.cpp sidecar，不要用 Ollama 作为依赖** | MIT 许可干净、API 面最全、约束解码一等公民、Windows+Intel Mac 双一等公民 |
| **2** | **所有结构化输出走 grammar + schema 双保险** | 这是「工具调用可靠」的唯一可靠路径。不要靠 prompt 祈祷 |
| **3** | **模型按内存分三档固定绑定，不让用户选** | 「选模型」是小白用户的最大流失点。你的价值在场景包，不在模型选择器 |
| **4** | **启动时做工具调用自检** | 一次最小请求验证 `--jinja` 生效。这比线上排查格式错乱便宜 100 倍 |
| **5** | **8GB 档用 Qwen3.5-4B 而不是 Qwen3-8B** | 小一半（2.55 vs 4.68 GiB）、KV cache 少 4 倍、agentic 分数更高 |

### P1 —— 显著提升体验的

| # | 行动 | 理由 |
|---|---|---|
| 6 | **启动时跑 tok/s 基准并显示给用户** | 用户能感知「我的电脑跑得慢」比说明书有用。同时能发现内存插错槽位 |
| 7 | **工具分两级路由（≤5–6 个/层）** | 直接降低 schema misalignment（论文实测降 80%） |
| 8 | **工具参数描述里给具体例子** | 直接降低参数值幻觉 |
| 9 | **KV cache 量化作为降级手段**（`-ctk q8_0`） | 上下文长度翻倍、内存减半，质量损失小 |
| 10 | **做「无模型模式」** | 即使模型挂了产品仍有价值；也是部分用户的真实隐私需求 |

### P2 —— 打磨项

| # | 行动 | 理由 |
|---|---|---|
| 11 | 尝试 MTP 推测解码（Gemma 4 E4B 的 mtp 仅 94 MiB） | 1.5–2× 提速，质量不变 |
| 12 | Embedding 用 MRL 运行时截断维度 | 一套权重多种索引配置 |
| 13 | 查询侧加 instruction 前缀 | 几行代码的召回提升 |
| 14 | 16GB+ 用 dense + sparse 混合检索 | 中文召回提升通常比换更大 embedding 模型更明显 |
| 15 | Windows 版只发 CPU-only 预编译，CUDA 让用户自装 | 简化 NVIDIA EULA 义务链；核显用户才是主力 |

---

## 9. 附录：来源清单与待验证项

### 9.1 本报告使用的主要一手来源

**运行时 / 许可证**
| 来源 | 用途 |
|---|---|
| `github.com/ollama/ollama/blob/main/LICENSE`（原文抓取） | **Ollama = MIT** 的直接证据 |
| `raw.githubusercontent.com/ggml-org/llama.cpp/master/LICENSE` | llama.cpp = MIT |
| `raw.githubusercontent.com/ggml-org/llama.cpp/master/tools/server/README.md` | llama-server 完整 API 面与参数 |
| `raw.githubusercontent.com/ml-explore/mlx-lm/main/mlx_lm/SERVER.md` | MLX server 限制（max_tokens 512 / 无 batching / 不推荐生产） |
| `github.com/janhq/jan/main/LICENSE` + `jan.ai/changelog/2026-10-08-jan-v0.8.5` | Jan = Apache-2.0；Intel Mac 停止支持 |
| `github.com/nomic-ai/gpt4all`（LICENSE）+ `docs.gpt4all.io/gpt4all_api_server` | GPT4All = MIT；仅 4 个端点 |
| `lmstudio.ai/terms` | LM Studio 禁止再分发 / SaaS |
| `docs.ollama.com/api/openai-compatibility` / `capabilities/structured-outputs` / `faq` / `macos` | Ollama API 面、模型路径、平台支持 |
| `github.com/ggml-org/llama.cpp/releases` | 预编译资产清单（含 Windows CUDA 12/13、Vulkan、macOS Intel） |
| `docs.api.nvidia.com/nim/reference/baai-bge-m3` + NVIDIA CUDA Toolkit EULA | CUDA 可再分发组件与义务 |

**模型卡（官方）**
| 来源 | 用途 |
|---|---|
| `huggingface.co/Qwen/Qwen3-8B` | 8.2B / 32K 原生 128K YaRN / Apache-2.0 / 工具调用 / 采样参数 |
| `huggingface.co/Qwen/Qwen3.5-4B` | 4B / 262K 原生 1.01M / BFCL-V4 50.3 / TAU2 79.9 / 层布局 / 采样参数 |
| `huggingface.co/Qwen/Qwen3.5-9B` | 9B / 262K / 201 语言 / tool calling |
| `huggingface.co/Qwen/Qwen3-Embedding-0.6B` / `-8B` | 维度 / MRL / 上下文 / Apache-2.0 |
| `huggingface.co/google/gemma-4-12b-it` | 12B 规格 / 五尺寸表 / encoder-free / function calling / Apache-2.0 |
| `huggingface.co/meta-llama/Llama-3.2-3B-Instruct` | Llama Community License 义务 |
| `huggingface.co/BAAI/bge-m3` | 1024 维 / 8192 ctx / MIT / dense+sparse+ColBERT |

**体积数据（精确字节数）** —— 全部来自 HuggingFace API `?blobs=true`：
`Qwen/Qwen3-{0.6B,1.7B,4B,8B}-GGUF`、`Qwen/Qwen2.5-Coder-7B-Instruct-GGUF`、`Qwen/Qwen3-Embedding-{0.6B,4B}-GGUF`、`unsloth/Qwen3-{1.7B,4B,8B}-GGUF`、`unsloth/Qwen3.5-{4B,9B}-GGUF`、`unsloth/Qwen3.6-27B-GGUF`、`unsloth/Qwen3.8-27B-GGUF`、`unsloth/Qwen3-Coder-30B-A3B-Instruct-GGUF`、`unsloth/gemma-4-{E4B-it,12b-it}-GGUF`、`unsloth/gpt-oss-20b-GGUF`。

**速度数据（社区实测）**
| 来源 | 用途 |
|---|---|
| llama.cpp Discussion #4167 | M4 Pro / M4 Max 的 Q4_0 / Q8_0 / F16 tok/s（本报告带宽公式的验证数据） |
| `luxand.com/llm-sdk/benchmarks` | 约 40,000 条 BFCL V4 agentic 子任务离线自测的横向分数 |
| NordicSilicon / bigiron.cc / sameralqaisi.me / localmodel.run | M4 Pro 与 Windows CPU 的 tok/s 区间 |
| `arxiv.org/abs/2510.07248`（PA-Tool, ACL 2026） | schema misalignment 是主因；改名方案降 80% 错误 |

### 9.2 明确标注为「不确定」的项

1. **Qwen3.5-9B 官方 GGUF 仓库的存在性与精确体积** —— 抓取被内容策略拦截，数据来自 `unsloth/Qwen3.5-9B-GGUF`。发布前需重新核对。
2. **Qwen3.8-27B Q4_K_M 的口径差异** —— 社区有 15.33 GB（我实测字节数换算）与 17.1 GB 两个数字，可能源于仓库不同或 GiB/GB 混用。
3. **llama-server `/v1/responses` 的状态语义** —— 是否支持 `previous_response_id` 需实测。
4. **Gemma 4 E2B / E4B 的精确字节数** —— 我只拿到近似值（E2B Q4_K_M ≈3.11 GB、Q8_0 ≈5.05 GB），来自聚合站；E4B 的精确字节数已核实（4,977,171,584 / 8,192,953,472）。
5. **gpt-oss-20b / DeepSeek-R1-Distill 的精确字节数** —— 未逐一核实。
6. **Qwen3-Reranker 的 GGUF 体积** —— 未核实。
7. **「60%–85% 带宽利用率」** —— 这是我从 6 组实测点反推的区间，**不是官方规格**。
8. **各档位的「预期 tok/s」** —— 全部是**【推断】**，基于带宽公式而非实测。

### 9.3 建议自行 benchmark 的项目

按对你的决策影响排序：

1. **在 2–3 台真实的 8GB Windows 机器上测 Qwen3.5-4B Q4_K_M 的 tok/s** —— 这是你 80% 用户的体验上限。**我给的数字全是推断，必须自测。**
2. **实测 Qwen3.5-4B 的工具调用成功率**（用你自己的场景包 schema，测 20–50 次）—— 这比任何榜单分数都有意义，因为**你的 schema 分布和你选的模型分布是强相关的**。
3. **实测 `--jinja` + `enable_thinking:false` 组合下的 JSON 合法率**（grammar 兜底后应该 100%，但要确认 grammar 真的生效了）。
4. **测 Windows CPU 上的 prefill 延迟**（10k token prompt）—— 这决定「长文档问答」的 UX 是否可行。
5. **测 KV cache 量化（q8_0）对检索/长文理解的质量影响** —— 决定它能不能作为降级手段。

### 9.4 版本事实速查（截至 2026-11-02）

| 项目 | 版本/状态 |
|---|---|
| llama.cpp | release **b12038**（2026-11-02） |
| Ollama | 仓库 LICENSE = MIT；ToS 更新于 2026-05 |
| Jan | **v0.8.5**（2026-10-08），Intel Mac 本地模型已停 |
| MLX | `mlx_lm.server` 仍标注「not recommended for production」 |
| Qwen3.6-27B | 2026-04-21/22 发布，Apache-2.0 |
| Qwen3.8-27B | **2026-08-13/14** 发布，Apache-2.0 |
| Qwen3-Coder-Next | 2026-02-03 发布，80B/3B active，超出本产品硬件范围 |
| Gemma 4 | 五尺寸：E2B / E4B / 12B / 26B-A4B / 31B，**全系 Apache 2.0** |
| llama.cpp MTP | PR #22673 已合入（2026-05-16）；`--spec-type` → `--spec-type draft-mtp`（2026-05-13） |

---

## 10. 结论

**一句话**：运行时用 llama.cpp（MIT，最干净、跨平台、约束解码一等公民），模型按 8/16/24+ 三档固定绑定（Qwen3.5-4B / Qwen3.5-9B / Qwen3.8-27B 或 Gemma 4 12B），结构化输出靠「grammar → schema → 业务 → read-after-write」四层防御而不是指望模型，最容易踩的坑是 Ollama 其实不是 AGPL（是 MIT）、MoE 省的是算力不是内存、以及 llama-server 的 tool calling 必须加 `--jinja`。

**给决策者的三句话**：
1. **许可证上唯一真正排除的是 LM Studio**（专有 EULA 禁止再分发）；Ollama 是 MIT，不必因为「AGPL」而绕开它，但也没有理由不用 llama.cpp。
2. **8GB 机器上，4B 的 hybrid-attention 模型比 8B 的全注意力模型更好** —— 不只是因为小，而是因为 KV cache 少 4 倍。
3. **你的护城河不在模型，在场景包的 schema 设计和那四层校验。** 模型可以换，grammar + 校验 + 重试的工程资产不会。

---

> **配套报告**：
> - [`offline-local-ai-desktop-architecture-report.md`](./offline-local-ai-desktop-architecture-report.md) —— 桌面外壳（Tauri 2 vs Electron）、sidecar 进程托管、模型文件存放、代码签名与公证、自动更新、沙箱隔离、落地里程碑
> - [`local-ai-assistant-architecture-research.md`](./local-ai-assistant-architecture-research.md) —— Agent 编排模式、模块抽象、场景包机制、产品 UX

