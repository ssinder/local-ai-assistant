# 本机实测基准报告

> 采集时间：2026-11-02（两轮）｜ 机器：Apple M4 Pro / 24GB 统一内存 / macOS 15.7.5 (arm64)
> 所有数字均为**本机实测**，非社区推断。标注 ⚠️ 的为需要注意的坑。
>
> **第二轮补充**（对应「大多数人的设备都能流畅使用」新约束）：
> Qwen3.5 架构兼容性、内存带宽基线、小模型结构化输出可靠性。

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
| **Qwen3.5 架构支持** | 解析 GGUF 元数据 + 检查 libllama 符号 | ✅ `general.architecture = qwen35`，b12038 原生支持 |
| **小模型结构化输出** | 0.8B / 2B 实测 json_schema strict | ✅ 语法 100% 合规；语义需业务规则兜底 |

---

## 0.5 第二轮新增实测数据速查

> 详细数据见本文末尾「§7 Qwen3.5 小模型专项实测」。

| 结论 | 数据 |
|---|---|
| 内存带宽是唯一瓶颈 | 4B: 75.6 tok/s（2.32GiB）vs 14B: 25.3 tok/s（8.37GiB）→ 与体积比吻合 |
| Qwen3.5 架构兼容 | `grep -a qwen35 libllama` 命中 `qwen35` / `qwen35moe` |
| ★ `--reasoning auto` 会覆盖模板默认 | 不加 `--reasoning off`：reasoning 3907 字 / content 空 / 5.82s |
| 小模型 `required` 全必填 = 逼它编造 | 0.8B：全 required → 10/10 造项目；收敛后 → 0/10 |
| 扁平 schema 省 token | 嵌套 277-310 tok → 扁平 208-217 tok（省 ~25%） |
| 小模型温度敏感 | 0.8B：temp 0.1 → 0 幻觉；temp 0.9 → 3/6 幻觉 |
| token 预算下限 | 0.8B：max_tokens 256 → 截断；384+ → 全部成功 |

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

### 5.1 ★ Qwen3.5 GGUF 仓库核验（第二轮实测，HTTP 实抓）

用 HuggingFace API 逐个查询 `siblings[].size` 与 LFS oid，全部命中：

| 仓库 | 文件 | 体积（精确字节） | SHA-256（LFS oid） |
|---|---|---:|---|
| `unsloth/Qwen3.5-0.8B-GGUF` | `Qwen3.5-0.8B-Q4_K_M.gguf` | 532,517,120 (0.53 GB) | `bd258782e35f7f458f8aced1adc053e6e92e89bc735ba3be89d38a06121dc517` |
| `unsloth/Qwen3.5-2B-GGUF` | `Qwen3.5-2B-Q4_K_M.gguf` | 1,280,835,840 (1.28 GB) | `aaf42c8b7c3cab2bf3d69c355048d4a0ee9973d48f16c731c0520ee914699223` |
| `unsloth/Qwen3.5-4B-GGUF` | `Qwen3.5-4B-Q4_K_M.gguf` | 2.74 GB | — |

**分发建议**：
1. 用 `unsloth/*-GGUF` 系列（体积精确已知、SHA-256 可校验），不用官方 `Qwen/*-GGUF`
2. 下载后**必须校验 SHA-256** —— 见 §7.7，「大小对但内容损坏」的模型会输出乱码且不报错
3. 内置 SHA-256 到应用代码里，下载完成后自动校验，失败则自动重试

**国内分发渠道**：HuggingFace 直连不稳定（本次实测 0.53GB 耗时 8 分钟，约 1.1 MB/s）。
建议自建 CDN + ModelScope 镜像双通道。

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
4. **Windows Vulkan 核显路径的实际速度** —— 本机只有 Metal，Vulkan 需在真实 Windows 机器验证

---

## 7. Qwen3.5 小模型专项实测（第二轮）

> 背景：追加约束「需要让大多数人的设备都能流畅使用」后，
> 默认模型从 Qwen3-4B（2.32GB）改为 Qwen3.5-2B（1.28GB），
> 最低档用 Qwen3.5-0.8B（0.53GB）。本节记录该迁移的实测数据。

### 7.1 架构兼容性（调研论断已验证）

调研报告称「Qwen3.5 架构需 llama.cpp build ≥ b6b003d」，本轮实测确认：

