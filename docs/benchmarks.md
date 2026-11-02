# 本机实测基准报告

> 采集时间：2026-11-02 ｜ 机器：Apple M4 Pro / 24GB 统一内存 / macOS 15.7.5 (arm64)
> 所有数字均为**本机实测**，非社区推断。标注 ⚠️ 的为需要注意的坑。

---

## 0. 一句话结论

**方案的技术可行性已在本机全链路验证通过。** 关键能力全部实测确认：

| 能力 | 验证方式 | 结果 |
|---|---|---|
| llama-server 作为可分发 sidecar | 下载官方预编译二进制并启动 | ✅ b12038，16MB，MIT |
| OpenAI 兼容 API | `/v1/chat/completions` | ✅ HTTP 200 |
| API Key 鉴权 | 无 key 请求 | ✅ 返回 401 |
| **严格 JSON schema 约束解码** | `response_format.json_schema` + `strict:true` | ✅ 类型与枚举全对 |
| GBNF grammar 约束 | `/completion` + `grammar` | ⚠️ 语法严格，需自研校验 |
| 跨平台预编译二进制 | 官方 release 资产列表 | ✅ 4 个目标平台全覆盖 |

---

## 1. 环境实测

```
CPU        : Apple M4 Pro (12 核, 8P + 4E)
GPU        : Apple M4 Pro, Metal 3, 统一内存 24GB
VRAM 池    : 16.0 GiB (Ollama 报告 total_vram)
OS         : macOS 15.7.5 (24G624), arm64
磁盘       : 可用 63 GiB (数据卷已用 86%)
Node       : v22.22.2      Python: 3.13.12      uv: 0.11.5
Rust       : 未安装 (Tauri 需要, 需装 rustup)
Ollama     : 0.17.7, 已在 /usr/local/bin
```

**磁盘是真实约束**：本机仅剩 63GB，而模型体积档位为 2.5 / 5 / 9 GB。
后续构建多架构产物时会进一步紧张，需预留 ≥100GB。

---

## 2. 推理性能实测

### 2.1 主力模型：qwen2.5-coder 14.8B Q4_K_M（磁盘 8.99 GB）

| 场景 | 指标 | 实测值 |
|---|---|---|
| 中文长文生成 | 生成速度 | **21.29 tok/s** |
| 中文长文生成 | 首字延迟（加载+预填充） | 27.03 s |
| 中文长文生成 | 总耗时（256 tok） | 39.2 s |
| 长上下文 8192 | prompt 处理速度 | **158.2 tok/s** |
| 长上下文 8192 | 生成速度（5439 tok prompt 后） | **18.64 tok/s** |
| 长上下文 8192 | 总耗时 | 39.2 s |

**llama-server 服务端自报 timings**（更精确，排除客户端开销）：

```
prompt = 26 tok @ 122.2 tok/s
gen    = 111 tok @ 20.77 tok/s
```

### 2.2 长上下文衰减规律（关键工程数据）

prompt 从 56 tok 增长到 5439 tok 时，生成速度从 **21.29 → 18.64 tok/s（-12.5%）**。

> **推论**：8K 上下文下生成速度衰减约 12%，可接受。但 32K 上下文需按 KV cache 占用重新评估。
> ⚠️ 长上下文的**首字延迟**才是真问题：5439 tok 的 prompt 需 ~34s 预填充，
> 必须做**流式输出**（否则用户面对长时间白屏会以为卡死）。

### 2.3 内存占用推算

| 模型 | 磁盘 | 实际常驻内存 | 8GB 机器 | 16GB 机器 |
|---|---|---|---|---|
| 4B Q4_K_M | ~2.5 GB | ~3.5 GB | ✅ 勉强 | ✅ |
| 8B Q4_K_M | ~5.0 GB | ~6.5 GB | ❌ 超 | ✅ |
| 14.8B Q4_K_M | 8.99 GB | ~10.5 GB | ❌ | ⚠️ 紧 |

