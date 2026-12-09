<div align="center">

# 本地 AI 助手 · Local AI Assistant

**把你的简历 / 论文 / 合同放在自己电脑上处理 —— 数据一步都不出本机。**

[English](./README.en.md) · [文档站](https://ssinder.github.io/local-ai-assistant/) · [下载](#快速开始) · [它能做什么](#它能做什么) · [为什么不一样](#为什么它不一样) · [用户案例](./SHOWCASE.md) · [参与](#参与)

[![CI](https://github.com/ssinder/local-ai-assistant/actions/workflows/ci.yml/badge.svg)](https://github.com/ssinder/local-ai-assistant/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/ssinder/local-ai-assistant?label=Release&color=blue)](https://github.com/ssinder/local-ai-assistant/releases)
[![Docs](https://img.shields.io/badge/文档站-在线-green)](https://ssinder.github.io/local-ai-assistant/)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Platform](https://img.shields.io/badge/platform-macOS%20arm64%20%7C%20Windows-lightgrey.svg)](#平台支持)
[![Offline](https://img.shields.io/badge/network-100%25%20local-green.svg)](#隐私与离线)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.6-blue.svg)](./app/src)
[![Tauri](https://img.shields.io/badge/Tauri-2-24c8db.svg)](./app/src-tauri)

</div>

---

## 一句话

一个**完全离线**的桌面 AI 助手：用你电脑上的本地小模型，处理最私人的那几类文档。
没有账号、没有云端、没有 API Key、**没有一字节数据上传**。

- 🖥️ **8GB 核显笔记本也跑得动** —— 2B 模型约 1.28GB，作者机器实测 113 tok/s
- 🔒 **隐私不是口号，是三条代码不变量** —— 端点拒绝非回环、联网工具加载即失败、本地请求显式绕过系统代理
- 🧩 **加一个场景 = 写一个 YAML** —— 声明式 manifest，不改核心代码、不用发版
- 🧪 **101 段测试链 + 3200+ 处断言 + 275 个 Rust 单测** —— 每道护栏都有「构造它该拦的输入，看它拦不拦」的反向验证

> ★★ **和别的本地 AI 工具最不一样的一点**：★★
> **模型不控制流程，流程控制模型。**
>
> 流程在**编译期**就完全确定（由场景包的 manifest 声明），模型只负责填它那一步的内容。
> → **同一份输入跑两次，产出必须逐字节相同** —— 这条承诺**可机器验证**（[评测台](docs/eval/README.md)）
>
> 为什么这么做？看数据就懂了：多轮工具调用的可靠性**不可预测**
> （同样 8B 的模型，多轮分数从 3.9% 到 70.0%）
> → **你没法靠「换个更大的模型」来预测它** → 而我们的用户是不知道该选哪个模型的电脑小白。
> 📖 [完整论证（含反面证据）](docs/architecture.md)

> **English version: [README.en.md](./README.en.md)**

---

## 🎬 30 秒看懂

![演示 GIF：检测配置 → 选场景 → 说出需求 → 拿到结果](./screenshots/demo.gif)

> 这段演示走的是**产品的真实渲染路径**（同一套代码 + 真实场景声明）。
> 界面、布局、文案都是真的；顶部横幅标注的「模拟数据」是真的 —— **我们不会用假数据冒充真实模型输出**。

---

## 它能做什么

10 个真实场景，覆盖「私人的、需要留底的」那类文档工作。

| 场景 | 输入 | 输出 |
|---|---|---|
| **改简历** | `.txt` `.md` `.docx` `.pdf` + 目标岗位 | 改写后的结构化简历 + 逐步进度 |
| **润论文** | `.txt` `.md` `.docx` `.pdf` | 润色稿 + **逐段改动报告** + **保留原格式的 Word 回写稿** |
| **审合同** | `.txt` `.md` `.docx` `.pdf` | 风险点 / 严重程度 / 依据原文 / 谈判建议 |
| **翻译** | `.txt` `.md` `.docx` `.pdf` + 目标语言 | 逐段译文 + **原文对照表** |
| **分析表格** | `.csv` | **精确统计**（程序算的，不是模型口算的） |
| **长文摘要** | txt/md/Word/PDF | 先分块读完，再**分级合并**成连贯概要 |
| **会议纪要** | 转写文本 | 议题 / **行动项（谁·做什么·什么时候）** / 待确认 |
| **邮件润色** | 直接在框里写 | 只改表达，称呼与落款原样保留 |
| **票据录入** | **多个** CSV/txt/Word/PDF | 每张金额精确读出 + 按科目汇总成一张表 |
| **看代码** | `.py` `.js` `.ts` `.go` `.java` … | 按函数/模块逐块解释 + 要点清单 |

### ★ 三个真正拉开差距的细节

**1. 数字是程序算的，不是模型说的**

票据金额、表格求和、平均值、极值 —— 全部由**确定性代码**计算。
识别不出的票会单独列出来让你核对，**不会偷偷按 0 记进去**（那会让汇总看起来对、实际少了一张）。
合同里的付款周期、违约金比例、竞业年限同理 —— **规则命中项模型无权改写**。

> 这不是「锦上添花」，这是**可信度的来源**：同样的合同两次跑，结论必须一样。

**2. Word 回写稿保留全部格式**

论文场景输入 `.docx` 时，会额外产出一份回写稿：只替换正文段落的文字，
样式、编号、页眉页脚、图片、参考文献域**全部保留** —— 不用再手动把润色稿贴回 Word。

**3. 说不准的时候，它不会乱猜**

上方输入框可以直接说「帮我改简历」「解释一下这个函数」，系统会把你带到对应功能。
**说不准时列出最接近的几个让你点**，而不是随便选一个。

跑完还能接着说 ——「再改一下第二段」，**只重跑那一段**，其余保持原样。

### ★ 通用处理：兜底，不是噱头

如果你的需求**上面 10 个场景都不覆盖**，输入框下方会多出一个「**通用处理**」选项 ——
让模型自己在**受限的工具集**里决定读哪个文件、怎么整理。

| | 垂直场景 | 通用处理 |
|---|---|---|
| 流程 | 编译期就完全确定 | 模型自主决定下一步 |
| 自由度 | 无 | **按你的设备档位给**：0.8B 不开 / 2B 单步 / 4B 三步 |
| 工具 | 场景专属工具 | 只有「读文件 / 写文件」两个平台工具 |
| 权限 | Rust 授权检查 | **同一套 Rust 授权检查**（绕不过） |

> 垂直场景永远优先 —— 它们更可靠、产出更结构化。通用处理只在你明确选了它时才走。

### 边界说在前面(这是设计选择,不是能力不足)

- ❌ **不上传**任何文档内容、文件路径或模型输出
- ❌ **不承诺**在 8GB 机器上跑 70B —— 只推荐这台机器真正跑得动的档位
- ❌ **PDF 必须是「能选中复制文字」的那种** —— 扫描件和设计软件导出的矢量图读不出文字，遇到会**明确告诉你**而不是给你一份空结果

---

## 为什么它不一样

大多数「本地 AI」项目只是把 API 换成了 localhost。这个项目不一样的地方在于:

### ★ 和其它本地 AI 工具的区别

先说清楚**这不是什么** —— 不跟通用工具比模型大小，比的是「结果敢不敢复现」。

| | **本项目** | Ollama / LM Studio | Open WebUI / AnythingLLM | ChatGPT / Claude |
|---|---|---|---|---|
| **定位** | 离线**文档处理器** | 模型运行时 / GUI | 本地 AI 聊天壳 | 云端 AI 助手 |
| **需要账号** | 不需要 | 不需要 | 多数要 | 要 |
| **数据出本机** | **不可能**（三条代码不变量） | 取决于你怎么用 | 取决于你怎么用 | 会 |
| **算术与统计** | **程序算**，模型无权改写 | 模型自己算 | 模型自己算 | 模型自己算 |
| **同一输入两次跑** | **结论必须一致** | 不保证 | 不保证 | 不保证 |
| **流程由谁决定** | **manifest 声明**（编译期确定） | 模型自己 | 模型自己 | 模型自己 |
| **小模型可用性** | 2B 够用 | — | 需要更大模型 | — |
| **适合** | 简历 / 论文 / 合同 / 票据 | 想跑自己的模型 | 想要聊天界面 | 想要最强 |

**一句话**：其它工具比「模型多大」，本项目比「**结论敢不敢复现**」。

> ★★★ 这不是「模型不够聪明所以绕开」的妥协 —— ★★★
>
> 真正的理由比那更强：**多轮工具调用的可靠性不可预测。**
>
> BFCL V4 官方榜单（2026-04-12）实测:
>
> | 模型 | 规模 | 单轮 AST | **多轮** |
> |---|---|---|---|
> | Qwen3-1.7B | 1.7B | 82.9% | **11.0%** |
> | Qwen3-4B | 4B | 87.9% | **22.1%** |
> | Qwen3-8B | 8B | 87.6% | **41.8%** |
> | Qwen3-14B | 14B | 84.9% | **34.8%** ← 比 8B 还低 |
> | Llama-3.1-8B | 8B | 84.0% | **11.1%** |
> | Llama-3.3-70B | 70B | 88.0% | **21.5%** ← 比很多小模型还低 |
> | xLAM-2-8b | 8B | 84.6% | **70.0%** ← 比 235B 还高 |
>
> ★ 单轮能力随规模**平缓增长**(1.7B→235B 只差 7pp),
>   多轮能力却随**训练目标**剧烈分化(同样 8B:3.9%~70.0%)。
> → **你没法靠「换个更大的模型」来预测多轮可靠性。**
> → 而本项目的用户是**电脑小白** —— 他们不知道该选哪个模型。
> → 一个「大多数时候还行、偶尔全崩」的系统,对小白用户是灾难。
>
> **→ 这才是固定流程的真正理由:不是模型不够强,而是它的强度不可预测。**
>
> 📖 [完整论证（含反面证据与代价）](docs/architecture.md) · [评测台：同一输入跑 N 次必须逐字节相同](docs/eval/README.md)

### ★ 架构:模型不控制流程,流程控制模型

```
   你的输入
      ↓
┌──────────────┐
│  意图路由    │  说不准就列选项,不乱猜
└──────┬───────┘
       ↓
┌──────────────┐
│  场景 manifest│  ← ★ 声明式。加场景不改核心代码
│  (YAML 声明)  │     流程在编译期就完全确定
└──────┬───────┘
       ↓
┌──────────────┐
│  七道关口    │  预算→设备→预检→步骤预算→schema→合理性→一致性
└──────┬───────┘
       ↓
   产出 + 可核对的运行证据
```

**关键约束**:模型只在**受限节点**里做事(填一个结构化字段),**永远不决定「下一步做什么」**。

> **为什么?** 小模型的协议遵循度是系统性缺陷,不是偶发 bug。
> 实测:小模型常把工具调用写进 `content` 字段而非原生 `tool_calls`,解析器拿到 `null`。
> 同一份仓库的调研记录里,BFCL V4 测出 Qwen3-8B 多轮 tool-call 仅 41.8%。
> → **让一个每三步出错一次的多轮循环控制产品,等于让一个失败率 58% 的程序在跑。**
> → 固定流程把每一步的正确率锁定在约束解码的确定范围内。

详见 [docs/development-plan.md](./docs/development-plan.md) §1。

### ★ 可靠性:每一条护栏都有「它真的拦得住」的证据

| 机制 | 做法 |
|---|---|
| **单一真相源** | 同一份语义只存在一处(HTML 转义、字节格式化、错误码白名单…全项目收敛完毕) |
| **声明 ≠ 生效** | 判定约束是否生效,问「grep 它会命中**执行代码**吗」 |
| **反向验证** | 新护栏必须带反向用例 —— 构造它该拦的输入,确认它真的拦 |
| **判决性实验** | 同一个输入在两种配置下给出不同结果,且差异**只能**由该机制解释 |
| **测试走产品那条路** | 否则测的是「工具能用」,产品验的却是「接线对不对」—— 一个绿一个崩 |

### ★ 隐私:三条代码不变量,不是文档里的口号

1. **端点** —— `LLMClient` 构造时拒绝非回环地址
2. **工具** —— 声明 `local-only` 的场景若含联网工具,**加载即失败**
3. **代理** —— 本地请求显式 `.no_proxy()`,防止系统代理把你的简历转发给那台代理服务器

**遥测:0 条。** 用量统计只落盘数字指标,**连文件路径都不存**(路径本身会泄露身份)。

自己验:

```bash
tail -3 ~/Library/Application\ Support/com.localai.assistant/usage/records.jsonl
```

应该只看到 `scenarioId` / `tokens` / `latencyMs`。详见 [docs/testing-guide.md](./docs/testing-guide.md) §6。

---

## 快速开始

### ★ 方式 0:一条命令(最快)

不想装 Node / Rust / Python?一条命令搞定。

**macOS / Linux:**
```bash
curl -fsSL https://ssinder.github.io/local-ai-assistant/install.sh | sh
```

**Windows**(PowerShell):
```powershell
irm https://ssinder.github.io/local-ai-assistant/install.ps1 | iex
```

脚本会:装应用 → 问你要不要下模型(1.28GB,带 SHA-256 校验) → 跑一次环境自检 → 告诉你下一步做什么。

> **它不会做的事**:不装后台服务、不写启动项、不改系统配置。卸载 = 删掉那个目录,零残留。
> **它只联网两个地方**:GitHub(拿应用)和 HuggingFace(拿模型)—— 这一条有守卫测试盯着。

### 方式 A:桌面应用(推荐)

1. 从 [Releases](https://github.com/ssinder/local-ai-assistant/releases) 下载对应平台的安装包
2. 打开 → 点「**检测我的电脑并自动配置**」
3. 选一个放模型的文件夹 → 点「**一键下载推荐模型**」(约 1.28GB,带 SHA-256 校验与断点续传)
4. 点「开始使用」→ 选场景、填输入

> 模型下载是**离线边界表里如实标注的唯一联网步骤**。权重来自 HuggingFace,**不上传任何文档内容**。

### 方式 B:源码运行

```bash
# 1. 运行时二进制(~40MB,按平台自动下载)
python3 scripts/setup_sidecar_binaries.py

# 2. 模型(1.28GB,自动校验 SHA-256)
python3 scripts/fetch_model.py Qwen/Qwen3.5-2B-GGUF qwen3.5-2b-q4km.gguf ./models/

# 3. 启动
cd app && npm install && npm run tauri dev
```

> 需要 **Node.js 22.6+**。完整流程与验收清单见 [docs/testing-guide.md](./docs/testing-guide.md)。

### 最低配置

| 档位 | 内存 | 推荐模型 | 磁盘占用 | 体验 |
|---|---|---|---|---|
| 最小 | 4 GB | Qwen3.5-0.8B Q4_K_M | ~532 MB | 能用,偏慢 |
| **推荐** | **8 GB** | **Qwen3.5-2B Q4_K_M** | **~1.28 GB** | **流畅** |
| 舒适 | 16 GB+ | Qwen3.5-4B Q4_K_M | ~2.74 GB | 更准 |

- **速度口径**:作者机器(Apple Silicon M4 Pro / 24GB / Metal GPU)实测 0.8B ≈ 180 tok/s、2B ≈ **113 tok/s**、4B ≈ 56 tok/s,首 token 延迟 ≈ 24ms。
  → 8GB **Windows** 核显笔记本跑 2B 的 17–27 tok/s 是**【外推】**,不是实测。产品界面只显示档位名 + 区间。
- 「下载体积」≠「运行内存」:4B 模型磁盘 2.74GB,常驻内存约 3.5GB。
- 完整口径与逐条标注见 [docs/benchmarks-summary.md](./docs/benchmarks-summary.md) §3。

### ★ 一分钟自证

不确定这台机器跑不跑得动？跑这一条:

```bash
python3 scripts/diagnose.py --markdown
```

它**只采集数值与版本号**,不含路径、不含文件内容 —— 可以放心贴进公开 issue。

---

## 平台支持

| 平台 | 状态 |
|---|---|
| macOS arm64 (Apple Silicon) | ✅ **真机验证** |
| macOS Intel | ⚠️ 构建队列紧张,可能缺席某个 Release |
| Windows x64 / 核显 | ⚠️ 二进制已备,**真机验收进行中** —— [认领一台机器帮我们验](#参与) |
| Linux | ⚠️ 未验证 |

**Windows 是当前最大的空白,也是最需要社区帮忙的地方。**
本项目的核心主张「8GB 核显也能跑」目前只有**公式外推**,没有实测 —— 而中国 65–80% 的 PC 是纯核显。

**你有一台 Windows 电脑就能帮忙,约 20 分钟,不需要会编程**:

```bash
git clone https://github.com/ssinder/local-ai-assistant.git && cd local-ai-assistant
python scripts/diagnose.py          # 诊断环境
```

完整步骤见 [`docs/windows-acceptance.md`](./docs/windows-acceptance.md) ·
模板已备好,开 issue 直接选 **「🪟 Windows 验收」** 即可。

**测出问题也算成功贡献** —— 尤其「界面说 Vulkan、实际跑纯 CPU」这类*声明与实况不符*的 bug。

---

## 加一个新场景要写多少测试?

**一个文件。** 场景包自己声明「我期望什么」,通用契约套件自动遍历所有场景包验证:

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
```

套件会检查:加载成功、**声明 ↔ 步骤 ↔ 产出物三者对得上**、没有「声明了却没人产出」的死声明、
每个输入都有界面入口、步骤都有中文名、界面文案没有技术术语、**排除类约束不许恒成立**。

→ 加场景的测试成本从「写 400 行复制粘贴」降到「写 30 行声明」。
详见 [`docs/scenario-authoring.md`](./docs/scenario-authoring.md) §8。

### ★ 现在你可以自己加场景了

外部场景包**已开放** —— 但有一个明确边界:

```bash
cd app
npm run scenario:new -- my-scenario     # 生成骨架(开箱即过校验)
npm run scenario:check -- my-scenario   # 自查(和 CI 同一条路)
```

**★ 你不用写测试。** 写 `contract.yaml` 声明你期望什么,通用契约套件自动验证。

**★ 边界:外部场景包必须是「纯声明式」的** —— 不能含 `businessRules[].check`
(一段 JS 源码 → `new Function`),也不能含场景自带 `tools/`(动态 `import()`)。
两者都能拿到宿主全局对象 → 等于任意代码执行。

**★ 但这不是「什么都不许做」** —— 本项目的场景本来就是声明式的:
读文件、算数字、抽字段、切段落用内置工具;让模型生成结构化内容用 `llm` 步骤 + Schema 约束;
按结果分流用 `branch`;逐项处理用 `foreach`。
需要业务规则?要么写成声明式比较,要么提成内置工具的 PR(走人工审查)。

📖 [社区投稿指南](./docs/scenario-contributing.md) · [字段结构说明](./app/scenarios-schema/manifest.schema.json)

---

## 开发

```bash
cd app
npm test              # 全量前端测试链(101 段)
npm run typecheck     # 真实类型检查(tsc --noEmit)

cd src-tauri
export PATH="$HOME/.cargo/bin:$PATH"
cargo test --lib      # 全量 Rust 单测(275 项)
```

**测试纪律:测试通过 ≠ 构建通过 ≠ 产品能跑**,三个层次分别验。

文档站:

```bash
cd docs-site
npm install
npm run dev           # 本地预览
npm run build         # 构建静态站点
```

真机 e2e 需要引擎在跑(**必须带 `--reasoning off`**),见 [`docs/testing-guide.md`](docs/testing-guide.md) §2.3。

---

## 文档

| 文档 | 内容 |
|---|---|
| **[📖 文档站](https://ssinder.github.io/local-ai-assistant/)** | **在线浏览 + 搜索** —— 从这里开始 |
| [`docs/README.md`](./docs/README.md) | **文档索引** —— 按「你想干什么」组织 |
| [`docs/ONBOARDING.md`](./docs/ONBOARDING.md) | **★ 新人 10 分钟上手** —— 环境 / 跑起来 / 测试 / 目录地图 / 常见坑 |
| [`docs/good-first-issues.md`](./docs/good-first-issues.md) | **★ 找活干** —— 每个任务都带验收标准 |
| [`registry/README.md`](./registry/README.md) | **第三方场景包索引** —— 怎么提交一个包（现在还是空的，等第一个） |
| [`docs/windows-acceptance.md`](./docs/windows-acceptance.md) | **Windows 验收清单** —— 20 分钟帮我们补最关键的一块 |
| [`docs/architecture.md`](./docs/architecture.md) | **★ 架构论证** —— 为什么「模型不控制流程」(含反面证据与代价) |
| [`docs/eval/README.md`](./docs/eval/README.md) | **★ 评测台** —— 把「确定性」变成可运行的证据 |
| [`docs/development-plan.md`](./docs/development-plan.md) | 设计决策与实测(49 轮迭代的一手记录) |
| [`docs/testing-guide.md`](./docs/testing-guide.md) | 怎么当用户用一遍 / 怎么跑测试 / **怎么可视化验证界面** / 常见问题 |
| [`docs/benchmarks-summary.md`](./docs/benchmarks-summary.md) | 可靠性与性能一页摘要(区分实测 / 外推 / 未验证) |
| [`docs/scenario-authoring.md`](./docs/scenario-authoring.md) | 如何新增场景包(含边界路径铁律) |
| [`docs/benchmarks.md`](./docs/benchmarks.md) | 模型矩阵、字段正确率、速度实测(完整一手记录) |
| [`docs/mcp-evaluation.md`](./docs/mcp-evaluation.md) | MCP 接入决策记录(接什么、不接什么) |
| [`research/`](./research/) | 架构、模型选型、竞品调研(含深度调研) |
| [`SHOWCASE.md`](./SHOWCASE.md) | **用户案例** —— 别人真用它做成了什么 |
| [`CONTRIBUTING.md`](./CONTRIBUTING.md) | 怎么贡献 |
| [`CHANGELOG.md`](./CHANGELOG.md) | 变更记录 |
| [`.github/ROADMAP.md`](./.github/ROADMAP.md) | **路线图** —— 现在能做什么,接下来会做什么 |

---

## ★ 常见问题

**需要注册账号吗?需要 API Key 吗?**
都不需要。装完直接用。

**真的完全离线吗?**
是,而且不是靠承诺 —— 是三条**代码不变量**:端点拒绝非回环地址、声明离线的场景加载联网工具会**直接失败**、本地请求显式绕过系统代理。遥测 0 条,连文件路径都不落盘。唯一一次联网是**下载模型权重本身**。

**和 ChatGPT / Claude 比差在哪?**
模型能力确实差一截,这是小模型的事实。但换来两件它们给不了的东西:**你的文档一个字节都不出本机**,以及**同一份合同跑两次结论必须一样**(数字由程序算,不由模型说)。

**为什么要用 2B 这种小模型?**
因为小模型多轮工具调用的协议遵循度是系统性缺陷(实测 Qwen3-8B 多轮 tool-call 仅 41.8%)。本项目的做法是**不让模型决定流程** —— 流程在编译期就完全确定,模型只负责填它那一步的内容。这样 2B 就能稳定工作,而不是靠更大的模型硬撑。

**8GB 核显笔记本真的跑得动?**
**公式上跑得动,Windows 上还没实测** —— 这是本项目目前最诚实的短板,也是最需要你帮忙的地方。
[Windows 验收只要 20 分钟](docs/windows-acceptance.md),不需要会编程。

**为什么不用 MCP / A2A 之类的标准?**
MCP 值得接,已经有[完整决策记录](docs/mcp-evaluation.md):**只接 stdio 只读工具**,Rust 侧仍是唯一持权进程。A2A 不接 —— 单机桌面场景引入跨组织协作只有净负担。

**我能不能自己加场景?**
能,而且成本很低:一个 YAML + 一个 schema,契约套件自动遍历所有场景包验证。加场景的测试成本从「400 行复制粘贴」降到「30 行声明」。见 [scenario-authoring.md](docs/scenario-authoring.md)。

**模型下载要多大?会不会占满硬盘?**
推荐档 2B 约 1.28GB(磁盘),常驻内存约 1.5GB。4B 档约 2.74GB。

**会偷偷上传我的文件吗?**
你可以自己验:跑完一次后 `tail -3 ~/Library/Application\ Support/com.localai.assistant/usage/records.jsonl`,应该只看到 `scenarioId` / `tokens` / `latencyMs` —— **连路径都没有**,因为路径本身会泄露身份。

---

## 参与

这个项目的规矩是:**先证明它真的能跑,再谈它应该长什么样。**

- 🪟 **Windows 验收** —— 约 20 分钟,不需要会编程,但能把最大的空白变成实测
- 🐛 **发现问题** —— 尤其 Windows 真机行为,那是最缺的数据
- 🎨 **改进界面** —— 「文案难懂」「布局错乱」不会让任何断言变红,需要人眼
- 📦 **加场景包** —— 写一个 YAML + 一个 schema,契约套件自动验证
- 🧩 **装第三方功能** —— 应用里「换一个功能 → 看看有什么可装的」;索引目前是空的,[提交第一个包](./registry/README.md)
- 📖 **翻译** —— 界面目前是中文,英文版在推进

★ 第一次来?先看 [10 分钟上手](./docs/ONBOARDING.md),再从 [good first issues](./docs/good-first-issues.md) 挑一个。

见 [`CONTRIBUTING.md`](./CONTRIBUTING.md) ·
[社区行为准则](./.github/CODE_OF_CONDUCT.md) ·
[项目治理](./.github/GOVERNANCE.md)。

---

## 许可

项目代码:[**MIT**](./LICENSE)。第三方组件(llama.cpp MIT、Qwen 模型 Apache-2.0 等)各有自己的许可,见 [`NOTICE`](./NOTICE)。

> 注:本项目代码改为 MIT,不影响所下载模型自身的许可 —— Qwen3.5 模型仍是 Apache-2.0,请遵守其条款。

---

## ★ Star 历史

[![Star History Chart](https://api.star-history.com/svg?repos=ssinder/local-ai-assistant&type=Date)](https://star-history.com/#ssinder/local-ai-assistant&Date)

---

<div align="center">

**如果这个项目帮你省了时间,给个 star 就是对作者最大的鼓励。**

⭐ 也欢迎把它推荐给需要处理敏感文档的朋友 —— 这正是它存在的理由。

</div>