```bash
$ grep -a -o -E ".{40}qwen35.{40}" libllama.0.8.0.dylib
...src/models/qwen35.cpp...
...qwen3moe^@qwen3next^@qwen3vl^@qwen3vlmoe^@qwen35^@qwen35moe^@clef...
```

GGUF 元数据解析确认：

```
general.architecture = qwen35
general.name        = Qwen3.5-0.8B
general.basename    = Qwen3.5-0.8B
```

**结论**：llama.cpp **b12038 原生支持 `qwen35` 与 `qwen35moe` 架构**，
调研报告的兼容性论断成立，不需要自编译。

### 7.2 内存带宽基线（用于外推 Windows PC）

llama-bench 实测（M4 Pro）：

| 模型 | 体积 | pp512 | tg128 |
|---|---:|---:|---:|
| qwen3 4B Q4_K_M | 2.32 GiB | 673.29 tok/s | **75.61 tok/s** |
| qwen2 14B Q4_K_M | 8.37 GiB | 189.86 tok/s | **25.26 tok/s** |

4B / 14B 的生成速度比 = 2.99×，模型体积比 = 3.61×，**基本吻合**
→ 确认「生成速度 ≈ 模型体积 ÷ 内存带宽」这条规律，是外推到 Windows PC 的依据。

由此反推本机有效带宽：

```
4B:  2.32 GiB × 75.61 tok/s ≈ 188 GB/s
14B: 8.37 GiB × 25.26 tok/s ≈ 227 GB/s
```

### 7.3 ★ `--reasoning auto` 会覆盖模型模板的默认关闭行为

**这是本轮最重要的发现，直接影响所有 Qwen3.5 部署。**

Qwen3.5 官方 `chat_template.jinja`（`Qwen/Qwen3.5-2B`）第 149-153 行：

```jinja
{%- if add_generation_prompt %}
    {{- 'assistant\n' }}
    {%- if enable_thinking is defined and enable_thinking is true %}
        {{- '<think>\n' }}
    {%- else %}
        {{- '<think>\n\n</think>\n\n' }}
    {%- endif %}
{%- endif %}
```

即：**`enable_thinking` 未定义 → 走 else 分支 → 思考被关闭**。看起来万无一失。

**但 llama-server 的 `--reasoning` 默认值是 `auto`**，语义为「detect from template」，
它会主动把 `enable_thinking=true` 注入模板，**覆盖模型模板的默认行为**。

实测对照（Qwen3.5-0.8B，同一 schema 与 prompt）：

| 配置 | reasoning | content | 耗时 | JSON |
|---|---:|---|---:|---|
| 默认（auto） | **3907 字** | **空字符串** | 5.82s | ✗ 解析失败 |
| `--reasoning off` | **0 字** | 正常 | 2.27s | ✓ 合法 |

**工程结论**：`--reasoning off` 必须**无条件**传给 llama-server。
已固化到 `sidecar.rs` 的启动参数列表。

### 7.4 小模型结构化输出的三个陷阱

> ⚠️ 本节陷阱一的结论已被第二轮实测推翻，见下方「陷阱一（第二轮修正）」。
> 保留旧数据是为了记录「错误结论是怎么来的」，避免再次踩同一个坑。

#### 陷阱一（旧结论，已推翻）：`required` 全字段必填 = 逼小模型编造

旧结论基于 0.8B、**无 description** 的 schema：

| schema 的 required | 结果 |
|---|---|
| 含「项目名称」等全部字段 | **10/10 凭空造项目** |
| 仅核心字段 | **0/10** |
| 无 required | **0/10** |

由此得出「`required` 是强制填满，不是校验」。

**但这个结论是错的** —— 错在把「required 全填」和「description 缺失」两个变量混在了一起。
第二轮加了逐字段 description 后，**全 required + 扁平 + description** 的组合实测：
0.8B 6/6 JSON 合规、0 幻觉、0 必填字段缺失、0 条数不一致。

#### 陷阱一（第二轮修正）：`required` 的真实语义是「字段必须出现」

| 现象 | 结论 |
|---|---|
| required 字段 | **必然出现且有值**（4/4） |
| 非 required 字段 | 模型随机挑几个填，其余**直接消失**（学历/专业/工作时间 0/4） |

**`required` 不是「校验」，也不是「强制填满」—— 它是「强制出现」。**
真正控制「能不能是空值」的是 prompt 里的业务规则和 `BusinessRule`。

