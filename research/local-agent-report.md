# 本地运行（on-device / local-first）大模型智能体产品：技术调研报告

> 面向「Tauri 桌面应用 + Node 编排层 + Rust 侧车拉起 llama.cpp/llama-server + 本地 GGUF + 场景包驱动」的改造决策。
> 目标设备：8GB RAM Windows 笔记本 / 4–8GB 统一内存 Mac，要求「流畅可用」而非「能加载」。
> 撰写时间：2026-11-21。所有第三方数据均标注硬件与方法；版本敏感项按官方文档核对后给出。

---

## A. 本地推理运行时与性能技术

### A1. 运行时定位

| 运行时 | 定位 | 格式 | 对我们的意义 |
|---|---|---|---|
| **llama.cpp / llama-server** | 控制力最强、GGUF 生态完整、跨平台 | GGUF | **主路径**。Rust 侧车已能拉起，API 确定性强 |
| **Ollama** | 部署/API 生态最简单 | GGUF（其 blob 转换自成一套） | 备选；实测其 blob 不再是「即插即用」的 llama.cpp GGUF（`gptoss` 架构不识别、Qwen3.6 rope 元数据错误）[来源](https://rapidmlx.com/blog/rapid-mlx-vs-ollama-benchmark) |
| **LM Studio** | 闭源桌面 GUI，兼具 llama.cpp 与 MLX | GGUF / MLX | 试跑、模型发现、硬件估算参考；**不可复用为产品内核** |
| **MLX / mlx-lm** | Apple 原生统一内存路径 | MLX（与 GGUF 不兼容） | Mac 可选加速后端 |
| **Jan** | Apache-2.0 原生桌面，**Tauri 实现**，本地 OpenAI 兼容服务（端口 1337），llamacpp/MLX 双插件、RAG/vector 插件、扩展 SDK | GGUF/MLX | **架构参考价值最高**（Tauri + Rust + 引擎插件化，与我们形态一致）[来源](http://pyshine.com/jan) |
| **GPT4All** | 低门槛 LocalDocs | MIT | **已停滞**：最后版本 3.10.0（2025-02-25），最后提交 2025-05-27，Nomic 于 2025-12-19 公开表示将进入 "non-maintained maintenance mode"；其内置 llama.cpp 基于 2024-10 上游，Qwen3/Qwen3.5/Gemma3 会报 Unsupported model architecture [来源](https://www.bestfreewebresources.com/gpt4all-2026-still-maintained) |

### A2. 量化格式与内存预算

llama.cpp 官方量化表（Llama 3.1 8B，GiB）：F16 14.96 / Q8_0 7.95 / Q6_K 6.14 / **Q4_K_M 4.58（4.89 bit/weight）** / Q3_K_M 3.74 / Q2_K 2.95 / IQ3_XXS 3.04；70B Q4_K_M 为 43.1GB。[官方文档](https://github.com/ggml-org/llama.cpp/blob/master/tools/quantize/README.md)

FP4 是 **scale 格式之争**而非位宽之争：MXFP4 = E2M1 + 32 元素块 + E8M0（仅 2 的幂）scale ≈ 4.25 bit；NVFP4 = E2M1 + **16 元素块 + FP8 E4M3 scale + 额外 FP32 张量级 scale** ≈ 4.5 bit，仅 Blackwell 原生加速。NVIDIA 自报 DeepSeek-R1-0528 从 FP8 转 NVFP4：MMLU-Pro 85→84、GPQA Diamond 81→80、LiveCodeBench 77→76、MATH-500 98 不变。[来源](https://appscale.blog/zh/blog/fp4-inference-nvfp4-mxfp4-blackwell-low-precision-serving-2026) → **结论：普通 8GB 设备不要碰 FP4，Q4_K_M 是默认平衡点。**

内存三账要分开算：磁盘文件大小 ≠ mmap 后工作集 ≠ KV cache。8GB Windows 机器 OS 占 2.5–3.5GB，留给模型+KV 仅 4.5–5.5GB；Phi-4-mini 3.8B Q4 磁盘 2.5GB、载入后含 2048 ctx 约 3.0–3.5GB；7B Q4 需约 9GB 总占用 → 触发 swap → **token/s 掉 5–10 倍、界面冻结**。ctx 预算：1B 模型 4096 ctx 约 200–300MB，4B 模型约 600–900MB。[来源](https://www.promptquorum.com/power-local-llm/best-local-ai-app-low-end-pc)｜[来源](https://toolswift.com/blog?p=6914)

### A3. 关键性能技术

**Prompt Cache**：`llama-server` 的 `cache_prompt` 默认开启且**按 slot 复用**，响应 `timings` 会返回 `cache_n`/`prompt_n` 可自证。破坏缓存的元凶排序：system prompt 里的时间戳/会话 ID → 检索块顺序不稳定 → 命中不同 slot → chat template 变更。**动态字段一律放 prompt 尾部**。[来源](https://dev.to/multigrid/prompt-caching-in-llamacpps-server-218)

**Continuous Batching（实机实测，M2 Pro 16GB / 3.1B Q4_K_M）**：串行 p95 TTFT 76.8s → 静态 8 slot 54.8s → **连续 8 slot 6.4s**，吞吐 64→82→**156 tok/s**。加 `-b 64 -ub 64`（chunked prefill）把 p99 token 间隔从 309ms 砍到 151ms，代价是吞吐 -6%、p95 TTFT +2s。加 `--parallel 16` 不带 `-kvu` 反而掉到 127 tok/s（KV 被均分到 1024 token/slot），**加 `-kvu` 后 158 tok/s / p95 2.3s**。该模型 KV 每 token 72 KiB。[来源](https://blogs.lamplitlabs.com/posts/continuous-batching-llm-serving-llama-cpp-measured)

**Speculative Decoding（2026 CLI 已改旗标）**：`--draft/--draft-max` 报错废弃，改用 `--spec-type draft|draft-mtp|draft-eagle3|draft-dflash` + `--spec-draft-n-max`。经验阈值：接受率 >60–70% 才划算。Qwen3.6-27B+MTP 在 24GB A10G 上 25→45 tok/s（+78%）；Gemma 4 配不匹配 int4 draft（接受率 41%）反向 60→45 tok/s。**draft 越大不一定越快**：对同一 14B 目标，0.5B draft 净加速 1.37×、1.5B 1.32×、3B 1.25×（接受率 26%→87%，但 draft 成本涨得更快）；draft 长度扫描 n=2 最优（接受率 70%），n=5 掉到 53%。[来源](https://openclawdc.com/blog/speculative-decoding-local-llm-worth-it/)｜[来源](https://www.idkrtm.com/blog/speculative-decoding-draft-model-size-sweep)｜[来源](https://normdist.com/2026/09/17/ND-20260917-002-draft)

**MLX vs llama.cpp（Apple Silicon）**：M2 Pro 32GB 上 Qwen3.6-35B-A3B decode MLX 58.5 vs llama-server 38.3 tok/s（MoE 差距最大）；gpt-oss-20b 46.7 vs 42.6；Gemma4-12B 21.3 vs 18.3。但**冷 prefill llama.cpp 反而快约 2 倍**（1K prompt TTFT 2.3s vs 3.4s）。另有研究称 vllm-mlx 吞吐比 llama.cpp 高 21%–87%、16 并发下 4.3×（arXiv:2601.19139），**两组数据互相矛盾，建议以自家场景实测为准**。[来源](https://rapidmlx.com/blog/mlx-vs-llama-cpp-benchmark)｜[来源](https://contracollective.com/blog/vllm-mlx-apple-silicon-integration-2026)

**Ollama 0.17（2026-02-21）**：新引擎重写调度与内存，NVIDIA 上 prompt 处理 +40%、token 生成 +18%，Apple Silicon prompt +10–15%；支持 8-bit KV cache（内存减半）；按可用内存自动选 ctx：<24GB→4096、24–48GB→32768、≥48GB→262144；新增 RDNA4 支持、改进 Intel Arc oneAPI/SYCL。[来源](https://ollama.com.tw/blog/new-model-scheduling)｜[来源](https://modelfit.io/blog/ollama-017-apple-silicon/)

**CPU 推理参考**（Q4_K_M）：3B prompt 80–150 tok/s / 生成 15–25 tok/s；7–8B 30–60 / 6–10；14B 15–30 / 3–5。线程数取物理核数，batch 保持小。[来源](https://cloud.net.sa/en/blog/llama-cpp-cpu-inference-guide)

### A4. 小模型能力现状（关键实测）

**Alyx 21 模型 MCP 实测**（RTX 4080 SUPER 16GB、LM Studio、19 个 MCP 工具、28 任务、8192 ctx、temp 0、**每模型单次运行**）：[完整表格](https://alyx.pink/posts/2026-02-26-local-llm-mcp-benchmark/)

| 模型 | 参数量 | 磁盘 | 单轮 | Agentic loop |
|---|---|---|---|---|
| glm-4.7-flash | 30B | 16.9GB | — | **95.4%** |
| ministral-3-14b-reasoning | 14B | 8.5GB | — | 94.0% |
| **qwen3-4b-thinking-2507** | **4B** | **2.3GB** | **39.7%** | **89.3%** |
| ministral-3-3b | 3B | 2.8GB | 76.0% | 85.1% |
| gemma-3-12b | 12B | 7.6GB | — | 85.9% |
| deepseek-r1-0528-qwen3-8b | 8B | 4.7GB | — | **39.8%**（L2 多步 0%） |

三个结构性结论：① **单轮 benchmark 会骗人**——平均 agentic 比单轮高 18.3pp，多步任务高 **37.3pp**；② **推理能力 > 工具微调**——未做工具训练的 phi-4-reasoning-plus（15B）单轮 35.1% 但 agentic 91.4%；③ **模板/serving 层常比模型更早成为瓶颈**——seed-oss-36b 因 LM Studio Jinja 不支持 `in` 运算符直接 0%，改写模板后变 66.6%。

**Big Iron 实测**（工具调用；原文未披露机器 RAM）：Qwen3-4B Q4 非 thinking 基础 20/20、加 34 个干扰工具（共 40 个）19/20、两步任务 3/5、**中位 3.5 秒**；同模型 thinking 中位 **17.9 秒**（一次请求 11 分钟）；Qwen3-8B 20/20、19/20、**5/5**、中位 6.2 秒。[来源](https://www.bigiron.cc/guides/local-model-tool-calling-accuracy-measured)

→ **综合结论：8GB 设备的现实上限是 3B–4B Q4_K_M；Qwen 系列原生工具模板最成熟；thinking 模式在 4B 上把延迟推高 5 倍而只换 1 个正确结果。**

---

## B. 本地智能体 / 桌面 AI 竞品对标

### B1. 自托管 / 桌面前端

| 产品 | 许可证（2026-11） | 要点 |
|---|---|---|
| **Open WebUI** | v0.6.5 及以前 **BSD-3**；v0.6.6 起自定许可 = BSD + **品牌保护条款**：>50 终端用户/滚动 30 天需书面许可或企业授权；新贡献需签 CLA；GitHub 许可字段为 NOASSERTION | 自托管 ChatGPT 替代、RAG、SSO。**不可白牌**，除非走企业授权。[官方](https://docs.openwebui.com/license)｜[分析](https://particula.tech/blog/open-webui-vs-librechat-vs-anythingllm) |
| **AnythingLLM** | **MIT** | RAG 为核心，每 workspace 独立模型+文档库+权限，白标友好 → **文档工作区标杆** |
| **Jan** | **Apache-2.0** | Tauri 桌面 + 本地 1337 OpenAI 兼容服务 + MCP（逐工具审批面板）+ 扩展平台。**我们形态的直接参考** |
| **LobeHub（原 LobeChat）** | LobeHub Community License（Apache-2.0 + 衍生商用需商业授权） | 多 agent / 插件市场 |
| **LibreChat** | MIT | 多 provider、per-user 归属、MCP agent |

### B2. 编程 / 终端类本地智能体

- **Cline**（Apache-2.0）：每项编辑与命令显式审批；**checkpoint 用独立 shadow git repo，每次工具调用后提交快照**，提供「恢复文件 / 仅恢复任务 / 两者都恢复」三档，跨编辑器会话持久化 [文档](https://docs.cline.bot/core-workflows/checkpoints)；2026 起有 Desktop App（面向 open weight 模型）、CLI、subagents。
- **Aider**（Apache-2.0）：Git-native，每次改动自动 commit，`/undo` 回退；repo map 支持大仓库。
- **Continue**（Apache-2.0）：IDE 原生 chat/edit/autocomplete/agent。⚠️ 第三方报道其 GitHub 仓库已 read-only、停止积极维护（2026-10），**需按官方仓库核对后再决策**。[来源](https://algocademy.com/blog/cline-vs-aidr-vs-continue-comparing-top-ai-coding-assistants/)
- **Open Interpreter**（**AGPL-3.0**）：终端执行 Python/shell/浏览器；AGPL 对闭源集成不友好，不宜直接抄。
- **Goose**（Apache-2.0）：Block 2026-04-07 捐赠给 Linux 基金会 AAIF；Rust 实现，桌面+CLI+API，15+ provider（含 Ollama 全本地）、70+ MCP 扩展、**YAML Recipes 可复用工作流**、subagents、可作 ACP server 让 Zed/VS Code/JetBrains 反向驱动；周更节奏，v1.59.0（2026-11-10）。安全教训：2026-01 官方红队披露「Operation Pale Fire」——**恶意 Recipe 注入**。[来源](https://theaiagentindex.com/agents/goose)｜[来源](http://agentmarketcap.ai/agents/goose)
- **Claude Code**（闭源，行为可参考）：自动 compaction（`/compact focus on X` 定向、`/context` 查看占用）、**subagent 独立上下文且只回摘要**、**MCP 工具延迟加载（初始只注入工具名+服务器说明）**、Skills 渐进披露（`disable-model-invocation: true` 则连描述都不入上下文）、`MEMORY.md` 只加载前 200 行/25KB、checkpoint 双击 Esc（**只覆盖文件修改，不覆盖数据库/API/部署**）、permission mode（Auto/Manual/Accept edits/Plan，v2.1.283 起 Auto 为默认）。[官方](https://code.claude.com/docs/en/how-claude-code-works)
- **Codex CLI**（Rust，AGENTS.md 开源）：`AGENTS.md` 作为**稳定前缀参与缓存**；退出码 0/1/2 + JSONL 事件流 + stop hook 三通道错误处理；subagent；内核级沙箱（macOS Seatbelt / Linux Landlock+seccomp，默认关网络）。[来源](https://blog.csdn.net/m0_59164520/article/details/164230024)

### B3. 端侧 / 隐私优先

- **Apple Foundation Models**：端侧 **~3B 参数、2-bit QAT 权重、8-bit KV**，**每 session 上下文仅 4096 token**（指令、prompt、**工具 schema**、回复全部计入），建议最多 3–5 个工具、单条指令控制在 1–3 段、few-shot 少于 5 例；官方明确**不适合世界知识与高级推理**，不应当计算器用；提供 guided generation（constraint decoding，**从结构上保证格式正确**）与 constrained tool calling。[WWDC25](https://developer.rno.apple.com/videos/play/meet-with-apple/201/?time=1401)｜[TN3193](https://developer.apple.com/documentation/technotes/tn3193-managing-the-on-device-foundation-model-s-context-window)｜[技术报告](https://machinelearning.apple.com/papers/apple_intelligence_foundation_language_models_tech_report_2025.pdf)
- **Windows AI APIs / Aion 1.0**（见 D3）。
- **付费意愿**：Honest AI 明确 **$79 一次性**、100% 本地、承诺由他们负责选模型与持续更新、承诺不遥测不训练；iOS 端 Local LLM 亦为买断制。[来源](https://usehonest.ai/)｜[来源](https://foxdata.com/cn/app-marketing-analytics/6742779670/as/DE/local-llm-private-secure-chat) → **卖点是「省掉运维 + 数据不出机器」，不是「更便宜」**：2025–2026 云推理价格下降约 80%，成本论据已不成立；Stanford 一百万真实查询研究显示本地模型成功处理 88.7%，可本地化占比从 2023 年 23.2% 升到 2025 年 71.3%；但 Artificial Analysis 上笔记本级 4B 约 20 分 vs 前沿约 66 分。[来源](https://www.wrivio.com/blog/local-first-ai-is-now-mainstream-2026)｜[来源](https://www.topuseai.com/blog/local-ai-vs-paid-subscriptions)
- **HonestPhone**：只查到同名产品「Honest AI」（usehonest.ai），**HonestPhone 的准确产品与端侧架构未查到可靠来源**。

---

## C. 可直接迁移的工程模式

### C1. 上下文压缩

- **LLMLingua**（arXiv:2310.05736）最高 20× 压缩、掉 1.5 分；**LLMLingua-2**（2403.12968）把压缩重构成 BERT 级 encoder 上的 token 二分类，比 LLMLingua **快 3–6×**、端到端延迟加速 1.6–2.9×、压缩率 2–5×；**LongLLMLingua** 在 NaturalQuestions 用约 1/4 token 提升 21.4%，LooGLE 成本削减 94%。[来源](https://www.aicassindra.com/blogs/prompt_engineering/prompt_compression_llmlingua.html)｜[来源](https://juejin.cn/post/7667760105162113034)
- **但工具调用场景明确不能用**：实测压缩工具描述会使参数准确率掉 5–10 点；读源码派发现有 coding agent 仓库几乎无人采用 LLMLingua——token 级丢弃会破坏 JSON 结构。[来源](https://callsphere.ai/blog/vw9g-prompt-compression-llmlingua-microsoft-2026)｜[来源](https://juejin.cn/post/7667760105162113034)
- **本地可行的顺序**：工具输出先落盘/截断 → 滑动窗口保留最近轮次 → 旧历史由小模型滚动摘要 → 长期事实写结构化 memory（外部记忆卸载）→ 检索替代全历史 → subagent 在独立上下文做调查、只回摘要。摘要里**只保留精确文件路径清单**（便宜、可按需重读）比保留内容划算得多；pi 把它做成硬机制（摘要末尾必须带路径 XML 块，跨多次压缩累积）。[来源](https://juejin.cn/post/7667760105162113034)
- Apple 的官方建议同样朴素：**拆成多个 session、要求更短回复、缩小 prompt、工具控制在 3–5 个**。

### C2. 工具调用可靠性

结构化输出约束（GBNF / JSON Schema / Apple guided generation）**保证的是语法，不是语义**。可靠链路应为：约束解码 → schema 后验校验 → 把**具体**校验错误回灌模型 → 最多约 2 次 retry → 对产物/文件/状态做**独立确定性检查** → 仍失败则升级模型或转人工。Apple 官方口径即「constraint decoding 从结构上保证正确性」。

### C3. 状态机、checkpoint 与 harness

**Mingbird 论文（arXiv:2610.02001，v2 2026-11-17）**：12k 行 Python、628 测试、18 个机制（上下文经济、完成度、时间预算、宿主边界 + crawl guard）；**288-cell LRAB 对比中达 0.886，对三个开源 scaffold 分别 0.631 / 0.479 / 0.405**；τ²-bench 三个域全部第一或并列第一；**禁用 6 个完成度检查中的 5 个，artifact score 掉 0.152**（95% CI [+0.064, +0.246]，Holm p=0.014）。即「1B–9B 档位的程序控制几乎全由 harness 提供」。[来源](https://arxiv.org/abs/2610.02001)

**「Prompt → Contract」实验**：同一模型下，prompt-only 指令在 30 次对抗运行中放行 **30 次安全违规**；code-owned harness **0 违规 / 120 满分**；外挂 guardrail 虽 0 违规但效用掉到 88/120。**结论：确定性外壳必须由代码持有，不能靠提示词请求。** [来源](https://codex.danielvaughan.com/2026/07/11/prompts-to-contracts-harness-engineering-auditable-enterprise-agents-codex-cli-code-owned-enforcement)

推荐结构：**外层确定性状态机 + 节点内部小范围 ReAct**。状态决定当前可见工具（规划阶段只给只读、执行阶段才开放写入、验证阶段只跑检查），高风险操作进入持久化 `AWAITING_APPROVAL` 挂起态并写 approval ticket，而不是在 prompt 里写「请先询问用户」。每个节点执行后序列化 state/context/step_count/tool calls/artifacts。

### C4. 路由与 embedding

- **路由**：0.5B–1B 做 intent/complexity 分类，主模型做推理；**升级信号优先取外部证据**（schema 校验通过、产物检查通过）而非模型自报 confidence；低置信时升级而非贸然降级。
- **embedding**（参数/维度/最大 token/下载体积）：`nomic-embed-text v1.5` 137M / 768 / 8192 / **274MB**（英文默认）；`BGE-M3` 567.8M / 1024+sparse+multi / 8192 / ~1.2GB / MIT（多语言 + 混合检索）；`all-MiniLM-L6-v2` 22.7M / 384 / **256** / 46MB（仅原型）；`Qwen3-Embedding-0.6B` 595.8M / 1024 / **32K** / 639MB。BEIR SciFact nDCG@10：Qwen3-Embedding-8B 0.7953 > EmbeddingGemma-300M 0.7861 > **nomic 0.7156** > Qwen3-0.6B 0.7011 > BGE-M3 0.6510 > BM25 0.6402（仅英语+dense，无显著性检验，近分视为平局）。[来源](https://www.maximem.ai/blog/local-embedding-models)
- **同一索引不能混用不同 embedding，换模型必须全量重嵌。**

---

## D. 2026 趋势与普通设备前沿

### D1. 「小模型 + 强 orchestrator」已是共识

三条独立证据同向：① **Microsoft Aion 1.0 Plan** —— 14B reasoning/tool-calling 模型、**32K 上下文**，随 Windows 11 in-box 分发到「capable devices」，能力是「对用户意图推理、调用工具、管理文件、编排 sub-agent」，无云依赖、无按 token 计费；配套 **Microsoft Execution Containers (MXC)** 提供 OS 级策略隔离（进程/session 隔离到 micro-VM），以及 **WinUI 任务接受对话框**标准。硬件门槛 **NPU 40+ TOPS**（等同 Copilot+ PC 认证，还要求 16GB RAM / 256GB SSD），但 Windows AI APIs 已扩展到 GPU 与 CPU。[Build 2026 公告](https://thewindowsupdate.com/?p=264920)｜[深度](https://agentmarketcap.ai/blog/2026/07/27/microsoft-aion-1-windows-agent-framework-on-device) ② **Mingbird**（见 C3）证明 1B–9B 档位靠 harness 就能完成真实任务 ③ **Codex CLI 的薄 harness 哲学**：模型负责推理，harness 只保留工具/安全/恢复三类职责，并随模型变强而变薄。[来源](https://nahornyi.ai/en/news/codex-thin-agent-harness-rust-cli)

### D2. 端侧硬件与系统能力

- **Apple**：MLX 统一内存路径；端侧模型 3B/2-bit/4096 ctx；iOS 27 起新设备可到 8192 ctx（`contextSize` 可读）。
- **Windows**：**DirectML 已是 legacy GPU execution provider**，不再是 NPU 路径；新的 **Windows ML（ONNX Runtime 基础）是活跃开发方向**，支持 CPU/GPU/NPU 与厂商自研 EP。官方推荐三级回退：Windows AI APIs（Copilot+ 最佳）→ Foundry Local（任意 Windows 硬件，20+ 开源模型，OpenAI 兼容）→ Azure AI 云。[官方选型页](https://learn.microsoft.com/en-us/windows/ai/windows-ai-comparison)
- **AMD/Intel**：Ollama 0.17 新增 RDNA4（RX 9070 系列）支持，Intel Arc 经 oneAPI/SYCL 改善但仍不如 NVIDIA 成熟。
- **NPU 现实**：截至 2026 年中，Ollama / llama.cpp / LM Studio 都**不使用 NPU** 跑主流大模型；NPU 需要转厂商专属格式并编译专属 EP，是专家级 opt-in 流程。NPU 目前主要吃 embedding、部分 FFN 或系统专用 SLM。**不要把 NPU TOPS 当作我们产品的性能杠杆。** [来源](https://www.wrivio.com/blog/local-first-ai-is-now-mainstream-2026)
- **MLC LLM**：同一模型可编译到 iOS/Android/浏览器/桌面（WebGPU），优势是跨端一致性；代价是 TVM 专属量化与编译流程、App Store 大模型包体限制（**具体限制数值未查到可靠来源**）。

### D3. 任务完成度评测标准

- **Terminal-Bench 2.0**（89 任务）：榜单把 model 与 **agent(harness) 分列**，同模型换 harness 分数差异显著——GPT-5.5 + NX-AHE 84.7%±2.1、GPT-5.5 + Codex CLI 82.2%、GPT-5.3-Codex + Droid 77.3%；**最强开源权重配置约 52%**；Qwen3.6-35B-A3B + little-coder 24.6%、Qwen3-Coder-480B + Dakou Agent 27.2%。当前主版本已到 4.0，与 2.x 不可直接比较。[榜单](https://www.tbench.ai/leaderboard/terminal-bench/2.0)｜[解读](https://ainexhub.com/benchmarks/terminal-bench-2.0/)
- **AgentNoiseBench**（24 个模型）：注入用户侧/工具侧噪声后**平均准确率下降 20.8%**（VitaBench 24.1%、τ²-bench 21.2%、Search 16.8%）；**工具噪声远比用户噪声致命**——执行失败时分数可从 0.7+ 跌到 **0.31**，而用户侧歧义常能被「语义修复」扛住；**thinking 模型在多数场景鲁棒性反而低于非 thinking 模型**（会为噪声构建自洽但错误的推理）；**任务中段最脆弱**。[来源](https://graphastra.com/zh/summaries/icml-g30-subgroup-35-interactive-agent-benchmarks)
- 建议评测组合：**Terminal-Bench（终端任务）+ τ²-bench（双控对话）+ BFCL（函数调用）+ SWE-bench Verified（真实仓库）+ AgentNoiseBench（噪声鲁棒性）+ 我们自建的确定性 artifact scoring**。评分不要只靠 LLM-as-judge，要检查文件、数据库状态、退出码、测试结果、工具调用日志与**权限拒绝记录**。

---

## 可迁移到我们产品的具体结论（12 条）

| # | 做什么 | 为什么 | 参考谁 |
|---|---|---|---|
| 1 | **继续用 llama.cpp 侧车作跨平台主路径**，Mac 上再评估 MLX 后端 | 控制力与 GGUF 生态无可替代；MLX 格式不兼容且冷 prefill 反而更慢，只在 MoE decode 上占优 | llama.cpp 官方量化表；[MLX vs llama.cpp 实测](https://rapidmlx.com/blog/mlx-vs-llama-cpp-benchmark) |
| 2 | **分级模型档位**：4GB 设备给 1B–3B Q4，8GB 设备给 3B–4B Q4_K_M；7B 明确标为「不保证流畅」 | 8GB OS 吃掉 2.5–3.5GB，7B Q4 触发 swap 导致 5–10× 降速 | [8GB 预算实测](https://www.promptquorum.com/power-local-llm/best-local-ai-app-low-end-pc) |
| 3 | **自建资源估算器**：权重 + KV + runtime 开销 + OS 余量，实时算「能不能装」，并在临界时自动降档 | Ollama 0.17 的精确内存调度与自动 ctx 是成熟做法；磁盘大小≠工作集 | [Ollama 新模型调度](https://ollama.com.tw/blog/new-model-scheduling) |
| 4 | **ctx 默认 2048–4096 起步，KV 用 Q8（`--cache-type-k q8_0 --cache-type-v q8_0`），随可用内存动态调** | 4B 模型 4096 ctx 即占 600–900MB；8-bit KV 使 cache 内存减半 | [Ollama 0.17](https://modelfit.io/blog/ollama-017-apple-silicon/)；[ctx 内存账](https://toolswift.com/blog?p=6914) |
| 5 | **前缀纪律**：system prompt + 工具 schema 固定且放最前，动态内容（时间戳、检索结果）一律追加到尾部并稳定排序 | `cache_prompt` 按 slot 复用，位置 12 的一个差异就废掉整个前缀 | [llama.cpp Prompt Caching](https://dev.to/multigrid/prompt-caching-in-llamacpps-server-218) |
| 6 | **默认关 thinking，只有规划/复杂步骤节点显式开启** | 4B thinking 把中位延迟从 3.5s 推到 17.9s 只换 1 个正确结果；AgentNoiseBench 显示 thinking 模型抗噪反而更差 | [Big Iron 实测](https://www.bigiron.cc/guides/local-model-tool-calling-accuracy-measured)；[AgentNoiseBench](https://graphastra.com/zh/summaries/icml-g30-subgroup-35-interactive-agent-benchmarks) |
| 7 | **工具调用必须走 GBNF / JSON Schema 约束 + schema 后验校验 + 最多 2 次带具体错误的 retry** | 约束解码只保证语法不保证语义；prompt-only 指令在 30 次对抗运行中放行 30 次违规 | [Apple guided generation](https://developer.rno.apple.com/videos/play/meet-with-apple/201/?time=1401)；[Prompt→Contract](https://codex.danielvaughan.com/2026/07/11/prompts-to-contracts-harness-engineering-auditable-enterprise-agents-codex-cli-code-owned-enforcement) |
| 8 | **架构改成「外层持久化状态机 + 节点内局部 ReAct」，工具按状态白名单暴露**（规划只读 / 执行才写 / 验证只跑检查） | Mingbird 靠 harness 把 1B–9B 档从 0.405–0.631 提到 0.886；禁用完成度检查直接掉 0.152 | [Mingbird](https://arxiv.org/abs/2610.02001) |
| 9 | **写操作审批放在工具层做持久化 ticket（`AWAITING_APPROVAL`），不依赖模型自觉** | Jan 逐工具审批面板；Claude Code permission mode；Codex 内核级沙箱默认关网络 | [Jan MCP](https://www.jan.ai/docs/desktop/mcp)；[Claude Code 工作原理](https://code.claude.com/docs/en/how-claude-code-works) |
| 10 | **每次工具调用后 checkpoint**：shadow git 式文件快照 + 记录 state/context/step_count/参数/产物/错误，支持崩溃恢复与断点续跑** | Cline checkpoint 默认开启且跨会话持久化；Claude Code checkpoint 只覆盖文件修改 → 我们必须额外覆盖「产物与状态」 | [Cline checkpoints](https://docs.cline.bot/core-workflows/checkpoints)；[Claude Code checkpoints](https://code.claude.com/docs/en/how-claude-code-works) |
| 11 | **路由用 0.5B–1B 分类器 + 外部确定性证据决定升级；embedding 默认 nomic-embed-text v1.5（274MB/8192），多语言或需混合检索再换 BGE-M3** | nomic 在 BEIR SciFact 0.7156 优于 BGE-M3 0.6510 且体积小 4 倍；模型自报 confidence 不可靠 | [Embedding 选型](https://www.maximem.ai/blog/local-embedding-models) |
| 12 | **自建真实任务完成率评测集**：Terminal-Bench 式终端任务 + τ²-bench 式多轮 + 噪声注入；评分查文件/退出码/测试/权限拒绝记录，不用 LLM-as-judge** | 单轮 function-calling 分会系统性低估 agentic loop（+18.3pp，多步 +37.3pp）；harness 分列才能看出外壳价值 | [Alyx 21 模型](https://alyx.pink/posts/2026-02-26-local-llm-mcp-benchmark/)；[Terminal-Bench](https://www.tbench.ai/leaderboard/terminal-bench/2.0) |

### 明确未查到可靠来源的项

- HonestPhone 的准确产品形态与端侧架构（只查到同名 Honest AI，$79 买断制本地 AI）；
- 用户为本地 AI 付费的**一手**用户调查（现有均为厂商页或二手聚合，无独立样本与问卷）；
- Tailscale / Proton 与本地模型产品的直接关联（未找到一手证据）；
- MLC LLM 在 App Store 的大模型包体具体限制数值；
- Windows DirectML 的官方退役时间表（官方仅称其为 legacy GPU EP）。
