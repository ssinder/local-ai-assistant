---
title: 新增一个场景包
---

# 如何新增一个场景包

> 场景包是本产品最主要的扩展点：加一个场景**不改核心代码、不发版**。
> 但历史上**每一个新场景都撞出过真实缺陷** —— 所以这不是「填个 YAML」那么简单。

---

## 0. 先读这条铁律

> **每个新场景都必须碰一遍引擎的边界路径。**
>
> 第二个场景（合同审查）此前撞出 10 个缺陷，原因是第一个场景（简历改写）**恰好避开了所有边界**：
> 对象传参、根数组输出、branch 跳转、嵌套路径 —— 一个都没碰到。
> 于是引擎宣称的这些能力「从没有被真实验证过」。
>
> 所以：新增场景的价值之一，就是用真实任务**替引擎做回归测试**。

在动手前先确认你的场景至少覆盖下表中的一条（最好两条）：

| 边界路径 | 已有场景里的例子 |
|---|---|
| 对象类型传参（非字符串） | 论文润色把 `PaperParagraph[]` 传给 foreach |
| 根数组输出（非对象） | 合同审查的条款列表 |
| branch 分支跳转 | 合同审查按风险等级走不同 prompt |
| foreach 循环体 | 论文润色逐段处理 |
| 嵌套路径取值 | `{{steps.x.value.field}}` |
| 部分成功降级 | 撞预算时规则扫描结果仍交付 |

**如果你的场景只是「读文件 → 抽字段 → 输出」，它验证不了任何新东西** —— 可以考虑先做别的场景。

---

## 1. 场景包目录结构

```
app/scenarios/<your-scenario>/
├── manifest.yaml          # 场景声明（唯一入口）
├── prompts/
│   └── your_step.tmpl     # LLM 步骤的 prompt 模板
├── schemas/
│   └── result.json        # JSON Schema（约束解码的唯一事实来源）
└── tools/                 # ★ 第四十二轮新增：场景自带的领域工具
    └── your_tool.ts       #   （不需要就别建这个目录）

app/scenarios/_shared/     # ★ 第四十二轮新增：跨场景共享片段
├── prompts/               #   公共 prompt 片段
└── schemas/               #   公共 schema 片段
```

★ **共享层怎么用**：在 manifest 里写 `_shared/prompts/xxx.tmpl`
  （注意是 `_shared/` 开头，**相对场景根**，不是 `../_shared/`）。
  12 个场景铺开后，公共概念（比如「不要编造」的硬性要求）**只写一份**。

★ **场景自带工具怎么用**：见 §7。

参考现成的四个：

| 场景 | 值得抄的地方 |
|---|---|
| `resume-rewrite` | 最完整：preflight、businessRules、对象传参 |
| `contract-review` | branch 分支、根数组输出、确定性规则扫描 |
| `paper-polish` | foreach 逐段、`.docx` 输入、改动溯源报告 |
| `_demo-invoice` | ★ 第四十二轮新增：场景自带工具 + 引用共享层 |

---

## 2. manifest.yaml 必填字段（逐条说明）

```yaml
id: your-scenario              # 产品常量，英文短横线，不含用户信息
name: 你的场景                  # 界面显示的中文名
version: 1.0.0
description: 一句话说清做什么，以及「全程本地处理」
icon: resume                   # 复用已有图标名，或先留空
privacy: local-only            # ★ 本地场景必须是这个值；含联网工具会加载即失败

triggers:                      # 用户可能用的说法（含中文 + 英文）
  - 你的场景
  - your scenario

minRamGB: 6                    # 最低内存（按 2B 模型约需 6GB 可用内存标定）
minModelTier: small            # 最低模型档位：tiny / small / medium / large
backends: [cuda, vulkan, metal, cpu]

preflight:                     # ★ 强烈建议填：坏输入会让流程「走完但结果是垃圾」
  minChars: 30
  expectExtensions: [".txt", ".md"]
  expectKeywords: ["关键词一", "关键词二"]

steps:
  - id: read_input
    type: script               # script / llm / branch / foreach
    tool: read_file
    args:
      path: "{{input.file}}"
    permission: read           # ★ 最小权限
    output: raw_text

  - id: extract
    type: llm
    system: 你是一个严格的信息抽取器，只复制原文，不创作。
    prompt_ref: prompts/extract.tmpl
    schema_ref: schemas/result.json
    schema_name: result
    temperature: 0.1
    maxTokens: 1024
    output: result
    businessRules:
      - id: no_fabrication
        description: 抽出的每个字段值都必须能在原文里找到
        check: |
          (value, ctx) => {
            const raw = (ctx && ctx.upstream && ctx.upstream.raw_text) || '';
            // ... 用原文交叉检测，别靠字段间间接推断
            return null;  // null = 通过；字符串 = 错误信息
          }
```