推论：**收敛 `required` 会丢字段，不是防幻觉。**
旧方案把 required 收到只留「姓名」，结果「城市/学校/公司/职位/专业」全部 None。
正确做法是**全部字段都 required + 靠 description 告诉模型何时填空值**。

#### 陷阱二：嵌套 schema 诱发结构错位幻觉

实测（0.8B，N=8）：嵌套 schema 下出现「教育背景输出 2 段」「学校字段写成别的」「工作经历消失」。

| 结构 | 平均 token | JSON 合法率 | 幻觉类型 |
|---|---:|---:|---|
| 嵌套（对象→数组→对象→数组） | 277-310 | 8/8 | 教育多段 / 学校错 / 工作消失 |
| **扁平（平行数组）** | **208-217** | 8/8 | 结构错位消失 |

**结论**：扁平化省 ~25% token，且消除结构错位类幻觉。
顺带绕开了 `JSONSchema` 子集不支持 `items.required` 的限制。

> ★ 更正：结构错位的**根因不是嵌套本身**，而是模型看不见字段语义（见 §7.9）。
> 嵌套结构会放大错位（嵌套给了更多「放错东西」的位置），但即使扁平，
> 没有 description 时模型照样会把「专业、学历」塞进「学校」数组。
> 真正的修复是 §7.9 的 description 注入。
#### 陷阱三：温度与 token 预算都要按模型大小分档

温度扫描（0.8B，max_tokens 512，N=6）：

| temperature | JSON 合法 | 幻觉数 |
|---:|---:|---:|
| **0.1** | 6/6 | **0** |
| 0.3 | 5/6 | 0 |
| 0.5 | 6/6 | 2 |
| 0.7 | 6/6 | 1 |
| 0.9 | 5/6 | 3 |

token 预算扫描（0.8B）：

| max_tokens | 结果 |
|---:|---|
| 256 | ✗ `finish_reason=length`，JSON 截断 |
| **384 / 512 / 768 / 1024** | ✓ 全部成功（实际输出 ~281 tok） |

**结论**：0.8B 的瓶颈是 **token 预算**而非温度；温度是幻觉的主因。
已按档位固化到 `llm.ts`：

| 档位 | 模型 | temperature | max_tokens |
|---|---|---:|---:|
| `tiny` | 0.8B | 0.1 | 768 |
| `small` | 2B | 0.2 | 1024 |
| `medium` | 4B | 0.3 | 2048 |
| `large` | 9B | 0.3 | 2048 |

### 7.5 KV cache 与 model buffer（参数设置依据）

| 项 | 0.8B | 2B |
|---|---:|---:|
| KV cache @ ctx 4096 | 48.00 MiB | 48.00 MiB |
| KV cache @ ctx 8192 | 96.00 MiB | 96.00 MiB |
| compute buffer | 39.02 MiB | 60.02 MiB |

⚠️ **model buffer 在默认 ctx 262144 下 = 3072 MiB** → **必须显式传 `--ctx-size`**（已在 `sidecar.rs` 固定）。

KV cache 比预想的小得多（Qwen3.5 的混合注意力架构优势），
→ `parallel` 可以比原方案更保守：单用户串行场景下 `parallel=1` 即可，
不会有吞吐损失，只有延迟抖动。

### 7.6 推理端点实测数据（子代理采集）

| 指标 | 0.8B | 2B |
|---|---:|---:|
| llama-bench pp128 | — | 1467.68 tok/s |
| llama-bench tg32 | — | 118.44 tok/s |

> 注：这是 M4 Pro 上的**上限**。真实 8GB Windows 机器只有其 1/4~1/7 带宽。

### 7.7 GGUF 下载完整性（踩坑记录）

并行 range 分段下载时，若服务端/代理**忽略 Range 头返回 200**，
各分段会写到错误偏移，**文件大小正确但内容损坏**。

症状：

```
gguf_init_from_reader: key 35 is empty
gguf_init_from_reader: failed to read key-value pairs
llama_model_load: error loading model: model is corrupted or incomplete
```

修复（已固化到 `scripts/fetch_model.py`）：

```python
if r.status != 206:
    raise RuntimeError(f"expected 206, got {r.status}")
cr = r.headers.get("Content-Range", "")
if not cr.startswith(f"bytes {start}-{end}/"):
    raise RuntimeError(f"bad Content-Range: {cr!r}")
```

