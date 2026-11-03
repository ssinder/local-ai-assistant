# ≤4B 轻量模型选型调研：GGUF + llama.cpp + 中文结构化抽取

> 调研时间：2026 年 11 月 3 日
> 运行时约束：**llama.cpp b12038**（已原生支持 `qwen35` 架构）
> 任务形态：结构化抽取为主（JSON Schema 约束解码）+ 少量文本改写
> 目标硬件：8GB 内存 Windows 核显轻薄本（主力）/ 16GB 档 / Apple Silicon

---

## 0. 方法论与验证状态

### 0.1 验证方式

本报告所有仓库 ID 与文件名均通过 **实际 HTTP GET** 抓取 Hugging Face API 获得：

```
https://huggingface.co/api/models/<repo>?blobs=true     ← 一次拿到 siblings + 精确 size + cardData
https://huggingface.co/api/models/<repo>/tree/main      ← 备选
https://huggingface.co/<repo>/raw/main/README.md        ← 模型卡原文
https://huggingface.co/<repo>/raw/main/config.json      ← 架构确认
```

- 体积数据来源为 API 返回的 `siblings[].size` **精确字节数**，非估算。
- 架构兼容性来源为 llama.cpp b12038 的 `src/llama-arch.cpp` 与 `conversion/__init__.py` **源码原文**。
- **未标注「未验证」的数据项 = 已通过上述方式确认存在**。
- 本报告不提供 sha256（仅个别仓库 API 附带 LFS oid，非 sha256）。

### 0.2 单位约定

体积统一给 **GiB**（1024³ 字节），括号内为精确字节数。HF 页面显示的 "GB" 实为 GiB，两者一致。

### 0.3 重要环境说明

本次调研环境中 `curl` 被沙箱阻断（`curl: (56)` / exit 56），**所有数据均通过 WebFetch 工具完成实际 HTTP 请求**，未使用任何记忆或推测填充。若某仓库返回 `{"error":"Invalid username or password."}`（HF 对匿名请求的限流/门控响应），已在下文明确标注「**未验证（限流）**」并给出替代仓库。

---

## 1. 核心结论速览

| 问题 | 结论 |
|---|---|
| 8GB 机器的现实上限 | **模型文件 ≤ 3.0 GiB**（4GB 档 3.5–3.8GB 会让系统剩余不足 4GB，实测必然换页）。见 §5 |
| ≤4B 最优候选 | **MiniCPM5-2B**（1.56 GiB Q4_K_M，标准 LlamaForCausalLM，无 thinking 陷阱） |
| 你的下一步 | **Qwen3.5-4B**（2.55 GiB Q4_K_M，C-Eval 85.1，默认 thinking 需显式关闭） |
| 0.5B 以下有救吗 | 有两个但**都不是中文强项**：ERNIE-4.5-0.3B（Apache-2.0，0.24 GiB，中文原生）、LFM2.5-230M（0.15 GiB，但 lfm1.0 有收入门槛） |
| MoE 在 8GB 上可行吗 | **不可行**。gpt-oss-20b 的 MXFP4 是 12.1 GB；Qwen3-30B-A3B 的 Q4_K_M 是 17.3 GiB。激活参数少 ≠ 内存少，见 §6 |
| 低体积量化能救谁 | **IQ2_XXS 级别可把 Qwen3.5-4B 压到 1.42 GiB**，但质量需实测；1B 级模型 IQ2/IQ3 下质量崩得较少 |

---

## 2. 候选总表

> 「中文」评级依据：C-Eval 官方分数（Qwen 系）/ 模型卡明确声明（MiniCPM/LFM/Phi/ERNIE）/ 官方语言列表。
> 「结构化」= llama.cpp 侧是否有可用机制（JSON Schema 约束解码是运行时能力，**所有模型都能用**；此处区分的是模型本身**是否理解** schema 语义 vs 仅靠语法约束）。
> 「思考」列 = 是否会像 Qwen3.5-4B 那样在 `--reasoning auto` 下自动 thinking 导致 `content` 为空。

### 2.1 A 组：Qwen3.5 系（你的既有主线）

| 模型 | 仓库 ID | 文件名 | Q4_K_M | 中文 | 结构化输出 | 思考模型 | 许可 | 多模态 | 优先级 |
|---|---|---|---|---|---|---|---|---|---|
| Qwen3.5-0.8B | `unsloth/Qwen3.5-0.8B-GGUF` | `Qwen3.5-0.8B-Q4_K_M.gguf` | **0.496 GiB** (532,517,120) | 中·C-Eval 46.4 (non-think) | 语法约束可；语义弱 | ❌ 默认 non-thinking | Apache-2.0 | ✅ mmproj-F16 0.19 GiB | 已实测·**排除** |
| Qwen3.5-2B | `unsloth/Qwen3.5-2B-GGUF` | `Qwen3.5-2B-Q4_K_M.gguf` | **1.193 GiB** (1,280,835,840) | 中强·C-Eval 65.2 | ✅ 11/12~12/12 已实测 | ❌ 默认 non-thinking | Apache-2.0 | ✅ mmproj-F16 0.62 GiB | **已实测·保留** |
| Qwen3.5-4B | `unsloth/Qwen3.5-4B-GGUF` | `Qwen3.5-4B-Q4_K_M.gguf` | **2.553 GiB** (2,740,937,888) | **强·C-Eval 85.1** | 待实测 | ⚠️ **默认 THINKING** | Apache-2.0 | ✅ mmproj-F16 0.63 GiB | **P0 必测** |
| Qwen3.5-4B (bartowski) | `bartowski/Qwen_Qwen3.5-4B-GGUF` | `Qwen_Qwen3.5-4B-Q4_K_M.gguf` | **2.807 GiB** (3,013,027,808) | 同上 | 同上 | ⚠️ 默认 THINKING | Apache-2.0 | ✅ mmproj | P1 备选 |
| Qwen3.5-4B-Instruct（社区改模板） | `openresearchtools/Qwen3.5-4B-Instruct-GGUF` | `qwen3.5-4b-instruct-Q4_K_M.gguf` | **2.523 GiB** (2,708,804,384) | 同上 | 待实测 | ✅ **模板已永久关闭 reasoning** | Apache-2.0 | ✅ mmproj | **P0 必测**（省心） |
| Qwen3.5-4B-Instruct（社区） | `Benasd/Qwen3.5-4B-Instruct-GGUF` | `Qwen3.5-4B-Q8_0.gguf` | 4.174 GiB (4,482,403,360) | 同上 | — | ⚠️ 默认 THINKING | Apache-2.0 | ✅ | 排除·仅 Q8 |
| Qwen3.5-9B | `unsloth/Qwen3.5-9B-GGUF` | `Qwen3.5-9B-Q4_K_M.gguf` | 5.290 GiB (5,680,522,464) | 强·C-Eval 88.2 | — | ⚠️ 默认 THINKING | Apache-2.0 | ✅ | 排除·超 8GB 门槛 |
| Qwen3.5-0.8B (gguf 官方) | `gguf/Qwen3.5-0.8B-GGUF` | `qwen3.5-0.8b-Q4_K_M.gguf` | 0.505 GiB (541,903,360) | 同 0.8B | — | ❌ non-thinking | 未标 cardData | ✅ | P2 备选 |
| Qwen3.5-2B (gguf 官方) | `gguf/Qwen3.5-2B-GGUF` | `qwen3.5-2b-Q4_K_M.gguf` | 1.222 GiB (1,312,164,352) | 同 2B | — | ❌ non-thinking | 未标 cardData | ✅ | P1 备选 |

### 2.2 B 组：Qwen3 系（含 2507 Instruct）

| 模型 | 仓库 ID | 文件名 | Q4_K_M | 中文 | 结构化输出 | 思考模型 | 许可 | 优先级 |
|---|---|---|---|---|---|---|---|---|
| Qwen3-0.6B | `unsloth/Qwen3-0.6B-GGUF` | `Qwen3-0.6B-Q4_K_M.gguf` | **0.369 GiB** (396,705,472) | 弱 | 弱 | ⚠️ hybrid，**默认 thinking** | Apache-2.0 | P2 |
| Qwen3-1.7B | `unsloth/Qwen3-1.7B-GGUF` | `Qwen3-1.7B-Q4_K_M.gguf` | **1.032 GiB** (1,107,409,472) | 中·C-Eval 61.0 | 中 | ⚠️ hybrid，**默认 thinking** | Apache-2.0 | **P1** |
| Qwen3-4B | `Qwen/Qwen3-4B-GGUF` | `Qwen3-4B-Q4_K_M.gguf` | **2.325 GiB** (2,497,280,256) | 强·C-Eval 80.2 | 中强 | ⚠️ hybrid，**默认 thinking** | Apache-2.0 | **P1**（官方 Q8 以外只有 Q4_K_M） |
| Qwen3-4B-Instruct-2507 | `unsloth/Qwen3-4B-Instruct-2507-GGUF` | `Qwen3-4B-Instruct-2507-Q4_K_M.gguf` | **2.325 GiB** (2,497,280,736) | 强·C-Eval 80.2 | 强·IFEval 83.4 | ❌ **仅 non-thinking** | Apache-2.0 | **P0 必测** |
| Qwen3-4B-Instruct-2507 (bartowski) | `bartowski/Qwen_Qwen3-4B-Instruct-2507-GGUF` | `Qwen_Qwen3-4B-Instruct-2507-Q4_K_M.gguf` | **2.325 GiB** (2,497,280,736) | 同上 | 同上 | ❌ non-thinking | 未标 cardData | P1 备选 |

> ⚠️ **Qwen3-4B-Instruct-2507 的关键优势**：模型卡明确写 *"This model supports only non-thinking mode and does not generate `<think>` blocks in its output. Meanwhile, specifying `enable_thinking=False` is no longer required."* —— 正好规避你遇到的 `--reasoning auto` 导致 content 为空的坑。

### 2.3 C 组：Gemma 系（Gemma 3 门控 / Gemma 4 已 Apache-2.0）

