# 智能体产品与顶级开源项目深度调研 —— 兼论本项目的改进路线

> 调研日期：2026-11-18
> 调研范围：自主任务智能体（10+）· 编排框架与协议（10+）· 本地/边缘产品（14）· 顶级开源项目治理要素（12）
> 内部基线：对 `/Users/jung/Desktop/work/agent` 全仓只读盘点（163 跟踪文件、docs、scripts 62 个、app 源码、git 历史）
> 配套文档：[`competitive-ux-benchmark-and-improvements.md`](./competitive-ux-benchmark-and-improvements.md)（UX 五维度，偏-onboarding）· [`offline-local-ai-desktop-architecture-report.md`](./offline-local-ai-desktop-architecture-report.md)（工程与分发）
>
> **口径声明**：一手来源（官方文档/官方博客/仓库原始文件/本地源码）作为结论依据；二手聚合站的市场数字只作参考、逐处标注「二手·未验证」，**不作为核心论据**。凡未在原文找到的，写「未查到」而非推测。

---

## 0. 执行摘要（先读这一节）

### 0.1 一句话结论

> **本项目选了一条「反潮流但正确」的路线——确定性流程 + 受限 LLM 节点，而不是自主 Agent；外部调研完全支持这个选择。真正卡住「顶级 GitHub 项目 + 让别人能用」的，不是引擎不够 Agent，而是三件事：外部用户装不上（交付层）、最强的工程护城河没被看见（表达层）、能力边界没有用竞品做不到的方式证明（证据层）。**

### 0.2 五个最重要的发现

| # | 发现 | 判断依据（一手/本地证据） | 对本项目意味着什么 |
|---|---|---|---|
| **1** | **「不做自主 Agent」是被硬件约束证明的正确决策，不是保守** | 普通设备上 <8B 模型 5 步工具循环完成率仅 15–35%（第三方自测，未独立验证）；Devin Fusion 官方披露把「判断密集型」任务委托给小模型会出现 75→27 的分数崩塌；Anthropic 自己发现连 Opus 4.5 都需要外部 initializer + 文件清单才能跨会话 | **不要掉头去做通用 Agent。** 现有「能算的不问模型」原则（script/llm/branch/foreach）应当强化为产品叙事：这是为普通设备做的架构选择，不是能力不足 |
| **2** | **本项目的护栏体系在整个开源本地 AI 生态里属于罕见严肃，但一个字都没写在门面上** | 本地事实：七道校验关口、反向测试方法论（构造该拦的输入看拦不拦）、跨语言单一真相源（3 份 JSON 两边读同一字节）、离线三不变量。对照：竞品普遍连遥测边界都说不清（AnythingLLM 默认开 PostHog、LM Studio 搜索需联网、Ollama 有可选云功能） | **这是被埋没的头号差异化资产。** 应把「可验证的离线 + 可验证的可靠性」变成 README 第一屏和 benchmark 的核心指标 |
| **3** | **「让其他人使用」目前是硬阻断：外部用户 clone 下来第一步就失败** | 本地事实：全仓**无 README、无根 LICENSE、无 CONTRIBUTING、无 CHANGELOG、无 CI**；`testing-guide.md` 强依赖作者本机绝对路径 `/Users/jung/Desktop/work/agent/`；`fetch_model.py` 硬编码 clash 代理 `127.0.0.1:7897` | **P0 不是加场景，是让陌生人能装上、跑起来、看懂。** 这一项直接决定「顶级 GitHub 项目」目标能否成立 |
| **4** | **本地产品普遍做得差的 5 件事里，本项目已经解决了 2.5 件** | 竞品缺口：①硬件→模型自动选型 ②KV cache 透明化 ③推测解码熔断 ④工具调用解析恢复 ⑤隐私分级标签。本地事实：本项目 ①已做（autopilot.rs 硬件三档 + 反类型探针 + rejected 理由）④部分已做（schema-prompt / failure-profile / 双向护栏）⑤做得比竞品都硬（usage 连路径都不落盘） | **这些现成能力可以直接转化为对外叙事和 benchmark 数据**，不需要先开发再做营销 |
| **5** | **最该补的工程能力恰好是竞品最缺的：checkpoint / 事件溯源 / 可复现评测回放** | 外部共识：LangGraph、LlamaIndex Workflows、Agent Framework、OpenHands V1 全部收敛到「显式状态 + 可恢复执行 + 事件流」；Flowise 已内置 Eval/HITL；而本地产品侧几乎无人做 | **本地小模型比大模型更容易崩，反而更需要断点恢复。** 且你们已有的 JSONL 指标落盘天然可扩展为本地 trace/replay，不破隐私红线 |

### 0.3 改进优先级（一句话版）

- **P0（阻断目标，先做）**：README + LICENSE + 可复现安装 + CI + 真实截图 → 让陌生人 5 分钟跑起来
- **P1（形成差异化）**：把护栏/隐私/自动选型写成可复现 benchmark + 公开失败边界 → 让「可靠」成为可被搜索的招牌
- **P2（产品能力）**：本地 trace/replay + 场景包模板化 + MCP stdio 工具协议 + 场景从 3 扩到 5–6（不是 12）
- **P3（平台化）**：Windows 侧产物与真机验收、应用内更新、场景市场（**前提：先隔离 `new Function`**）