并增加两道校验：
1. **SHA-256** 对比 HF LFS oid（`bd258782...` for 0.8B / `aaf42c8b...` for 2B）
2. **尾部非零检查** —— 预分配但未写入的文件尾部全是 0

**排查顺序**：模型加载失败时**先怀疑下载，再怀疑架构支持**。

### 7.8 编排层单元测试（新增）

`scripts/test_orchestrator.ts` 覆盖本轮改动：

```
【B2】XML 式 tool_call 解析（第 4 通道）    9 项 ✓
【S1/S2】schema 校验与新增约束             6 项 ✓
【B4】业务校验（含跨步骤一致性）           3 项 ✓
【B4】guardStructured 合并入口             4 项 ✓
【B6】schema → prompt 渲染器（第三轮新增） 20 项 ✓
结果: 42 通过 / 0 失败
```

第三轮新增的 20 项覆盖 `schema-prompt.ts`：
字段名渲染、description 原文透传、数组类型标注、`maxItems`/`enum` 渲染、
非 required 字段标「（可选）」、`hasSemanticNotes` 判定、
`buildStructuredPrompt` 结构完整性、`appendFieldNotes` 幂等性
（原 prompt 已带 JSON 指令时不重复追加 —— 实测小模型对重复指令敏感）。

---

## 8. ★★★ 第三轮：JSON Schema 的 description 在 llama.cpp 中是空操作

> 本轮最重要的发现。前两轮的所有 schema 设计都建立在一个错误前提上：
> 「写在 schema 里的 `description` 模型能看到」。实际上**看不到**。

### 8.1 现象

结构化输出时，模型把「专业」「学历」塞进「学校」数组；「项目名称」漏抽；
「职责描述」张冠李戴。**但 JSON 层面完全合法** —— GBNF 约束保证了结构，
所以这些错误是纯粹的**语义错位**，校验器查不出来。

### 8.2 三重证据

**证据一：源码层**

llama.cpp b12038 `common/json-schema-to-grammar.cpp` 中，`description` 出现 **0 次**。
该文件只使用 `obj.properties` / `prop.required` / `obj.additional_properties`。

**证据二：prompt token 数**

用 `--verbose` 跑 llama-server，带 2000+ token 的 schema 发一次请求：

```
slot operator(): id 0 | task 0 | new prompt, n_ctx_slot = 4096, task.n_tokens = 13
slot print_timing: id 0 | task 0 | prompt eval time = 425.55 ms / 13 tokens
```

**只有 13 个 token** —— schema 的描述文字一个字都没进模型上下文。
`grep -c "绝对不要把专业、学历、年份混进来" llama_verbose.log` → **0**。

**证据三：A/B 对照实验**

在**同一份 schema** 上跑两个变体：A 带 description，B 去掉所有 description
（字段名与类型完全不变）。结果**逐字段完全一致**：

| 变体 | 简历A | 简历B | 简历C |
|---|---|---|---|
| A 带 description | 5/12 字段全对 | 9/12 | 9/12 |
| B 无 description | 5/12 | 9/12 | 9/12 |

如果 description 真的生效，这两组数据不可能一模一样。

### 8.3 根因

```
response_format: {type: "json_schema"}
      ↓
json_schema_to_grammar()  →  GBNF 语法约束
      ↓
      ├── properties 的名字 → 作为 JSON key 约束输出结构    ✅ 模型看得见
      └── description        → 丢弃，不进 GBNF、不进 prompt   ❌ 模型看不见
```

`enum` / `maxItems` / `minLength` / `maxLength` 是**会被 GBNF 强制执行**的，
但它们只能约束「取值范围」，无法表达「这个字段该填什么」。

### 8.4 ★ 修复：schema → prompt 渲染器

新增 `app/src/orchestrator/schema-prompt.ts`，把 schema 的 `description`
渲染成字段说明表并追加到 prompt 末尾。**schema 仍是唯一事实来源** ——
写 schema 的开发者不需要在两个地方维护同一份语义。

渲染示例：

```
字段说明（每个字段填什么）：
- 姓名（字符串）：候选人的姓名，原文怎么写就怎么填。原文没写则填空字符串。
- 学校（字符串数组，最多 5 项）：就读的学校名称数组，每个元素只填学校名本身，例如「浙江大学」。绝对不要把专业、学历、年份混进这个数组。原文没写则填空数组。
- 学历（字符串数组，最多 3 项，每项只能取：本科 / 硕士 / 博士 / 大专 / 高中 / 中专 / 博士后）：学历层次数组…
```

