# 本地 AI 助手

> 把「你的简历 / 论文 / 合同」放在自己电脑上处理，**数据不出本机**。

一个完全离线运行的桌面 AI 助手。面向普通设备（8GB 内存的核显笔记本也能流畅跑），用本地小模型完成**改简历、润论文、审合同**三件私人文档工作。没有账号、没有云端、没有 API Key。

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Platform](https://img.shields.io/badge/platform-macOS%20arm64-lightgrey.svg)](#平台支持)
[![Offline](https://img.shields.io/badge/network-100%25%20local-green.svg)](#隐私与离线)

---

## 它做什么 / 不做什么

**做**：五件把「确定性规则 + 受限模型调用」结合得很好的窄任务。

| 场景 | 输入 | 输出 |
|---|---|---|
| **改简历** | `.txt` / `.md` / `.docx` / `.pdf` 简历 + 目标岗位 | 改写后的结构化简历 + 逐步进度 |
| **润论文** | `.txt` / `.md` / `.docx` / `.pdf` 论文 | 润色稿 + **逐段改动报告** + **保留原格式的 Word 回写稿** |
| **审合同** | `.txt` / `.md` / `.docx` / `.pdf` 合同 | 风险点 / 严重程度 / 依据原文 / 谈判建议（**界面内直接速览**） |
| **翻译** | `.txt` / `.md` / `.docx` / `.pdf` 文档 + 目标语言 | 逐段译文 + **原文对照表**（方便核对） |
| **分析表格** | `.csv` 表格 | **精确统计**（求和/平均/极值）+ 这些数字说明什么 |
| **长文摘要** | txt/md/Word/PDF | 先分块读完，再**分级合并**成一份连贯的概要 |
| **会议纪要** | txt/md/Word/PDF 转写 | 议题 / **行动项（谁·做什么·什么时候）** / 待确认 |
| **邮件润色** | 直接在框里写 | 只改表达，称呼与落款原样保留 |
| **票据录入** | **多个** CSV/txt/Word/PDF | 每张金额精确读出 + 按科目汇总成一张表 |
| **看代码** | `.py` / `.js` / `.ts` / `.go` / `.java` … 代码文件 | 按函数/模块逐块解释 + 要点清单 |

前四个场景都支持 Word（`.docx`）与 PDF 输入——按扩展名分流做二进制解析，不会把 ZIP 或 PDF 当文本读坏。

**PDF 有个前提**：得是「能选中复制文字」的那种。**扫描件**（相机拍的）和**设计软件导出的矢量图**里没有文字对象，
读不出来 —— 遇到这两种会**明确告诉你**，而不是给你一份空结果。
论文场景输入 `.docx` 时，会额外产出一份**回写稿**：只替换正文段落的文字，样式、编号、
页眉页脚、图片、参考文献域全部保留——不用再手动把润色稿贴回 Word。输入 `.txt` 时跳过回写。

### ★ 两种进入方式

上方有一个输入框：**直接说你要做什么**（比如「帮我改简历」「解释一下这个函数」），
系统会把你带到对应的功能。**说不准的时候它不会乱猜** —— 会列出最接近的几个让你点。

下方的功能列表**永远可见**，随时可以自己选。

**跑完之后还能接着说** —— 比如「再改一下第二段」，
系统会**只重跑那一段**，其余保持原样（省时间，也不乱动你已满意的部分）。

跑完每个场景，结果区下面都有一个**默认收起的「本次运行诊断」**：点开能看到重试了几次、
哪道检查拦了、每步耗时——本地小模型更容易出问题，这些是可核对的证据。
诊断只含步骤名与数字，**不含你的文档内容**。

**不做**（这是设计选择，不是能力不足）：

- ❌ 不做通用对话 / 自主 Agent —— 小模型的工具调用在多轮循环里失败率很高，本产品把流程控制交给声明式 manifest，模型只在受限节点里做事
- ❌ 不上传任何文档内容、文件路径或模型输出到任何服务器
- ❌ 不承诺在 8GB 机器上跑 70B 模型 —— 只推荐这台机器真正跑得动的档位

> **为什么这样设计**：决定可靠性的不是模型大小，是编排方式。详见 [`docs/development-plan.md`](./docs/development-plan.md) §1。

---

## 界面

首屏只有一件事：**点蓝色大按钮，自动检测电脑并配好模型**。隐私承诺和完整能力边界直接摊在首页，不藏在设置里。

![本地 AI 助手界面（预览页渲染，模拟后端）](./docs/screenshots/preview.png)

> 上图是**浏览器预览页**的真实渲染（样式为真、数据为假），用于无桌面端时查看界面。
> 真机窗口需在 macOS arm64 上运行 Tauri（见「平台支持」）。预览页用法见 [`docs/testing-guide.md`](./docs/testing-guide.md) §3。

### ★ 界面原则：一眼看懂，立即上手

界面里**不出现**普通用户看不懂的词。没有「档位」「后端」「计算方式」，
没有 `qwen3.5-4b-q4km.gguf`，没有「token」「撞预算」。

| 你会看到 | 而不是 |
|---|---|
| ✓ 这台电脑跑得动，处理速度正常。 | 内存 16 GB / 当前可用 9.2 GB / 推荐档位 / 计算方式 |
| 已为你选好 · 速度与质量均衡 | `qwen3.5-4b-q4km.gguf` · 2.74 GB |
| 轻巧 · 速度较快 | 2b · q4km · 量化 |
| 要留 2.0 GB 内存给它 | 运行约需 2.0 GB 内存 |
| 有 2 次处理量太大，被自动缩短了 | 撞预算 2 次 |
| Word 文件 | 纯文本 / Markdown / .docx |

**判据三问**：① 用户能据此做决定吗？② 用户能理解吗？③ 它服务于用户当前要做的事吗？
→ 三条都否定的信息**删掉**（不是折叠 —— 折叠仍是认知负担）。

需要细节时，技术信息收在「看详细配置」这类折叠区里，想看再展开。

---

## 最低配置

| 档位 | 内存 | 推荐模型 | 磁盘占用 | 体验 |
|---|---|---|---|---|
| 最小 | 4 GB | Qwen3.5-0.8B Q4_K_M | ~532 MB | 能用，偏慢 |
| **推荐** | **8 GB** | **Qwen3.5-2B Q4_K_M** | **~1.28 GB** | **流畅** |
| 舒适 | 16 GB+ | Qwen3.5-4B Q4_K_M | ~2.74 GB | 更准 |

- **速度数字的口径**：作者机器（Apple Silicon M4 Pro / 24 GB / Metal GPU）实测
  0.8B ≈ **180 tok/s**、2B ≈ **113 tok/s**、4B ≈ **56 tok/s**；
  首 token 延迟 **≈ 24 ms**。
  → 8GB Windows 核显笔记本跑 2B 的 **17–27 tok/s 是【外推】**（按内存带宽比推算），
  **不是实测**。产品界面只显示档位名 + 区间，不给精确 tok/s。
  完整口径与逐条标注见 [`docs/benchmarks-summary.md`](./docs/benchmarks-summary.md) §3。
- 「下载体积」和「运行内存」是两回事：4B 模型磁盘 2.74GB，常驻内存约 3.5GB。
- 当前**仅 macOS arm64 真机验证**；Windows 侧尚未验收（见「平台支持」）。

---

## 快速开始

### 0. 用桌面应用（最简单）

打开应用 → 点「检测我的电脑并自动配置」→ 选一个放模型的文件夹 → 在空态里点**「一键下载推荐模型」**。

- 只下载官方 Qwen3.5-2B Q4_K_M（约 1.28GB），带进度显示
- 下载走**离线边界表里如实标注的唯一联网步骤**：模型权重来自 HuggingFace，不上传任何文档内容
- 带 SHA-256 强校验、断点续传、独占锁 —— 防止"大小对但内容损坏"的模型
- 下载完成自动重新扫描并选中，点「开始使用」即可

> 也可以手动下载（下面 §1）—— 两条路都支持。

### 1. 手动准备模型（源码运行 / 自己选模型）

模型文件（`.gguf`）不随仓库分发（体积大）。放到任意一个目录即可，启动时选这个目录。

推荐 **Qwen3.5-2B Q4_K_M（Apache-2.0）**，从 Hugging Face 下载：

```bash
# 用官方工具下载（会自动校验 SHA-256）
python3 scripts/fetch_model.py Qwen/Qwen3.5-2B-GGUF qwen3.5-2b-q4km.gguf ./models/
```

> 代理按需配置：`export HTTPS_PROXY=http://127.0.0.1:7897`（脚本本身不写死代理）。

### 2. 准备运行时二进制

`llama-server` 及其动态库不进版本库（约 40MB），由脚本按平台准备：

```bash
python3 scripts/setup_sidecar_binaries.py
```

### 3. 启动

```bash
cd app
export PATH="$HOME/.cargo/bin:$PATH"
npm install
npm run tauri dev
```

会弹出标题为「本地 AI 助手」的桌面窗口。首次编译 Rust 约 30–90 秒。

界面里按 5 步走：隐私说明 → 点「检测我的电脑并自动配置」（选模型目录）→ 看硬件档位 → 启动引擎 → 选场景填输入。**目标岗位是必填项**，不填会报 `target_role 未解析`。

> ⚠️ 不要用浏览器打开 `http://127.0.0.1:5173/` —— 那是给 Tauri 窗口供页面的，直接打开会因拿不到 `invoke` 而报错。看界面请用预览页。

完整流程与验收清单见 [`docs/testing-guide.md`](./docs/testing-guide.md)。

---

## 隐私与离线

不是一句口号，是三条**代码不变量**（都有反向测试守着）：

1. **端点**：`LLMClient` 构造时拒绝非回环地址
2. **工具**：声明 `local-only` 的场景若含联网工具，加载即失败
3. **代理**：本地请求显式 `.no_proxy()`，防止系统代理把带简历内容的请求转发出去

**遥测：0 条。** 用量统计只落盘数字指标，**连文件路径都不存**（路径本身会泄露身份），更不存文档内容或模型输出。可以自己检查：

```bash
# macOS
tail -3 ~/Library/Application\ Support/com.localai.assistant/usage/records.jsonl
```

应该只看到 `scenarioId` / `tokens` / `latencyMs` 这类字段。自检方法见 [`docs/testing-guide.md`](./docs/testing-guide.md) §6。

**离线等级：L0 —— 除模型下载这一步外全程本地，可断网使用。**

界面首屏的「隐私说明」会如实显示完整边界表：内容处理/推理/存储都是本地，
模型下载需要联网一次（无论用应用内下载还是手动下载）。这不是营销话术，是代码里的不变量 ——
见 `buildOfflineBoundary(true)`。

> 可复现的可靠性数据（字段正确率 5/12→11/12、性能实测与外推的区分、测试纪律、已知边界）见 [`docs/benchmarks-summary.md`](./docs/benchmarks-summary.md)。我们不把「本机实测」和「公式外推」混在一起讲。

---

## 平台支持

| 平台 | 状态 |
|---|---|
| macOS arm64 | ✅ 真机验证（3 场景全通） |
| Windows x64 / 核显 | ⚠️ 二进制已备，**真机未验收**（Vulkan 路径 / 8GB 降级待验） |
| Linux | ⚠️ 未验证 |

如果你在 Windows 或 Linux 上试了，欢迎开 issue 报告结果 —— 这是当前最需要社区帮助的地方。

---

## 开发

```bash
cd app
npm test              # 全量前端测试链
npm run typecheck     # 类型检查

cd src-tauri
export PATH="$HOME/.cargo/bin:$PATH"
cargo test --lib      # 全量 Rust 单测
```

真机 e2e 需要引擎在跑（**必须带 `--reasoning off`**），见 [`docs/testing-guide.md`](./docs/testing-guide.md) §2.3。

测试纪律：测试通过 ≠ 构建通过 ≠ 产品能跑，三个层次分别验；每道护栏都要用「构造它该拦的输入，看它拦不拦」反向验证。

### ★ 加一个新场景要写多少测试？

**一个文件。** 场景包自己声明「我期望什么」，通用契约套件自动遍历所有场景包验证：

```yaml
# app/scenarios/<场景id>/contract.yaml
expect:
  steps: 5
  outputs:
    - name: explanation
      kind: text
      preview: true
      file: true
  usesForeach: true
  guardMode: none
```

套件会检查：加载成功、**声明 ↔ 步骤 ↔ 产出物三者对得上**、没有「声明了却没人产出」的死声明、
每个输入都有界面入口、步骤都有中文名、界面文案没有技术术语、**排除类约束不许恒成立**。

→ 加场景的测试成本从「写 400 行复制粘贴」降到「写 30 行声明」。
详见 [`docs/scenario-authoring.md`](./docs/scenario-authoring.md) §8。

---

## 文档

| 文档 | 内容 |
|---|---|
| [`docs/development-plan.md`](./docs/development-plan.md) | 设计决策与实测（49 轮迭代的一手记录） |
| [`docs/testing-guide.md`](./docs/testing-guide.md) | 怎么当用户用一遍 / 怎么跑测试 / **怎么可视化验证界面** / 常见问题 |
| [`docs/benchmarks.md`](./docs/benchmarks.md) | 模型矩阵、字段正确率、速度实测（完整一手记录） |
| [`docs/benchmarks-summary.md`](./docs/benchmarks-summary.md) | 可靠性与性能一页摘要（区分实测 / 外推 / 未验证） |
| [`docs/scenario-authoring.md`](./docs/scenario-authoring.md) | 如何新增场景包（含边界路径铁律） |
| [`docs/mcp-evaluation.md`](./docs/mcp-evaluation.md) | MCP 接入决策记录（接什么、不接什么） |
| [`research/`](./research/) | 架构、模型选型、竞品调研（含 2026-11 深度调研） |
| [`CONTRIBUTING.md`](./CONTRIBUTING.md) | 怎么贡献 |
| [`CHANGELOG.md`](./CHANGELOG.md) | 变更记录 |

## 许可

项目代码：**[MIT](./LICENSE)**。第三方组件（llama.cpp MIT、Qwen 模型 Apache-2.0 等）各有自己的许可，见 [`NOTICE`](./NOTICE)。

> 注：本项目代码改为 MIT，不影响所下载模型自身的许可 —— Qwen3.5 模型仍是 Apache-2.0，请遵守其条款。

---

*如果这个项目帮你省了时间，给个 star 就是对作者最大的鼓励。*