---

## 1. 外部生态：四条调研线的核心发现

### 1.1 自主任务智能体：收敛到「收集上下文 → 行动 → 验证 → 重复」

**产品谱系与关键机制**（只列有一手来源的机制细节）：

| 产品 | 核心 loop 的工程细节（一手） | 上下文策略 | 人类控制点 |
|---|---|---|---|
| **Claude Code / Agent SDK** | gather → act → verify → repeat；验证优先级：lint/测试 > 视觉反馈 > LLM-as-judge（官方明确说 judge「不够 robust、延迟高」）。长任务用 Initializer agent（写 `init.sh`、`claude-progress.txt`、200+ 条 JSON 功能清单）+ Coding agent 两阶段 | `CLAUDE.md` 全量前置 + glob/grep 即时检索；compaction 保留架构决策/未解 bug + 最近访问的 5 个文件；subagent 隔离上下文只回传摘要 | 可观察工具调用；git commit 作为「可合并状态」检查点 |
| **Manus** | 官方博客**明确否定**「planner/executor/verifier 委员会」的发布期叙事：实为单一 tool-use 循环，典型任务约 50 次工具调用，输入/输出 token 比约 100:1 | 业内最公开的方法论：KV cache 优先（前缀稳定、只追加、确定性序列化）；**遮蔽而非移除工具**（保缓存）；文件系统即无限外部记忆、压缩必须可恢复（保 URL/路径）；`todo.md` 复述抗 lost-in-the-middle；**错误留在上下文**（「错误恢复是 agent 行为最明显的指标」） | Projects 知识更新需人批准 |
| **Cursor Agent** | 2026-07 官方研究：agent swarm 中 Planner（强模型）只拆分委派、Worker（廉价模型）只执行；**「扩展性来自上下文效率而非并行本身」**；自研 VCS 处理 1000 commits/秒 | 系统提示精简 66%；MCP 工具移入动态上下文使相关会话 token −46.9%；内置工具只留 read/search/edit/shell，静态描述 token −60% | Plan/Build 模式；hooks 可造「直到测试通过」的 grind loop |
| **Devin Fusion** | 主 agent + 廉价 sidekick 各有独立持久 KV cache；轻量 classifier 触发会话中途换模型，切换点刻意放在 compaction（反正要 cache miss） | 双缓存规避跨模型调用的高昂 cache miss | Kanban 指挥中心；88% 合并 PR 由自动路由驱动（官方自报） |
| **SWE-agent / mini-swe-agent** | **ACI（Agent-Computer Interface）是研究核心贡献**：文件查看每轮只 100 行、编辑附带 linter（语法错误拒绝该编辑）、全目录搜索只列命中文件名、空输出显式提示。mini 版约 100 行 Python + 一个 bash，SWE-bench Verified ~65% | mini 版刻意线性历史、无需压缩策略 | 研究工具，无复杂审批 UI |
| **OpenHands V1** | 单步原子 `step()`；Agent **完全无状态**，只从 event history 读、向 event history 写，可暂停/恢复 | 可插拔 condenser；唯一可变状态是 conversation state，支持确定性重放 | Direct / Confirmation 两级；SecurityAnalyzer 三级风险分级 |
| **Aider** | 同步单线程；每次成功编辑**自动 git commit**（LLM 生成提交信息）；不自主探索/不自主跑测试 | Tree-Sitter AST repo map，PageRank 式排序压缩到 ~1024 token | 用户批准每个变更；`/undo` 即 git reset |
| **Goose（AAIF）** | 六步循环，**错误不终止**——失败作为 tool response 回灌让模型自己换招；Recipe（YAML）把「指令+扩展+参数+prompt」打包成可复用可 commit 的函数 | 80% 阈值自动摘要压缩；Code Mode 优化长会话代码上下文 | Adversary Agent 独立实时监控工具调用，替代噪声大的逐步审批 |

**六条收敛的设计公理（第一性原理）**：

1. **给 agent 一台计算机 > 给 agent 更多 prompt**。软件任务的验证依赖真实执行环境，不执行就没有反馈闭环——连最简的 mini-swe-agent 也只剩一个 bash。
2. **统一循环，差异只在「验证器的硬度」**。最硬的是编译器/linter/测试，最软的是 LLM-as-judge（Anthropic 自己不推荐）。→ **对本项目的启示：七道关口里的确定性校验器，方向完全正确。**
3. **上下文是稀缺缓存，文件系统是无限记忆**。Manus 的 KV-cache 优先、Claude Code 的 compaction、Cursor 的动态工具、Devin 的「compaction 时换模型」、Goose 的 80% 阈值，本质是同一件事。
4. **树状分解 + 上下文隔离 > 单体长跑**。Cursor 直说扩展来自上下文效率；Coase 式解释：协调成本随规模增长快于工作本身，故需要分层有界单元。
5. **错误必须留在上下文，而不是被清理**——这是 agent 自我修正的前提。
6. **人类控制点从「逐步审批」上移到「目标 + 验收标准 + 审计」**。agent 速度超过人类审批速度后，审批本身成为瓶颈。

