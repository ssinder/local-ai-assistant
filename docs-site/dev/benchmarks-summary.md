---
title: 基准摘要
---

# 可靠性与性能基准（摘要）

> 面向外部读者的一页式摘要。**完整的一手实测记录**（含命令、原始输出、失败案例）在 [`docs/benchmarks.md`](/dev/benchmarks)，那份文档有 6000+ 行。
>
> 口径纪律：**本机实测 / 公式外推 / 未验证** 三类严格分开。我们不承诺精确 tok/s，因为作者没有在你的机器上测过。

---

## 1. 数据可信度分级

| 标记 | 含义 |
|---|---|
| **【实测】** | 在作者机器上跑出来的原始数字，可复现，命令见 `docs/benchmarks.md` 对应章节 |
| **【外推】** | 用实测的「内存带宽 × 模型体积」公式推算到其他机器，**不是目标机实测** |
| **【未验证】** | 明确知道还没有数据 —— 我们主动列出来，不藏 |

---

## 2. 结构化输出可靠性（这是本项目最核心的指标）

小模型做信息抽取时，最常见的问题是「JSON 格式合法但字段语义错位」。我们量化了它，并修好了它。

**2B 模型 · 简历抽取 · 12 字段逐字段断言（N=3 份简历）**

| 方案 | 简历 A | 简历 B | 简历 C |
|---|---|---|---|
| 仅用 JSON Schema（业界常规做法）【实测】 | 5/12 | 9/12 | 9/12 |
| **本项目：把 schema 的 description 注入 prompt** 【实测】 | **11/12** | **11/12** | **12/12** |

> 根因：llama.cpp 把 JSON Schema 转成 GBNF 语法时，`description` 字段被丢弃 —— 模型只看到字段名，看不到「这个字段该填什么」。
> 修复：渲染 prompt 时把描述文字显式注入。
> 完整推导与对照实验：`docs/benchmarks.md` §8（含「无 GBNF 约束结果几乎一致」的衍生验证，证明是 prompt 而非语法在起作用）。

**0.8B 模型**：提升幅度较小（8/12 → 8~10/12）—— 这是模型能力的真实边界，我们不粉饰。见 `docs/benchmarks.md` §8.5。

---

## 3. 推理性能（第四十轮重新实测）

> ★★★ **口径更正（2026-11-21）**：本节原先写的是「8GB 核显笔记本跑 2B Q4 → 17–27 tok/s」，
> 标注为**【外推】**；但 README 把同一个数字写成了「**实测**」——
> **这是文档口径漂移，违反本项目「实测 / 外推 / 未验证严格分开」的纪律。**
> 现已用真机一手数据替换（脚本：`scripts/bench_tiers_real.ts`）。

### 3.1 本机实测（Apple Silicon M4 Pro / 24 GB / Metal GPU / llama.cpp b12038）

| 档位 | 模型 | ctx | 短 prompt 生成速度 | 长 prompt（2595 tok）生成速度 | 长上下文衰减 |
|---|---|---|---|---|---|
| 轻量 | Qwen3.5-0.8B Q4_K_M | 4096 | **175–180 tok/s** | 171–175 tok/s | **−2.5%** |
| 标准 | Qwen3.5-2B Q4_K_M | 8192 | **112–114 tok/s** | 105–111 tok/s | **−2.4%** |
| 增强 | Qwen3.5-4B Q4_K_M | 16384 | **56 tok/s** | 53–54 tok/s | **−4.8%** |

**长 prompt 的首轮处理速度**（无缓存）：0.8B 3394 tok/s ｜ 2B 1453 tok/s ｜ 4B 589 tok/s。

**长上下文衰减**：原先写的「−12.5%（21.29 → 18.64 tok/s）」来自**早期 CPU 路径**的旧测量；
在 GPU 路径下重测，衰减只有 **2.4%–4.8%** —— 因为瓶颈从内存带宽转到了别的环节。

### 3.2 8GB 核显笔记本（目标用户机器）

| 模型 | 生成速度 | 性质 |
|---|---|---|
| 2B Q4 | **17–27 tok/s** | **【外推】** 用内存带宽比公式推算，**非目标机实测** |

**为什么不给精确数字**：主流 Windows 笔记本的内存带宽只有作者机器的 1/4 到 1/7。
「23.7 tok/s」这种数字在没有目标机实测时就是编造。**所以产品里只显示档位名 + 区间。**