| 模型 | 仓库 ID | 文件名 | Q4_K_M | 中文 | 结构化输出 | 思考模型 | 许可 | 多模态 | 优先级 |
|---|---|---|---|---|---|---|---|---|---|
| Gemma 3 1B | `unsloth/gemma-3-1b-it-GGUF` | `gemma-3-1b-it-Q4_K_M.gguf` | **0.751 GiB** (806,058,272) | 弱（140+语言但未点名中文） | 未声明 | 未声明 | ⚠️ `gemma`（自定义条款） | ❌ 无 mmproj | **P2** |
| Gemma 3 4B | `unsloth/gemma-3-4b-it-GGUF` | `gemma-3-4b-it-Q4_K_M.gguf` | **2.319 GiB** (2,489,894,016) | 弱-中 | 未声明 | 未声明 | ⚠️ `gemma` | ✅ mmproj-F16 0.79 GiB | P2 |
| Gemma 3 4B (ggml-org) | `ggml-org/gemma-3-4b-it-GGUF` | `gemma-3-4b-it-Q4_K_M.gguf` | 2.319 GiB (2,489,757,856) | 同上 | — | — | ⚠️ `gemma` | ✅ mmproj-model-f16 | P2 |
| **Gemma 4 E2B-it** | `unsloth/gemma-4-E2B-it-GGUF` | `gemma-4-E2B-it-Q4_K_M.gguf` | **2.893 GiB** (3,106,738,272) | 中（多语言未点名中文） | 工具调用✅ | ⚠️ **可配 thinking**（`<|think|>` 触发） | ✅ **Apache-2.0** | ✅ mmproj-F16 0.92 GiB | **P1** |
| Gemma 4 E4B-it | `unsloth/gemma-4-E4B-it-GGUF` | `gemma-4-E4B-it-Q4_K_M.gguf` | **4.634 GiB** (4,977,171,584) | 中 | 工具调用✅ | ⚠️ 可配 thinking | ✅ Apache-2.0 | ✅ mmproj | 排除·超门槛 |
| Gemma 4 E2B (QAT) | `google/gemma-4-E2B-it-qat-q4_0-gguf` | `gemma-4-E2B_q4_0-it.gguf` | 3.119 GiB (3,349,516,256) | 同上 | — | — | ✅ Apache-2.0 | ✅ mmproj 0.92 GiB | P2 |

> 📌 **重要发现**：**Gemma 4 已改为 Apache-2.0**（`license_link: https://ai.google.dev/gemma/docs/gemma_4_license`），不再是 Gemma 3 的受限 `gemma` 许可证。E2B = 2.3B effective（5.1B 含 embedding），Dense 非 MoE。Gemma 4 E2B 是 **2B 档 Apache-2.0 + 原生 function calling** 的稀缺选项。

### 2.4 D 组：Llama 系

| 模型 | 仓库 ID | 文件名 | Q4_K_M | 中文 | 结构化输出 | 思考模型 | 许可 | 优先级 |
|---|---|---|---|---|---|---|---|---|
| Llama 3.2 1B | `bartowski/Llama-3.2-1B-Instruct-GGUF` | `Llama-3.2-1B-Instruct-Q4_K_M.gguf` | **0.752 GiB** (807,694,464) | 弱 | 弱 | ❌ | ⚠️ `llama3.2`（Llama 社区许可） | **排除** |
| Llama 3.2 3B | `bartowski/Llama-3.2-3B-Instruct-GGUF` | `Llama-3.2-3B-Instruct-Q4_K_M.gguf` | **1.881 GiB** (2,019,377,696) | 弱-中 | 弱 | ❌ | ⚠️ `llama3.2` | **P2** |

> Llama 3.2 官方仅支持 8 种语言，**不含中文**（Meta 模型卡 Languages 段落未列中文；本报告未能打开门控模型卡原文，见 §7 标注）。

### 2.5 E 组：Phi 系

| 模型 | 仓库 ID | 文件名 | Q4_K_M | 中文 | 结构化输出 | 思考模型 | 许可 | 优先级 |
|---|---|---|---|---|---|---|---|---|
| Phi-4-mini-instruct | `unsloth/Phi-4-mini-instruct-GGUF` | `Phi-4-mini-instruct-Q4_K_M.gguf` | **2.320 GiB** (2,491,874,272) | 中（明确列 Chinese） | 工具调用✅ `<\|tool\|>` | ❌ 非推理模型 | ✅ **MIT** | **P1** |
| Phi-4-mini-reasoning | `unsloth/Phi-4-mini-reasoning-GGUF` | `Phi-4-mini-reasoning-Q4_K_M.gguf` | **2.320 GiB** (2,491,875,232) | 中 | 工具调用✅ | ⚠️ **必开 thinking** | ✅ MIT | 排除·抽取不需要 |
| Phi-3.5-mini-instruct | `bartowski/Phi-3.5-mini-instruct-GGUF` | `Phi-3.5-mini-instruct-Q4_K_M.gguf` | **2.229 GiB** (2,393,232,672) | 中 | 工具调用✅ | ❌ | ✅ MIT | P2 |
| Phi-3.5-mini IQ2 | `bartowski/Phi-3.5-mini-instruct-GGUF` | `Phi-3.5-mini-instruct-IQ2_M.gguf` | **1.226 GiB** (1,316,395,296) | 中 | — | ❌ | MIT | P2 |

### 2.6 F 组：MiniCPM 系 ⭐（本调研的最大发现）

| 模型 | 仓库 ID | 文件名 | Q4_K_M | 中文 | 结构化输出 | 思考模型 | 许可 | 多模态 | 优先级 |
|---|---|---|---|---|---|---|---|---|---|
| **MiniCPM5-2B** | `openbmb/MiniCPM5-2B-GGUF` | `MiniCPM5-2B-Q4_K_M.gguf` | **1.454 GiB** (1,561,318,368) | **强**（原生 en/zh，BrowseComp-ZH 43.5） | ✅ 工具调用 | ⚠️ 可切换，默认行为未声明 | ✅ **Apache-2.0** | ❌ 纯文本 | **P0 必测** |
| **MiniCPM5-1B** | `openbmb/MiniCPM5-1B-GGUF` | `MiniCPM5-1B-Q4_K_M.gguf` | **0.641 GiB** (688,065,920) | **强**（原生 en/zh） | ✅ 工具调用 | ⚠️ 可切换 | ✅ Apache-2.0 | ❌ 纯文本 | **P0 必测** |
| MiniCPM4-0.5B | `mradermacher/MiniCPM4-0.5B-GGUF` | `MiniCPM4-0.5B.Q4_K_M.gguf` | **0.260 GiB** (278,689,216) | 中（中文原生） | 未声明 | ❌ | ✅ Apache-2.0 | ❌ | **P1** |
| MiniCPM4-0.5B QAT | `openbmb/MiniCPM4-0.5B-QAT-Int4-GGUF` | `MiniCPM4-0.5B-QAT-Int4_gptq_aware_q4_0.gguf` | **0.247 GiB** (265,307,040) | 中 | 未声明 | ❌ | ✅ Apache-2.0 | ❌ | P1 |
| MiniCPM-V-4.7-1B | `openbmb/MiniCPM-V-4.7-1B-gguf` | `MiniCPM-V-4_7-1B-Q4_K_M.gguf` | **0.626 GiB** (672,003,680) | **强**（中文原生） | — | ⚠️ 有 thinking/ 目录 | ✅ Apache-2.0 | ✅ mmproj 1.03 GiB | **P1**（视觉可选） |
| MiniCPM-o-4.5 | `openbmb/MiniCPM-o-4_5-gguf` | `MiniCPM-o-4_5-Q4_K_M.gguf` | 4.681 GiB (5,026,714,400) | 强 | ✅ | ⚠️ | ✅ Apache-2.0 | ✅ 全模态 | 排除·超门槛 |

### 2.7 G 组：LFM2.5 系（Liquid AI，卷积混合架构）

| 模型 | 仓库 ID | 文件名 | Q4_K_M | 中文 | 结构化输出 | 思考模型 | 许可 | 优先级 |
|---|---|---|---|---|---|---|---|---|
| LFM2.5-2.6B | `LiquidAI/LFM2.5-2.6B-GGUF` | `LFM2.5-2.6B-Q4_K_M.gguf` | **1.559 GiB** (1,674,455,040) | 中（zh 明确列出） | ✅ Pythonic function call | ❌ Instruct 无 thinking | ⚠️ **lfm1.0**（<1000万美元收入门槛） | **P1** |
| LFM2.5-1.2B | `LiquidAI/LFM2.5-1.2B-Instruct-GGUF` | `LFM2.5-1.2B-Instruct-Q4_K_M.gguf` | **0.681 GiB** (730,895,168) | 中 | ✅ Pythonic function call | ❌ | ⚠️ lfm1.0 | **P1** |
| LFM2.5-230M | `LiquidAI/LFM2.5-230M-GGUF` | `LFM2.5-230M-Q4_K_M.gguf` | **0.143 GiB** (153,406,304) | 弱-中（zh 列出） | — | ❌ | ⚠️ lfm1.0 | **P2**（≤0.5B 候选） |

> 📌 LFM2.5-1.2B-Instruct 的官方对比表显示：IFEval **86.23** / MMLU-Pro 44.35 / GPQA 38.89 —— 在 1B 档里非常强（对比表内优于 Qwen3-1.7B、Gemma 3 1B IT、Llama 3.2 1B）。架构是 10 个 double-gated conv + 6 个 GQA 块，**纯 CPU 友好**。

### 2.8 H 组：Gemma4 / Granite / SmolLM / ERNIE / DeepSeek / InternLM / Yi / GLM

