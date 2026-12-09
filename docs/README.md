# 文档索引

> 按「**你想干什么**」组织，不是按「文档有什么」组织。
>
> 📖 **在线版本**（带搜索）→ <https://ssinder.github.io/local-ai-assistant/>

---

## 我想用它（使用者）

| 我想 | 看这个 |
|---|---|
| **装起来用起来** | [快速开始](https://ssinder.github.io/local-ai-assistant/guide/getting-started) · [macOS 验收](macos-acceptance.md) · [Windows 验收](windows-acceptance.md) |
| **知道它能做什么** | [场景一览](https://ssinder.github.io/local-ai-assistant/guide/scenarios) |
| **确认它不会泄露我的数据** | [隐私与离线](https://ssinder.github.io/local-ai-assistant/guide/privacy) |
| **确认这台机器跑得动** | [硬件与模型档位](https://ssinder.github.io/local-ai-assistant/guide/tiers) |
| **理解它为什么这么设计** | [为什么这样设计](https://ssinder.github.io/local-ai-assistant/guide/design) |
| **遇到问题** | [测试指南](testing-guide.md) §常见问题 · [开 issue](https://github.com/ssinder/local-ai-assistant/issues/new) |

## 我想参与（贡献者）

| 我想 | 看这个 |
|---|---|
| **我是新人，先看这个** | [10 分钟上手](ONBOARDING.md) ← **从这里开始** |
| **找活干** | [Good First Issues](good-first-issues.md) |
| **加一个新场景** | [场景包编写指南](scenario-authoring.md) |
| **录真实演示** | [录制指南](recording-guide.md) |
| **跑测试 / 加测试** | [测试指南](testing-guide.md) |
| **理解架构约束** | [开发方案](development-plan.md) §1–§3 |
| **看 MCP 接入决策** | [MCP 决策记录](mcp-evaluation.md) |
| **看实测数据** | [基准摘要](benchmarks-summary.md) |
| **了解社区规则** | [贡献指南](../CONTRIBUTING.md) · [行为准则](../.github/CODE_OF_CONDUCT.md) · [治理](../.github/GOVERNANCE.md) |
| **看接下来的计划** | [路线图](../.github/ROADMAP.md) |
| **看万星改造方案** | [改造方案](upgrade-plan.md) ← 现状诊断 + 四条主线 + 验收标准 |

---

## 这个目录里有什么

```
docs/
├── windows-acceptance.md    ← Windows 验收清单（**最高价值**：20 分钟帮我们补最大的空白）
├── testing-guide.md         ← 测试指南（也是排障手册）
├── scenario-authoring.md    ← 场景包编写指南
├── benchmarks-summary.md    ← 基准摘要（一页式，区分实测/外推/未验证）
├── benchmarks.md            ← 完整实测记录（6000+ 行，含失败案例）
│
├── development-plan.md      ← 开发方案 ★ 决策日志，2812 行
├── mcp-evaluation.md        ← MCP 接入决策记录
├── analysis-2026-11-29.md   ← 项目全面分析报告（历史快照）
├── audit-2026-11-27.md      ← 产品审计报告（历史快照）
└── screenshots/             ← 界面截图
```

### ★ 关于带 ★ 的那份

**`development-plan.md` 是给维护者看的决策日志**，不是使用手册。

它记录了每一轮迭代的：设计取舍、踩过的坑、实测数字、待拍板清单。
对外部读者来说它是**噪音** —— 所以：

- 📖 **在线文档站**把它放在「开发者文档」区，不在用户文档首页
- 使用者请看上面的 [「我想用它」](#我想用它使用者)

> 它有长期价值 —— 当你好奇「为什么这个项目要做成这个样子」，
> 那份文档里有全部的推理过程和**踩过的坑的真实记录**。

### 口径纪律

所有文档都遵守同一条规矩：

> **区分「实测」「外推」「未验证」，绝不把外推写成实测。**

例如「8GB Windows 核显跑 2B 是 17–27 tok/s」——
那是**公式外推**，不是实测，所以 README 里明确标注了【外推】。
这也是为什么 [Windows 验收](windows-acceptance.md) 是本项目当前最重要的空白。

---

## 相关链接

- [README（中文）](../README.md) · [README (English)](../README.en.md)
- [文档站](https://ssinder.github.io/local-ai-assistant/)
- [路线图](../.github/ROADMAP.md) · [贡献指南](../CONTRIBUTING.md)