---

## 3. 五条硬约束（违反会静默失效）

1. **`description` 必须注入 prompt**。llama.cpp 把 JSON Schema 转 GBNF 时会丢弃 `description` —— 模型只看字段名不看语义。本项目用 `schema-prompt.ts` 自动注入，但你的 schema 里**每个字段都要写清 description**，否则注入了也是空的。
   *实测：2B 模型简历抽取从 5/12 → 11/12 正确，靠的就是这个。*

2. **业务规则要用原文交叉检测**，不要靠字段之间的间接推断。曾经的规则引用了 schema 里不存在的字段，退化成「非空即通过」，有真实项目的简历反被误杀。

3. **声明了不等于生效了**。新加的字段（如 `minModelTier`）必须确认**有执行代码消费它** —— grep 它会命中执行代码，而不只是 manifest 和类型声明。曾经有约束写了三个月从没生效过，没有任何测试变红。

4. **校验项要双向**。档位太低要警告，档位太高要阻断（后者会让整机卡死，代价大 10 倍）。如果某个校验在别的场景会误伤，用 `sanity.skip` **显式声明**关闭，不要靠自动豁免。

5. **护栏要能被反向验证**。你写的每条 businessRule，都要能构造出一个「它会拦」的输入来测试。拦不住的规则等于没有 —— 而且比没有更危险（会给人虚假的安全感）。

---

## 4. ★ 测试要求（第五十轮重大简化）

### 4.1 通用契约套件 —— **一个文件就够**

新场景**不需要**再手写 `test_<场景>.ts` / `e2e_<场景>.ts` / `e2e_<场景>_negative.ts` 三套文件。

只需要写一个 **`contract.yaml`**，声明「我期望什么」，通用套件会自动遍历所有场景包验证：

```yaml
# app/scenarios/<场景id>/contract.yaml
expect:
  steps: 5                        # 顶层步骤数
  outputs:
    - name: explanation           # 产出名
      kind: text                  # json | text | docx
      preview: true               # 有没有预览
      file: true                  # 会不会落盘成文件
  inputs:
    - name: file
      type: file                  # file | text | enum
      required: true
  usesForeach: true
  hasBusinessRules: true
  guardMode: none                 # preserve | none | ratio
```

套件会验这些（**全自动**，不需要你写断言）：

| 检查项 | 拦什么 |
|---|---|
| 场景包加载成功 | manifest 语法、严格键校验、离线不变量 |
| **声明 ↔ 步骤 ↔ 产出物三者对得上** | 声明了却没人产出的**死声明** |
| 产出物声明了 `file` → 真有步骤写它 | 界面显示文件名但文件不存在 |
| 每个输入都有类型与 accept | 界面渲染不出来 |
| 每个步骤都有中文 `label` | 界面上显示英文 id |
| 界面文案无技术术语 | 「档位」「token」「后端」这类用户看不懂的词 |
| **排除类约束不许恒成立** | `excludeBackends` 列了全部后端 = 等于没限制 |
| 契约期望值与实际一致 | 场景改了但契约忘更新 |

### 4.2 什么仍然要手写

**真机 e2e 仍然要写**（要真模型、真文件）—— 契约套件验的是「声明是否自洽」，
不是「模型能不能真跑通」。参考 `scripts/e2e_code_explain.ts`：
它同时做了一件更重要的事 —— **判决性实验**（关掉护栏 → 验证护栏真的会拦）。

### 4.3 判决性实验的硬要求

任何新增的护栏/规则，都要有这么一条测试：

> **同一输入，两种配置，不同结果**，且差异**只能**由该机制解释。

只断言「跑通了」证明不了开关有效。

---

## 4.4 ★ 会话投影：让「第二段」能被指代（第五十轮新增）