**2026  landscape 的状态变化**（均为二手·未验证，仅作背景）：SWE-agent 进入维护模式、mini-swe-agent 取代之；AutoGen 已归档、Microsoft Agent Framework 接棒；Goose 捐给 Linux 基金会 AAIF。→ **启示：不要把架构绑定在某个正在归档的框架上。本项目自研编排层反倒规避了这个风险。**

### 1.2 编排框架与协议：从链式调用收敛到「显式状态 + 可恢复 + 事件流」

| 框架 | 核心抽象 | 值得抄的机制 | 不该抄的部分 |
|---|---|---|---|
| **LangGraph** | 共享 state + node + edge，确定性代码和 LLM 步骤混编 | persistence/checkpoint、interrupt（暂停→检查/编辑状态→继续）、durable execution | 图抽象对单步任务过重 |
| **LlamaIndex Workflows** | 事件驱动 step-based；`ctx.store` 共享状态、`Resource(...)` 放不可序列化对象 | 用普通 `if` 表达分支、返回事件表达循环；durable workflow 示例 | RAG 全家桶对桌面单用户偏重 |
| **OpenAI Agents SDK** | 三个原语：Agents / Handoffs / Guardrails | Sessions 多后端（含 SQLite、EncryptedSession）；内置 trace/span；Sandbox agents 有 manifest + 权限 + snapshot | 与 OpenAI API 强耦合 |
| **Microsoft Agent Framework** | 类型化 graph workflow；显式 `AgentSession` + checkpoint | `ctx.request_info` 请求/响应式 HITL；工具 approval mode | 分布式执行官方标为 planned |
| **CrewAI** | Flows（主干）+ Crews（局部自治团队） | 官方建议「start with a Flow」——与本项目「确定性骨架」同构 | 角色扮演式多代理会放大小模型漂移 |
| **Flowise** | Assistant / Chatflow / Agentflow 三级 | **内置 Tracing & Analytics、Evaluations、HITL、可视化调试**——可视化平台中观测能力最完整 | 服务器/工作区/RBAC 对单用户是负担 |
| **Coze Studio / Dify** | 可视化工作流 + 应用平台 | Coze 最低 2 核 4GB、Docker Compose 一键起；Dify 明确写最低 CPU/RAM 门槛 | 平台耦合、迁移成本高 |

**协议层判断**：
- **MCP 值得接**：stdio 模式天然适合把本地文件、索引、受控 shell 封装成独立进程；**但 MCP server 不是沙箱**——仍需路径白名单、超时、资源配额、输出大小限制、参数校验、审计日志。
- **A2A 不要接**：解决的是跨厂商/跨组织 agent 协作，单用户桌面场景引入即是净负担。且「原生支持」口径在不同 2026 来源间冲突，选型必须逐版本核验。
- **Rust 的定位**：本轮未发现成熟度可比 Python/TS 的 Rust-first 通用编排框架。Rust 的优势在**执行边界**——WASM 工具沙箱、策略引擎、文件权限、低资源守护进程。本项目现有的 Rust 能力层定位（唯一持权进程）与这个判断一致。

### 1.3 本地/边缘产品：普通设备的物理边界已经很清楚

**能力边界**（8–16GB 内存、无独显）：

- 稳定运行：3B–8B 的 Q4 级量化（8B Q4_0 约 4.66GB，GPT4All 官方示例）
- 勉强可用：14B/12B Q4、MoE，需主动压低上下文 + CPU offload 调优
- 不可用：70B dense、长上下文 + 多并发、8GB 上同时驻留 draft + target（推测解码反而变慢）
- **定性判断：本地智能体目前是「强执行、弱判断」——适合被确定性流程包住的抽取/改写/单步工具调用，不适合无监督长链、开放域、对抗性输入。**

**竞品普遍做得差的 5 件事（= 差异化机会）**：

1. **硬件→模型→量化的自动选型仍缺位**：llama.cpp 有 `--fit`，但多数 GUI 只给模型列表；社区模型页靠人工写 VRAM 表格。
2. **长上下文 KV cache 对普通用户不可见**：默认 f16，q8_0/q4_0 无默认策略；Windows iGPU 上 pinned memory 挤占 WDDM 共享预算的问题直到 2026-11-15 才修复（Ollama #19636）。
3. **推测解码「能开」≠「有用」**：共享词表、draft 全驻留、接受率监控、失败回退、VRAM 压力判断都要用户自己懂。
4. **工具调用模板/解析器脆弱、缺自动恢复**：有自报案例因 chat template 吞掉 tools 参数导致 0% tool call，需专用 parser（Rapid-MLX，自报未验证）。
5. **隐私叙事不一致、遥测与云回退边界模糊**：AnythingLLM 默认开匿名 PostHog（可关）；LM Studio 搜索/更新需联网；Msty 宣称 zero telemetry 但 SOC2 未完成。用户缺少统一的「离线等级 / 数据流向」标签。

**可直接抄的 10 条具体做法**（详见附录 A，均为竞品已有机制的复刻，非设想）。

### 1.4 顶级开源项目：共同点不是模型更强，而是「首次成功时间最短 + 信任信号前置 + 贡献路径制度化」

**影响力/成本比最高的要素（前 8 项）**：