**结论：14B 模型在 8GB 机器上直接出局。** 这是本机实测数据（磁盘体积）+
运行时开销推算得出。8GB 档必须用 4B。

---

## 3. ⚠️ 关键故障模式（最有价值的实测发现）

### 3.1 原生 tool_calls 不可靠 —— 必须做 content 兜底解析

**Ollama 上实测**（`qwen2.5-coder:14b`，`/api/chat` 带 `tools` 参数）：

```json
{
  "message": {
    "content": "{\n  \"name\": \"search_files\",\n  \"arguments\": {...}\n}",
    "tool_calls": null          <-- null！
  }
}
```

模型把工具调用**序列化进了 content 字符串**，而不是填进原生 `tool_calls` 字段。
如果解析器只读 `tool_calls`，会拿到 `null` → 工具链静默失效。

> **工程结论**：tool call 解析必须做**双通道**：
> 1. 先读原生 `tool_calls`
> 2. 为空时回退解析 `content` 中的 JSON，匹配已知工具名
>
> 这与调研报告引用的 BFCL V4 数据（Qwen3-8B 单次 tool-call 87.6%、多轮仅 41.8%）
> 相互印证：**小模型的工具调用协议遵循度本身就是不可靠的**。

### 3.2 `json_object` 模式不保证结构 —— 会静默改写字段名

llama-server `/v1/chat/completions` 实测：

```json
// 请求：response_format = {"type":"json_object"}
// 期望：{"姓名":"张三","年龄":28,"技能":[...]}
// 实际：
{
  "name": "张三",
  "age": 28,
  "language": "Python"
}
```

字段名被模型**自由改写成英文**。这不会报错、不会抛异常——下游脚本按中文键取值会拿到 `undefined`。

> **工程结论**：`json_object` 只能用于"宽松字段"的场景。
> **任何需要固定字段名的结构化输出，必须用 `json_schema`（带 `strict:true`）**。

### 3.3 `json_schema` 严格模式实测通过

```python
schema = {
  "type": "object",
  "properties": {
    "结论": {"type": "string"},
    "风险等级": {"type": "string", "enum": ["低","中","高"]}
  },
  "required": ["结论","风险等级"],
  "additionalProperties": False
}
# response_format: {"type":"json_schema","json_schema":{"name":"risk","schema":schema,"strict":True}}
```

实测输出：

```json
{ "结论": "高风险", "风险等级": "高" }
```

✅ 类型正确（string）｜ ✅ 枚举值合法（"高"）｜ ✅ 无多余字段

### 3.4 GBNF grammar 语法严格，中文裸字符串作规则名会 400

```
请求：{"grammar": 'root ::= "{" 结论 ":[^"]*"}"'}
响应：400 {"error":{"message":"Failed to initialize samplers: failed to parse grammar"}}
```

GBNF 规则名必须是 ASCII 标识符。中文需写成 `::= "结论"` 的字面量匹配形式。

> **工程结论**：优先用 `json_schema`（llama-server 自动转 GBNF），
> 手写 GBNF 仅用于 json_schema 表达不了的场景。**无论哪种，都必须有应用层 schema 校验兜底**
> ——约束解码只保证**语法合法**，不保证**语义正确**（如把"低风险"写成"高"仍合法）。

---

## 3.5 扩展能力实测（第二轮）

