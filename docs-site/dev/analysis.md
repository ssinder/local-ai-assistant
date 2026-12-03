---
title: 项目分析报告
---

# 本地 AI 助手 —— 项目全面分析报告

> 日期：2026-11-29　｜　范围：本仓库（Tauri 2 + TypeScript + Rust）
> 方法：三路并行代码勘察 + **亲自实机验证**（判决性实验）+ 跑通完整测试链
> 性质：**只读审计**，未修改任何产品代码

---

## 摘要

这个项目的**架构判断是对的**——「模型不参与流程控制，流程由 manifest 声明」是正确且罕见的选择，
在 2B 小模型上尤其正确。安全边界（路径授权、符号链接、出网收口、隐私白名单）设计扎实，
是同类产品中少见的水准。

但审计发现**四类问题**，其中两类会直接影响「能不能交付」：

| # | 问题 | 严重度 | 证据 |
|---|---|---|---|
| 1 | **主测试链第 53/65 段会中断** → 后 12 段从未执行；CI 必然红灯 | 🔴 P0 | `scripts/test_unit_replay.ts:172-179` 无 CI 守卫 |
| 2 | **`typecheck` 不做类型检查**（只做转译）→ 「类型正确」从未被验证 | 🔴 P0 | 实测：excess property + 类型不匹配均通过 |
| 3 | **`table-analyze` 重构半成品** → e2e 断言未同步，测试红 | 🟠 P1 | `scripts/e2e_table_analyze.ts:120-124` vs `manifest.yaml` 已改结构 |
| 4 | **`revoke` 与 `grant` 规范化不一致** → 撤销授权静默失效 | 🟠 P1 | `permission.rs:55` 存真实路径 vs `:67` 比词法路径 |

另有约 15 项 P2/P3 工程债（详见第五节）。

---

## 一、架构全貌

### 1.1 分层

```
┌─ 界面层 app/src/ui/ ────────────────────────────────
│  scenario-view(纯函数) → scenario-render(DOM) → scenario-controller(状态)
│  ★ 声明驱动：manifest.inputs/outputs/ui/capabilities → 通用渲染器
├─ 桥接层 orchestrator/scenario-bridge.ts (717行) ──────
│  组装宿主能力 → 加载场景 → 构造 Runner → 事件翻人话
├─ 引擎层 orchestrator/runner.ts (2927行) ─────────────
│  步骤循环 + 七道关口 + 预算 + 护栏 + 降级交付
├─ 场景包 app/scenarios/<id>/ ─────────────────────────
│  manifest.yaml(声明) + contract.yaml(契约) + schemas/ + prompts/ + tools/
└─ 宿主层 app/src-tauri/src/ (9979行) ──────────────────
   permission / sidecar / downloader / autopilot / hw / usage_log
```

### 1.2 一次运行的完整流程

```
用户点运行 → main.ts:2410 → 控制器校验字段
  → main.ts:2144 runScenario()
    → 加载场景：manifest 解析 → 工具加载 → 离线不变量 → 步骤编译(业务规则)
      → 契约校验 → 宿主 IO / 传输层 / 工具注册表合并
    → runner.ts:564 run()
      ├ 关口A 预算配置合法性
      ├ 关口B 设备能力（内存/天花板/后端/最低档位）
      ├ 关口C 输入预检（参数层 + 内容层）
      └ 步骤主循环
         ├ 关口D 步骤级预算 → 关口E 调用前预算
         ├ 脚本 / 分支 / foreach / LLM 四类步骤
         ├ LLM：渲染 → 流式 SSE → 关口F schema+业务规则 → 关口G 合理性
         │        → 失败则回灌错误重试（重试耗尽 → 明确报错，绝不返回空壳）
         └ 关口H 跨步骤一致性审计
      → 收集产物（exposeOutputs 白名单）→ 降级判定
    → 用量上报（白名单强制，无路径无内容）→ 界面渲染
```

### 1.3 规模

| 指标 | 值 |
|---|---|
| orchestrator/ | 23,535 行 / 51 个 ts |
| Rust 侧 | 9,979 行 / 10 个 rs |
| `runner.ts` / `main.ts` | 2,927 / 2,428 行 |
| 前端断言 | ~2,900 项，主链 65 段 |
| Rust 单测 | 186 项 |
| e2e | 17 组 |
| TODO/FIXME/HACK | **0** |