用户跑完一次后会说「再改一下第二段」。要让这句话能被理解，场景包声明自己的**可指代单元**：

```yaml
session:
  from: chunk_explanations   # 从哪个产出物取（可以不在 outputs[] 里）
  path: chunks               # 取它的哪个字段（缺省 = 产出物本身是数组）
  titleField: 解释           # 每个单元的标题字段
  unitNoun: 块               # 量词（默认「段」）
```

- `from` 可以指向**中间产出**（不在 `outputs[]` 里）——
  「界面显示什么」与「能被指代什么」是**两个不同的集合**。
- `unitNoun` 由场景声明 —— 只有场景知道自己的单元叫「段」还是「块」。
- 缺省 = 声明了也没有可指代的单元（如简历场景的产出是一整份结果）。

**隐私**：会话状态**只在内存**，不落盘、不上报、不跨会话。

---

## 5. ★ 场景自带工具（第四十二轮新增）

**问题**：以前「每加一个场景特有能力都要改引擎源码」——
工具表 `BUILTIN_TOOLS` 里 9 个工具有 7 个是领域专用（合同/论文），
全部硬编码在引擎里。12 个场景 = 12 次改引擎。

**现在**：场景包可以带自己的工具。

```yaml
# manifest.yaml
tools:
  - name: split_invoice        # manifest 里 `tool:` 引用的名字
    module: tools/split.ts     # 相对场景目录的模块路径
    export: splitInvoice       # 模块里导出的函数名
    network: none              # ★ 网络能力声明
```

```typescript
// tools/split.ts
export function splitInvoice(text: string): string[] { /* ... */ }

// 工具形态：与平台的 ScriptTool 契约一致
export const splitInvoiceTool = async (args: Record<string, unknown>) => {
  return { rows: splitInvoice(String(args['text'] ?? '')) }
}
```

### 三条纪律

| 纪律 | 原因 |
|---|---|
| **网络能力必须显式声明** | 不写 `network` → 视为 `network`（最危险）→ `local-only` 场景**加载失败**。白名单语义：忘了声明会被拦住，而不是偷偷联网 |
| **不能与平台工具重名** | 否则场景可以起名叫 `read_file` 的工具，而离线校验按**名字**判定 → 冒充安全工具 |
| **只能用 `ctx.io` 触达文件** | → 权限**自动**落在 Rust 的 `perms.check()` 之内（场景工具绕不过授权） |

### ★★ 共享能力：`_shared/` 与引擎的公共模块（第三十七轮新增）

★★★ **什么时候该共享，什么时候不该** —— 这是本项目最反复出现的判断：

| 情况 | 该怎么办 | 例子 |
|---|---|---|
| **同一份语义写了好几遍** | ★ **收敛到一处** | 「数字必须原样保留」曾写了 5 遍，判据各不相同 |
| **语义本身是场景特有的** | ★ **留在场景里** | 「邮件的落款长什么样」只有邮件场景知道 |
| **同一类操作，不同场景判据不同** | ★ **共享底层，各选档位** | 数字校验的「严格 / 宽松 / 全校验」三档 |

★ 判据一句话：**共享「事实」，不共享「判断」。**

#### ① 引擎层的公共纯函数（可 import）

`app/src/orchestrator/numbers.ts` 提供了**共享的数字规则库**：

```typescript
import {
  extractNumbers,          // 提取数字（千分位规范化）
  isMeaningfulNumber,      // 这个数字值得校验吗（严格档）
  isLooseNumber,           // 小于 100 的整数 → 编号/月份/序号
  findMissingNumbers,      // 输出**少了**原文哪些数字（防漏译/防改动）
  findExtraNumbers,        // 输出**多了**原文哪些数字（防编造）
  findExtraNumbersLoose,   // 同上，宽松档
  findExtraNumbersLooseNumeric, // 同上 + 数值精确匹配
  withThousands,           // 1280 → 1,280
} from '../../../src/orchestrator/numbers.ts'
```

★ 场景工具是**动态 import 绝对路径**加载的 → 内部可以再 import 引擎层模块
  （相对路径从 `scenarios/<id>/tools/` 出发是 `../../src/...`）。

#### ② 业务规则里用注入的共享函数（不能 import）