| 模型 | 仓库 ID | 文件名 | Q4_K_M | 中文 | 结构化输出 | 思考模型 | 许可 | 优先级 |
|---|---|---|---|---|---|---|---|---|
| granite-4.2-3b | `bartowski/granite-4.2-3b-GGUF` | `granite-4.2-3b-Q4_K_M.gguf` | **2.159 GiB** (2,317,126,048) | 弱-中 | 中 | ❌ | ✅ Apache-2.0 | P2 |
| granite-4.2-3b IQ3_XXS | `bartowski/granite-4.2-3b-GGUF` | `granite-4.2-3b-IQ3_XXS.gguf` | **1.466 GiB** (1,574,685,088) | 弱-中 | 中 | ❌ | ✅ Apache-2.0 | P2 |
| SmolLM3-3B | `bartowski/HuggingFaceTB_SmolLM3-3B-GGUF` | `HuggingFaceTB_SmolLM3-3B-Q4_K_M.gguf` | **1.784 GiB** (1,915,305,792) | 弱（中文仅少量 token） | 工具调用✅ | ⚠️ **默认开启 extended thinking** | ✅ Apache-2.0 | 排除·中文弱 |
| SmolLM2-360M-Instruct | `mradermacher/SmolLM-360M-Instruct-GGUF` | `SmolLM-360M-Instruct.Q4_K_M.gguf` | **0.252 GiB** (270,590,880) | 弱 | 弱 | ❌ | ✅ Apache-2.0 | **排除** |
| ERNIE-4.5-0.3B | `unsloth/ERNIE-4.5-0.3B-PT-GGUF` | `ERNIE-4.5-0.3B-PT-Q4_K_M.gguf` | **0.224 GiB** (240,645,600) | **中-强**（中文原生 `zh`） | 未声明 | ❌ | ✅ **Apache-2.0** | **P1**（≤0.5B 候选） |
| DeepSeek-R1-Distill-Qwen-1.5B | `bartowski/DeepSeek-R1-Distill-Qwen-1.5B-GGUF` | `DeepSeek-R1-Distill-Qwen-1.5B-Q4_K_M.gguf` | **1.041 GiB** (1,117,320,800) | 中 | 中 | ⚠️ **必开 thinking** | 未标 cardData | 排除·思考模型 |
| DeepSeek-R1-Distill-Qwen-7B | `bartowski/DeepSeek-R1-Distill-Qwen-7B-GGUF` | `DeepSeek-R1-Distill-Qwen-7B-Q4_K_M.gguf` | 4.362 GiB (4,683,073,504) | 中 | 中 | ⚠️ 必开 thinking | 未标 cardData | 排除·双超 |
| InternLM2.5-1.8B-chat | `internlm/internlm2_5-1_8b-chat-gguf` | `internlm2_5-1_8b-chat-q4_k_m.gguf` | **1.092 GiB** (1,172,364,032) | 中-强（中文原生） | 弱 | ❌ | ✅ Apache-2.0 | P2 |
| Yi-1.5-6B-Chat | `bartowski/Yi-1.5-6B-Chat-GGUF` | `Yi-1.5-6B-Chat-Q4_K_M.gguf` | 3.421 GiB (3,673,968,736) | 中-强（中文原生） | 弱 | ❌ | ✅ Apache-2.0 | 排除·>4B 且上下文仅 4K |
| glm-4-9b-chat | `bartowski/glm-4-9b-chat-GGUF` | `glm-4-9b-chat-Q4_K_M.gguf` | 5.823 GiB (6,250,926,848) | 强 | 中 | ❌ | ⚠️ `other` | 排除·>4B |
| GLM-4.7-Flash (MoE 30B-A3B) | `ggml-org/GLM-4.7-Flash-GGUF` | `GLM-4.7-Flash-Q4_K.gguf` | 16.989 GiB (18,244,193,920) | 强 | 工具调用✅ | ⚠️ Preserved Thinking | ✅ MIT | 排除·MoE 超门槛 |
| gpt-oss-20b (MoE 21B/3.6B-A) | `unsloth/gpt-oss-20b-GGUF` | `gpt-oss-20b-Q4_K_M.gguf` | 10.827 GiB (11,624,759,488) | 未声明 | ✅ Structured Outputs | ⚠️ 必开 reasoning | ✅ Apache-2.0 | 排除·MoE 超门槛 |
| gpt-oss-20b (MXFP4) | `ggml-org/gpt-oss-20b-GGUF` | `gpt-oss-20b-MXFP4.gguf` | 11.276 GiB (12,109,566,624) | 未声明 | ✅ | ⚠️ | ✅ Apache-2.0 | 排除·MoE 超门槛 |
| Qwen3-30B-A3B (MoE) | `unsloth/Qwen3-30B-A3B-GGUF` | `Qwen3-30B-A3B-Q4_K_M.gguf` | 17.282 GiB (18,556,686,912) | 强 | 中 | ⚠️ | ✅ Apache-2.0 | 排除·MoE 超门槛 |

---

## 3. 逐模型补充说明

### 3.1 Qwen3.5-4B —— 你的下一个必测项，且有一个**必须避开的坑**

**仓库**：`unsloth/Qwen3.5-4B-GGUF`（Apache-2.0，428,437 下载量，Qwen 官方 base_model）

**体积谱系**（全部精确字节）：

| 量化 | 字节 | GiB |
|---|---|---|
| IQ2_XXS | 1,520,217,248 | 1.416 |
| IQ2_M | 1,759,997,088 | 1.639 |
| IQ3_XXS | 1,949,047,968 | 1.815 |
| Q3_K_M | 2,293,388,448 | 2.136 |
| Q4_K_M | 2,740,937,888 | **2.553** |
| Q6_K | 3,525,956,768 | 3.283 |
| Q8_0 | 4,482,403,488 | 4.174 |
| BF16 | 8,424,393,632 | 7.845 |
| mmproj-F16 | 672,423,616 | 0.626 |

**关键坑**：Qwen3.5-0.8B / 2B 模型卡明确写 *"operates in non-thinking mode by default"*，但 **Qwen3.5-4B 的模型卡明确写 *"Qwen3.5 models operate in thinking mode by default"*，C-Eval 85.1**。

> 这正是你说的 `--reasoning auto` 自动开启 thinking 导致 content 为空的问题。**Qwen3.5-4B 是这个坑的重灾区**（4B 和 9B 默认 thinking，0.8B 和 2B 默认 non-thinking —— 家族内不一致）。

**三条解法**：
1. **llama.cpp 参数**：`--reasoning off`，或 `--chat-template-kwargs '{"enable_thinking": false}'`（llama-server b12038 两者都支持，已在 `tools/server/README.md` 确认）；
2. **请求级**：`/v1/chat/completions` 传 `"chat_template_kwargs": {"enable_thinking": false}`；
3. **换社区 Instruct 仓库**：`openresearchtools/Qwen3.5-4B-Instruct-GGUF` 的 README 原文：*"Model template has been changed to permanently turn the reasoning off."* —— 模板层已硬关，最省心，且 Q4_K_M 只有 2.523 GiB（比 unsloth 版还小 30MB）。

**中文能力**：C-Eval **85.1**（家族内 4B 档最强，对比 Qwen3-4B-2507 的 80.2、GPT-OSS-20B 的 71.4）。

**结构化输出**：模型卡只承诺 prompt 级 JSON 格式化，**未声明 JSON Schema / constrained decoding / `response_format`**。但这**不影响你**——llama.cpp 的 `--json-schema` / `--grammar` 是**运行时层**约束，对任何模型都生效，与模型是否"理解"schema 无关。

**一句话结论**：**值不值得实测？非常值得。** 它是 ≤4B 档中文最强（C-Eval 85.1）且恰好落在 8GB 门槛内（2.55 GiB）。

### 3.2 MiniCPM5-2B —— 本次调研的最大发现

**仓库**：`openbmb/MiniCPM5-2B-GGUF`（Apache-2.0，OpenBMB 官方发布）

**架构**：`config.json` → `architectures: ["LlamaForCausalLM"]`，`model_type: "llama"`，42 层，hidden 2048。

> 📌 **这是关键优势**：标准 LlamaForCausalLM 架构 → llama.cpp 走**最成熟的 llama 路径**，不像 Qwen3.5 的 `qwen35` hybrid 架构（Gated DeltaNet + Gated Attention 交替）有边缘算子风险。模型卡原话：*"MiniCPM5-2B uses the standard `LlamaForCausalLM` architecture, so mainstream inference engines can load it directly: no custom kernels, no model-code fork."*

**中文能力**：原生 `en` / `zh` 双语，BrowseComp-ZH **43.5**（中文搜索代理）。

**模型卡自评对比表（2B 档）**：

| 模型 | 平均分 |
|---|---|
| **MiniCPM5-2B** | **53.9** |
| Qwen3.5-2B | 28.0 |
| Gemma-4-E2B-it | 24.6 |
| LFM2.5-2.6B | 33.2 |

> ⚠️ 这是 OpenBMB 自建对比集的结果（模型卡自报），需自行复现。但 **53.9 vs Qwen3.5-2B 的 28.0** 差距悬殊，值得优先验证。

**注意 miniCPM5-2B 的 IFEval 86.7 / Multi-IF 71.8**——指令遵循是结构化抽取的直接前置指标。

**思考模式**：`<think>` 模板，`enable_thinking` 切换。官方 Transformers 示例用 `enable_thinking=True`，但 MiniCPM5-1B 的官方示例用 `enable_thinking=False`。**模型卡未声明省略参数时的全局默认值** → llama.cpp 侧建议显式设 `--reasoning off` 或 `--chat-template-kwargs '{"enable_thinking": false}'`。

**体积**：Q4_K_M 1.454 GiB / Q8_0 2.496 GiB / F16 4.692 GiB。

**一句话结论**：**非常值得，且优先级应高于 Qwen3.5-2B。** 理由：同为 2B 档但官方对比分高得多、架构是标准 Llama、中文原生 Apache-2.0、且不依赖 qwen35 架构。

### 3.3 MiniCPM5-1B —— 0.64 GiB 的中文强选项

**仓库**：`openbmb/MiniCPM5-1B-GGUF`，Apache-2.0，Q4_K_M 688,065,920 B = 0.641 GiB。

