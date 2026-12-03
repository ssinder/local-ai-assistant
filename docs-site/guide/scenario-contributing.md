---
title: 加一个场景包（社区投稿）
---

# ★ 加一个场景包（社区投稿指南）

> 面向**第一次给本项目提交场景包**的人。
> 目标：**10 分钟内**提交一个可用场景包，不需要会编程。
>
> 想了解引擎内部（分支语义、foreach 边界、预算模型）→ 看
> [场景包规范](/guide/authoring)（那是给内部开发者的）。

---

## 0. 先看一分钟

一个场景包 = 一个文件夹，里面三个文件：

```
app/scenarios/my-scenario/
├── manifest.yaml      ← 这个场景是什么、要什么输入、产出什么、每步怎么跑
├── schemas/
│   └── result.json    ← 让模型输出固定结构的「表格」
└── contract.yaml      ← 我期望产出什么（= 免写测试的关键）
```

**★ 你不用写测试。** `contract.yaml` 里的声明会被通用契约套件自动验证。

---

## 1. 生成骨架

```bash
cd app
npm run scenario:new -- my-scenario
```

它会创建上面那三个文件，**并且开箱就能通过校验**（你只需要改内容，不用修结构）。

---

## 2. 改三处

### 2.1 `manifest.yaml` —— 场景是什么

```yaml
id: my-scenario              # 与目录名一致
name: 我的场景               # 界面上显示的名字
version: 1.0.0
description: 一句话说明这个场景做什么
privacy: local-only          # 数据不出本机

triggers:                    # 用户输入里出现这些词就路由到你的场景
  - 我的场景
  - 帮我处理

minRamGB: 6                  # 最低内存要求
minModelTier: small          # 最低模型档位（tiny/small/medium/large）

ui:
  tab: 我的场景
  title: 我的场景
  runLabel: 开始
  intro: 用一句普通话说清楚这个场景做什么。
  detailsTitle: 详细说明
  details: |
    **不会做什么：**这里写清楚边界。

inputs:                      # 要用户提供什么
  - name: file
    type: file               # file / files / text / select
    label: 要处理的文件
    required: true
    accept: [".txt", ".md"]  # ★ 必须与 preflight.expectExtensions 一致
    hint: 可以用文本文件或 Markdown 文件。

outputs:                     # 产出什么
  - name: report
    role: primary
    label: 处理完成，结果已保存到：
    file: my-scenario-结果.md
    kind: text               # text / json / markdown / diff
    preview: text            # changes / contract-report / translate / text / generic
    previewTitle: 结果速览

capabilities:                # 让用户一眼看出你会做什么、不会做什么
  - kind: does               # does / not / guard
    text: 说明这个场景会做什么
  - kind: not
    text: 说明这个场景不会做什么
  - kind: guard
    text: 说明有什么保障

steps:                       # 每一步怎么跑
  - id: read_doc
    type: script             # script / llm / branch / foreach
    label: 读取文件
    tool: read_file
    args:
      path: '{{input.file}}'
    output: raw_text

  - id: analyze
    type: llm
    label: 分析内容
    system: |
      你是一个严谨的助手。只依据用户提供的原文作答，不要编造原文中没有的信息。
    user: |
      请分析以下内容：

      {{upstream.raw_text}}

      按 schema 要求的结构输出。
    schema: schemas/result.json
    output: report
```

**★ 四种步骤类型怎么选：**

| 类型 | 什么时候用 | 特点 |
|---|---|---|
| `script` | 读文件、算数字、抽字段 | **程序算的，结果可复现** |
| `llm` | 需要理解和改写 | 必须给 `schema` 约束输出 |
| `branch` | 按上一步的结果走不同路径 | 判定依据是**结构化输出**，不是模型自由发挥 |
| `foreach` | 对数组里每一项做同样的事 | 如「逐段翻译」 |

**★ 模板变量：**

| 写法 | 指向 |
|---|---|
| `{{input.file}}` | 用户填的输入 |
| `{{upstream.raw_text}}` | 上一步的产出（`raw_text` 是那一步的 `output`） |

### 2.2 `schemas/result.json` —— 让模型的输出有固定结构