★★ **业务规则是用 `new Function` 编译的 → 它不能 import**（语言限制）。
  → 共享函数必须**注入**到规则的作用域：

```yaml
businessRules:
  - id: numbers_preserved
    description: 原文里的数字必须出现在译文里
    check: |
      (value, ctx) => {
        const chunk = ctx.upstream['chunk'];
        if (!chunk) return null;
        // ★★ findMissingNumbers 是**注入**进来的，直接调
        const missing = findMissingNumbers(chunk['text'], value['译文']);
        if (missing.length === 0) return null;
        return '译文里少了这些数字：' + missing.join('、');
      }
```

★★ **注入是自动的** —— 引擎从 `RULE_SCOPE` 生成解构列表，
  所以你**加了新函数不需要改引擎**。

★★ 守卫（第三十七轮）：**场景规则里不许再手写数字提取正则**
  → 有人再写一份 → 契约套件立刻抓到。

### 场景工具拿到的 `ctx`

```typescript
interface ScriptToolContext {
  grantedPaths: string[]      // 已授权目录
  io: FileIO                  // ★ 唯一 IO 通道（读/写/大小/二进制）
  confirm?: (q, opts) => Promise<string>   // 需要用户确认
  onProgress?: (msg, detail?) => void
}
```

★ **不要绕过 `ctx.io` 直接用 `node:fs`** ——
那会绕过 Rust 的授权检查，且在 WebView 里根本不存在。

---

## 6. ★ 场景能力声明（第四十二轮新增）

**问题**：以前前端 `main.ts` 里有 4 处 if/else 硬编码「这个场景要什么输入」，
`index.html` 还要手写面板 → **加一个场景要改 6 个文件**。

**现在**：在 manifest 里声明。

```yaml
inputs:
  - name: file
    type: file          # file | text
    label: 简历文件
    required: true
    accept: [".txt", ".md", ".docx"]
  - name: target_role
    type: text
    label: 你想投什么岗位
    required: true
    placeholder: 例如：后端开发工程师

outputs:
  - name: rewritten      # ★ 必须与某步骤的 output: 对上
    label: 改写完成，结果已保存到：
    file: 简历改写结果.json
    kind: json           # json | text | docx
```

★ **加载期会校验**：
1. `outputs[].name` 必须与某个步骤的 `output:` 对上 ——
   否则前端会去取一个**永远不存在**的产出 → 界面永远空白
2. `inputs[].name` 不能重复、type 只能是 `file` / `text`

---

## 7. ★ 界面声明：你的场景长什么样（第四十三轮新增）

**问题**：以前 tab 叫什么、按钮写什么、输入表单长什么样、
「会做什么/不会做什么」怎么写 —— 全都写死在前端，
加一个场景要改 6 个文件。

**现在**：都在 manifest 里声明。

```yaml
ui:
  tab: 审合同                    # tab 上的短名（2-4 字最好）
  title: 审查你的合同             # 卡片标题
  runLabel: 开始审查              # 运行按钮
  intro: 按条款逐条看，用固定的数值规则扫描常见风险。
  detailsTitle: 详细说明：规则怎么算、结论怎么核对
  details: |
    **不会做什么：**不改你的合同原文、不替你改条款、不编造原文里没有的条款。

    **这不是法律意见**：重大合同请找执业律师复核。

capabilities:
  - kind: does
    text: 按条款逐条看，扫描常见风险并给出谈判建议
  - kind: not
    text: 不改你的合同原文、不替你改条款、不编造条款
  - kind: guard
    text: 规则命中的风险一定出现，模型判定会标注理由让你核对
```

### `capabilities` 三种语义

| kind | 界面上的标签 | 用来写什么 |
|---|---|---|
| `does` | 会做（绿框） | 这个工具**会**做什么 |
| `not` | 不会做（红框） | 这个工具**绝对不会**做什么（用户最关心的） |
| `guard` | 有护栏（蓝框） | 出了错会被**怎么拦下来** |

★ 每条**一句话**（10-18 字最好）——
  三行能一眼扫完，一段话不能。

### `details` 支持的 Markdown

只有三种：`**粗体**`、`` `代码` ``、空行分段。
→ 场景作者不必学 Markdown 全家桶。

★ 详细的说明默认**折叠** ——
  想要的用户能点开，不想看的人零视觉成本。

### `inputs` 五种类型