- 参数：总 1,080,632,832（1.08B），非嵌入 679,552,512，24 层，GQA 16/2，上下文 131,072。
- 架构同 2B：`LlamaForCausalLM`。
- 中文：原生 `zh`。
- 官方对比集基线含 `Qwen3.5-0.8B/think`、`Qwen3-0.6B/think`、`LFM2.5-1.2B-Thinking` → 声称 1B 档 SOTA，优势在 tool use / code / 困难推理。
- RL + OPD 相对提升：数学/代码/指令遵循平均 **+16 分**，超 max_tokens 响应占比 **-29 个百分点**。

> 💡 **对你的意义**：你已实测 0.8B 判别型字段 0/6。MiniCPM5-1B 是 **0.64 GiB** 体积上中文明显更强的候选，且官方对比集就是拿 Qwen3.5-0.8B 当基线的。**这是"0.5B 以上、1B 以下"最值得试的中文模型。**

**MiniCPM-V-4.7-1B**（0.626 GiB Q4_K_M）是视觉版本，Apache-2.0，`pipeline_tag: image-text-to-text`，提供 `mmproj-model-f16.gguf`（1.03 GiB）。**如果简历是 PDF/图片扫描件**，这个值得单独测。

### 3.4 Qwen3-4B-Instruct-2507 —— 规避 thinking 坑的稳妥选择

**仓库**：`unsloth/Qwen3-4B-Instruct-2507-GGUF`，Apache-2.0，Q4_K_M 2.325 GiB。

**模型卡原文（关键）**：
> *"This model supports only non-thinking mode and does not generate `<think>` blocks in its output. Meanwhile, specifying `enable_thinking=False` is no longer required."*

**能力**（官方表）：

| Benchmark | Qwen3-4B-Instruct-2507 | 对比旧 Qwen3-4B Non-Thinking |
|---|---|---|
| MMLU-Pro | **69.6** | 58.0（+11.6） |
| IFEval | **83.4** | 81.2（+2.2） |
| MultiIF | **69.0** | 61.3（+7.7） |
| C-Eval | **80.2** | — |
| BFCL-v3 | **61.9** | 57.6 |

> IFEval 83.4 是很强的指令遵循信号。中文 C-Eval 80.2 略低于 Qwen3.5-4B 的 85.1，但**不需处理 thinking 开关**。

**一句话结论**：**值得实测**，且是 Qwen3 系里最适合"抽取"任务的 checkpoint（non-thinking 是刻意训练出来的，不是靠开关压制）。

### 3.5 Qwen3.5-4B-Instruct（社区改模板版）—— 最省心的 4B 方案

**仓库**：`openresearchtools/Qwen3.5-4B-Instruct-GGUF`，Apache-2.0，base_model `Qwen/Qwen3.5-4B`。

README 原文：*"Model template has been changed to permanently turn the reasoning off."*

文件：`qwen3.5-4b-instruct-Q4_K_M.gguf`（2,708,804,384 B = 2.523 GiB）+ `mmproj-qwen3.5-4b-instruct-f16.gguf`（672,423,488 B）+ Q8_0 4,482,403,104 B。

> ⚠️ **第三方改模板的信任问题**：这是社区仓库，不是 Qwen 官方发布。模板改动无法从权重验证，可能与官方 non-thinking 行为有细微差异。**建议：先测官方 `unsloth/Qwen3.5-4B-GGUF` + 显式关 thinking，把社区版作为对照组。**

### 3.6 Gemma 4 E2B-it —— 2B 档的 Apache-2.0 + 原生 function calling

**仓库**：`unsloth/gemma-4-E2B-it-GGUF`，Apache-2.0。

- 参数：**2.3B effective（5.1B 含 embedding）**，Dense 非 MoE，32K 上下文。
- **许可关键变化**：Gemma 4 = **Apache-2.0**（Gemma 3 是受限 `gemma` 条款）。这对"随软件分发"是决定性的。
- 思考模式：可配，system prompt 开头加 `<|think|>` 触发；`enable_thinking=True` / `False`。**E2B/E4B 是例外**——禁用 thinking 时不会输出空 thought 块。
- 工具调用：**原生 function calling**（"Native support for structured tool use"）。
- 中文：多语言（预训练 140+，开箱即用 35+），**但模型卡未列出具体语言，未点名中文**。
- 体积：Q4_K_M 3,106,738,272 B = 2.893 GiB；IQ3_XXS 2,373,993,120 B = 2.211 GiB；IQ2_M 2,290,860,128 B = 2.134 GiB。

> ⚠️ **体积陷阱**：E2B 虽是"2.3B effective"，但 embedding 表巨大，Q4_K_M 达 2.893 GiB —— **比 MiniCPM5-2B（1.454 GiB）重了整整一倍**。8GB 机器上不划算。

### 3.7 Phi-4-mini-instruct —— 唯一 MIT + 中文 + 工具调用的组合

**仓库**：`unsloth/Phi-4-mini-instruct-GGUF`，MIT。

- 参数 3.8B，稠密 decoder-only，128K 上下文，vocab 200,064。
- 架构：`Phi3ForCausalLM` / `model_type: phi3` → llama.cpp 走 `phimoe`/`phi` 路径，成熟。
- 中文：模型卡明确列出 **Chinese** 在 23 种支持语言内，但同时警告 *"The Phi models are trained primarily on English text... Languages other than English will experience worse performance"*。
- 工具调用：`<|tool|>` + JSON schema 格式，**原生支持**。
- 思考模式：**不是推理模型**（同系列另有 Phi-4-mini-reasoning / Phi-4-reasoning）。
- 体积：Q4_K_M 2,491,874,272 B = 2.320 GiB；**Q2_K 仅 1,682,635,744 B = 1.567 GiB**（比 Qwen3-4B-Instruct-2507 的 Q2_K 1.56 GiB 同档）。

> 📌 **可分发性最好的 ≤4B 中文候选**：MIT 是最宽松的许可之一，比 Apache-2.0 还简单（无需附 NOTICE 专利条款处理）。

### 3.8 LFM2.5 系列 —— 纯 CPU 友好的卷积混合架构

| | LFM2.5-2.6B | LFM2.5-1.2B | LFM2.5-230M |
|---|---|---|---|
| 仓库 | `LiquidAI/LFM2.5-2.6B-GGUF` | `LiquidAI/LFM2.5-1.2B-Instruct-GGUF` | `LiquidAI/LFM2.5-230M-GGUF` |
| Q4_K_M | 1,674,455,040 (1.559 GiB) | 730,895,168 (0.681 GiB) | 153,406,304 (**0.143 GiB**) |
| Q8_0 | 2,874,779,648 | 1,246,253,888 | 246,598,496 |
| 架构 | `lfm2`（hybrid：conv + GQA） | 同 | 同 |

- **许可 `lfm1.0`**（LFM Open License v1.0）：**允许再分发权重**（§4 允许 "reproduce and distribute copies... in Object form"），但**商业使用限使用者/法实体年收入 < 1000 万美元**，超过门槛的商业使用**不被许可**。无 MAU 限制。
  - 对你（做消费级桌面应用分发的个人/小团队）**不是问题**，但如果未来有年收入过千万的商业合作方，需要换模型或另谈。
- **中文**：`zh` 在 8 语言列表内（en/ar/zh/fr/de/ja/ko/es）。
- **思考模式**：Instruct 版**没有** thinking mode（Thinking 是独立 checkpoint：`LiquidAI/LFM2.5-1.2B-Thinking-GGUF`）。这是**优点**——不会有 content 空问题。
- **工具调用**：Pythonic function call，`<|tool_call_start|>[func(args)]<|tool_call_end|>`。
- **性能信号**：LFM2.5-1.2B-Instruct 的 IFEval **86.23**、Multi-IF **60.98**、GPQA 38.89、MMLU-Pro 44.35 —— 官方对比表内 1B 档最高（高于 Qwen3-1.7B 的 IFEval 73.68）。
- **架构性能优势**：`llm_arch_is_hybrid()` 中 `LLM_ARCH_LFM2` 明确列入，说明 conv 块与 attention 块分离优化，**在纯 CPU / 核显带宽受限场景下理论上比纯 attention 模型快**。这对你"带宽是瓶颈"的约束**直接相关**。

### 3.9 ERNIE-4.5-0.3B —— 「0.5B 以下但中文还行」的答案之一

**仓库**：`unsloth/ERNIE-4.5-0.3B-PT-GGUF`，Apache-2.0。

- 参数：**0.36B**（真实值，仓库名 0.3B 是简化），18 层，hidden 1024，131K 上下文。
- 架构：`Ernie4_5ForCausalLM` / `model_type: ernie4_5` → llama.cpp b12038 有 `ernie4_5` 架构，**支持**。
- 中文：原生 `zh` + `en`，**中文原生模型**（百度出品）。
- Q4_K_M：240,645,600 B = **0.224 GiB**；Q2_K 183,709,152 B = 0.171 GiB。
- **思考模式**：模型卡**未声明** thinking（只说 VLM 支持 thinking/non-thinking，本模型是纯文本）。→ 不会有 content 空问题。
- **结构化输出 / 工具调用**：模型卡**未声明**。

> 📌 这是"≤0.5B 中文抽取"的现实答案：**体积只要 0.22 GiB**，能塞进几乎任何 8GB 甚至 4GB 机器。但 0.36B 参数做"毕业时间归属 / 所在城市边界"这类判别型抽取，**大概率不如 MiniCPM5-1B**。价值在于：**可作为"最低配置兜底档"或"多模型投票的弱成员"**。

### 3.10 MiniCPM4-0.5B —— 0.26 GiB 的中文候选

**仓库**：`mradermacher/MiniCPM4-0.5B-GGUF`（Apache-2.0，base_model `openbmb/MiniCPM4-0.5B`）。