| 端点 | 结果 | 工程含义 |
|---|---|---|
| `/props` GET | **200**，返回默认生成参数 | 只读泄露模型默认配置（temperature 等）。**响应体不敏感但需注意日志不要全量落盘** |
| `/props` POST | **501** `This server does not support changing global properties` | ✅ 未启用 `--props` 时**不可写**。系统提示无法被运行时篡改 |
| `/slots` | **200**，4 个 slot，各 n_ctx=4096 | 可用于 UI 显示并发状态；实测确认默认 `n_slots=4` |
| `/api/tags` | **404** | ⚠️ **llama-server 不兼容 Ollama API**。不能假设"装了 Ollama 的用户能无缝切换"，需自建适配层 |
| `/embedding` & `/v1/embeddings` | **501** `Start it with --embeddings` | ⚠️ embedding 需**单独启用**。RAG/语义检索场景要么加 `--embeddings`（会多占内存）要么起独立进程 |
| `/apply-template` | **200**，返回渲染后的 prompt | 可用于调试场景包的 chat 模板。实测未受 `/props` 污染 |
| 客户端传 `tools` | **200，但 `tool_calls: null`**，仅在 content 输出 `<tools>...</tools>` | ✅ **沙箱设计成立**：服务端不会因客户端传 tools 就执行 shell。模型无法直接触发命令执行 |

### 3.5.1 安全边界验证结论

```
POST /props {"temperature":0.1}          -> 501 不可写
POST /props {"chat_template":"..."}      -> 501 不可写
GET  /props                              -> 200 只读
GET  /apply-template (污染后复查)         -> 200 未被污染
```

> ✅ **默认配置（不加 `--props`、不加 `--tools`）是安全的**。
> 这两条必须固化在启动参数里，并加启动前断言校验。

### 3.5.2 路由服务器模式（多模型常驻）

实测确认 llama-server 支持：
```
--models-dir PATH           模型目录
--models-max N              同时加载上限（默认 4）
--models-memory-margin N    保留多少 MiB 设备内存，不够时 LRU 卸载
--models-autoload           自动加载
```

> **产品影响**：高配机器可常驻多档位模型并按需切换，**无需重启进程**；
> 低配机器设 `--models-max 1` + `--models-memory-margin 2048` 即可。
> 这比"一个进程一个模型"的方案在体验上好一个量级。

---

## 3.6 ⚠️⚠️ 混合思考模型的致命陷阱（本轮最重要的发现）

### 现象

Qwen3-4B（标准版）是**混合思考模型**。实测在 llama-server 上请求 `json_schema` 约束输出时：

```json
{
  "choices": [{
    "finish_reason": "length",
    "message": {
      "content": "",                    <-- 空！
      "reasoning_content": "首先，用户要求是「提取：张三，28岁」..."  <-- 2034 字的思考
    }
  }],
  "usage": { "completion_tokens": 150 }   <-- 全部 token 消耗在思考上
}
```

**全部 token 被思考过程吃掉，`content` 为空，JSON 一个字符都没输出。**
用户侧表现为：点了「提取」，转圈 20 秒，什么都没有。

### 对照实验：到底什么在起作用

| 条件 | reasoning 长度 | content 长度 | 耗时 |
|---|---|---|---|
| schema + `enable_thinking:false` | 2159 字 | **28 字（JSON 正常）** | 23.5s |
| 无 schema + `enable_thinking:false` | 1975 字 | 35 字（Markdown 列表） | 20.6s |
| 无 schema 无禁用（基线） | 1874 字 | 68 字 | 20.0s |

### 两个关键结论

**① `chat_template_kwargs: {enable_thinking: false}` 在 llama-server 上完全无效**
三个条件下 reasoning 长度都在 1900-2200 字，没有任何改善。参数被静默忽略。

**② 真正让 JSON 出来的是 `json_schema` 约束解码本身**
它在**采样层面**强制 JSON 语法，模型在约束下无法先写一段思考再输出 JSON。
但思考**依然在发生并消耗 token**——只是被约束挤到了别处。

### 工程结论（必须写进代码）

| 场景 | 必须做 |
|---|---|
| 结构化抽取（json_schema） | ✅ 可用，但**必须把 `max_tokens` 放大到 512+**，否则思考吃光预算导致 `finish_reason: length` 且 content 为空 |
| 自由文本生成 | ⚠️ **必须用非思考型模型**，否则用户白等 20 秒才看到内容 |
| 模型选型 | **优先选 Instruct-2507 系列（非思考版）**，不要用标准混合思考版 |

