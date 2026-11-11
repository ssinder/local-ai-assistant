# 2026-11-11 · 第二十九轮：`.docx` 论文输入 + 两个「静默失效」缺陷

## 一句话

给论文场景加了 Word 支持，并因此抓出两个**代码存在、逻辑正确、测试全绿，但对目标场景从不生效**的真实缺陷。

---

## 两个真实缺陷（本轮核心）

### 缺陷一：内容守恒护栏对论文润色完全失效

`runner.ts` 的 `checkItemPreserved()` 第一行原本是：

```typescript
if (typeof produced !== 'string') return null
```

而论文润色的 body 产出是**结构化对象** `{润色后正文, 改动类型, 是否涉及数据或引文}` → **护栏一次都没真正拦过东西**。

真机实测表现：最大长度偏离 85%、7 段超限，流程却**正常成功**。

### 缺陷二：聚合工具把全部润色结果丢弃（最严重）

`tools.ts` 的 `assemblePaperTool()` 原本是 `if (typeof v !== 'string') continue` → 每段都被跳过 → **聚合结果全是原文**，而流程正常成功。

> 用户以为润色过了，其实一个字都没改。这是「看起来对但其实错了」的最坏形态。

### 统一修法

新增 `runner.ts` 导出的 `extractProducedText(produced, producedTextField?)`，**一处定义、三处复用**（护栏 / 聚合 / 场景作者）。

提取顺序：① 显式字段 → ② 常见中文字段名 → ③ 对象里**唯一的**字符串 → ④ 本身就是字符串。
**③ 不能用「取第一个字符串」** —— 字段顺序不该决定语义。

聚合另加：「一段都没取到文本 → 显式报错」，绝不能静默产出原文。

---

## 方法论（本轮新增，可复用）

1. **「定义了但不接线」有三种形态**，都不会让测试变红：
   - ① 没人调用它
   - ② 调用了但类型判断让它提前 return（本轮）
   - ③ 测试永远碰不到它

2. **护栏有两道，必须分别测**：YAML `businessRules`（场景作者可见）vs 引擎层 `checkItemPreserved`（不可见）。
   `e2e_paper_negative` 21 项**全部命中前者** → 无法证明后者有效。
   解法：**加载真实场景后剥掉 `businessRules`** → `scripts/test_foreach_guard.ts`（29 项）。

3. **测试自己也会「测错东西」**：测试代码与产品代码用**不同实现**算同一个量 → 最容易藏 bug。
   本轮 `String(obj)` → `"[object Object]"` 造成假红灯；`typeof v === 'string'` 造成永远为真的假断言。
   → 测试必须用与产品**同一个** `extractProducedText`。

4. **断言「该发生什么」，不断言「由谁发生」**：除非「由谁发生」本身是需求。
   （本轮「空正文」被 schema `minLength` 先拦住，比护栏更强，断言「必须由护栏拦」会误判正确实现。）

---

## `.docx` 支持的技术要点

- **`.docx` 是 ZIP 二进制** —— `FileIO.read()`（utf8）会**静默损坏**（非法字节→U+FFFD）。
- 扩展宿主能力 `FileIO.readBinary?(path): Promise<Uint8Array>` —— **可选**，不是必填。
  必填会让纯文本场景实现一个永不调用的方法（死代码比没有更糟）。
- **base64 是 Tauri IPC 传二进制的正确格式**：`Uint8Array` 走 IPC 会变成「对象+键名」。
  TS 侧自实现 `base64ToBytes()`（不用 Buffer / atob）→ 两个宿主行为一致。
- 解析器 `app/src/orchestrator/docx-tools.ts`：**纯函数、0 IO**，可脱离文件系统测试。
- **两条输入路径产出同一种 `PaperParagraph[]`** → foreach 逐段润色、脚本聚合**零改动**。
  「加一种输入格式不该让整条链路变形。」
- 解析坑：`<w:instrText>` 必须跳过（否则冒出 `PAGEREF _Ref123`）；`&amp;` 必须**最后**替换；
  段内要拼接**所有** `<w:t>`（Word 会把一句话拆成多个 run）；判定顺序 caption→heading→reference→body。
- `fflate` 被 Vite 切为独立 chunk 31.80 kB（gzip 12.20 kB）→ 纯文本场景**永不加载**。

---

## 环境事实

- 引擎：`127.0.0.1:8399`（llama-server，key `testkey123`），2B 模型。
- `cargo`/`rustc` 需 `export PATH="$HOME/.cargo/bin:$PATH"`。
- 无 `tsc` → 用 `node --experimental-strip-types ../scripts/typecheck.ts`。
- `scripts/` 在 `app/` 之外 → Node 解析不到 `app/node_modules` → fflate 加载入口必须收敛到 `docx-tools.ts` 的 `getFflate()`。
- `ps aux` 被拒绝 → 用 `lsof -iTCP:8399 -sTCP:LISTEN`。
- **`git stash push --include-untracked` 在本环境是破坏性操作** —— 曾清空工作区且未创建 stash，靠 `git stash pop` 恢复。
  → 任何可能清空工作区的操作前，先提交或先备份。