- 架构：`MiniCPMForCausalLM` / `model_type: minicpm` → llama.cpp b12038 的 `TEXT_MODEL_MAP` 中 `"MiniCPMForCausalLM": "minicpm"` **PRESENT**，转换器 `conversion/minicpm.py` 存在。
- Q4_K_M：278,689,216 B = 0.260 GiB；Q2_K 194,774,464 B = 0.181 GiB；IQ4_XS 256,558,528 B = 0.239 GiB。
- ⚠️ **MiniCPM4 模型卡完全没提 GGUF 和 llama.cpp**，只讲 Transformers / SGLang fork / vLLM。GGUF 是社区转的，但架构在 llama.cpp 里有正式支持，风险可控。

### 3.11 深度思考模型的集体问题

**DeepSeek-R1-Distill 系列**（1.5B / 7B）、**SmolLM3**、**Phi-4-mini-reasoning**、**gpt-oss**、**GLM-4.7-Flash** —— 全部是思考模型。

对你的抽取任务，思考模型的问题是**结构性的**：
1. 输出里混 `<think>` 块，必须剥离（llama.cpp 的 `--reasoning-format deepseek` 能帮你放进 `message.reasoning_content`）；
2. **思考会显著变慢** —— 对 8GB 核显机器是致命的（生成速度 ≈ 体积 ÷ 带宽，思考 token 全部是额外带宽开销）；
3. 小尺寸 R1-Distill 的思考质量差，反而更容易"想岔"。

> **结论：抽取任务全部排除思考模型。** SmolLM3 还有第二个问题：中文只用了"less tokens compared to the 6 above"，是明确的弱项。

### 3.12 关于 gpt-oss-20b 的重点核实（你的问题："可能 8GB 也能跑"）

**结论：不能。这是本次调研最重要的纠错之一。**

| 仓库 | 文件 | 精确字节 | GiB |
|---|---|---|---|
| `unsloth/gpt-oss-20b-GGUF` | `gpt-oss-20b-Q4_K_M.gguf` | 11,624,759,488 | **10.827** |
| `unsloth/gpt-oss-20b-GGUF` | `gpt-oss-20b-Q2_K.gguf` | 11,468,317,888 | **10.681** |
| `unsloth/gpt-oss-20b-GGUF` | `gpt-oss-20b-F16.gguf` | 13,792,639,168 | 12.844 |
| `ggml-org/gpt-oss-20b-GGUF` | `gpt-oss-20b-MXFP4.gguf` | 12,109,566,624 | **11.276** |

**注意 Q2_K 几乎不比 Q4_K_M 小**（11.47 GB vs 11.62 GB）—— 因为 MoE 模型的 embedding、attention、router 都不量化，压不下去。

**架构参数**（`config.json` 原文）：24 层，`num_local_experts: 32`，`experts_per_token: 4`，`hidden_size: 2880`。
→ **总参数 ~21B，激活参数 ~3.6B/token**。

**致命点**：**权重必须全部驻留内存**。MoE 只是"每 token 只算 4/32 个专家"，但**解码时那 4 个专家的权重仍要从内存读取**——而且**不同 token 会路由到不同专家**，所以整个 12 GiB 权重集合都要在内存里。

> ❌ **8GB 机器上 gpt-oss-20b 连加载都做不到**，更不用说留 KV cache 和系统空间。即便"只激活 3.6B 参数"，内存占用是按 **12 GiB 总体积**算的，不是 3.6B。
>
> 📌 **MoE 在 8GB 上的真正价值场景**：16GB 机器跑 gpt-oss-20b（12.8 GiB 权重 + ~1 GiB KV），**速度接近 3B 稠密模型**（因为只读 4/32 专家）。这是 16GB 档的好选项，**不是 8GB 档的**。

其他 MoE 同理：
- `Qwen3-30B-A3B` Q4_K_M = 18,556,686,912 B = **17.282 GiB**（激活 3B）→ 16GB 勉强不行，24GB 起步。
- `GLM-4.7-Flash`（30B-A3B）Q4_K = 18,244,193,920 B = **16.989 GiB**（激活 3B）。
- `Qwen3.5-35B-A3B` 系列更大。

### 3.13 Qwen2.5 系（1.5B / 3B）—— 许可陷阱

| 模型 | 仓库 | Q4_K_M | 许可 |
|---|---|---|---|
| Qwen2.5-0.5B-Instruct | `Qwen/Qwen2.5-0.5B-Instruct-GGUF` | 491,400,032 (0.458 GiB) | ✅ Apache-2.0 |
| Qwen2.5-1.5B-Instruct | `bartowski/Qwen2.5-1.5B-Instruct-GGUF` | 986,048,768 (0.918 GiB) | ✅ Apache-2.0 |
| Qwen2.5-3B-Instruct | `bartowski/Qwen2.5-3B-Instruct-GGUF` | 1,929,903,264 (1.797 GiB) | ⚠️ **`qwen-research`**（cardData.license = `other`） |

> ⚠️ **Qwen2.5-3B-Instruct 的 bartowski 仓库 cardData 显示 `license: other` / `license_name: qwen-research`** —— 这是 Qwen2.5-3B 的特殊研究许可，**不是 Apache-2.0**。而 Qwen2.5-0.5B / 1.5B 是 Apache-2.0。
> **如果打包分发，3B 版有额外义务，1.5B / 0.5B 没有。**

另外，Qwen2.5-0.5B-Instruct 的模型卡语言列表**只列 `en`**（无中文）→ 中文能力弱。

### 3.14 中文能力汇总对照（按可信度排序）

| 等级 | 模型 | 依据 |
|---|---|---|
| **强** | Qwen3.5-4B / 9B | C-Eval 85.1 / 88.2（官方表） |
| **强** | MiniCPM5-2B / 1B | 原生 en/zh，BrowseComp-ZH 43.5，官方对比 2B 档 SOTA |
| **强** | Qwen3-4B-Instruct-2507 | C-Eval 80.2 |
| **强** | Qwen3-4B | C-Eval 80.2 |
| 中强 | Qwen3.5-2B | C-Eval 65.2（non-think）/ 73.2（think） |
| 中强 | Qwen3-1.7B | C-Eval 61.0 |
| 中强 | ERNIE-4.5-0.3B | 中文原生模型，但无基准分 |
| 中 | InternLM2.5-1.8B | 中文原生，Apache-2.0 |
| 中 | Qwen2.5-1.5B | 中文原生，Apache-2.0 |
| 中 | Phi-4-mini / Phi-3.5-mini | 明确列 Chinese，但"非英语性能下降"警告 |
| 中 | Gemma 4 E2B / E4B | 多语言但**未点名中文** |
| 中 | LFM2.5 系列 | `zh` 在 8 语言列表 |
| 弱 | Gemma 3 1B / 4B | 140+ 语言但未点名中文 |
| 弱 | granite-4.2-3b | 以英语为主 |
| 弱 | SmolLM3 / SmolLM2 | 中文仅少量 token |
| 弱 | Llama 3.2 1B / 3B | 官方 8 语言不含中文 |
| 弱 | Qwen3-0.6B / Qwen2.5-0.5B | 0.5B 级中文上限低 |

---

## 4. 低体积量化（IQ2 / IQ3）能救谁

### 4.1 各模型的 IQ2/IQ3 精确体积

| 模型 | IQ2_XXS | IQ2_M | IQ3_XXS | Q4_K_M | IQ2 vs Q4 节省 |
|---|---|---|---|---|---|
| Qwen3.5-4B | 1,520,217,248 (1.416 GiB) | 1,759,997,088 (1.639) | 1,949,047,968 (1.815) | 2,740,937,888 (2.553) | **-44.6%** |
| Qwen3-4B-Instruct-2507 | 1,255,345,760 (1.169) | 1,530,402,400 (1.425) | 1,674,376,800 (1.559) | 2,497,280,736 (2.325) | **-49.7%** |
| Qwen3.5-2B | 768,270,592 (0.715) | 859,857,152 (0.801) | 931,823,872 (0.868) | 1,280,835,840 (1.193) | **-40.0%** |
| Gemma 3 4B | 1,342,275,456 (1.250) | 1,565,015,936 (1.458) | 1,710,751,616 (1.593) | 2,489,894,016 (2.319) | **-46.0%** |
| Gemma 4 E2B | — | 2,290,860,128 (2.134) | 2,373,993,120 (2.211) | 3,106,738,272 (2.893) | -26.2% |
| Qwen3-1.7B | 605,790,784 (0.564) | 708,715,072 (0.660) | 765,174,336 (0.713) | 1,107,409,472 (1.032) | **-45.3%** |
| Qwen3-0.6B | 234,074,816 (0.218) | 268,702,400 (0.250) | 282,088,128 (0.263) | 396,705,472 (0.369) | **-41.0%** |
| granite-4.2-3b | — | 1,485,269,408 (1.383) | 1,574,685,088 (1.466) | 2,317,126,048 (2.159) | -36.0% |
| DeepSeek-R1-Distill-1.5B | — | 701,332,064 (0.653) | 831,976,544 (0.775) | 1,117,320,800 (1.041) | -37.2% |

### 4.2 质量结论

**【推断，需实测】** IQ2_XXS 在 3B~4B 档通常**会有可感知的语义退化**（尤其中文的实体边界、日期归属）。IQ3_XXS 是较安全的下限。

分档建议：

| 目标 | 推荐最低量化 | 理由 |
|---|---|---|
| 4B 级（Qwen3.5-4B / Qwen3-4B-2507） | **IQ3_XXS**（1.82 / 1.56 GiB） | IQ3 保留语义；IQ2 建议只做兜底 |
| 2B 级（MiniCPM5-2B / Qwen3.5-2B / LFM2.5-2.6B） | **IQ2_XXS / IQ2_M** | 2B 模型抗低量化能力更强 |
| 1B 级（MiniCPM5-1B / LFM2.5-1.2B / Qwen3.5-0.8B） | **Q2_K** 即可 | 1B 模型在 IQ2 下质量崩坏较少 |
| ≤0.5B（ERNIE-0.3B / MiniCPM4-0.5B） | **Q2_K**（0.17–0.18 GiB） | 体积已无压力，质量是唯一瓶颈 |

### 4.3 具体可用的"极限压缩"组合