1. 首屏「一句话定位 + 一个可复制 Quickstart」（llama.cpp / vLLM / n8n / LangChain 全部如此）
2. 一张**真实产品**截图或 15 秒 GIF（不是架构示意图）
3. 3–6 枚有效徽章（License / Release / CI / 真实社区数）
4. 明确最低硬件/环境要求，写在 Quickstart **上方**（Dify 写「≥2 核 / ≥4GiB」、OpenHands 写「无沙箱=完整文件系统权限」警告）
5. 三层文档站：Getting started / How-to / Reference + Troubleshooting
6. 按用途分流的社区入口（Issues 技术问题 / Discussions 想法 / 聊天室用户互助 / Security Advisories 漏洞）
7. CONTRIBUTING + ~10 个 good first issue + Code of Conduct
8. Release + CHANGELOG + Security Advisory（固定节奏，漏洞不进公开 issue）

**llama.cpp 的贡献治理是最完整样本**：三级晋升（Contributors → Collaborators → Maintainers）；新贡献者同时只开 1 个 PR；不做纯拼写/格式类 PR；功能必须先有 issue；bug 修复必须带可复现 issue + 回归测试；**本地需跑完整 CI，并用 perplexity/bench 证明质量与性能不回退**；新量化类型要给 KL 散度与 CPU 性能数据；明确要求披露 AI 生成代码。→ **「把性能/质量数据写成贡献门槛」是成熟项目建立技术权威的方式，本项目已有 benchmark 体系，具备直接复用的基础。**

**常见失败模式**（有一手证据的）：
- **维护停摆/归档**：AutoGen 已归档、Roo Code 归档、Continue 只读；Aider 虽有 ~5 万星但最后 push 2026-05、最新 release 停留在 2025-08（二手快照）。→ 高星 ≠ 活跃可依赖。
- **上游署名/许可信任危机**：Ollama issue #3185 指出发布物未随附 llama.cpp 的 MIT 版权声明（原始 issue 已验证）。→ **本项目依赖 MIT llama.cpp + Apache/MIT 模型，必须自建 NOTICE 清单，否则会成为同类靶子。**
- **Hype 循环**：演示惊奇 ≠ 真实 productivity；用户跑两次就放弃，社区没有可复用成功案例可传播。→ 对策是「真实模板 + 署名案例 + 公开失败边界」。

---

## 2. 本项目现状：优势与短板（基于本地证据）

### 2.1 一句话产品定位（盘点结论）

> 面向「电脑小白」、完全本机运行的离线桌面 AI 助手（Tauri 2 + Rust + 本地 llama-server），把简历/论文/合同等私人文档放在自己电脑上做抽取·改写·分类·摘要，数据不出本机；采用「确定性工作流 + 受限 LLM 节点 + 七道校验关口」的自研编排层，而非自主 Agent。

### 2.2 真正的优势（不是自我感觉，是对照竞品后的稀缺项）

| 优势 | 本地证据 | 为什么稀缺 |
|---|---|---|
| **离线被工程化为 3 条不变量** | `offline.ts`：端点回环 + 工具白名单 + `.no_proxy()` 防代理泄漏（PROXY_LEAK）；配反向测试 | 竞品普遍只有营销话术，连「哪些步骤联网」都说不清 |
| **小模型结构化输出可靠性工程** | `schema-prompt.ts`（schema description 注入 prompt，5/12→11/12）、反类型探针、空值传播塌陷检测、「模型自述不可信」双向护栏 | 这是本地小模型的核心难题，多数产品直接摆烂 |
| **护栏的「反向测试」方法论** | 七道关口每道配「构造它该拦的输入，看它拦不拦」；R19/R41/R44/R83/R85 专门治理「定义了但没生效」 | 多数项目只有正向绿；本项目把「假保护」当一等公民治理 |
| **跨语言单一真相源** | 3 份 JSON（错误码/用量形状/回环表）TS `import with {type:'json'}` 与 Rust `include_str!` 读同一字节 | 专治「两边测试都绿但实现不一致」的静默漂移 |
| **硬件自动选型 + 诚实降级** | `autopilot.rs` 三档判定 + 模型知识库 + rejected 理由；`auto-setup.ts` 静态快筛→反类型探针终判→业务规则兜底 | 竞品普遍缺位（见 1.3 缺口 1） |
| **隐私做到「连路径都不存」** | `usage_log.rs` 只落指标，不存内容/文件路径 | 强于 AnythingLLM（默认遥测）、LM Studio（搜索联网） |
| **测试纪律** | 前端 29 组 + Rust 162 项（含真机/弱机）+ 真机 e2e 10 脚本（正反双向）+ 静态断言守架构边界 | 本地 AI 应用里罕见；可成为贡献门槛 |

### 2.3 明确的短板（带路径，按对目标的影响排序）

**A. 交付层（直接阻断「让别人使用」）**

| # | 短板 | 证据 |
|---|---|---|
| A1 | **无 README**（全仓无 `README*`） | `find` 核查为空；入口只有 `docs/development-plan.md` + `testing-guide.md` |
| A2 | **无根级 LICENSE** | 仅 `app/src-tauri/binaries/LICENSE`（llama.cpp 的 MIT）；依赖 Apache/MIT 模型但无自有 NOTICE 清单（R7 未落地） |
| A3 | **无 CONTRIBUTING / CHANGELOG / CI** | 无 `.github/`、无 workflow；迭代史散落在 benchmarks 的「第 N 轮」与 commit message |
| A4 | **安装说明绑定作者本机** | `testing-guide.md` 硬编码 `/Users/jung/Desktop/work/agent/`；`fetch_model.py` 硬编码 clash `127.0.0.1:7897` |
| A5 | **模型需手动下载**，与「点击即用」冲突 | 明确「不做应用内自动下载」；模型分发渠道未落地 |