> ★★★ **第四十轮已修的对应缺陷**：Windows 侧此前下载的是 `win-cpu-x64`（**纯 CPU**）产物，
> 而界面却显示「Vulkan 计算方式」—— 代码声称 GPU 加速、实际纯 CPU 推理。
> 现已修：产物按后端分发 + 启动前用 `--list-devices` 校验二进制真实能力
> （见 `scripts/setup_sidecar_binaries.py` 与 `sidecar.rs::probe_actual_backends`）。
> ★ **Windows 侧真机 tok/s 仍是【未验证】** —— 需要真实 Windows 机器才能补上这一格。

### 3.3 首 token 延迟（TTFT）——「流畅感」的真实来源

**【实测】** Apple Silicon / 2B 模型：TTFT **≈ 24 ms**（首轮）｜后续请求 **< 5 ms**（缓存命中）。

★ 这是第四十轮引入流式输出的直接依据：
用户不需要等整段生成完才看到反馈 —— **首字几乎立刻出现**。
「流畅」的体感来自**反馈的即时性**，不是总时长。

---

## 4. 离线与隐私不变量（可自检）

这些不是文档承诺，是代码不变量 + 反向测试：

| 不变量 | 实现位置 | 验证方式 |
|---|---|---|
| 模型请求只走回环地址 | `app/src/orchestrator/offline.ts` | `npm run test:offline` |
| 本地请求不被系统代理转发 | `app/src-tauri/src/*.rs` 的 `.no_proxy()` | 同上 |
| local-only 场景含联网工具 → 加载即失败 | 场景加载期 | 同上 |
| 用量日志不落盘内容 / 路径 | `usage_log.rs` + `usage-shape.json` | `cargo test --lib` |

**用量日志真实字节**（由 `cargo test --lib usage_log::tests::print_record_shape_for_docs` 打印）：

```json
{"ts":1794401568,"scenarioId":"resume-rewrite","modelTier":"small","ok":true,
 "errorCode":"","degraded":false,"tokens":2389,"promptTokens":1194,
 "completionTokens":1195,"steps":6,"toolCalls":3,"retries":0,"llmCalls":4,
 "latencyMs":1234,"perTool":{"read_file":1}}
```

没有文档原文、没有文件路径、没有模型输出。自检方法见 [`docs/testing-guide.md`](/dev/testing-guide) §6。

---

## 5. 测试覆盖

| 层 | 规模 | 命令 |
|---|---|---|
| 前端纯逻辑 | 49 组命令 / 1945 项断言 | `npm test` |
| Rust 单元 + 合成设备 | 187 项 | `cargo test --lib` |
| 真机 e2e（正 / 反向 / 稳定性 / 自造素材） | 9 组 | `npm run test:e2e:all`（需先起引擎） |
| **界面可视化**（截图 + 控制台错误） | 2 页 | `npm run shot -- --all` |

**测试纪律**（来自 49 轮迭代中反复踩坑的总结）：

1. 测试通过 ≠ 构建通过 ≠ 产品能跑 —— 三个层次分别验
2. 每道护栏都要用「构造它该拦的输入，看它拦不拦」反向验证 —— 否则「永远绿的假护栏」比没有护栏更危险
3. 测试与产品必须用**同一个实现**算同一个量 —— 曾经 e2e 用 `String(obj)` 得到 `"[object Object]"` 报出假红灯
4. 断言产品不变式，不断言随环境漂移的具体值（例如内存压力百分比会在 20%–48% 波动）

---

## 6. 已知边界（我们不假装这些已经解决）

| 边界 | 状态 |
|---|---|
| Windows 8GB 核显真机 tok/s / GPU_OOM 降级 | **【未验证】** 二进制已备，需真实 Windows 机器 |
| 12 个规划场景中的另外 9 个 | **未实现**；当前只有 3 个 |
| 论文输出 `.docx` 回写 | **未实现**；当前输出 `.txt` |
| 重试成功率统计 | **【未验证】** 待压测 |
| 用户自导入第三方家族模型 | 解析器只覆盖 Qwen 系格式 |

完整风险登记册见 [`docs/development-plan.md`](/dev/development-plan) 的 R1–R85。

---

## 7. 怎么自己复现

```bash
# 1) 结构化输出字段正确率
python3 scripts/bench_field_accuracy.py

# 2) 跨模型对比
python3 scripts/bench_cross_model.py

# 3) 推理速度
python3 scripts/bench_qwen35.py <你的模型.gguf>

# 4) 离线不变量
cd app && npm run test:offline

# 5) 用量日志字节
cd app/src-tauri && export PATH="$HOME/.cargo/bin:$PATH"
cargo test --lib usage_log::tests::print_record_shape_for_docs -- --nocapture
```

所有脚本的模型和路径都从**环境变量或项目相对路径**读取，不依赖作者本机目录。