---

## 二、四项主要发现

### 🔴 P0-1：主测试链会在第 53 段中断，后 12 段从未执行

**实测**：未起引擎时 `npm test` 停在 `test:unit-replay`：

```
§0 引擎连通性
  ✗ 引擎在跑
      先起 llama-server（要带 --reasoning off）
引擎不可用，终止。       ← process.exit(1)
```

被跳过的 12 段：`format-summary` / `code-explain` / `csv-tools` / `pdf-tools` /
`pdf-browser` / `table-analyze` / `summarize` / `meeting-notes` / `email-polish` /
`invoice-booking` / `numbers-shared` / `regressions`。

**CI 必然红灯**：`.github/workflows/ci.yml` 在 ubuntu-latest 上跑 `npm test`，
该机器无 llama-server、无模型文件 → `exit(1)`。

**为什么这条特别值得警惕**：它和「没人看的文件」是**同一个病**——
测试链后半段看起来「跑过了」（退出码正常时），实际从未执行。
新增一个场景、放在主链尾部，**它的测试在 CI 上一次都不会跑**。

**修法**：给 `test:unit-replay` 加环境守卫（无引擎时输出 `[skip]` 并优雅退出 0），
参照同项目已有的 `test_model_compat_probe.ts:39`。
**不要**把它从主链摘掉——摘掉那 12 段就更没人跑了。

### 🔴 P0-2：`typecheck` 只做语法检查，完全不做类型检查

判决性实验（在 `app/src/ui/` 放探针文件，跑 `npm run typecheck`）：

```ts
interface H { a: number }
const h: H = { a: 1, b: 2 }   // excess property → TS 应报错
const r = takesNum(s)         // string 传给 number → TS 应报错
```

→ **两个都通过**（`✓ __typecheck_probe.ts`）。

**根因**：`scripts/typecheck.ts` 用动态 `import()`（`:40`）+
`main.ts` 用 esbuild `transform`（`:69`）→ esbuild 只**转译**不查类型；
Node 的 `--experimental-strip-types` 同样只剥类型。
`app/node_modules/.bin/` 里只有 esbuild/nanoid/rollup/tauri/vite/yaml——**没有 typescript**。

**为什么这条最值得修**：项目里反复出现的失败模式是「新增字段忘了接线」
（`Runner` 逐字段手写、`ScenarioControllerHooks` 接口漏字段）。
**这恰恰是类型检查最该拦的东西**，而它现在完全没人管。

### 🟠 P1-1：`table-analyze` 重构半成品

未提交改动把「编造数字」从**业务规则（阻断）**改成**脚本剔除（保留正确部分）**：

- `manifest.yaml` 删除 LLM 步骤的 `businessRules`，新增 `sanitize` / `render` 两个脚本步骤（3→5 步）
- `contract.yaml` **已同步**（`steps: 5`、`hasBusinessRules: false`）
- `tools/analyze.ts` **已实现** `sanitizeAnalysisTool`（`:386`）/ `renderAnalysisTool`（`:452`）
- ★★ **但 `scripts/e2e_table_analyze.ts:120-124` 的断言没同步** → 仍按旧结构断言「LLM 步骤有 businessRules」→ **失败**

**这不是「测试过期」，是重构遗漏**——设计意图已明确写在 manifest 注释里，理由充分：
硬规则拦下 → 重试 → 模型又编 → 重试耗尽 → **整个分析失败**，
而**程序算的统计完全正确** → 用户什么都没拿到。

**修法**：改断言为「**LLM 步骤不挂规则** + **存在 sanitize 步骤**」，
**不要**改回 manifest（旧断言代表的是已被否定的设计）。

### 🟠 P1-2：撤销授权静默失效

实测确认本机 `/tmp` 确实是符号链接（`/tmp -> private/tmp`）：