```yaml
inputs:
  - name: file
    type: file              # 选文件
    label: 合同文件
    required: true
    accept: [".txt", ".md"]  # 接受的扩展名
    hint: 支持纯文本合同（.txt / .md）。

  - name: files
    type: files             # ★ 选**多个**文件（第三十六轮新增）
    label: 票据文件
    required: true
    accept: [".txt", ".csv"]

  - name: target_role
    type: text              # 填文本
    label: 你想投什么岗位
    required: true
    placeholder: 例如：后端开发工程师

  - name: out_dir
    type: dir               # ★ 选**文件夹**（第三十六轮新增）
    label: 结果保存到
    required: true

  - name: mode
    type: enum              # 从固定选项里选
    label: 润色力度
    default: balanced
    choices:
      - value: conservative
        label: 保守（只改明显的问题）
      - value: balanced
        label: 均衡（推荐）
```

★ **约定**：
  - 类型为 `file` 的字段就是**源文件** ——
    产出物会写在这个文件所在目录的「输出」子目录里。
  - 类型为 `files` 的字段是**多个源文件** ——
    产出物写在**第一个文件**所在目录的「输出」子目录里。
  - ★★ **纯文本场景（没有文件）必须声明一个 `dir` 字段** ——
    否则**跑不起来**（实测：`buildScenarioInputs` 原本「没有 file 字段就 return null」，
    按钮都是灰的）。`dir` 就是「结果保存到哪」。

★ **界面措辞的一致性**（第三十七轮加的守卫）：
  文件类输入的 `label` 统一用「**XX文件**」（合同文件 / 简历文件 / 文档文件…）。
  → 用户在场景之间切换时，同一个控件不该换三种叫法。
  → 唯一的例外是**明确的内容类型**（如「会议转写」）。

---

## 7.5 ★ 步骤要写中文名（第四十七轮新增）

**问题**：以前步骤的中文名写在**引擎**的 `STEP_LABELS` 表里 ——
那张表**漏了 12 个步骤** → 界面上直接显示英文 id（`read_doc` / `split_chunks`…）。

**现在**：步骤自己声明。

```yaml
steps:
  - id: read_doc
    label: 读取文档            # ★ 界面上显示「正在读取文档…」
    type: script
    tool: read_file
    args: { path: "{{input.file}}" }

  - id: translate_segments
    label: 逐段翻译
    type: foreach
    items: chunks.value.chunks
    itemVar: chunk
    body:
      - id: translate_one
        label: 翻译这一段       # ★ 循环体里的步骤也要写
        type: llm
        ...
```

★★★ **三个纪律**：

1. ★ **每个步骤都要写 `label`** ——
   漏了就会退回引擎的兜底表，而那张表**不完整**（历史上就漏过 12 个）。
2. ★ **循环体里的步骤也要写** —— `foreach.body[]` 里的步骤同样会显示在进度里。
3. ★ `label` 是**给用户看的**，不是 id 的翻译 ——
   写「读取文档」而不是「read_doc 的中文」。

> ★ 兜底顺序：**场景包声明 → 引擎表 → 步骤 id 本身**。
> 前两层都没有才显示英文 id。

---

## 7.6 ★★ 界面文案要「一眼看懂」（第四十九轮新增）

**产品原则**：界面里不出现普通用户看不懂的词。

| 你会看到 | 而不是 |
|---|---|
| ✓ 这台电脑跑得动，处理速度正常。 | 内存 16 GB / 推荐档位 / 计算方式 |
| 已为你选好 · 速度与质量均衡 | `qwen3.5-4b-q4km.gguf` |
| 轻巧 · 速度较快 | 2b · q4km · 量化 |
| Word 文件 | 纯文本 / Markdown / .docx |
| 有 2 次处理量太大，被自动缩短了 | 撞预算 2 次 |

### 判据三问

① 用户能据此做决定吗？② 用户能理解吗？③ 它服务于用户当前要做的事吗？
→ **三条都否定的信息删掉**（不是折叠 —— 折叠仍是认知负担）。

### 你在 manifest 里要遵守的