---

## 本轮验证状态

- ✅ 24 组测试全绿（约 1001 项断言），新增 `test:foreach-guard`
- ✅ `cargo test --lib` 150 passed / 0 failed（新增 2 个二进制读取测试）
- ✅ `vite build` 成功；typecheck 28 文件全过
- ✅ 真机 e2e：`e2e_docx.ts` 22/22、`e2e_paper.ts` 29/29、`e2e_paper_negative.ts` 21/21

---

## 本轮修复的「测试自身缺陷」

`scripts/e2e_docx.ts`：
- §4 用 `String(items[i])` → 对结构化产出得到 `"[object Object]"` → 报假红灯「偏离 85%」
- §3 用 `typeof v === 'string'` → 对结构化产出恒为 false → **该断言从未检查过任何段落**

两处都改为用 `extractProducedText()`，并新增「产出确实被改过」断言
（长度守恒**不能**区分「改得对」与「一个字都没改」—— 后者也满足守恒）。

---

# 第二十九轮（续）：逐段改动溯源报告

## 一句话

论文场景现在除了润色后的论文，还会产出一份**改动报告** —— 逐段列出「哪一段改了什么、原文、改后、改动类型、字数变化」。

## 为什么这是学术场景的硬要求

「每一处改动都要能解释」—— 导师/审稿人问「你这里为什么改了」，必须答得上来。

## ★★★★ 「模型已经产出了，只是没留住」

schema 里本来就有 `改动类型` / `是否涉及数据或引文`，模型也真的填了 →
但聚合时把结构化产出压成纯文本 → **两个字段全丢**。

与本轮前半段的两个缺陷同源（都是「结构化产出被降维成字符串」），但形态不同：
**不是做错了，是做对了但没留下**。

## 设计决策：报告是独立产出物

- ❌ 塞进论文正文 → 破坏论文格式
- ❌ 只在界面显示 → 用户不能单独转给导师
- ✅ 独立文件 → 两个并列，用户可对照

新增工具 `build_change_report` + manifest 两个步骤（`change_report` / `export_report`）。
前端 `ScenarioUiConfig.extraOutputFile` 承载附加产出路径。

## ★★★★★ 又一次「同类概念、两套实现」—— 当场重犯

实现时在 `paper-tools.ts` 里又写了一份取文本逻辑 = 本轮刚批评过的错误。

修法：抽出**零依赖**的 `app/src/orchestrator/produced-text.ts`，三方共用：
- `runner.ts`（护栏）
- `tools.ts`（聚合）
- `paper-tools.ts`（溯源）

★ 为什么不放 `runner.ts`：它是编排层，`paper-tools.ts` 是纯函数层（0 IO）。
后者从前者取函数 → 循环依赖 + 破坏纯函数层可独立测试。

## ★★★★ 「模型自述不可信」再次应验

第一次生成的报告显示「涉及数据的段落：0 段」，而正文明明有 `TM-score 0.92` 和 `12%` ——
因为模型填了「是否涉及数据或引文 = 否」。

修法：判定改用**确定性规则**（`involvesDataOrCitation`：数据型数字 + 引文特征），
模型自述降级为参考；两者不一致时**在报告里明说**。

★ 这个提示反而证明护栏在起作用 —— 数字检查是**无条件**的。

## ★★★★ YAML 规则也能复用共享定义

业务规则用 `new Function` 编译 → **不能 import** → 正则会变成两份实现。

修法：给 `compileRule` 注入 `RULE_SCOPE`，YAML 里调 `extractDataNumbers(...)`。

★ 用**解构**不用 `with`：`with` 在严格模式非法，
`new Function` 的严格性取决于函数体 → 加一句 `'use strict'` 就会让**所有规则集体失效**。

## 白名单机制正确地拦住了我

新增 `build_change_report` 后第一次跑真机 e2e 直接失败：
「步骤「change_report」使用的工具「build_change_report」有外网访问能力」
→ 登记进 `TOOL_NETWORK_SCOPE`（白名单语义：忘了登记 = 默认不安全 = 会被拦住）。

## 新增测试

- `scripts/test_change_report.ts`（40 项）
- `scripts/test_foreach_guard.ts`（29 项）
- e2e_paper 增加「④.5 改动溯源报告」章节（10 项）

## 验证状态（本轮续）

- ✅ 25 组测试全绿
- ✅ 真机 e2e：e2e_paper 39/39（含报告）、e2e_docx 22/22、e2e_paper_negative 21/21
- ✅ `cargo test --lib` 150 passed
- ✅ vite build + typecheck 全过
