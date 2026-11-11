# 2026-11-11 工作日志（续）

## 第二十八轮：第三个场景包 —— 论文润色，与引擎的一次「能力升级」

### 本轮起点

承接第二十七轮的待办 **#78 paper-polish 场景包**（其余 10 个场景包未动，#41 Windows 真机按用户指示跳过）。

本轮从「把论文润色拆成引擎步骤」开始，结果发现**引擎缺一种步骤类型** ——
于是本轮不只是「加一个场景」，而是「引擎的一次能力升级 + 6 个真实缺陷 + 一次真实的产品漏洞」。

---

### ★★★★★ 核心方法论 ①：`foreach` 不是优化，是正确性要求

`types.ts` 的 `StepType` 原本只有 `'llm' | 'script' | 'branch'` —— **没有任何一种能表达「对一组元素重复做同一件事」**。

三个排除推理（每一个都排除了「看起来能凑合」的做法）：

1. **不能用 branch 绕** —— branch 是**二选一**，逐段处理是「对 N 个各做一次」；
   而且段落数由**用户的论文**决定，场景包不可能预先知道。
2. **不能靠「一次 LLM 调用输出一个数组」** —— 那正是全文重写的变体，注意力仍散，
   且失败时**全盘皆输**（重试要从头再来）。
3. **不能靠「模型自己分段」** —— 让小模型决定切在哪 = 不可复现 = 用户每次跑结果都不一样。

→ 逐段调用天然带来「失败只影响那一段、可单独重试」的好处。

**★★★ foreach 的三条设计决策**：

| 决策 | 理由 |
|---|---|
| 循环变量在**独立命名空间**（注入 `input` 顶层，不塞 `stepValues`） | `stepValues` 是「步骤 id → 输出」登记表，塞进去会造成认知污染 |
| body 在**局部作用域**里跑（不写进外层 `stepValues`） | 否则第 N 轮覆盖第 N-1 轮 → 下游拿到的是最后一轮的值，语义完全错 |
| body 的每一步都**计入全局预算** | 否则「1 个 foreach × 30 段」绕过 maxSteps 与 token 预算 |

**★★★ 失败语义：默认 `abort`** —— 漏掉一段 = 用户的论文里有一段没被润色，而用户**不知道**
（产出物看起来是完整的）。`keepGoing` 可选（失败项 `null` 占位 + 发 `check_warn`）。

---

### ★★★★★ 核心方法论 ②：内容守恒护栏必须放在**引擎层**

业务规则写在 manifest YAML 里，只能校验「模型输出是否符合 schema」；
而「润色结果长度是否偏离原文」需要拿到**原文**对照 —— 原文在循环变量 `item` 里，
业务规则的 `ctx.upstream` 拿不到。

**★★★ 为什么不用语义相似度**：

```
语义相似度要调模型 → 又是「用模型判断模型」→ 小模型不可靠，
而且它本身会失败（失败了就等于没有护栏）。
```

→ **长度是免费、确定、永远可用的信号**。阈值 40%：正常润色 ±15% 以内，悄悄重写必然 >40%。

---

### ★★★★★ 核心方法论 ③：「同类概念、两套实现」的收敛

`branch.basedOn` 与 `foreach.items` 表示的是**同一件事**，却由两个互不相认的解析器实现：

| 解析器 | 认输出名 | 多层路径 | `steps.` 前缀 | 查不到的后果 |
|---|---|---|---|---|
| `pickBranchValue`（branch） | ❌ | ❌ | ❌ | **静默走 default 分支**（用户看不见） |
| `resolveForEachItems`（foreach） | ❌ | ✅ | ❌ | 报错（用户看得见） |
| `lookup`（模板 `steps.` 分支） | ❌ | ✅ | ✅（只认步骤 id） | 记入 missing → 步骤报错 |

→ 新建 `app/src/orchestrator/step-ref.ts`，**一处定义，三处复用**。
现在统一支持：`<步骤id>.<路径>` / `<输出名>.<路径>` / `steps.<id>.value.<路径>` / `steps.<输出名>.value.<路径>`。