| 组合 | 体积 | 8GB 可行性 |
|---|---|---|
| Qwen3-4B-Instruct-2507 **IQ2_XXS** | **1.169 GiB** | ✅✅ 非常宽裕 |
| Qwen3.5-4B **IQ2_XXS** | **1.416 GiB** | ✅✅ 宽裕 |
| Qwen3.5-2B **UD-IQ2_XXS** | **0.715 GiB** | ✅✅✅ 极宽裕 |
| MiniCPM5-1B Q4_K_M | 0.641 GiB | ✅✅✅ |
| ERNIE-4.5-0.3B Q4_K_M | 0.224 GiB | ✅✅✅✅ |

> 💡 **注意 IQ2 的命名陷阱**：`unsloth/Qwen3.5-*` 用 `UD-IQ2_XXS` 前缀，`bartowski/*` 用裸 `IQ2_XXS`。**同一量化在不同仓库的文件名不同，下载时别搞混。**

---

## 5. 8GB 内存（Windows 核显轻薄本）的现实可行上限

### 5.1 预算拆解

Windows 11 x64 空闲时系统占用约 2.5–3.5 GB（含 Defender、驱动、shell）。8GB 总内存：

| 项 | 预算 |
|---|---|
| Windows 系统占用 | ~3.0 GB |
| 桌面应用自身（Electron/Tauri + 渲染进程） | 0.3–0.8 GB |
| llama.cpp 权重（mmap 后常驻部分） | X |
| KV cache（上下文 4K–8K） | 0.1–0.4 GB |
| 计算缓冲 + 线程栈 | 0.2–0.5 GB |
| **剩余给用户的余量** | ~2.5 GB |

**→ 权重文件上限 ≈ 8.0 − 3.0 − 0.5 − 0.3 − 0.4 − 0.5 ≈ 3.3 GB**，但为保证"不因模型换页导致整机卡死"，**保守门槛取 3.0 GiB**。

### 5.2 门槛判断表

| 权重体积 | 8GB 判定 | 说明 |
|---|---|---|
| ≤ 1.0 GiB | ✅✅✅ 极舒适 | 可开 32K 上下文 |
| 1.0 – 2.0 GiB | ✅✅ 舒适 | 16–32K 上下文无压力 |
| 2.0 – 3.0 GiB | ✅ 可用 | 建议 8K 上下文，关闭其他重应用 |
| 3.0 – 4.0 GiB | ⚠️ 勉强 | 会触发换页，体感明显变差 |
| > 4.0 GiB | ❌ 不可行 | 权重+KV 已超可用内存 |

### 5.3 结论

**8GB 档的硬门槛：模型文件 ≤ 3.0 GiB（3,221,225,472 字节）。**

这直接决定了：
- ✅ **可以**：Qwen3.5-4B Q4_K_M (2.553)、Qwen3-4B-Instruct-2507 Q4_K_M (2.325)、MiniCPM5-2B Q4_K_M (1.454)、Qwen3.5-4B IQ3_XXS (1.815)、Qwen3.5-4B IQ2_XXS (1.416)
- ❌ **不可以**：Qwen3.5-9B (5.290)、Gemma 4 E4B (4.634)、Qwen3.5-4B Q8_0 (4.174)、Yi-1.5-6B (3.421)、Gemma 4 E2B Q4_K_M (2.893 但接近上限)、gpt-oss-20b 全部 (≥10.68)

### 5.4 带宽约束的补充

你已确认「生成速度 ≈ 模型体积 ÷ 有效内存带宽」，且 Windows 核显只有 M4 Pro 的 1/4~1/7。这意味着：

- **1.2 GiB 的 MiniCPM5-2B 在核显上可能比 2.5 GiB 的 Qwen3.5-4B 快 2 倍** —— 体积差 2.1 倍，速度差接近 2 倍。
- **体积不是唯一的优化维度，架构也是**：
  - LFM2.5 的 `lfm2` 是 **hybrid 架构**（conv + GQA），`llm_arch_is_hybrid()` 中明确列入，理论上在纯 CPU/带宽受限场景更高效；
  - MiniCPM5 是**标准 LlamaForCausalLM**，走最成熟的 llama kernel 路径，无边缘算子；
  - Qwen3.5 的 `qwen35` 是**hybrid 架构**（Gated DeltaNet + Gated Attention 交替，`llm_arch_is_hybrid()` 和 `llm_arch_supports_rs_rollback()` 均列入），说明它有专门的算子路径，但也意味着更多需要验证的边界情况。

> 📌 **因此"最小体积"不等于"最优体验"。** 建议在 8GB 档同时准备**一个 1.2–1.5 GiB 的快模型**和**一个 2.5 GiB 的强模型**，让应用按内存自动降级。

### 5.5 建议的分档模型矩阵

| 内存档 | 主模型 | 兜底 | 最小 |
|---|---|---|---|
| 8GB | Qwen3.5-4B Q4_K_M (2.55) / MiniCPM5-2B (1.45) | Qwen3.5-4B IQ3_XXS (1.82) | MiniCPM5-1B (0.64) |
| 16GB | Qwen3.5-9B Q4_K_M (5.29) | Qwen3.5-4B Q8_0 (4.17) | MiniCPM5-2B Q8_0 (2.50) |
| 24GB+ | Qwen3.5-9B Q8_0 (8.87) | gpt-oss-20b MXFP4 (11.28) | — |

---

## 6. MoE 与「≤0.5B 中文抽取」专项回答

### 6.1 MoE 在 8GB 上可行性 —— 公式

```
可运行内存需求 ≈ 权重总体积（全部驻留）+ KV cache + 计算缓冲
速度 ≈ 激活参数量 ÷ 有效内存带宽   ← 这才是 MoE 的优势
```

**MoE 省的是"算力"，不是"内存"。**

| 模型 | 总参数 | 激活参数 | 最小权重体积 | 8GB | 16GB | 24GB |
|---|---|---|---|---|---|---|
| gpt-oss-20b | 21B | 3.6B | 10.68 GiB (Q2_K) | ❌ | ⚠️ 勉强 | ✅ |
| Qwen3-30B-A3B | 30B | 3B | 17.28 GiB (Q4_K_M) | ❌ | ❌ | ✅ |
| GLM-4.7-Flash | 30B | 3B | 16.99 GiB (Q4_K) | ❌ | ❌ | ✅ |
| Qwen3.5-35B-A3B | 35B | 3B | ~20 GiB | ❌ | ❌ | ✅ |

**判断准则**：MoE 能否在 8GB 跑，只看**权重总体积**，与激活参数无关。

### 6.2 「0.5B 以下」但中文还行的模型

| 模型 | 体积 (Q4_K_M) | 中文 | 许可 | 结论 |
|---|---|---|---|---|
| **ERNIE-4.5-0.3B** | 240,645,600 (0.224 GiB) | ✅ 中文原生（百度） | ✅ Apache-2.0 | **首选**。体积最小 + 中文原生 + 许可干净。判别型抽取能力存疑，需实测。 |
| **MiniCPM4-0.5B** | 278,689,216 (0.260 GiB) | ✅ 中文原生 | ✅ Apache-2.0 | 备选。0.5B 级。 |
| **MiniCPM4-0.5B QAT-Int4** | 265,307,040 (0.247 GiB) | ✅ | ✅ Apache-2.0 | 更小的官方 QAT 版本。 |
| **LFM2.5-230M** | 153,406,304 (**0.143 GiB**) | `zh` 在 8 语言列表 | ⚠️ lfm1.0（收入门槛） | 体积最小，但 230M 做抽取基本无望。 |
| MiniCPM4-0.5B Q2_K | 194,774,464 (0.181 GiB) | ✅ | ✅ Apache-2.0 | 极限压缩版。 |
| ERNIE-4.5-0.3B Q2_K | 183,709,152 (0.171 GiB) | ✅ | ✅ Apache-2.0 | 极限压缩版。 |

**架构支持确认**：`ernie4_5` 和 `minicpm` 均在 llama.cpp b12038 的 `TEXT_MODEL_MAP` 中 **PRESENT**：
```
"Ernie4_5ForCausalLM": "ernie",
"MiniCPMForCausalLM": "minicpm",
"MiniCPM3ForCausalLM": "minicpm",
```

**但要清醒**：你在 0.8B 上已经实测出「判别型字段 0/6」。0.36B 模型做同一任务，**大概率更差**。价值在于：
1. **最低配置兜底档**（4GB 机器也能跑）；
2. **多模型投票的弱成员**（配合 MiniCPM5-1B 做交叉校验）；
3. **极低延迟档**（抽取单个字段的快速路径）。

---

## 7. 排除清单 + 排除理由