- `grant()` 存**真实路径**（`permission.rs:55`，`canonicalize_best_effort`）
- `revoke()` 比**词法路径**（`permission.rs:67`，`normalize`）
- → 授权 `/tmp/x` 存入 `/private/tmp/x`，撤销传 `/tmp/x` → `retain` 保留原记录 → **撤销是 no-op**
- **零测试覆盖**（`grep revoke` 只命中定义与调用点）

**修法**：`revoke` 也走 `canonicalize_best_effort`。

---

## 三、值得肯定的设计

### 1. 「模型不参与流程控制」

`runner.ts:4-15` 写明：模型不参与流程控制，流程由 manifest 声明，模型只负责自己那一步的内容。
在 2B 模型上做 Agent 工具调用失败率极高，这个选择**直接决定了产品可靠性**。
README 的「不做通用对话/自主 Agent」是诚实的定位，不是能力缺失。

### 2. 失败处理的三条铁律

`runner.ts:17-21`：
① 校验不过 → 回灌错误重试；② 重试耗尽 → **明确报错，绝不返回「部分成功」空壳**；
③ 脚本步骤失败 → 立刻中止。

配合「降级交付只允许预算类错误」（`runner.ts:2643` 读 `error-codes.json` 的白名单，
而不是 `startsWith('BUDGET_')` 前缀判定）——判据用**显式白名单**，
因为前缀判定会把「配置错误」误算成「撞预算」。

### 3. 安全边界是真做实的

- **符号链接无兜底**：`permission.rs:96-100` 明写「兜底就是漏洞本身」——
  符号链接真实路径在授权外而词法路径在授权内，兜底会让它通过
- **出网收口**：下载器**不接受前端传入** repo/file（只从共享表取）、域名白名单、
  目标目录须已授权、落盘后二次校验父目录
- **回环强制**：`llm_chat` 校验 `is_loopback_url`（含 IPv6 方括号解析、
  拒绝 `127.0.0.1.evil.com`）+ `.no_proxy()` 绕过系统代理
- **隐私纵深防御**：类型层约束（只允许数量与枚举）→ 唯一构造函数 → Rust 侧净化
  → TS/Rust 读同一份 `error-codes.json`

### 4. 注释即设计文档

每个非平凡决策都记录了「为什么」与「实测证据」。例如 `runner.ts:504-507` 自己标注：
「新增字段忘了复制 = 静默失效」——**它记着自己的病**。

### 5. 零 TODO/FIXME/HACK

全项目扫描 `app/src`、`app/src-tauri/src`、`scripts`，真实命中 **0**。
`★` 注释块承担了待办说明的职能。

---

## 四、一条值得单独说的发现：两个缺陷互相掩护

`grantDir` 不在 `ScenarioControllerHooks` 接口声明里（`scenario-controller.ts:81-121`），
但运行时**是存在的**（`main.ts:1805` 传了，`scenario-controller.ts:241/271` 也调了）。

如果 typecheck 做类型检查，这个接口漏字段会**当场报错**。
但因为 typecheck 只做转译（见 P0-2），它一直没人发现。

→ ★ **两个缺陷互相掩护**：接口层漏字段（TS 层面）+ 工具层不查类型（工具层面）。
→ ★ **修好其中一个后，必须重测另一个是否也暴露**。
→ 这是本次审计中最有迁移价值的一条判据。

---

## 五、其余工程债

### P2（建议排期）