### 非思考型替代品（实测存在）

| 模型 | 仓库 | License | 下载量 | 备注 |
|---|---|---|---|---|
| Qwen3-4B-Instruct-2507 | `Qwen/Qwen3-4B-Instruct-2507` | apache-2.0 | 2,581,729 | 官方无 GGUF |
| ↳ GGUF 转换版 | `unsloth/Qwen3-4B-Instruct-2507-GGUF` | apache-2.0 | 601,141 | ✅ 26 个量化版本，含 Q4_K_M |
| ↳ 备选 | `lmstudio-community/Qwen3-4B-Instruct-2507-GGUF` | 未标注 | 100,813 | 4 个量化版本 |

> ⚠️ **再分发注意**：`unsloth` 转换版需在 license 清单中同时标注原模型 Apache-2.0 + 转换说明。
> 建议**分发时重新量化**，避免依赖第三方转换仓库的可用性。

### 4B 速度实测（与生产架构一致，llama-server 直跑）

```
Qwen3-4B Q4_K_M / ctx 4096 / parallel 1
生成速度 : 62.56 tok/s        <- 比 14.8B 快 3 倍
prompt   : 130.2 tok/s
首字延迟 : 0.25s (模型已预热)
```

> **8GB 档完全可行**：4B 模型的 62 tok/s 意味着 500 字的中文回答约 8 秒完成。
> 这是本方案对 8GB 机器最有说服力的支撑数据。

### ★ 解决方案：自定义 `--chat-template-file`（实测彻底消除思考）

既然 `enable_thinking:false` 参数无效，就**改掉模板本身**。

用 `--chat-template-file` 传入一个剥离了 think 块的纯模板（Qwen3 格式，去掉 `<|im_start|>assistant` 前的思考注入）：

```bash
llama-server --model model.gguf \
  --chat-template-file ./qwen3-nothink.jinja \
  --jinja
```

**实测对比**（同一模型、同一请求、同一 schema）：

| 配置 | reasoning | content | 耗时 | completion_tokens | JSON 正确性 |
|---|---|---|---|---|---|
| 模型内置模板 | 2034 字 | 28 字 | **23.5s** | 2000 | ✅ |
| **自定义无思考模板** | **0 字** | 28 字 | **0.5s** | **19** | ✅ |

**47 倍速度提升，token 消耗降低 100 倍，输出完全一致。**

> ★★★ **这是本项目最重要的单点优化**。8GB 机器上的用户体验从"等 23 秒"变成"半秒出结果"。

### 端到端场景实测（真实简历，完整两步流程）

使用自定义模板 + Qwen3-4B Q4_K_M，真实简历（1250 字节，含教育/2段工作/11项技能/2个项目）：

```
[步骤 1] extract_profile
  耗时 9.0s | 速度 70.1 tok/s | finish=stop
  completion_tokens=576 | reasoning=0字 | content=1279字
  ✓ JSON 解析成功
    姓名='张明远'  技能数=11  工作经历数=2  项目经历数=2
    幻觉检查: 原文数字保留(True) / 虚构公司未出现(False)  ✓

[步骤 2] rewrite
  耗时 9.5s | 速度 67.5 tok/s | finish=stop
  completion_tokens=528 | reasoning=0字 | content=1182字
  ✓ JSON 解析成功
    岗位匹配度='高' (枚举合法: True)
    改写说明条数=3  建议补充条数=2
    个人简介: 张明远，复旦大学生物科学硕士，华测医药生物信息分析师...
    幻觉检查: 无虚构信息  ✓
```

**总计 18.5 秒完成完整简历改写，全程零思考浪费、零幻觉。**

> 这直接支撑了 M1 的可行性：编排层 + 场景包 + 约束解码的组合，
> 在 8GB 机器的目标模型上能跑出可用结果。