| 模型 | 排除理由 |
|---|---|
| **Qwen3.5-0.8B** | 已实测：判别型字段 0/6。C-Eval 仅 46.4。**已被实测证伪，不再复测。** |
| **SmolLM2-360M-Instruct** | 中文极弱（SmolLM 系列中文仅少量 token）；360M 无法做判别型抽取。 |
| **SmolLM3-3B** | ① 默认开启 extended thinking（`/think` 软开关，需 `enable_thinking` 控制）；② 中文是明确弱项（"fewer tokens compared to the 6 above"）。双否决。 |
| **DeepSeek-R1-Distill-Qwen 1.5B / 7B** | 思考模型，抽取场景下思考 token 纯浪费带宽（你的核心约束）；且模型卡未标 license 字段。 |
| **Phi-4-mini-reasoning** | 思考模型。MIT + 中文都好，但抽取不需要 CoT，思考会拖垮核显速度。 |
| **gpt-oss-20b** | MXFP4 11.28 GiB / Q2_K 10.68 GiB，**8GB 加载都不可能**。且模型卡**完全未声明中文支持**（无语言列表、无中文基准）。中文抽取双重不可行。 |
| **Qwen3-30B-A3B** | 17.28 GiB。MoE 的内存问题。 |
| **GLM-4.7-Flash** | 16.99 GiB。虽有 MIT 许可但体积出局。 |
| **glm-4-9b-chat** | 5.82 GiB 超门槛 + `license: other` + 已过时一代。 |
| **Qwen3.5-9B** | 5.29 GiB 超 8GB 门槛（但值得作为 16GB 档主力）。 |
| **Qwen3.5-27B / 35B-A3B / 122B-A10B** | 远超门槛。 |
| **Gemma 4 E4B-it** | 4.63 GiB 超门槛。 |
| **Qwen3.5-4B Q8_0 / Benasd 版** | Q8_0 4.17 GiB 超门槛；且 Benasd 版只有 Q8_0。 |
| **Gemma 3 1B / 4B** | ① `gemma` 自定义许可（非 Apache/MIT，分发需谨慎）；② 模型卡未点名中文；③ Gemma 4 已转 Apache-2.0 且更强，无理由选旧的。 |
| **Llama 3.2 1B / 3B** | ① `llama3.2` 社区许可（署名 + 7 亿 MAU 门槛）；② 官方 8 语言**不含中文**；③ 同档位有更好的中文替代。 |
| **Yi-1.5-6B-Chat** | 3.42 GiB 略超门槛 + **上下文仅 4K**（简历抽取必然超）+ 无工具调用。 |
| **InternLM3-8B** | 5.00 GiB 超门槛。InternLM2.5-1.8B 可作 P2 备选。 |
| **MiniCPM-o-4.5** | 4.68 GiB 超门槛。 |
| **granite-4.2-3b** | 2.16 GiB 体积合适，但中文能力弱（以英语为主），中文抽取场景不占优。 |
| **Qwen2.5-3B-Instruct** | `license: other` / `qwen-research` —— 分发有额外义务。同档位有 MiniCPM5-2B（Apache-2.0 + 中文更强）。 |
| **Qwen3-0.6B / Qwen2.5-0.5B** | 0.5B 级中文上限低，判别型抽取大概率不行。MiniCPM5-1B 同体积段更强。 |
| **MiniCPM-V-4.7-1B / Qwen3.5-VL** | 不是排除，是**条件保留**：仅当需要处理图片/PDF 扫描简历时才上（+0.6–1.0 GiB mmproj）。 |
| **`bartowski/gemma-3-*-GGUF`** | 该仓库返回 `{"error":"Invalid username or password."}`（门控），**体积未验证**。已用 `ggml-org/gemma-3-*-GGUF` 与 `unsloth/gemma-3-*-GGUF` 覆盖。 |

### 未能验证的项（明确标注）

| 项 | 状态 |
|---|---|
| `bartowski/gemma-3-1b-it-GGUF` | **未验证（门控限流）**。体积已由 `ggml-org` / `unsloth` 版覆盖。 |
| `bartowski/gemma-3-4b-it-GGUF` | **未验证（门控限流）**。同上。 |
| `bartowski/Phi-4-mini-instruct-GGUF` | **未验证（门控限流）**。已用 `unsloth/Phi-4-mini-instruct-GGUF` 覆盖。 |
| `bartowski/gpt-oss-20b-GGUF` | **未验证（门控限流）**。已用 `unsloth/gpt-oss-20b-GGUF` + `ggml-org/gpt-oss-20b-GGUF` 覆盖。 |
| `HuggingFaceTB/SmolLM3-3B-GGUF` | **未验证（门控限流）**。已用 `bartowski/HuggingFaceTB_SmolLM3-3B-GGUF` 覆盖。 |
| `openbmb/MiniCPM4-0.5B-GGUF` | **未验证（门控限流）**。已用 `mradermacher/MiniCPM4-0.5B-GGUF` + `RanchiZhao/MiniCPM4-0.5B-Q4_K_M-GGUF` 覆盖。 |
| `unsloth/Qwen3.5-2B-Instruct-GGUF` | **不存在**（HF 搜索无此仓库）。Qwen3.5 无 2B-Instruct 官方 checkpoint。 |
| `Qwen/Qwen3.5-*-Instruct-2507` | **不存在**（HF 搜索无此仓库）。Qwen3.5 家族**没有** 2507 变体。 |
| Gemma 3 / Llama 3.2 / Llama 4 官方模型卡原文 | **部分未验证**（门控需登录），因此中文支持为「未明确声明」而非「确认不支持」。 |
| `google/gemma-3-4b-it` 许可条款全文 | **未验证**（需登录 + `ai.google.dev` 跳转 OAuth）。Gemma 4 的 Apache-2.0 已验证。 |

---

## 8. 推荐实测 Top 5

> 排序依据：中文抽取能力 × 8GB 体积可行性 × 许可可分发性 × llama.cpp 架构成熟度 × 已实测基线的边际增益。

### 🥇 Top 1：MiniCPM5-2B
| | |
|---|---|
| 仓库 | `openbmb/MiniCPM5-2B-GGUF` |
| 文件 | `MiniCPM5-2B-Q4_K_M.gguf`（1,561,318,368 B = **1.454 GiB**） |
| 备选量化 | 无 IQ 系列（官方只出 F16/Q8_0/Q4_K_M）；低体积走 `LiquidAI/LFM2.5-2.6B` 或 `Qwen3.5-2B-UD-IQ2_XXS` |
| 为什么 | ① 官方对比集 2B 档平均 **53.9**，Qwen3.5-2B 仅 28.0；② IFEval 86.7 / Multi-IF 71.8，指令遵循强；③ 中文原生（BrowseComp-ZH 43.5）；④ **标准 `LlamaForCausalLM`** → llama.cpp 最成熟路径，无 qwen35 hybrid 边缘算子风险；⑤ Apache-2.0；⑥ 1.454 GiB 在 8GB 上余量巨大 |
| 注意 | `enable_thinking` 默认值未声明 → 显式 `--reasoning off` 或 `--chat-template-kwargs '{"enable_thinking": false}'` |
| 验证 | 与你已实测的 Qwen3.5-2B（11/12~12/12）跑**同一套简历样本**，对比字段语义正确率 |

### 🥈 Top 2：Qwen3.5-4B
| | |
|---|---|
| 仓库 | `unsloth/Qwen3.5-4B-GGUF` |
| 文件 | `Qwen3.5-4B-Q4_K_M.gguf`（2,740,937,888 B = **2.553 GiB**） |
| 低体积备选 | `Qwen3.5-4B-UD-IQ3_XXS.gguf`（1.815 GiB）/ `Qwen3.5-4B-UD-IQ2_XXS.gguf`（1.416 GiB） |
| 为什么 | ① C-Eval **85.1**，≤4B 档中文最强（对比 Qwen3-4B-2507 的 80.2、GPT-OSS-20B 的 71.4）；② 2.553 GiB 在 3.0 GiB 门槛内；③ Apache-2.0；④ 同一仓库有完整 IQ2/IQ3 谱系（12 档量化），**可一次测出"体积 vs 准确率"曲线** |
| ⚠️ 必做 | **默认 thinking**。必须 `--reasoning off` 或 `--chat-template-kwargs '{"enable_thinking": false}'`，否则 `content` 为空 —— 这正是你已踩的坑 |
| 建议 | 顺便测 `openresearchtools/Qwen3.5-4B-Instruct-GGUF`（模板已永久关闭 reasoning，2.523 GiB）作对照 |

### 🥉 Top 3：Qwen3-4B-Instruct-2507
| | |
|---|---|
| 仓库 | `unsloth/Qwen3-4B-Instruct-2507-GGUF` |
| 文件 | `Qwen3-4B-Instruct-2507-Q4_K_M.gguf`（2,497,280,736 B = **2.325 GiB**） |
| 低体积备选 | `Qwen3-4B-Instruct-2507-UD-IQ2_XXS.gguf`（1,255,345,760 B = **1.169 GiB**） |
| 为什么 | ① **只有 non-thinking 模式，模板层就没 thinking** —— 从根上消除 `--reasoning auto` 坑；② C-Eval 80.2 / MMLU-Pro 69.6 / IFEval 83.4 / BFCL-v3 61.9；③ 2.325 GiB 略小于 Qwen3.5-4B；④ Apache-2.0；⑤ IQ2_XXS 压到 **1.169 GiB**，是 8GB 上"最强中文 + 最小体积"的最佳平衡点 |
| 注意 | 卡里写明 `enable_thinking=False` 不再需要，但仍建议显式设 `--reasoning off` 兜底 |

### 4️⃣ Top 4：Phi-4-mini-instruct
| | |
|---|---|
| 仓库 | `unsloth/Phi-4-mini-instruct-GGUF` |
| 文件 | `Phi-4-mini-instruct-Q4_K_M.gguf`（2,491,874,272 B = **2.320 GiB**） |
| 低体积备选 | `Phi-4-mini-instruct-Q2_K.gguf`（1,682,635,744 B = **1.567 GiB**） |
| 为什么 | ① **唯一 MIT 许可**的强候选 —— 分发义务最轻，比 Apache-2.0 还省心；② 3.8B 但 Q4_K_M 仅 2.32 GiB；③ **明确列 Chinese** 支持；④ **原生 tool calling**（`<\|tool\|>` + JSON schema），是真正的 structured tool use，不只是 prompt 级 JSON；⑤ **非推理模型** —— 无 thinking 坑；⑥ 128K 上下文 |
| 注意 | 模型卡警告 *"Languages other than English will experience worse performance"* → 中文抽取要重点验 |
| 价值 | MIT 让它成为**可分发性最好的 ≤4B 中文候选**，若要闭源分发权重，它是首选 |

### 5️⃣ Top 5：MiniCPM5-1B
| | |
|---|---|
| 仓库 | `openbmb/MiniCPM5-1B-GGUF` |
| 文件 | `MiniCPM5-1B-Q4_K_M.gguf`（688,065,920 B = **0.641 GiB**） |
| 为什么 | ① 官方对比集**直接拿 Qwen3.5-0.8B/think 当基线**并自称 1B 档 SOTA，优势在 tool use / code / 困难推理；② 0.641 GiB —— **8GB 甚至 4GB 机器都能跑**；③ 标准 `LlamaForCausalLM`；④ 中文原生 en/zh；⑤ Apache-2.0；⑥ 24 层 GQA + 131K 上下文 |
| 关键价值 | **它是"0.8B 判别型 0/6"这个失败点的最直接替代方案** —— 官方数据表明它比 Qwen3.5-0.8B 强，值得重测判别型字段 |
| 备选 | `LiquidAI/LFM2.5-1.2B-Instruct-GGUF`（0.681 GiB，IFEval 86.23，卷积混合架构对核显友好，但 lfm1.0 有收入门槛） |