```json
{
  "type": "object",
  "additionalProperties": false,
  "required": ["summary", "items"],
  "properties": {
    "summary": { "type": "string", "description": "一句话结论", "minLength": 1 },
    "items": {
      "type": "array",
      "description": "逐项结果",
      "items": {
        "type": "object",
        "additionalProperties": false,
        "required": ["title", "detail"],
        "properties": {
          "title": { "type": "string", "description": "标题", "minLength": 1 },
          "detail": { "type": "string", "description": "说明" }
        }
      }
    }
  }
}
```

**★ 为什么要写 schema：** 小模型不写约束就会自由发挥 —— 同一份输入跑两次，
结果可能不一样。约束解码能把它锁死在结构里。

**★ `minLength: 1` 别省。** 空字符串通常是模型编不出来时硬凑的，
加上它能挡住「语法合法但内容全空」的结果。

### 2.3 `contract.yaml` —— 我期望什么（= 免写测试）

```yaml
expect:
  steps: 2                      # 步骤数（不含 foreach body 里的）

  outputs:
    - name: report              # 必须与某一步的 output 对得上
      kind: text
      preview: true
      file: true

  inputs:
    - name: file                # 必须与 manifest 的 inputs 对得上
      type: file
      required: true

  usesForeach: false
  hasBusinessRules: false
```

---

## 3. 自查

```bash
npm run scenario:check -- my-scenario
```

输出像这样：

```
场景包校验：my-scenario
  ✓ 全部通过
  —— 0 个错误，0 个提醒
```

有错时会指出**哪个文件、什么问题、怎么改**：

```
  ✗ my-scenario/manifest.yaml
      场景清单有无法识别的字段: ...
      - 「budgets」—— 你是想写「budget」吗?
      → 拼错的配置项会被**静默忽略**，看起来配了、实际没生效。
```

---

## 4. 提 PR

推送你的分支、开 PR，描述里说明：

1. **这个场景解决什么问题**（一句话）
2. **碰了哪些引擎边界**（对象传参 / 根数组输出 / branch / 嵌套路径 / foreach）
3. **哪些数字是程序算的**（如果有）—— 这是本项目的核心主张之一

---

## 5. ★ 什么不能写

场景包有**两个代码执行入口**，外部贡献**不接受**这两个：

| 不能写 | 因为 |
|---|---|
| `businessRules[].check` | 它是一段 JS 源码 → `new Function` 编译 → 能访问宿主全局对象 |
| `tools[]`（场景自带模块） | 动态 `import()` → 同样能访问宿主全局对象 |

**★ 这不是「什么都不许做」** —— 只收**不触发这两个入口**的场景，
安全边界就天然关闭了。

需要业务规则？两个出路：

1. **写成声明式的比较**（不需要 eval）——
   比如「金额必须等于解析出来的合计」可以用 `script` 步骤 + 内置工具算
2. **这个能力该被所有场景共用** → 提成**内置工具**的 PR（走人工审查）

---

## 6. 常见问题

**Q：界面文案要注意什么？**
A：用**普通用户听得懂的话**。「提取关键指标」好过「抽取 metric 字段」。
契约套件会检查界面文案里有没有技术术语。

**Q：`accept` 和 `preflight.expectExtensions` 为什么都要写？**
A：两处是**同一件事的两个真相源**（界面显示什么 / 引擎接受什么）。
不一致会导致「用户选了文件却被界面拒绝」。两处必须一样。

**Q：我的场景需要联网怎么办？**
A：外部场景包**不能联网**。本项目的主张就是「数据一步不出本机」。

**Q：能加一个只有我能用的场景吗？**
A：不能 —— 场景包是随应用分发的，所有用户都会看到。

**Q：`steps` 的字段名是 `user` 还是 `prompt`？**
A：是 `user`。完整字段表见
[`app/scenarios-schema/manifest.schema.json`](https://github.com/ssinder/local-ai-assistant/blob/main/app/scenarios-schema/manifest.schema.json)。

---

**📖 相关**：[场景包规范](/guide/authoring) · [参与贡献](/guide/contributing) · [路线图](/roadmap)