| 问题 | 位置 |
|---|---|
| `RunnerOptions` 三个字段**声明了但没消费**：`acceptance`/`disableAcceptance`（`runner.ts:243,245`，全文件无读取点）、`strictCapability`（`:307`，bridge 不传 → 档位不够永远只是警告）、`preflight`/`sanity`（覆盖通道不可达） | `runner.ts` |
| **preflight 硬编码 `input['file']`** → `files`（票据录入）与 `dir` 类型的路径**完全不做参数预检** | `preflight.ts:492`、`runner.ts:1092` |
| **多文件卡片不重绘** → `scenario-render.ts:125` 永远传 `renderFilesCard([], ...)` → 选完 3 张发票，界面仍显示「还没有选择文件」，`[data-file-remove]` 按钮**根本不存在** | `scenario-render.ts`、`scenario-controller.ts` |
| **意图路由预填写进死变量** → `main.ts:1986` 写 `state.scenario.values`，控制器用私有 `this.state.values` → 预填不生效；且 `render()` 会用 default 覆盖 enum 已选态 | `main.ts:1986` |
| **意图路由语料只覆盖 5 个场景** → 新增 5 个场景无回归保护；实测「会议总结」被判**歧义**（meeting-notes 与 summarize 触发词冲突） | `scripts/test_intent_corpus.ts:97` |
| **`check()` 断言函数 80 份副本**（~960 行重复）→ 最直接的重构点 | `scripts/*.ts` |
| **同名不同义函数**：`asText`（`output-preview.ts:215` vs `translate-preview.ts:43`）、`getPath`（`step-ref.ts:73` vs `session-context.ts:193`） | — |
| **`dist/` 累积 ~1.5MB 死重**（7 个孤儿 chunk），根因 `emptyOutDir: false`（为规避沙箱批量删除拦截） | `vite.config.ts:23` |
| **CSS 重复且冲突**：`index.html` 的 `.verdict`/`.hw-detail` 重复两遍；`preview.html` 的 `.callout`/`.field`/`.scenario-tabs` 各定义两套，`.callout` 被覆盖 → **预览页外观与产品不一致**（违反「预览页的意义就是让人看到产品长什么样」） | `index.html`、`preview.html` |
| **多文件卡片样式缺失**：`file-items`/`file-item` 在两个 HTML 里**都没有 CSS** → 已选列表是裸 div | — |

### P3

- 无签名无公证（`tauri.conf.json:30` 只有 targets）→ dmg/nsis 产出过不了 Gatekeeper
- CI 无 lint / 覆盖率 / 打包验证 / 依赖审计
- `runner.ts` 2927 行、`main.ts` 2428 行——两个巨型文件占前端 19%
- `main.ts` 仍保留第二套场景投影（`ScenarioUiConfig` + `applyScenarioManifests`），
  与 `output-roles.ts` 的「唯一真相源」并立
- `mock-preview.ts` 重复加载 manifest 两次、两份不同裁剪逻辑
- `preview.html` 场景标题硬编码「开始改写」，缺 `id="scenario-card-title"`

---

## 六、建议的修复顺序

**第一优先（挡住交付）**
1. `test:unit-replay` 加 CI 守卫 → 主链 65 段全跑，CI 转绿（1 行改动，收益最大）
2. 装 `typescript` → `tsc --noEmit` 纳入主链 → 类型问题当场暴露
3. `table-analyze` e2e 断言改为断言新结构（LLM 不挂规则 + 有 sanitize 步骤）

**第二优先（静默失效类）**
4. `permission.rs` `revoke` 改用 `canonicalize_best_effort` + 补回归测试
5. `preflight` 支持 `files` / `dir` 路径
6. 多文件卡片重绘 + 补 `.file-items` CSS

**第三优先（架构收敛）**
7. 抽取 `scripts/test_host.ts` 共享断言，消掉 80 份 `check()` 副本
8. `runner.ts` 三个未接线字段：接线或删除声明（**不要留空承诺**）
9. CSS 单一真相源 + 「两页样式内容完全一致」守卫
10. 意图路由语料补齐 10 个场景

---

## 附：本次审计的验证方法说明

| 结论 | 验证方式 |
|---|---|
| typecheck 不查类型 | **判决性实验**：在 `app/src/ui/` 放两种类型错误探针 → 均通过 |
| 主链中断 | **实机跑** `npm test` → 停在第 53 段；手工跑完剩余 12 段（11 绿，1 红=table-analyze 重构遗漏） |
| revoke 失效 | **实机验证** `/tmp` 是符号链接 → 确认两处规范化不一致 |
| table-analyze 是重构遗漏 | 对比 manifest / contract / tools / e2e 四处 → 意图已写、契约已同步、工具已实现，仅断言未同步 |
| `grantDir` 运行时存在 | 追 `main.ts:1805` → `scenario-controller.ts:241/271` 实际调用链 |
| 引擎路径可行 | 实起 llama-server（`--reasoning off`）→ `/health` 返回 ok → 跑通 e2e |

**未验证**：Windows 版、release 打包、真机 GUI 交互、第三方场景包沙箱隔离。