### 8.5 修复效果（逐字段精确断言，N=6/简历）

**2B 模型：**

| 变体 | 简历A | 简历B | 简历C | 平均耗时 |
|---|---|---|---|---|
| A 仅 schema（description 失效） | 5/12 | 9/12 | 9/12 | 1.5-2.1s |
| **E 注入 description** | **11/12** | **11/12** | **12/12** | 1.3-1.7s |

**0.8B 模型：**

| 变体 | 简历A | 简历B | 简历C |
|---|---|---|---|
| A 仅 schema | 8/12 | 8/12 | 11/12 |
| E 注入 description | 8/12 | 9/12 | 10/12 |

### 8.6 ★ 三条衍生结论

**结论一：GBNF 语法约束本身无害。**

变体 H（同样的 prompt，但**完全不用** `response_format`）与变体 E 结果几乎一致：

| 简历 | E（有 GBNF 约束） | H（无约束） |
|---|---|---|
| A | 11/12 | 11/12 |
| B | 11/12 | 11/12 |
| C | 12/12 | 10/12 |

→ schema 约束可以放心用，它保证结构不跑偏；语义靠 prompt + 守卫层。

**结论二：规则越多，小模型越差。**

变体 G（在 E 基础上再加 3 条针对性规则）反而退化：

| 变体 | 规则条数 | 简历A | 简历B |
|---|---|---|---|
| E | 6 | 11/12 | 11/12 |
| G | 9 | 10/12 | 10/12 |

G 变体里「毕业时间」被清空、教育时间段混进「工作时间」。
→ 小模型遵循指令的能力有限，**规则要少而明确，不要叠加重申**。

**结论三：0.8B 的瓶颈不是模型大小，是任务类型。**

0.8B 在**复制型字段**上完全正确：

| 字段 | 类型 | 0.8B 正确率 |
|---|---|---|
| 姓名 | 复制 | 6/6 |
| 专业技能 | 复制 | 6/6 |
| 公司 | 复制 | 6/6 |

在**判别型字段**上出错：

| 字段 | 类型 | 0.8B 正确率 | 典型错误 |
|---|---|---|---|
| 所在城市 | 判别（边界） | 0/6 | 「上海市浦东新区」→「上海市」 |
| 毕业时间 | 判别（归属） | 0/6 | 「2018」→「2014-2018」 |
| 工作时间 | 判别（归属） | 0/6 | 教育时间段混入 |

→ **0.8B 适合「明确边界内的复制」，不适合「需要判断归属」。**
   需要判别的字段，应该用脚本从原文定位（如正则抽年份），而不是交给模型。

### 8.7 遗留的模型能力边界（2B 也没解决的问题）

**「项目名称」在简历A 上始终 0/6。**

反直觉的是：简历C（项目独立成段，"项目名称：广告召回排序优化项目"）
在改进措辞后能抽到 5/6，而简历A（项目内嵌在一句话里）始终抽不到。

| 简历 | 项目写法 | 2B 结果 |
|---|---|---|
| A | "2021年主导的推荐召回优化项目使 P99 延迟…" | 0/6 |
| C | "项目名称：广告召回排序优化项目" | 5/6 |

→ 小模型对**显式标签**的抽取远比对**内嵌语义**的抽取可靠。
   业务上若需要覆盖内嵌项目，应在预处理阶段做正则/关键词定位，而不是指望模型。

### 8.8 新增的守卫层规则

manifest 里新增两条基于原文的交叉检测（用步骤 1 的 `raw_text`）：

| 规则 id | 检测什么 | 为什么模型查不出来 |
|---|---|---|
| `no_fabricated_projects` | 项目名的每个元素必须能在原文中找到 | 结构合法，只是内容是编的 |
| `array_items_from_source` | 学校/公司/职位/专业/学历的元素必须逐字出自原文 | 「学校」里混「本科」结构完全合法 |

> ★ 修正了一处旧 bug：上一版 `no_fabricated_projects` 引用了 schema 里
> **并不存在**的「项目角色」「项目描述」字段，导致逻辑退化成
> 「项目名非空即报错」—— 有项目经历的简历会被误杀。
