---
layout: home
title: 本地 AI 助手
titleTemplate: false
hero:
  name: 本地 AI 助手
  text: 你的文档，一个字节都不出本机
  tagline: >-
    用你电脑上的本地小模型，处理最私人的那几类文档 ——
    简历、论文、合同。没有账号，没有云端，没有 API Key。
  image:
    src: /demo.gif
    alt: 演示：检测配置 → 选场景 → 说出需求 → 拿到结果
  actions:
    - theme: brand
      text: 快速开始
      link: /guide/getting-started
    - theme: alt
      text: 它能做什么
      link: /guide/scenarios
    - theme: alt
      text: GitHub
      link: https://github.com/ssinder/local-ai-assistant

features:
  - title: 数据一步都不出本机
    details: 三条代码级不变量 —— 端点拒绝非回环地址、联网工具加载即失败、本地请求显式绕过系统代理。不是文档里的口号，是可以被审查的代码。
  - title: 数字是程序算的
    details: 票据金额、表格求和、合同里的付款周期与违约金比例，全部由确定性代码计算。同样的输入两次跑，结论必须一样。规则命中的项模型无权改写。
  - title: 加一个场景 = 写一个 YAML
    details: 声明式 manifest，不改核心代码、不用发版。场景包自己声明"我期望什么"，通用契约套件自动遍历验证。
  - title: 8GB 核显也跑得动
    details: 0.8B / 2B / 4B 三档模型，自动检测你的硬件并推荐档位。2B 档在 Apple Silicon 上实测 113 tok/s。
---

<div class="home-extra">

## 为什么要做这个

大多数「本地 AI」项目只是把 API 换成了 `localhost`。这个项目不一样的地方在于：

**模型不控制流程，流程控制模型。**

```
   你的输入
      ↓
┌──────────────┐
│  意图路由    │  说不准就列选项，不乱猜
└──────┬───────┘
       ↓
┌──────────────┐
│  场景 manifest│  ← 声明式。加场景不改核心代码
│  (YAML 声明)  │     流程在编译期就完全确定
└──────┬───────┘
       ↓
┌──────────────┐
│  七道关口    │  预算→设备→预检→步骤预算→schema→合理性→一致性
└──────┬───────┘
       ↓
   产出 + 可核对的运行证据
```

**为什么？** 小模型的协议遵循度是系统性缺陷，不是偶发 bug。
实测：小模型常把工具调用写进 `content` 字段而非原生 `tool_calls`，解析器拿到 `null`。
同一份仓库的调研记录里，BFCL V4 测出 Qwen3-8B 多轮 tool-call 仅 **41.8%**。

> 让一个每三步出错一次的多轮循环控制产品，等于让一个失败率 58% 的程序在跑。
> 固定流程把每一步的正确率锁定在约束解码的确定范围内。

→ 完整设计依据见 [为什么这样设计](/guide/design)

## 说不准的时候，它不会乱猜

上方输入框可以直接说「帮我改简历」「解释一下这个函数」，系统会把你带到对应功能。
**说不准时列出最接近的几个让你点**，而不是随便选一个。

跑完还能接着说 ——「再改一下第二段」，**只重跑那一段**，其余保持原样。

## 边界说在前面

这是设计选择，不是能力不足：

- ❌ **不上传**任何文档内容、文件路径或模型输出
- ❌ **不承诺**在 8GB 机器上跑 70B —— 只推荐这台机器真正跑得动的档位
- ❌ **PDF 必须是「能选中复制文字」的那种** —— 扫描件读不出文字，遇到会**明确告诉你**而不是给你一份空结果

</div>

<style>
.home-extra {
  max-width: 1152px;
  margin: 0 auto;
  padding: 0 24px 64px;
}

.home-extra h2 {
  margin-top: 48px;
  margin-bottom: 16px;
  font-size: 24px;
  font-weight: 600;
  letter-spacing: -0.02em;
  border-top: 1px solid var(--vp-c-divider);
  padding-top: 32px;
}

.home-extra pre {
  margin: 16px 0;
}
</style>