**B. 产品层**

| # | 短板 | 证据 |
|---|---|---|
| B1 | **12 个规划场景只跑通 3 个**（resume-rewrite / contract-review / paper-polish，已全接 UI） | `development-plan.md:527-538`；`benchmarks.md:5947` |
| B2 | 论文改动输出仍是 .txt，无 .docx 回写、无差异高亮/界面预览 | `benchmarks.md:5943-5945` |
| B3 | 第三方场景包/市场未开放；开放前必须换掉 `new Function`（可拿宿主全局对象，R11） | `development-plan.md:1046`；`manifest-loader.ts:26-28`（已标 TODO） |
| B4 | 模型切换 LRU / 多模型常驻未实现；用户自导入模型只覆盖 Qwen 系 `parseToolCall` | `development-plan.md:1347,1360` |
| B5 | 探针输入覆盖不足（缺超大合同/扫描件/非合同文本）；重试成功率「待压测」 | `development-plan.md:1165-1168,1365-1368` |

**C. 平台层**

| # | 短板 | 证据 |
|---|---|---|
| C1 | **无 Windows 侧 llama-server 产物、无 Windows 8GB 真机验收** | `development-plan.md:1036,1357-1364`（R1） |
| C2 | 未签名/公证、无 MSIX/DMG 双架构、无应用内自动更新 | `development-plan.md:996-1023,1342` |
| C3 | 速度区间为跨设备外推、非目标机实测 | `competitive-ux-benchmark...:346` |

**D. 文档漂移**（会直接损害可信度）

- 架构文档写「Tauri 2 + React」，实际原生 DOM 无 React（`package.json` 可证）
- `testing-guide.md` 说素材在 `testdata/`（实际空），真实素材在 `fixtures/`
- 核心文档停在第三十一轮，32/33 轮只在 git log 与脚本注释里

---

## 3. 差距分析：分维度对标矩阵

| 维度 | 顶级项目/竞品水位 | 本项目现状 | 差距性质 |
|---|---|---|---|
| 首次成功时间 | Quickstart 3–5 行、截图/GIF、最低配置前置、Docker/脚本/包三路径 | 需读 development-plan，模型手动下，脚本绑作者环境 | **阻断级** |
| 信任信号 | License + Release + CI + Security + 可复现 benchmark | 五项全缺，但内部测试纪律极强 | **阻断级** |
| 贡献路径 | CONTRIBUTING + good first issues + 三级晋升 + CODEOWNERS | 无，且 R11 明令 P3 前只允许内置场景 | **阻断级** |
| 编排可靠性 | checkpoint / 事件溯源 / 可恢复中断 / 确定性回放（LangGraph、OpenHands、LlamaIndex 均有） | 七道关口强在「校验」，弱在「恢复」——无 checkpoint、无事件溯源 | **能力级（最该补）** |
| 可观测性/评测 | LangSmith / Flowise Eval / OpenAI trace / llama.cpp 把 bench 写进贡献门槛 | 有 JSONL 指标（只存数字），无 trace/replay、无任务级评测回放 | **能力级** |
| 隐私透明 | 竞品普遍模糊（默认遥测 / 搜索联网 / 云回退） | **已领先**：离线三不变量 + 不存路径 + 隐私承诺上屏 | **领先（未表达）** |
| 自动选型 | 竞品缺位（见 1.3 缺口 1） | **已领先**：autopilot 三档 + 反类型探针 + rejected 理由 | **领先（未表达）** |
| 工具协议 | MCP 成事实标准（stdio 本地 + 动态工具加载） | 无 MCP；工具白名单是自研闭环 | 机会级 |
| 场景丰富度 | n8n 9000+ 模板、Dify 模板市场、Goose Recipe 可复用 | 3 个场景，全部内置、无社区贡献通道 | 机会级（受 R11 约束） |
| 平台覆盖 | LM Studio / Cherry Studio / AnythingLLM 全三平台 | 仅 macOS arm64 真机验证 | 机会级 |
| 自主性 | 全行业向「规划→执行→验证」收敛 | 刻意不做自主 Agent | **不是差距，是定位**（见 §0.2-1） |

---

## 4. 改进建议（按优先级，每条含「做什么 / 为什么 / 怎么验证」）

### P0 — 让陌生人能装上、跑起来、看懂（阻断目标，先做）

#### P0-1 建 GitHub 门面五件套
**做什么**：根 `README.md`、`LICENSE`（建议 Apache-2.0 或 MIT，需与模型许可兼容）、`CONTRIBUTING.md`、`CHANGELOG.md`、`.github/workflows/ci.yml`（含 `npm test` 29 组 + `cargo test --lib` 162 项）。补 `SECURITY.md` 与 `NOTICE`（列 llama.cpp MIT、模型许可）。
**为什么**：这是「顶级 GitHub 项目」的入场券；也是当前唯一阻断「让别人使用」的硬伤。llama.cpp 的 Ollama 署名危机（issue #3185）证明 NOTICE 不是形式主义。
**怎么验证**：找 3 位**没看过本项目**的人，只读 README 完成安装与跑通一个场景；目标 ≤5 分钟、3/3 成功。