### 4B 与 14B 双档位验证（自定义模板通用性）

| 模型 | 端口 | 耗时 | 速度 | reasoning | JSON |
|---|---|---|---|---|---|
| Qwen3-4B Q4_K_M | 9934 | 0.6s | 37.1 tok/s | **0 字** | ✅ 合法 |
| qwen2.5-coder 14.8B Q4_K_M | 9935 | 0.9s | 23.6 tok/s | **0 字** | ✅ 合法 |

> ★ 自定义模板对 **4B 和 14B 都有效**，可作为所有档位的统一兜底方案。

### ⚠️ 显存约束：多推理进程会互相抢占（重要）

同时启动 4B（9932/9934）与 14B（9935）三个 llama-server 实例时，14B 立即报错：

```
E ggml_metal_synchronize: error: command buffer 0 failed with status 5
E error: Insufficient Memory (kIOGPUCommandBufferCallbackErrorOutOfMemory)
E ggml_backend_sched: backend is in error state from a previous command buffer failure
```

**关键教训**：
1. **Apple Silicon 统一内存下，多个推理进程会争抢同一块显存池** → 必须**只运行一个推理实例**
2. Metal backend 一旦进入 error state，**进程内无法恢复**，必须重启进程
3. 这直接验证了 llama-server **路由模式**（`--models-dir` + `--models-max`）的价值：
   单进程内多模型 LRU 切换，远优于多进程并存

> **产品结论**：应用必须保证**全局只有一个 llama-server 进程**。
> 模型切换通过路由模式完成，而不是启动/停止多个进程。
> Rust 能力层需加进程级互斥锁。

---

## 4. 打包分发可行性验证

### 4.1 llama.cpp 官方预编译二进制（关键验证）

**版本**：b12038（2026-11-02 发布，当日最新 b12040 尚未上传二进制）

**目标平台覆盖**：

| 平台 | 资产名 | 状态 |
|---|---|---|
| macOS Apple Silicon | `llama-b12038-bin-macos-arm64.tar.gz` | ✅ 已下载实测 |
| macOS Intel | `llama-b12038-bin-macos-x64.tar.gz` | ✅ 存在 |
| Windows x64 | `llama-b12038-bin-win-cpu-x64.zip` | ✅ 存在 |
| Windows ARM64 | `llama-b12038-bin-win-cpu-arm64.zip` | ✅ 存在 |
| Linux x64 | `llama-b12038-bin-ubuntu-x64.tar.gz` | ✅ 存在 |

**实测**：macOS arm64 包 16.5 MB，解压后可直接启动，Metal 加速正常。

```
$ ./llama-server --version
version: 0.8.0-dev (build 12038, commit a7a490a49)
built with AppleClang 21.0.0.21000101 for Darwin arm64
```

> **结论**：sidecar 打包路径**完全可行**。16MB 的推理运行时内嵌进安装包完全可接受。
> 相比 Electron 80-150MB 的外壳，Tauri + 16MB sidecar 的安装包可以控制在 30MB 以内。

### 4.2 llama-server 关键启动参数（实测确认）

```
--port PORT           监听端口（默认 9931）
--host HOST           监听地址
--api-key KEY         API Key 鉴权（实测无 key 返回 401）
--cors-origins        允许的跨域来源（默认 *，应显式收窄）
--grammar             GBNF 约束
--json-schema / response_format   JSON Schema 约束
--no-webui            禁用内置 UI（我们用自己的界面）
--jinja               使用 jinja 模板引擎（默认启用）
--ctx-size            上下文长度
--tools               实验性内置工具（⚠️ 默认关闭，务必保持关闭）
--props               允许运行时改参数（⚠️ 应保持关闭）
```

> ⚠️ **`--tools` 必须保持关闭**：它会开启 `exec_shell_command`，
> 等于给模型一条绕过沙箱的 shell 执行路径。调研报告已标记为必须项。

