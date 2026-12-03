---
title: 参与贡献
---

# 参与贡献

> 这个项目有一条不成文的规矩：**先证明它真的能跑，再谈它应该长什么样。**

## 开始前

1. 先按[快速开始](/guide/getting-started)跑通一次。
   **跑不通就先开 issue** —— 那正是最有价值的贡献。
2. 读[为什么这样设计](/guide/design)，理解为什么是「确定性流程 + 受限模型节点」而不是自主 Agent。
3. 确认你的改动落在下面哪一类，不同类别要求不同。

## 三类贡献及各自要求

### 1. 报告问题（最欢迎）

开 issue 时请给出：

- 你的平台 / 内存 / 显卡 / 模型档位
- 复现步骤（做了什么、填了什么）
- 实际看到的现象 + 期望的现象
- 用量统计里对应的 `errorCode`（如果有的话）

**「我在 Windows 8GB 核显上试了」本身就是高价值报告** ——
平台覆盖是当前最大的空白。

::: tip 最省事的贴法
```bash
python3 scripts/diagnose.py --markdown
```
它只采集数值与版本，**不含路径、不含文件内容** —— 可以放心贴进公开 issue。
:::

### 2. 文档改进

拼写、措辞、例子、排障条目都欢迎直接 PR。不需要 issue 预审。

唯一要求：**不要写你没验证过的数字**。
本项目从不承诺精确 tok/s，因为作者没在用户机器上测过。

### 3. 加一个场景包

这是本项目最主要的扩展点。详见[新增一个场景包](/guide/authoring)。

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

套件会检查：加载成功、**声明 ↔ 步骤 ↔ 产出物三者对得上**、
没有「声明了却没人产出」的死声明、每个输入都有界面入口、
步骤都有中文名、界面文案没有技术术语、**排除类约束不许恒成立**。

→ 加场景的测试成本从「写 400 行复制粘贴」降到「写 30 行声明」。

::: warning 每个新场景都必须碰一遍引擎的边界路径
第二个场景（合同审查）此前撞出 10 个缺陷，
原因是第一个场景（简历改写）**恰好避开了所有边界**：
对象传参、根数组输出、branch 跳转、嵌套路径 —— 一个都没碰到。

→ 引擎宣称的这些能力「从没有被真实验证过」。
→ **新增场景的价值之一，就是用真实任务替引擎做回归测试。**
:::

## 开发环境

```bash
cd app
npm install
npm test              # 全量前端测试链（84 段）
npm run typecheck     # 真实类型检查（tsc --noEmit）

cd src-tauri
export PATH="$HOME/.cargo/bin:$PATH"
cargo test --lib      # 全量 Rust 单测
```

**Node.js 需要 22.6+**（用到了 `--experimental-strip-types` 和 type-only import）。

### 为什么 Rust 要 1.90+

这个数字不是拍脑袋定的，是**实测出来的** —— 照着 CI 的失败日志一步步降级试出来的：

| 版本 | 结果 |
|---|---|
| 1.77 | ❌ `feature edition2024 is required`（`icu_locale_core` 要 edition2024） |
| 1.85 | ❌ `uuid@1.29.0 requires rustc 1.89.0`、`time@0.1.9 requires rustc 1.88.0` |
| 1.89 | ❌ `tauri-utils@2.10.2 requires rustc 1.90` |
| **1.90** | ✅ **编译通过** |

> **不要把它改回 1.77** —— 那会让 CI 在 `cargo build` 阶段挂掉，
> 而且报错信息（"feature edition2024 is required"）**完全看不出是版本问题**。

## 提交 PR

用仓库里的 PR 模板，它会提醒你检查这几项：

- [ ] `npm test` 通过
- [ ] `npm run typecheck` 通过（**真实类型检查**，不是只转译）
- [ ] 改了 Rust 的话 `cargo test --lib` 通过
- [ ] **没有新增「断言副本」** —— 新测试用 `scripts/test_assert.ts` 的 `check()`
- [ ] 新增/修改的护栏带了**反向验证**
- [ ] 文档里没有写我没验证过的数字

## 我们 review 的是「这件事对不对」

不是「写法和我一不一样」。具体条件见[治理规则](https://github.com/ssinder/local-ai-assistant/blob/main/.github/GOVERNANCE.md)。

### 什么会被要求改

| 你的写法 | 为什么改 |
|---|---|
| 断言写死了实现细节 | 改成断言「意图」；判据要锁定到真相源，不能扫全文 |
| 复制了已有代码 | 用共享模块；仓库里有守卫盯着「新增不许复制」 |
| 注释承诺了实现没有的行为 | 实现它，或者删掉注释 |
| 测试绕过了产品那条路径 | 那测的是「工具能用」，不是「接线对不对」 |

## 最有价值的三种贡献

按「对项目的实际帮助」排序：

1. **🪟 Windows 真机验收** —— 约 20 分钟，不需要会编程，
   但能把本项目最大的空白（8GB 核显只有公式外推）变成实测
2. **📖 文档改进** —— 特别欢迎「哪里看不懂」类反馈
3. **🎨 界面改进** —— 「文案难懂」「布局错乱」不会让任何断言变红，需要人眼

## 行为准则

见[社区行为准则](https://github.com/ssinder/local-ai-assistant/blob/main/.github/CODE_OF_CONDUCT.md)。

一句话版本：**不需要礼貌用语，但请对事不对人** ——
对实现的批评越具体，越有建设性。

## 完整文档

- [开发指南](/dev/development-plan) —— 设计决策与 49 轮迭代的一手记录
- [测试指南](/dev/testing-guide) —— 怎么当用户用一遍 / 怎么跑测试 / 怎么可视化验证界面
- [场景包规范](/guide/authoring) —— 怎么加一个新场景
- [基准摘要](/dev/benchmarks-summary) —— 区分实测 / 外推 / 未验证