**★ 步骤 id 优先**（唯一优先），输出名兜底。
**★★ 报错信息也改了** —— 原来「检查上游步骤的 output 名」对小白等于没说，
现在**直接列出能用的名字**。

---

### ★★★★ 核心方法论 ④：护栏不能把判断权交给被监督者

**本轮真实抓到的产品漏洞**（反向用例逼出来的）：

`numbers_unchanged` 规则原来写：

```javascript
if (v['是否涉及数据或引文'] !== '是') return null;   // ★ 看模型自述决定要不要检查
```

模型**同时在生成正文和填这个字段** —— 完全有能力一边把 `0.92` 改成 `0.95`、
一边填「否」→ 规则**静默跳过** → **悄悄改数据被放行**。

→ 改成**无条件检查**。顺带解决副作用：纯年份（2023 年）不再被当数据检查
（否则「2023 年」写成「二〇二三年」会被误伤）。

★ 同理：模型给的序号不能用来对应段落（要用**位置**）。

---

### ★★★ 核心方法论 ⑤：断言不变量，不要靠字符串定位

「段落顺序不变」最初用**原文片段**去 `indexOf` 输出 → 误判失败。根因有二：
① 正文被润色后原文片段已不存在；② 「实验结果表明」在样例里出现**两次** → `indexOf` 只定位到第一次。

★ **结论：这是测试自己的缺陷，产品行为完全正确**（聚合是按位置对应的）。
→ 改用不变量断言：锚点（非正文段落）逐字保留且位置严格递增 + 段落总数不变 + 每一项产出都落地。

★ 这是第二十七轮教训的**复现** —— 说明这个坑很容易再踩，断言必须刻意设计成不变量。

---

### 本轮抓到的 6 个真实缺陷

| # | 缺陷 | 后果 | 修法 |
|---|---|---|---|
| 1 | `lookup()` 扁平兜底只做整键匹配 | `{{paragraph.body}}` 取不到 | 先整键，再按路径 |
| 2 | `auditConsistency` 把空数组判成空洞产出 | foreach 处理 0 元素时**整个流程失败** | 新增 `isEmptyContainer()` |
| 3 | `classifyParagraph` 判定顺序错误 | 「2.1 模型结构」→ **论文骨架被送去润色** | 顺序改为 caption → heading → reference → body |
| 4 | `CAPTION_RE` 太严 | 漏掉「表 1 模型性能对比」这一大类 | 放宽为「图/表 + 编号」 |
| 5 | `resolveForEachItems` 只认步骤 id | 场景里写输出名查不到 | 见 §核心方法论 ③ |
| 6 | `numbers_unchanged` 依赖模型自述 | **悄悄改数据被放行** | 无条件检查 |

★ 缺陷 1/3/4/5 的共同点：**在前两个场景里永远不会暴露** ——
resume-rewrite 的 input 是 `{file, target_role}`（都是字符串），contract-review 同理。
→ **R52「一个场景跑通 ≠ 引擎通用」的第三次实例**。

★ 缺陷 3 的严重性最高：章节标题被当成正文 = 论文骨架被改，而用户很难发现
（润色后的标题看起来还挺通顺）。

---

### ★★ 循环依赖的一次重构

最初设计：`paper-tools.ts`（纯函数）+ `paper-tool-adapters.ts`（宿主封装）+ `tools.ts`（注册）
→ 形成**循环依赖**：`paper-tool-adapters.ts` → `tools.ts`（要用 readFileTool）；`tools.ts` → `paper-tool-adapters.ts`（要注册）。

★ ESM 循环依赖在加载期不一定炸，但它是定时炸弹：将来有人在 adapters 里用 `tools.ts` 的顶层常量会拿到 `undefined`（TDZ），而且**测试全绿**。

→ **判断依据是依赖方向**：合同工具的既有约定是「纯函数在 contract-tools.ts，宿主封装直接放 tools.ts」（因为它要复用同文件的 readFileTool）。

---

### 前端接线：从「一个场景写死」到「清单 + 通用执行器」