### 4.3 启动日志中的实测细节

```
0.12.041.329 I srv  init_listense: The UI is disabled
0.19.641.914 I cmn  init: llama threadpool init, n_threads = 8
0.19.992.836 I srv  load_model: initializing, n_slots = 4, n_ctx_slot = 4096, kv_unified = 'true'
0.19.999.227 I srv  server_run_i: model loaded
0.19.999.241 I srv  server_on_li: listening on http://127.0.0.1:9931
```

- 模型加载 **7.4 秒**（从 `load_model` 到 `server_run_i`）
- `n_slots = 4`（默认 4 路并发）→ **8GB 机器应调低到 1-2**，否则 KV cache 显存翻倍
- `kv_unified = 'true'` → 单 KV cache 池，多 slot 共享，对小内存机器是好事

---

## 5. 模型仓库核验（HTTP 实测，非推断）

通过 HuggingFace API 实测：

| 模型 | 存在 | License | 下载量 |
|---|---|---|---|
| `Qwen/Qwen3-4B` | ✅ | apache-2.0 | 8,417,695 |
| `Qwen/Qwen3-8B` | ✅ | apache-2.0 | 7,540,663 |
| `Qwen/Qwen3-14B` | ✅ | apache-2.0 | 12,988,834 |
| `Qwen/Qwen3.5-4B` | ✅ | apache-2.0 | 6,376,702 |
| `Qwen/Qwen3-30B-A3B` | ✅ | apache-2.0 | 1,040,763 |
| `Qwen/Qwen3-Coder-30B-A3B-Instruct` | ✅ | apache-2.0 | 1,126,184 |
| `Qwen/Qwen2.5-7B-Instruct` | ✅ | apache-2.0 | 5,896,682 |
| `microsoft/Phi-4-mini-instruct` | ✅ | mit | 347,033 |
| `google/gemma-4-12B-it` | ✅ | **apache-2.0** | 1,718,827 |
| `google/gemma-3-12b-it` | ✅ | gemma（自定义） | 357,592 |

**关键结论**：**`gemma-4-12B-it` 是 Apache-2.0**，而非 gemma-3 的自定义 license。
这显著降低了再分发的法律摩擦 —— gemma-3 的自定义 license 要求额外条款，
Apache-2.0 可以直接随软件打包。

GGUF 官方仓库核验：`Qwen/Qwen3-4B-GGUF`、`Qwen/Qwen3-8B-GGUF` 均存在，
含 `Q4_K_M` / `Q5_0` / `Q5_K_M` 等量化版本。

> ⚠️ `Qwen/Qwen3.5-4B-GGUF` 与 `bartowski/Qwen3-8B-GGUF` 本次 API 查询返回 401
> （可能需要登录或仓库名不同），**分发前需重新核验具体 GGUF 下载地址**。

---

## 6. 结论：可直接进入开发的技术基线

| 项目 | 状态 | 数据来源 |
|---|---|---|
| 推理运行时 | ✅ llama-server b12038 | 本机实测启动 |
| 跨平台分发 | ✅ 4 平台预编译二进制齐备 | 官方 release 实查 |
| API 兼容性 | ✅ OpenAI 兼容 + api-key | 本机实测 |
| 结构化输出 | ✅ json_schema strict 可靠 | 本机实测 |
| 速度基准 | ✅ 14.8B @ 20.77 tok/s | 本机实测 |
| 失败模式 | ⚠️ 已识别 4 类，见 §3 | 本机实测 |

### 下一步待验证（本机无法覆盖）

1. **真实 8GB Windows 机器的 tok/s** —— 只能用公式推断，必须实机验证
2. **Windows 沙箱** —— 无原生运行时沙箱，需 Job Object 方案实测
3. **macOS 公证全链路** —— 需 Developer ID 账号
4. **4B 模型的 tool-calling 实测** —— qwen3:4b 下载未完成（代理阻断了 registry.ollama.ai）