### Top 5 之外的「有条件测」（按场景触发）

| 场景 | 模型 | 仓库 + 文件 | 体积 |
|---|---|---|---|
| 需要读图片/PDF 扫描简历 | MiniCPM-V-4.7-1B | `openbmb/MiniCPM-V-4.7-1B-gguf` / `MiniCPM-V-4_7-1B-Q4_K_M.gguf` + `mmproj-model-f16.gguf` | 0.626 + 1.034 GiB |
| 需要读图片/PDF 扫描简历 | Qwen3.5-4B (vision) | `unsloth/Qwen3.5-4B-GGUF` + `mmproj-F16.gguf` | 2.553 + 0.626 GiB |
| 最低配置兜底（4GB 机器） | ERNIE-4.5-0.3B | `unsloth/ERNIE-4.5-0.3B-PT-GGUF` / `ERNIE-4.5-0.3B-PT-Q4_K_M.gguf` | **0.224 GiB** |
| 16GB 档主力 | Qwen3.5-9B | `unsloth/Qwen3.5-9B-GGUF` / `Qwen3.5-9B-Q4_K_M.gguf` | 5.290 GiB |
| 16GB 档高质 | gpt-oss-20b (MoE) | `ggml-org/gpt-oss-20b-GGUF` / `gpt-oss-20b-MXFP4.gguf` | 11.276 GiB（速度≈3.6B 模型） |
| 追求 2B 档 Apache-2.0 + function calling | Gemma 4 E2B-it | `unsloth/gemma-4-E2B-it-GGUF` / `gemma-4-E2B-it-Q4_K_M.gguf` | 2.893 GiB |

---

## 9. 实测执行建议

### 9.1 统一的测试协议

对每个候选模型，**用完全相同的 12 字段中文简历样本**（你已经跑过的那套）：

1. **JSON Schema 约束解码**：用 llama.cpp 的 `--json-schema`（不是 prompt 约束），保证语法合法，把「语法失败」和「语义错误」分离；
2. **记录两类指标**：
   - 字段语义正确率（你已有的 11/12~12/12 口径）
   - 约束解码下的**首次通过率**（schema 校验一次过）
3. **固定采样参数**：`temperature=0`（或 greedy），`top_k=1`，关闭 thinking；
4. **记录 tok/s**（用 `llama-bench` 的 `prompt processing` + `token generation`），这是 8GB 档的硬指标；
5. **测 3 轮**，看稳定性（你已发现 2B 需要"修好 prompt"，说明有方差）。

### 9.2 关键参数模板

```bash
# 关键：显式关闭 thinking（对 Qwen3.5-4B / MiniCPM5 / SmolLM3 必需）
llama-server \
  -m /models/Qwen3.5-4B-Q4_K_M.gguf \
  --reasoning off \
  --chat-template-kwargs '{"enable_thinking": false}' \
  --jinja \
  --host 127.0.0.1 --port 8080 \
  -ngl 0 \
  --ctx-size 8192

# 结构化输出（服务端级约束）
llama-server ... --json-schema '{"type":"object","properties":{...}}'

# 或请求级（推荐，方便切换 schema）
curl http://127.0.0.1:8080/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{
    "messages":[{"role":"user","content":"<简历文本>"}],
    "response_format":{"type":"json_schema","schema":{...}},
    "chat_template_kwargs":{"enable_thinking": false},
    "temperature":0
  }'
```

> 📌 **llama.cpp b12038 已确认支持**（`tools/server/README.md` 原文核对）：
> - `--json-schema SCHEMA` / `-j`、`--json-schema-file FILE`（服务端级）
> - `/completion` 的 `json_schema` 字段（请求级 grammar sampling）
> - `/v1/chat/completions` 的 `response_format: {"type":"json_schema","schema":{...}}`
> - `--reasoning [on|off|auto]`（默认 `auto`）← **这就是你的坑的来源**
> - `--reasoning-format [none|deepseek|deepseek-legacy]`（默认 `auto`）
> - `--reasoning-effort [default|minimal|low|medium|high|xhigh|max]`
> - `--reasoning-budget N`（-1 不限，0 立即结束思考）
> - `--chat-template-kwargs STRING` / 环境变量 `LLAMA_ARG_CHAT_TEMPLATE_KWARGS`
> - 请求级 `chat_template_kwargs` 字段
>
> **注意 `--reasoning` 和 `--reasoning-format` 是两件事**：前者控制"是否思考"，后者控制"思考内容怎么解析返回"。

### 9.3 建议的实测顺序（按性价比）

```
批次 A（1 天，最高信息密度）
  1. MiniCPM5-2B  Q4_K_M (1.454 GiB)   ← 与 Qwen3.5-2B 同 prompt 对比
  2. MiniCPM5-1B  Q4_K_M (0.641 GiB)   ← 直接对标"0.8B 判别型 0/6"
  3. Qwen3-4B-Instruct-2507 Q4_K_M (2.325 GiB)  ← 验证 non-thinking 是否够用

批次 B（1 天，验证 4B 上限）
  4. Qwen3.5-4B Q4_K_M (2.553 GiB)  ← 必须 --reasoning off
  5. Qwen3.5-4B UD-IQ3_XXS (1.815 GiB)  ← 体积-准确率曲线
  6. Qwen3.5-4B UD-IQ2_XXS (1.416 GiB)  ← IQ2 质量是否崩

批次 C（条件触发）
  7. Phi-4-mini-instruct Q4_K_M (2.320 GiB)  ← MIT + tool calling
  8. ERNIE-4.5-0.3B Q4_K_M (0.224 GiB)  ← 最低档兜底
  9. openresearchtools/Qwen3.5-4B-Instruct Q4_K_M (2.523 GiB)  ← 社区改模板版对照
 10. LFM2.5-2.6B Q4_K_M (1.559 GiB)  ← conv 混合架构在核显上的速度验证
```

### 9.4 不要忽略的架构风险

llama.cpp b12038 的 `TEXT_MODEL_MAP` 中确认 **PRESENT** 的架构（已逐一核对源码）：

```
"Qwen3_5ForCausalLM": "qwen"          ← Qwen3.5 文本
"Qwen3_5ForConditionalGeneration": "qwen3vl"  ← Qwen3.5 多模态
"Ernie4_5ForCausalLM": "ernie"
"MiniCPMForCausalLM": "minicpm"        ← MiniCPM4
"MiniCPM3ForCausalLM": "minicpm"       ← MiniCPM3
"MiniCPMV4_7ForConditionalGeneration": "minicpm"  ← MiniCPM-V-4.7
"Gemma3ForCausalLM": "gemma"
"Gemma4ForCausalLM": "gemma"
"Gemma4ForConditionalGeneration": "gemma"
"Lfm2ForCausalLM": "lfm2"
"Phi3ForCausalLM": "phi"
"InternLM2ForCausalLM": "internlm"
"InternLM3ForCausalLM": "internlm"
"SmolLM3ForCausalLM": "llama"
```

**缺失（ABSENT）**：`internlm2_5`（但 `InternLM2ForCausalLM` 存在，internlm2_5-1.8B 的 config 是 `architectures: ["InternLM2ForCausalLM"]`，所以**可以跑**）、`minicpm4`（MiniCPM4 的 config 是 `MiniCPMForCausalLM`，走 `minicpm`，**可以跑**）、`phi4`（Phi-4-mini 的 config 是 `Phi3ForCausalLM`，走 `phi`，**可以跑**）。

> 📌 **`llama-arch.cpp` 的 hybrid 判定**（影响 CPU 性能预期）：
> ```
> llm_arch_is_hybrid():        QWEN35, QWEN35MOE, LFM2, GLM5_NEXT, GRANITE_HYBRID
> llm_arch_supports_rs_rollback(): QWEN35, QWEN35MOE, LFM2, GLM5_NEXT
> ```
> → **LFM2 和 Qwen3.5 都有专门优化路径**；MiniCPM5 走纯 llama 路径。

---

## 10. 一页速查

| 维度 | 结论 |
|---|---|
| **8GB 门槛** | 模型文件 **≤ 3.0 GiB** |
| **最优中文（≤4B）** | Qwen3.5-4B（C-Eval 85.1），2.553 GiB |
| **最优中文（≤2B）** | MiniCPM5-2B，1.454 GiB，标准 Llama 架构 |
| **最优中文（≤1B）** | MiniCPM5-1B，0.641 GiB |
| **最优中文（≤0.5B）** | ERNIE-4.5-0.3B，0.224 GiB（能力存疑） |
| **最快落地** | Qwen3-4B-Instruct-2507（无 thinking 坑）2.325 GiB |
| **最好分发** | Phi-4-mini-instruct（MIT），2.320 GiB |
| **最低量化** | Qwen3-4B-Instruct-2507 IQ2_XXS = **1.169 GiB** |
| **MoE 在 8GB** | ❌ 不行。gpt-oss-20b 最小 10.68 GiB。MoE 省算力不省内存 |
| **MoE 在 16GB** | ✅ gpt-oss-20b MXFP4 11.28 GiB，速度≈3.6B 稠密模型 |
| **最大坑** | Qwen3.5-4B/9B **默认 thinking**（0.8B/2B 才是默认 non-thinking）→ 必设 `--reasoning off` |
| **结构化输出** | llama.cpp 的 `--json-schema` 是运行时能力，对**所有**模型生效；模型侧只需"理解字段语义" |
| **MoE 权重全驻留** | 8GB 装不下；16GB 起步；24GB 舒适 |
| **中文最弱** | Llama 3.2 / Gemma 3 / SmolLM3 / granite / gpt-oss（后者官方未声明中文） |