原状：输入项、按钮文案、输出文件名**全部写死**在 `main.ts`。
加第二个场景最省事的是照抄 → 两份里只改一处 → 用户在某个场景下得到**另一个场景的行为**，
而界面看起来完全正常。

改法：
- `SCENARIOS: ScenarioUiConfig[]` —— 一张表描述所有场景
- `runCurrentScenario()` —— 通用执行器，按 `cfg.id` 分发
- `buildScenarioInputs()` —— 每场景**特有**的部分集中在一处
- `scenarioReady()` —— 按场景判断必填项（论文不需要「目标岗位」）
- `switchScenario()` —— 切场景时**清掉上一次的结果与进度**

★ 最后一条尤其重要：不清的话，用户切了场景还看到上一个场景的「已完成」，会以为新场景也跑过了。

★ 论文面板加了一段「会做什么 / 不会做什么」的说明框 ——
护栏确实存在，但**用户不知道**的话，它只是心理安慰。

---

### 实测数据

```
契约测试      test_paper_scenario.ts     105 项通过，0 失败
反向验证      e2e_paper_negative.ts       21 项通过，0 失败
真机端到端    e2e_paper.ts                29 项通过，0 失败
全量回归      npm test                    退出码 0（894 项断言）
typecheck                              27 个文件全过
Vite build                             成功（paper-polish 已打进 bundle）
cargo check                            通过
```

**真机 e2e 用真实 llama-server（127.0.0.1:8399）+ 真实 2B 模型 + 真实文件**：
6 组断言全绿 —— 标题/图表标题/参考文献原样保留、锚点位置严格递增、段落总数不变、
每一段都落地、6 个关键数据（0.92 / 12% / 16 / 1e-4 / 100 / 12 层）全未被改、
token 被记账、事件流正常。

---

### 新增修改文件清单

- 新增 `app/src/orchestrator/step-ref.ts`（★ 步骤引用解析，一处定义三处复用）
- 新增 `app/src/orchestrator/paper-tools.ts`（论文分块/分类/统计/聚合/守恒，纯函数）
- 新增 `app/src/orchestrator/paper-tool-adapters.ts`（纯辅助层：统计人话化 / 合并结果）
- 新增 `app/scenarios/paper-polish/`（manifest.yaml + prompts/polish.tmpl + schemas/polished.json）
- 新增 `scripts/test_paper_scenario.ts`（105 项）
- 新增 `scripts/e2e_paper.ts`（29 项真机）
- 新增 `scripts/e2e_paper_negative.ts`（21 项反向）
- 改 `app/src/orchestrator/types.ts`（`StepType` + `ForEachStep`）
- 改 `app/src/orchestrator/manifest-loader.ts`（foreach 分支 + `lookup` 走共享解析器）
- 改 `app/src/orchestrator/runner.ts`（`runForEach` / `resolveForEachItems` / `checkItemPreserved` / 循环变量注入）
- 改 `app/src/orchestrator/preflight.ts`（`isEmptyContainer`）
- 改 `app/src/orchestrator/tools.ts`（`splitPaperTool` / `assemblePaperTool`）
- 改 `app/src/orchestrator/offline.ts`（白名单登记）
- 改 `app/src/orchestrator/scenario-bridge.ts`（论文步骤中文名）
- 改 `app/src/main.ts`（场景清单 + 通用执行器 + 论文面板）
- 改 `app/src/index.html`（场景切换器 + 论文面板 + CSS）
- 改 `scripts/test_wiring.ts`（§1a 多场景接线契约）
- 改 `app/package.json`（test:paper / test:paper:negative / test:e2e:paper）
- 改 `docs/benchmarks.md`（§25）/ `docs/development-plan.md`（R77~R82 + §4 场景清单）

---

### 遗留缺口

- **`.docx` 输入未实现** —— 论文最常见的格式是 Word，现在只支持 txt/md
- 逐段改动的**溯源展示**未实现（用户看不到「哪一段改了什么」）
- 论文场景的真机 e2e 只覆盖 macOS（Windows 侧还没有 llama-server 产物）
- Windows 真机 8GB 验收（任务 #41，用户已指示跳过）
- 其余 9 个场景包未实现（跑通 3/12）