#### P0-2 README 首屏按「定位 → 真截图/GIF → 最低配置 → 两条安装路径 → Quickstart → 排障」写
**做什么**：≤15 词一句话定位；明确**反定位**（「我们不做什么：不上传数据、不做自主 Agent、不承诺 70B」）；真实 UI 截图（用现有 `/preview.html` 即可生成）；把硬件基线和「8GB/16GB 分别能跑哪些模型」做成表格放在 Quickstart **上方**。
**为什么**：外部调研显示顶级项目首屏高度趋同；本项目已有 `preview.html`（假数据真样式）和硬件基线调研，素材现成。
**怎么验证**：找 5 人读首屏 10 秒后复述用途，≥4 人正确。

#### P0-3 让安装脱离作者本机
**做什么**：
- `fetch_model.py` 去掉硬编码代理，改环境变量 + 自动探测（clash 仅是本地开发便利，不能进产品）
- 文档中所有 `/Users/jung/...` 改为相对路径或 `$PROJECT_ROOT`
- 提供「一键脚本 / 预编译包 / 源码构建」三条路径，至少两条在干净机器上验证
- 明确模型获取方式：不放进仓库（体积），但给「自动下载脚本 + 校验和 + 手动放置路径」三种方式
**为什么**：当前脚本在别人的机器上直接失败，这是「让别人使用」的字面阻断。
**怎么验证**：在一台全新 mac（或干净 user 目录）按 README 从零走通，不看作者私聊。

#### P0-4 修正文档漂移
**做什么**：React → 原生 DOM；`testdata/` → `fixtures/`；把 benchmarks 的「第 N 轮」压缩成 `CHANGELOG.md` 的语义化版本条目。
**为什么**：文档与实现不一致会直接摧毁新贡献者的信任，且是「假绿测试」同类的静默问题。

---

### P1 — 把埋没的护城河变成可搜索的招牌（形成差异化）

#### P1-1 发布「可验证的可靠性」benchmark，公开失败边界
**做什么**：建 `benchmarks/` 独立目录，发布 8GB/16GB 两档的：任务成功率、校验关口拦截率（每道闸门一个负向用例的拦截数据）、重试成功率（补上 B5 的「待压测」）、首 token 延迟、峰值内存。同时公开**不适用场景**与失败案例。
**为什么**：这是本项目相对所有本地竞品的独特资产——竞品只有营销话术，而你们有七道关口 + 反向测试的方法论。llama.cpp 把 perplexity/KL 写成贡献门槛的做法证明「公开可复核数据」能建立技术权威。
**怎么验证**：第三方按公开的硬件/命令/脚本复现 ≥1 项。

#### P1-2 发布「离线等级 / 数据流向」标签
**做什么**：做成 README 第一屏 + UI 设置页的常驻说明：「L0 全程本地 · 模型下载时才联网（可跳过）· 遥测=0 条 · 落盘=仅数字指标，无内容无路径」，并给出源码审计入口（`offline.ts`、`usage_log.rs`）。
**为什么**：竞品普遍模糊（见 1.3 缺口 5）；本项目做得最硬却没表达。这是最低成本的差异化。
**怎么验证**：用抓包工具在「断网 / 连网」两种状态下跑全流程，证明除模型下载外无出站连接（现有 `.no_proxy()` 反向测试可扩展）。

#### P1-3 把「确定性优先」写成产品叙事
**做什么**：在 README/文档/UI 里明确讲 WHY：普通设备上小模型是「强执行、弱判断」，所以本项目把流程控制交给 manifest、把模型限制在受限节点、用确定性校验器验收——这不是能力不足，是为普通设备做的架构选择。引用外部证据（Anthropic 的验证器硬度排序、Devin 的判断委托崩塌、mini-swe-agent 的极简循环）。
**为什么**：避免被误解为「功能少」；同时给未来的贡献者一条清晰的扩展纪律（新场景必须沿用确定性骨架）。
**怎么验证**：新贡献者的场景 PR 是否主动遵循「script 能算的不问模型」原则（代码审查可观察）。

---

### P2 — 补最该补的工程能力与产品能力

#### P2-1 本地 checkpoint + 事件溯源 + 可复现评测回放
**做什么**：
- 每次运行生成 run-id，把「步骤输入摘要 / 工具调用参数 / 校验结果 / 错误 / 耗时 / token / 断点」写成本地 JSONL（只存指标与摘要，不存原文——延用隐私红线）
- 支持从断点恢复（失败重试不再整轮重跑）
- 提供 `replay` 命令：用同一 fixture 回放同一 run，验证 prompt/schema/模型更换后行为一致
**为什么**：LangGraph / OpenHands / LlamaIndex / Agent Framework 全部收敛到这个范式；本地小模型更容易崩，反而更需要恢复。而竞品本地产品侧几乎无人做——这是下一个差异化点。且你们已有 JSONL 指标基础和 fixture 体系，改造成本可控。
**怎么验证**：构造中途失败的场景，验证从断点恢复后结果一致；更换模型后回放同一 fixture，报告差异。