```yaml
ui:
  tab: 审合同
  title: 审查你的合同
  intro: 按条款逐条看，用固定的数值规则扫描常见风险。
  # ★ 输入说明不要用格式术语
  inputs:
    - name: file
      label: 合同文件
      accept: ['.docx', '.txt', '.md']
      # ★ hint 用用户熟悉的说法
      hint: 可以用 Word 文件，也可以用文本文件。合同会用「第 X 条」切开逐条看。
```

★★ **注意**：`accept` 里写的是**扩展名**（`.docx`）—— 那是**程序判定用的**，不用改；
但**给用户看的** `hint` / `label` / `intro` / `capabilities[].text` 都要是人话。

### ★★ 有守卫会拦你

`scripts/test_round49_plain_language.ts` 会扫所有场景的 `hint` ——
出现「纯文本」「Markdown」「.docx」这类词会**测试变红**。

---

## 8. ★ 场景自带工具的产出形态（第四十五轮新增）

**问题**：平台工具 `assemblePaperTool` 返回**纯字符串**，
但我第一次写的 `assembleTranslationTool` 返回了 `{ text: '...' }`
→ manifest 里整串占位符被 `stringify()` → **产出文件里是一段 JSON 而不是译文**。

**规则**：

| 场景 | 返回什么 |
|---|---|
| 「产出物就是一段文本」 | **纯字符串**（`return assemble(...)`） |
| 「产出物是结构化对象」 | 对象（前端按契约取字段） |

**判据：看同类工具怎么返回，不要自己发明形态。**

★ 真机 e2e 才能抓到这类问题 ——
  单测只断言纯函数，不断言「产出文件里是纯文本」。

### ★ 场景自带工具的三条纪律

| 纪律 | 原因 |
|---|---|
| **网络能力必须显式声明** | 不写 `network` → 视为 `network`（最危险）→ `local-only` 场景**加载失败** |
| **不能与平台工具重名** | 否则场景可以起名叫 `read_file` 的工具，而离线校验按**名字**判定 → 冒充安全工具 |
| **只能用 `ctx.io` 触达文件** | → 权限**自动**落在 Rust 的 `perms.check()` 之内（场景工具绕不过授权） |

---

## 9. 当前限制：只接受内置场景 PR

第三方**运行时**场景包尚未开放，原因是 `manifest-loader.ts` 用 `new Function` 编译 YAML 里的 `businessRules.check` —— 它能访问宿主全局对象。

在换成隔离执行（QuickJS / Worker）之前：

- ❌ 不接受「用户运行时自行加载的场景包」
- ✅ 接受「经过审查、随项目发版」的内置场景 PR

这是安全边界，不是流程偏好。详见 [`SECURITY.md`](https://github.com/ssinder/local-ai-assistant/blob/main/SECURITY.md)。

### 9.1 ★★ `triggers` 现在是**真能力**，不是装饰（第五十轮新增）

你的场景会被一个**意图入口**接住 —— 用户在上面输入一句话，系统据此选场景。

```yaml
triggers:
  - 解释代码
  - 看代码
  - 解释一下这个函数    # ★ 口语说法也要覆盖
  - explain code
```

★★ 三条纪律：

1. **触发词现在真的被消费**（第五十轮之前是**零消费**的空承诺）。
2. **必须覆盖口语说法** —— 用户不会说「解释代码」，会说「这段代码在干嘛」。
   实测：加了口语触发词后，选对率从 **92% → 100%**。
3. **不确定时不猜** —— 关键词层没命中就**回落**（列候选让用户点），
   **绝不**硬选一个最像的。误选（用户进了错场景）比不选危险得多。

★ 判定标准：写完触发词后跑 `npm run test:intent-corpus`，
它会用真实语料检查「明确意图选对率 = 100%」且「零误选」。

### 9.2 ★ 排除类约束不许恒成立

```yaml
excludeBackends: [cpu]      # ✓ 真约束
excludeBackends: [cuda, vulkan, metal, cpu]   # ✗ 等于没限制
```

**排除**语义（不是「允许」语义）—— 因为「允许列表」的默认值含全部后端 = 恒成立 = 空承诺。
契约套件会抓这一条。


---

## 10. 提交流程

1. 先在 issue 里说清楚：场景做什么、覆盖哪条边界路径、为什么值得加
2. 讨论通过后按上面的结构实现
3. 本地跑完整测试链（`npm test` + `cargo test --lib`）
4. 开 PR，说明测试覆盖了哪些边界路径
