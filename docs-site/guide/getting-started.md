---
title: 快速开始
---

# 快速开始

两种方式：**装现成的包**（推荐）或**跑源码**。

## 方式 A：桌面应用

1. 从 [Releases](https://github.com/ssinder/local-ai-assistant/releases) 下载对应平台的安装包
2. 打开 → 点「**检测我的电脑并自动配置**」
3. 选一个放模型的文件夹 → 点「**一键下载推荐模型**」（约 1.28GB，带 SHA-256 校验与断点续传）
4. 点「开始使用」→ 选场景、填输入

> **模型下载是离线边界表里如实标注的唯一联网步骤。**
> 权重来自 HuggingFace，**不上传任何文档内容**。

### 各平台现状

| 平台 | 状态 |
|---|---|
| macOS arm64 (Apple Silicon) | ✅ **真机验证** |
| macOS Intel | ⚠️ 构建队列紧张，可能缺席某个 Release |
| Windows x64 / 核显 | ⚠️ 二进制已备，**真机验收进行中** —— [你能帮忙](https://github.com/ssinder/local-ai-assistant/issues/new?template=windows_acceptance.yml) |
| Linux | ⚠️ 未验证 |

::: tip 你的机器是 Windows？
本项目的核心主张「8GB 核显也能跑」目前只有**公式外推**，没有实测 —— 而中国 65–80% 的 PC 是纯核显。

**你有一台 Windows 电脑就能帮忙，约 20 分钟，不需要会编程。**
详见 [Windows 验收清单](/guide/windows-acceptance)。

## 方式 B：源码运行

```bash
# 1. 运行时二进制（~40MB，按平台自动下载）
python3 scripts/setup_sidecar_binaries.py

# 2. 模型（1.28GB，自动校验 SHA-256）
python3 scripts/fetch_model.py Qwen/Qwen3.5-2B-GGUF qwen3.5-2b-q4km.gguf ./models/

# 3. 启动
cd app && npm install && npm run tauri dev
```

> 需要 **Node.js 22.6+**（用到了 `--experimental-strip-types`）。
> 完整流程与验收清单见[测试指南](/dev/testing-guide)。

## 最低配置

| 档位 | 内存 | 推荐模型 | 磁盘占用 | 体验 |
|---|---|---|---|---|
| 最小 | 4 GB | Qwen3.5-0.8B Q4_K_M | ~532 MB | 能用，偏慢 |
| **推荐** | **8 GB** | **Qwen3.5-2B Q4_K_M** | **~1.28 GB** | **流畅** |
| 舒适 | 16 GB+ | Qwen3.5-4B Q4_K_M | ~2.74 GB | 更准 |

### 速度口径

作者机器（Apple Silicon M4 Pro / 24GB / Metal GPU）**实测**：

| 档位 | tok/s | 首 token 延迟 |
|---|---|---|
| 0.8B | ≈ 180 | ≈ 24ms |
| **2B** | **≈ 113** | ≈ 24ms |
| 4B | ≈ 56 | ≈ 24ms |

> ⚠️ 8GB **Windows** 核显笔记本跑 2B 的 17–27 tok/s 是**【外推】**，不是实测。
> 产品界面只显示档位名 + 区间，不承诺精确数字。

::: warning 「下载体积」≠「运行内存」
4B 模型磁盘 2.74GB，**常驻内存约 3.5GB**。
:::

完整口径与逐条标注见[基准摘要](/dev/benchmarks-summary)。

## 第一次用，建议这样试

1. **先跑「邮件润色」** —— 输入最短、反馈最快、最能建立信任
2. 再跑「审合同」—— 能看到"规则命中的风险一定出现"这个设计
3. 最后试「润论文」—— 观察它给出的**逐段改动报告**，那是这个项目做得最细的地方

> 选「通用处理」之前，先确认上面这些场景真的不覆盖你的需求 —— 垂直场景永远更可靠、产出更结构化。
> 详见[通用处理](/guide/generic)。

## 遇到问题

| 现象 | 去哪看 |
|---|---|
| 界面报错 | 展开结果区下面的「**本次运行诊断**」面板，里面有结构化错误码 |
| 不知道能不能跑 | 跑 `python3 scripts/diagnose.py --markdown` —— 只采集数值与版本，不含路径 |
| 界面长这样对吗 | 看[测试指南](/dev/testing-guide)里的可视化验证章节 |
| 想报 bug | [开 issue](https://github.com/ssinder/local-ai-assistant/issues/new?template=bug_report.yml) |

::: tip 一句话自证
```bash
python3 scripts/diagnose.py --markdown
```
这条命令**只读数值和版本号**，不含路径、不含文件内容 —— 可以放心贴进公开 issue。
:::