#### P2-2 场景包模板化 + 面向社区的贡献格式（不急着开市场）
**做什么**：把 3 个已跑通场景整理成 `scenario-template`（manifest + prompts + schemas + 必测边界用例），写「如何新增一个场景」教程；先接受**经过审查的场景 PR**（人工评审 + 完整测试），不开放运行时第三方执行。
**为什么**：Goose 的 Recipe、n8n 的 9000+ 模板、Dify 的模板市场都证明「可复用资产库」是社区留存核心；但本项目 R11 明确指出 `new Function` 可拿宿主全局对象——**在隔离完成前开放市场等于开安全洞**。
**怎么验证**：让 1 位外部贡献者按教程独立新增一个场景并通过全部测试。

#### P2-3 接 MCP（stdio，带权限门）
**做什么**：把现有工具白名单能力封装为本地 stdio MCP server；工具 schema 版本化；高风险工具显式 approval；保留路径白名单/超时/配额/输出上限；**不接 A2A、不上分布式多代理**。
**为什么**：MCP 已成事实标准（Claude/ChatGPT/VS Code/Cursor 均支持），接了才能进入生态；stdio 模式与本地优先架构天然契合。用户的 Msty/Cherry Studio 等工具生态也能互通。
**怎么验证**：用 Claude Desktop 或 LM Studio 作为 MCP client 连上，完成一次只读文件操作 + 一次被拒绝的越权操作。

#### P2-4 场景从 3 扩到 5–6，不扩到 12
**做什么**：优先补「会议纪要」「长文摘要」「票据录入」——共同特征是：输入是本地文档、输出是结构化文本、可用确定性规则验收，完全落在「强执行、弱判断」的甜点区。不要碰「代码解释」「学习助手」这类开放域任务。
**为什么**：12 个场景是规划时的愿望清单；真正形成口碑的是「少数场景做到极致」。SWE-agent 的 ACI 研究证明「工具边界设计」比「功能数量」更能提升成功率。
**怎么验证**：每个新场景必须「碰一遍边界路径」（现有 R52/R77 纪律），并给出真实素材的正反用例。

---

### P3 — 平台化（等 P0/P1 完成后再投入）

| 项 | 做什么 | 前置条件 |
|---|---|---|
| Windows 侧 | llama-server Windows Vulkan 产物 + 8GB 真机验收（GPU_OOM 降级、弱机闭环） | 需要真实 Windows 机器（任务 #41 用户已指示跳过——保持跳过，但需在 README 明写「当前仅验证 macOS arm64」） |
| 分发升级 | 签名公证、DMG 双架构、MSIX、应用内自动更新 | P0 安装路径稳定后 |
| 模型体验 | 应用内模型下载 + 硬件推荐 + 量化自动切换（抄 llama.cpp `--fit`） | 自建 CDN / ModelScope 镜像 + 许可清单 |
| 场景市场 | 先换掉 `new Function`（QuickJS/Worker 隔离），再开放第三方场景 | R11 解除，安全审计通过 |
| 高级推理参数 | `--fit`、KV q8_0 自动策略、prefix cache 复用、推测解码熔断 | 有真实目标机 benchmark 数据后 |

---

## 5. 明确「不做」清单（避免盲目照搬）

| 不做什么 | 为什么 |
|---|---|
| 不做通用自主 Agent / planner-executor 委员会 | 硬约束是普通设备；小模型判断力不足（有官方证据），且会破坏现有确定性骨架 |
| 不引入 LangGraph / Dify / n8n 等重型框架 | 服务器/数据库/工作区模型对桌面单用户是净负担；自研编排层已支撑 3 场景且规避框架归档风险 |
| 不做分布式多代理 / A2A | 协调成本 > 工作本身；官方框架自己都把分布式列为 planned |
| 不把 KV cache 命中率当首要 KPI | 本地单次请求成本近乎为零，应优先优化首 token 延迟 + 内存占用 |
| 不用 LLM-as-judge 做验收 | 小模型当裁判更不可靠；用测试/lint/类型检查等确定性验证器 |
| 不做 100 个并行 subagent / 自研 VCS | 需要云级并发与存储 |
| 不默认上传 trace / 不收集路径 | 隐私红线（用户明确约束 + 项目既有承诺） |
| 不在隔离完成前开放第三方场景执行 | `new Function` 可拿宿主全局对象（R11） |
| 不把星标当健康度主指标 | 顶级项目复盘证明「高星 ≠ 活跃可依赖」；北极星应是激活率/留存/外部 PR |

---

## 6. 90 天行动清单（可直接执行）

| 阶段 | 动作 | 衡量指标 |
|---|---|---|
| **Day 1–14（门面）** | README v1 + LICENSE + NOTICE + CI（29 组前端 + 162 项 Rust）+ CHANGELOG + SECURITY；README 首屏含反定位 + 真截图 + 硬件表 + 两条安装路径 | 3 位外部用户 ≤5 分钟跑通；CI 通过率 ≥95% |
| **Day 15–30（可交付）** | 去本机路径/硬编码代理；一键脚本 + 干净机验证；修文档漂移；开 Discussions + 标 10 个 good first issue | 干净机从零安装成功；good first issue 首响 ≤48h |
| **Day 31–60（差异化）** | 发布 reliability benchmark（含失败边界 + 离线等级标签）；完成 P2-1 checkpoint/replay 的 MVP；启动场景模板教程 | ≥1 例第三方复现；断点恢复测试通过 |
| **Day 61–90（生态）** | 接 MCP stdio（只读工具先行）；新增 2 个甜点区场景；第一个外部场景 PR 合入；公开 roadmap（In Progress / Planned / Vision） | 1 位外部贡献者独立新增场景；10 位外部用户可署名案例 |

**指标优先级**：激活率（首次成功运行）> 7 日留存 > 外部 PR 数 > 星标。

---

## 7. 与既有调研的关系（避免重复投入）

| 已有文档 | 覆盖范围 | 本报告如何衔接 |
|---|---|---|
| `competitive-ux-benchmark-and-improvements.md` | 9 竞品 × 5 个 UX 维度（onboarding / 模型推荐 / 错误信息 / 降级 / 离线） | 本报告不重复 UX 细节；P0-2 的 README/截图/硬件表直接复用其结论 |
| `offline-local-ai-desktop-architecture-report.md` | 离线架构与分发工程 | 本报告的 P0-3/P3 分发建议与其衔接，不重复架构论证 |
| `local-model-runtime-and-model-selection-report.md`、`lightweight-model-candidates.md` | 运行时与模型选型 | 本报告的「自动选型已领先」判断基于这些既有成果，不重新调研模型 |
| `qwen35-migration-compat.md` | Qwen3.5 兼容 | P2-4 扩场景时沿用其工具调用解析结论 |

---

## 附录 A：可直接抄的 10 条竞品做法

1. **llama.cpp `--fit`**：默认开启，按剩余内存自动调 `n-gpu-layers` 与 `ctx-size`，预留 1024 MiB margin，最小 ctx 4096。
2. **KV q8_0 + Flash Attention 自动策略**：上下文超阈值自动从 f16 切 q8_0，UI 显示节省内存。
3. **`-hf repo:quant` 一键分发**：默认 Q4_K_M、自动下载 mmproj、`--offline` 硬开关。
4. **MoE 内存分层**：`--cpu-moe` / `--n-cpu-moe` / `--moe-cache-mib`，冷专家留 CPU、热专家缓存 GPU；`--lazy-mode` 按需读大张量。
5. **prefix cache 复用**：多轮共享已完成 prefix checkpoint。
6. **带熔断的推测解码**：仅共享词表 + draft 全驻留时开启；采 acceptance rate / TTFT / tok/s；低接受率自动回退。
7. **AnythingLLM 的 Dynamic Model Routing + Intelligent Skill Selection**：按规则路由 + 先筛无关工具压缩 token（官方称最多 −80%）。
8. **AnythingLLM 的事件级遥测 + 显式开关**：只发功能事件、不发内容/IP、源码可审计、一键关（本项目可反向用：**零遥测**作为更强声明）。
9. **Jan 的扩展安全模型**：worker 隔离 + 独立 CSP + SES lockdown（禁 eval/Function）+ https-only catalog + 可选固定 ed25519 key。→ **正好是本项目 R11 的解决方向。**
10. **统一本地 API + 多端客户端**：OpenAI-compatible endpoint 让 CLI/Web/移动端共用后端；配 `HF_HUB_OFFLINE=1` / `--offline` 明确离线开关。

## 附录 B：来源与不确定性

**一手来源（结论依据）**：Anthropic 工程/研究博客（Agent SDK、长任务 harness、上下文工程）；Cursor 官方研究（agent swarm、token 效率）；Cognition 官方博客（Devin Fusion、Series D/E）；Manus 官方博客（上下文工程）；OpenHands / SWE-agent / LangGraph / LlamaIndex / OpenAI Agents SDK / Microsoft Agent Framework / Flowise / Dify / Coze Studio 官方文档与仓库原始文件；llama.cpp / Ollama / LM Studio / GPT4All / AnythingLLM / Jan / LocalAI / BitNet / MLX 官方 README 与 changelog；llama.cpp CONTRIBUTING；Ollama issue #3185；本项目本地源码与 docs（盘点路径见 §2）。

**二手·未验证（仅作背景，不作论据）**：各聚合站的融资/星标/ARR/市场份额数字（多个来源对同一仓库差异可达数千星）；工具循环完成率自测；Rapid-MLX / macMLX 自报性能；AutoGPT 社区分裂叙事；Aider 最后发布时间（两个来源冲突）。

**明确冲突**：Aider 星标 42K/46K/48.8K；Goose 星标 34.8K/44K/55K；OpenCode 星标 156K–224K；Dify 星标 152K/160K；A2A「原生支持」名单在不同 2026 来源间冲突。→ **不要把任何一个数字写进对外材料的精确断言。**

**未验证项**：Claude Code 权限模式/hooks 官方细节（域名跳转未完成二次抓取）；Dify 的 MCP/trace/eval 矩阵；Coze Studio、Google ADK 准确星标；各项目贡献者总数。

---

> **最后一句**：你们已经把最难的部分做对了——在一个所有人都在比「谁更自主」的行业里，选择了「在普通设备上可靠地完成窄任务」。现在缺的不是再往里加智能，而是把这件事**交给陌生人**：让他们装得上、看得懂、信得过、能贡献。P0 做完后，这个项目才从「私人研发仓库」变成「顶级 GitHub 项目」的候选。
