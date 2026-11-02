# Qwen3 → Qwen3.5 迁移兼容性核对报告

> 范围：`app/src/orchestrator/{types,llm,guard}.ts`、`app/src-tauri/src/sidecar.rs`、`app/scenarios/resume-rewrite/**`、`app/scenarios/_templates/qwen3-nothink.jinja`
> 标注约定：**【码】**= 我读代码/实测确认；**【推】**= 基于已知事实的推测，未经实测。

---

## 一句话结论

**存在 5 个必须改代码才能跑通的 breaking change，且最致命的一条与用户前提相反**——Qwen3.5 模型模板本身默认关闭思考，但 **llama-server b12038 的 `--reasoning auto`（默认值）会探测并覆盖模板默认值把思考打开**，导致 0.8B/2B 的结构化输出全部变成空字符串 + `finish_reason=length`；此外 `guard.ts` 四层守卫**整个模块尚未接线**、`validateBusiness` 规则数为 0，意味着「格式对但语义错」的输出目前**零拦截**。

---

## Breaking change 清单（必须改代码才能跑的）

### B1. sidecar 必须显式传 `--reasoning off`，否则 Qwen3.5 的思考会被打开，输出全废

**问题**
用户前提是「Qwen3.5 默认关闭思考，官方模板 else 分支输出空 think 块」。这个前提对**模型内嵌模板**成立，但对 **llama-server 的运行时行为不成立**：`--reasoning` 默认值是 `auto`，其语义是「detect from template」——即 llama-server 会主动探测模型并把 `enable_thinking=true` 注入模板，从而**覆盖**模型模板的默认关闭行为。

**证据**
- `app/src-tauri/src/sidecar.rs:154-176`：启动参数列表**没有 `--reasoning`**（只含 `--model/--host/--port/--ctx-size/--parallel/--threads/--api-key/--cors-origins/--no-webui/--jinja`）。
- `app/src-tauri/src/sidecar.rs:178-184`：仅在 `cfg.template_path` 存在时加 `--chat-template-file`。
- `llama-server --help` 实测：`--reasoning [on|off|auto] ... (default: 'auto' (detect from template))`。
- `/apply-template` 实测（官方模板、`enable_thinking` 未定义）：
  - 默认(auto) → 渲染出 `assistant\n<think>\n` ← **思考被打开**
  - `--reasoning off` → `<think>\n\n</think>\n\n`
  - `--reasoning on` → `<think>\n`
- 生产级复现（完全按 `sidecar.rs:154-176` 的现有参数 + 内嵌模板 + 无 `--reasoning`），Qwen3.5-0.8B：
  `reasoning=3907 字 / finish_reason=length / content 为空字符串 / JSON 解析失败 / 耗时 5.82s`
  加 `--reasoning off` 后：`reasoning=0 / completion=334 / JSON 合法 / 耗时 2.27s`。

**建议改法**
1. `sidecar.rs:154-176` 的 `args` 里无条件追加：
   ```rust
   // ★ Qwen3.5 模板默认关闭思考，但 llama-server 的 --reasoning auto 会覆盖它 → 必须显式关
   "--reasoning".into(),
   "off".into(),
   ```
2. 若未来支持「允许思考」的模型，改为在 `SidecarConfig`（`sidecar.rs:69-80`）加 `pub reasoning: ReasoningMode`（`Off`/`Auto`/`On`），默认 `Off`，按模型家族选择。
3. `llm.ts:47-48` 的 `reasoningLength` 字段保留，并把它做成**硬断言**：`reasoningLength > 0` 时判定为失败并触发重试（见 S5）。
4. 顺带修 `llm.ts:10-13` 的过时注释（「混合思考模型会先花掉上千 token」「max_tokens 默认 512 起」）——新基线默认是**非思考**模型，token 预算的压力从「思考+正文」转移到「正文本身」。

---

### B2. `parseToolCall()` 不认 Qwen3.5 的 XML 式 tool-call 格式，tool-call 场景全链路失效

**问题**
llm.ts 实现了「双通道解析」（原生 `tool_calls` + content 回退），但 content 回退只覆盖三种形态：`<tools>...</tools>` 包裹的 JSON、裸 JSON 对象、工具名+JSON。**Qwen3.5 实际输出的是 `<tool_call>\n<function=NAME>\n<parameter=X>\nvalue\n</parameter>\n</function>\n</tool_call>`**，不在任何一条通道里。

**证据**
- `app/src/orchestrator/llm.ts:205-274`：`parseToolCall()` 四个分支的注释与实现（209 行通道 1、230-233 行剥离 `<tools>`、235-255 行裸 JSON、257-271 行工具名+JSON）。
- `llm.ts:238` 的判据是 `typeof obj.name === 'string'`，而 Qwen3.5 的 XML 里是 `<function=NAME>`，**没有 `name` 键** → 必然返回 `null`。
- 【码】`app/src/orchestrator/types.ts:4-8` 的设计原则第 3 条写着「tool call 必须双通道解析（原生 tool_calls + content 回退）」——「双通道」这个措辞本身暗示最多两路，与 Qwen3.5 的三路现实不匹配。
- 【码】实测（换用官方模板，渲染结果含 `<tool_call>` 标签）→ `parseToolCall` 返回 `null`。

**建议改法**
在 `llm.ts:274`（`return null` 之前）插入**通道 4：XML 式解析**，作为候选通道优先于裸 JSON 兜底（XML 更具体，误捕概率低）：

```ts
// 通道 4：Qwen3 / Qwen3.5 的 XML 式 tool_call
//   <tool_call>\n<function=NAME>\n<parameter=X>\nvalue\n</parameter>\n</function>\n</tool_call>
const xml = content.match(/<?tool_call>([\s\S]*?)<\/?tool_call>/)
if (xml) {
  const body = xml[1]
  const fnName = body.match(/<function=([^>\n]+)>/)?.[1]?.trim()
  if (fnName) {
    const args: Record<string, unknown> = {}
    const paramRe = /<parameter=([^>\n]+)>\n?([\s\S]*?)\n?<\/parameter>/g
    let m: RegExpExecArray | null
    while ((m = paramRe.exec(body)) !== null) {
      const key = m[1].trim()
      const raw = m[2]
      let val: unknown = raw
      try { val = JSON.parse(raw) } catch { /* 保持字符串 */ }
      args[key] = val
    }
    return { name: fnName, arguments: args }
  }
}
```
配套：`llm.ts:194-204` 的注释「处理顺序」补上第 4 条；`types.ts:7` 的设计原则改为「三通道解析（原生 tool_calls + content 回退 + XML 式）」。

---

### B3. `qwen3-nothink.jinja` 会把 system 消息渲染两遍、并静默丢弃 tool_calls 与 tool 响应

**问题**
这是**模板自身的 bug，不是 Qwen3.5 特有**——用 Qwen3-4B 做对照组同样复现。但迁移到 Qwen3.5 后暴露的频率和危害都被放大（Qwen3.5-0.8B 的容错余量更小）。

**证据**
- `app/scenarios/_templates/qwen3-nothink.jinja:2`（全文只有 2 行）结构上有三处缺陷：
  1. **system 渲染两次**：第 2 行开头 `{{- '' + 'system\n' }}{{- content | trim }}{{- '\n' }}` 无条件输出 system 段，随后 `for message in messages` 循环里又有 `{%- if message.role == "user" or message.role == "system" %}` 分支再渲染一次 system。
  2. **`message.role == "tool"` 没有分支** → tool 响应被静默丢弃。
  3. **assistant 的 `tool_calls` 没有处理** → 工具调用被静默丢弃（只有 `message.content`）。
  4. tools 只输出裸 `<tools>...</tools>` JSON，没有 Qwen3.5 要求的 `<function=...>/<parameter=...>` 说明段。
- 【码】实测渲染结果：`system\n\nsystem\n你是简历信息抽取器。\n...`（system 段出现两次）。
- 【码】实测输入 user + assistant(tool_calls) + tool 三条消息 → 渲染结果只剩 user 和两个空 assistant 块，**工具调用与工具结果全部消失**。

**建议改法**
1. **首选：Qwen3.5 不用这个模板。** Qwen3.5 的官方模板已默认关闭思考（`/tmp/llamatest/q35-official.jinja:149-153`，`enable_thinking is not true` → else 分支输出 `<think>\n\n</think>\n\n`），配合 B1 的 `--reasoning off` 后不会产生思考 token。`sidecar.rs:69-80` 的 `template_path` 应改为**可选且默认 `None`**（`sidecar.rs:178-184` 已有 `if let Some(tpl)` 的分支，不传即可）。
2. **若保留作第三方模型兜底**，按家族分文件（目录 `app/scenarios/_templates/` 下现有 `qwen3-nothink.jinja`）：
   - `qwen35-nothink.jinja`：照抄官方模板，删掉 `enable_thinking` 分支，强制输出 `<think>\n\n</think>`；tools 段按 Qwen3.5 官方格式输出 `<function=...>` / `<parameter=...>` 说明。
   - `qwen3-nothink.jinja`：修掉上述 4 处缺陷 —— 删除无条件的 `system\n{{content}}` 段（只保留循环内渲染）、补 `role == "tool"` 分支、补 assistant 的 `tool_calls` 渲染。
   - `llama3-nothink.jinja` / `mistral-nothink.jinja`：若未来支持，非 ChatML 家族不能复用 ChatML 模板（`llama3` 模板要求每条消息带 `<|start_of_role|>` 头）。
3. 无论保留哪套，`sidecar.rs:178-184` 应加**模板合法性预检**：启动前用 `llama-server --chat-template-file X --apply-template` 校验渲染不抛异常，失败则回退到模型内嵌模板。

---

### B4. `guard.ts` 整个模块未接线，`validateBusiness` 无任何规则 → 语义错误零拦截

**问题**
四层守卫的机制本身可用，但（a）项目里**没有任何地方调用**它；（b）`validateBusiness` 完全依赖调用方传入的 `BusinessRule[]`，而项目里**一条规则都没有**。小模型「格式对但语义错」的输出目前 100% 放行。

**证据**
- `grep -rn "issuesToPrompt|guardStructured|validateBusiness" app/` → **零命中**（整个 `app/src` 只有 4 个源文件，编排执行器与 manifest 加载器均未实现）。
- `app/src/orchestrator/guard.ts:121-132`：`validateBusiness` 的循环体完全由 `rules` 驱动，`rules` 为空时必然 `ok=true`。
- `app/src/orchestrator/guard.ts:138-159`：`guardStructured`（唯一会同时跑 schema + business 的入口）无调用方。
- 【码】用真实 Qwen3.5-0.8B 输出实测：`validateSchema(rewritten)` → `ok=true, issues=[]`（模型重复输出了工作经历、编造了「改写说明」的原因，全部放行）；`validateBusiness(v, [])` → `ok=true`。
- 【码】对照测试：人为补 2 条 `BusinessRule`（工作经历去重、改写说明非空）后 → `ok=false` + 2 条 error。**机制可用，缺的是规则与接线。**

**建议改法**
1. 在编排执行器实现时，把 `guardStructured`（`guard.ts:138`）作为 LLM 步骤的**必经路径**：`llm.ts:152-159` 的 `JSON.parse` 成功后立刻走 `guardStructured`。
2. 在 `app/scenarios/resume-rewrite/manifest.yaml` 的 LLM 步骤上新增 `businessRules` 字段（当前 `types.ts:40-53` 的 `LLMStep` **没有**这个字段，需要同步扩类型），规则以 YAML 内联声明或引用 `business_rules.yaml`。建议至少 4 条：
   - `工作经历不得重复`（小模型最常见错误：同一段经历输出两次）
   - `改写说明[].原因 非空且长度 ≥ 8`（挡「编造理由」的最廉价手段：空理由必是编造）
   - `改写后简历.工作经历 条数 == profile.工作经历 条数`（跨步骤一致性规则，需要 `basedOn` 上游输出 → `guard.ts:28-32` 的 `BusinessRule.check` 签名只有 `(value) => string | null`，**拿不到上游值**，必须扩签名或用闭包注入）
   - `岗位匹配度 == "高" 时，改写说明 条数 ≥ 3`
3. `guard.ts:161-166` 的 `issuesToPrompt` 是重试提示的现成实现，但 `llm.ts:188` 的重试提示是**另一套手写文案**（`【上一次输出有误，请修正】`），两者应统一到 `issuesToPrompt`，否则第 ③ 层发现的问题永远回灌不到模型。

---

### B5. `HardwareTier` 只按内存分档 + Windows 内存检测未实现 → 8GB Windows 机器会被误判成 Medium

**问题**
新基线是三档（4-8GB→0.8B / 8-16GB→2B / 16GB+→4B-9B），但现分档既无「后端能力」维度，Windows 分支的内存检测还是空的。同时 Vulkan 显存不足**不会自动回退 CPU，会直接报错退出**，而 sidecar 把 stderr 全丢了。

**证据**
- `app/src-tauri/src/sidecar.rs:22-29`：`HardwareTier { Low, Medium, High }`，注释写「8GB：只能跑 4B 模型」「16GB：8B 模型」「24GB+：14B 模型」——**模型尺寸描述已全部过时**（新基线是 0.8B / 2B / 4B-9B）。
- `app/src-tauri/src/sidecar.rs:33-39`：`detect()` 只看 `total_memory_gb`，阈值 `0..=10 / 11..=20 / _`。
- `app/src-tauri/src/sidecar.rs:319-337`：`total_memory_gb()` 的 Windows 分支 `sidecar.rs:332-335` 是**空的**（仅注释「通过 Win32 API 读取，后续实现」），落到 `sidecar.rs:336` 的 `16 // 保守默认值` → **Windows 永远返回 16GB → 一律判 Medium**。一台 8GB 的 Windows 机器会被判成 Medium（2B 模型 + ctx 8192 + 2 路并发）。
- `app/src-tauri/src/sidecar.rs:201`：`cmd.stderr(Stdio::null())` → **后端全部错误信息被丢弃**（Vulkan 显存不足的原文也拿不到）。
- `app/src-tauri/src/sidecar.rs:218-225`：健康检查失败只会报「推理引擎启动超时（60s）」。
- `app/src-tauri/src/sidecar.rs:256-260`：`set_error` 只写字符串，**无错误分类**。
- `app/src-tauri/src/sidecar.rs:204-208`：只有 macOS 设 `LLAMA_METAL=1`；**全文件无 CUDA / Vulkan / 后端检测代码**（grep 确认）。
- 【码】实测 Qwen3.5 KV cache 极小：0.8B 与 2B 在 ctx 4096 均为 **48.00 MiB**，ctx 8192 均为 **96.00 MiB** → 旧分档的 ctx 偏保守。
- 【码】实测 `-ngl` 默认 `auto` → llama.cpp 先试 GPU；Vulkan 显存不足时**直接报错退出**，不回退 CPU。

**建议改法**
1. **实现 Windows 内存读取**（`sidecar.rs:332-335`）：用 `windows` crate 调 `GlobalMemoryStatusEx`（`ullTotalPhys`），或退化到 `wmic OS get TotalVisibleMemorySize` / PowerShell `Get-CimInstance Win32_ComputerSystem`。这是 B5 的前提，**不实现则整个新分档在 Windows 上无效**（Windows 是「大多数人设备」的主战场）。
2. **引入后端能力维度**，把分档从一维改成二维：
   ```rust
   pub enum Backend { Cuda, Vulkan, Metal, Cpu }
   pub struct HardwareProfile {
       pub ram_gb: u32,
       pub backend: Backend,
       pub vram_gb: Option<u32>,   // 独显/核显可用显存
   }
   ```
   - macOS → Metal（`sidecar.rs:204-208` 已有 `LLAMA_METAL=1`）
   - Windows + NVIDIA → CUDA（检测 `nvidia-smi --query-gpu=memory.total`）
   - Windows 无独显 → Vulkan（走核显）
   - 其余 → CPU
3. **新的分档表**（替代 `sidecar.rs:33-64`）：

   | 档 | 条件 | 模型 | ctx_size | parallel | threads |
   |---|---|---|---|---|---|
   | Minimal | RAM < 8GB 或无 GPU | 0.8B Q4_K_M (0.53GB) | 4096 | 1 | 4 |
   | Standard | RAM 8-16GB | 2B Q4_K_M (1.28GB) | 8192 | 1 | 6 |
   | Performance | RAM 16GB+ 且有独显 | 4B / 9B | 16384 | 2 | 8 |

   `parallel` 建议比现值更保守：现 `sidecar.rs:50-56` 的 Medium=2 / High=3 在 8GB 机器上不必要（应用是单用户串行场景），而 `parallel` 直接线性放大 KV cache。
4. **后端失败的处理**（关键）：
   - `sidecar.rs:201` 改为 `stderr(Stdio::piped())`，并在 `wait_healthy` 失败时读取子进程 stderr 的尾部内容，**分类**后写入 `set_error`：
     - 含 `vk::OutOfDeviceMemoryError` / `out of memory` → 错误码 `GPU_OOM`，提示「显存不足，请关闭其他程序或切换到 CPU 模式」
     - 含 `unsupported backend` → 错误码 `BACKEND_UNSUPPORTED`
     - 含 `failed to load model` / `unknown architecture` → 错误码 `MODEL_LOAD_FAILED`
   - `sidecar.rs:256-260` 的 `set_error` 改为接收 `code: &str, msg: &str` 两参，并在 `SidecarStatus`（`sidecar.rs:85-92`）新增 `last_error_code: Option<String>`。
   - `sidecar.rs:219-225`：健康检查失败时若子进程已退出（`try_wait()` 返回 `Some`），直接给出**子进程退出码 + stderr 尾部**，而不是笼统的「启动超时」。
   - **提供 CPU 降级路径**：Vulkan 启动失败时，用 `--no-`-style 参数重试一次纯 CPU（llama.cpp 支持 `-ngl 0`）。这是必须的，因为「Vulkan 显存不足直接退出」在没有降级路径时 = 用户看到「启动超时」这种无法自诊断的报错。

---

## 建议改动清单（不阻断，但明显影响小模型体验）

### S1. `required` 全字段必填是小模型幻觉的直接根因 → 收敛 `required`，改「可选 + 业务层校验」

**问题**
`profile.json` 的 `required` 把**所有**字段（含 `项目经历`）都列为必填，约束解码会把这理解成「必须填满每个数组至少一条」——小模型宁可**凭空编造**也不肯输出空数组。

**证据**
- `app/scenarios/resume-rewrite/schemas/profile.json:66`：`"required": ["姓名", "联系方式", "教育背景", "工作经历", "技能", "项目经历"]`
- `profile.json:12 / 25 / 39 / 49 / 61`：5 处嵌套层级的 `required` 全字段必填（`联系方式` 3 字段、教育 4 字段、工作 4 字段、技能 2 字段、项目 3 字段）。
- `app/scenarios/resume-rewrite/schemas/rewritten.json:45`：顶层 `required` 含全部 4 项；`rewritten.json:19 / 25 / 36` 同理。
- 【码】**决定性实测**（0.8B + 扁平 schema + temp 0.3，N=10）：
  - `required` 含 `项目名称` → **10/10 凭空造项目**
  - `required` 仅核心字段 → **0/10**
  - 无 `required` → **0/10**
  - 2B 用现 schema → **8/8 JSON 合法、8/8 凭空造项目**
- 【码】**缺必填字段小模型能否自己填？——不能，它会编。** 这正是需要「字段可选 + 业务层校验」的实证依据：`required` 不是「校验」，是「强制填满」。

**建议改法**
1. `profile.json:66` 改为：
   ```json
   "required": ["姓名"]
   ```
   其余字段全部可选。嵌套层的 `required`（`profile.json:12/25/39/49/61`）同样只保留最核心的一项（如 `工作经历` 的 `required: ["公司"]`），或整体删除。
2. **约束解码与 schema 校验解耦**：`types.ts:15` 的 `required` 语义应区分「解码期必须输出」与「业务期必须有值」。具体做法：schema 里去掉非核心 `required`，把「必须有值」写成 `BusinessRule`（见 B4）——业务层再决定「缺 `项目经历` 是否算错误」或「空数组是否算错误」。
3. **`additionalProperties: false` 保留**（`profile.json:67 / 13 / 26 / 40 / 50 / 62`）：它对小模型是**净收益**（挡住模型自创字段），`guard.ts:62-73` 也有对应的校验实现。实测未发现额外字段幻觉。
4. `rewritten.json:45` 的 `required` 收敛为 `["改写后简历"]`（`岗位匹配度` / `改写说明` / `建议补充` 都允许缺）。

---

### S2. 嵌套 schema 应扁平化（实测省 ~25% token 并消除「数组元素错位」幻觉）

**问题**
`profile.json` 是「嵌套对象 + 对象数组 + 数组里套数组」三层结构，0.8B 在这种 schema 下会出现「教育背景输出 2 段」「学校字段写成别的」「工作经历消失」等**结构错位**幻觉。

**证据**
- `profile.json:5-14`（`联系方式` 嵌套对象）、`15-28`（`教育背景` 数组→对象→4 字段）、`29-42`（`工作经历` 数组→对象→`职责描述` 又是数组）、`43-51`（`技能` 嵌套对象）、`52-64`（`项目经历` 数组→对象）。
- 【码】实测（0.8B，N=8）：嵌套 avg **277** tok (temp 0.1) / **310** tok (temp 0.3)；扁平 avg **208** / **217** tok，**JSON 合法率同为 8/8**。
- 【码】扁平同时消除了「数组元素错位」类幻觉（教育多段 / 学校错 / 工作多段消失），只剩「凭空造项目」（即 S1 的 `required` 问题）。

**建议改法**
把 `profile.json` 改为扁平结构（键名用 `_` 连接层级，例如 `联系方式_邮箱`），`职责描述` 用 `\n` 分隔的单个字符串代替数组：
```json
{
  "type": "object",
  "properties": {
    "姓名": { "type": "string" },
    "邮箱": { "type": "string" },
    "电话": { "type": "string" },
    "所在城市": { "type": "string" },
    "学校": { "type": "array", "items": { "type": "string" } },
    "专业": { "type": "array", "items": { "type": "string" } },
    "学历": { "type": "array", "items": { "type": "string" } },
    "毕业时间": { "type": "array", "items": { "type": "string" } },
    "公司": { "type": "array", "items": { "type": "string" } },
    "职位": { "type": "array", "items": { "type": "string" } },
    "时间": { "type": "array", "items": { "type": "string" } },
    "职责描述": { "type": "string" },
    "专业技能": { "type": "array", "items": { "type": "string" } },
    "其他技能": { "type": "array", "items": { "type": "string" } },
    "项目名称": { "type": "array", "items": { "type": "string" } },
    "项目角色": { "type": "array", "items": { "type": "string" } },
    "项目描述": { "type": "array", "items": { "type": "string" } }
  },
  "required": ["姓名"],
  "additionalProperties": false
}
```
注意：`types.ts:11-19` 的 `JSONSchema` 接口**不支持** `minItems` / `maxItems` / `minLength` / `oneOf` / `anyOf` / `null` 类型，也没有数组元素级 `required` 的表达能力 —— 扁平化恰好绕开了这个限制（不需要 `items.required`）。若要保留嵌套，必须先扩 `JSONSchema` 接口。

---

### S3. prompt 需要为小模型加「硬约束」，且 `rewrite.tmpl` 与 `extract.tmpl` 不对称

**问题**
`extract.tmpl:12` 的「找不到的留空」**没有区分字符串填 `""` 和数组填 `[]`**；`rewrite.tmpl:19` 缺了 `extract.tmpl:11` 有的「不要输出任何额外文字」。二者都太软。

**证据**
- `app/scenarios/resume-rewrite/prompts/extract.tmpl:11-13`：
  1. `严格按给定 JSON schema 输出，不要输出任何额外文字`
  2. `只抽取原文明确存在的信息，找不到的留空` ← 「留空」二义
  3. `「职责描述」保留原文表述，不要改写`
- `app/scenarios/resume-rewrite/prompts/rewrite.tmpl:19`：`严格按给定 JSON schema 输出` ← **缺「不要输出任何额外文字」**
- `app/scenarios/resume-rewrite/manifest.yaml:30-33` 的 system 提示：`找不到的字段填空字符串或空数组` ← 同样没区分「哪种字段填哪种空值」。
- 【码】实测（现 schema 未改，temp 0.3，N=10）：

  | 模型 | 旧 prompt | 新 prompt |
  |---|---|---|
  | Qwen3.5-2B | JSON 10/10，幻觉 10/10，均 335 tok | JSON 10/10，幻觉 10/10，均 316 tok |
  | Qwen3.5-0.8B | JSON 9/10，幻觉 9/10，均 369 tok | JSON 8/10，幻觉 7/10，均 427 tok |

  幻觉类型：0.8B 旧 = 「工作段数≠1 + 凭空造项目 + 技能数≠12」；新 = 「工作段数≠1 + 技能数≠12」（**凭空造项目被消掉**）；2B 新旧均仍有「凭空造项目」→ **prompt 改写单独不够，必须同时改 schema 的 `required`（S1）**。
- 【码】**关键对照**：0.8B 用扁平 schema + `required` 仅核心字段 → 幻觉 0/10，而 2B 用现 schema → 8/8 造项目 → **0.8B 的问题主要是 schema 造成的，不是 prompt 造成的**。

**建议改法**
`extract.tmpl` 全文替换为（实测把幻觉类型收敛、消除凭空造项目）：
```
你是简历信息抽取器。你的唯一任务是「复制」，不是「创作」。
规则：
1. 每个字段的值只能来自简历原文。原文里没有提到的东西，一律输出空字符串或空数组。
2. 特别地：如果原文没有项目/作品/论文的经历，「项目经历」必须输出空数组 []，绝对不能编造一个项目出来。
3. 数组元素的个数必须和原文里实际出现的条数一致：原文有 1 段教育就只输出 1 段，原文有 1 段工作就只输出 1 段。
4. 「职责描述」逐字复制原文，不要改写、不要补充、不要润色。
5. 只输出 JSON 对象，第一个字符是 {，最后一个字符是 }。不要解释文字、不要 Markdown 代码块。
```
`rewrite.tmpl` 的第 19 行补齐为 `严格按给定 JSON schema 输出，只输出 JSON 对象，不要输出任何额外文字`，并追加一条针对 `rewritten.json:28-38`「改写说明」幻觉的约束：
```
6. 「改写说明」的每条原因，必须能对应到原文里实际存在的某个表述，不得编造原文没有的信息。
```
`manifest.yaml:30-33` 的 system 提示同步明确：`找不到的字段：字符串类型填空字符串 ""，数组类型填空数组 []`。

---

### S4. `llm.ts` 的默认 `max_tokens: 512` 在 0.8B 上处于临界，默认温度需按模型大小分档

**问题**
`llm.ts:86` 的 `max_tokens ?? 512` 对 0.8B 偏紧；而 `llm.ts:84` 的 `temperature ?? 0.2` 目前是「单值对所有模型」——新基线有 0.8B/2B/4B/9B 四档，单一默认值不再合适。

**证据**
- `app/src/orchestrator/llm.ts:84`：`temperature: opts.temperature ?? 0.2`
- `app/src/orchestrator/llm.ts:86`：`max_tokens: opts.max_tokens ?? 512`
- `app/src/orchestrator/llm.ts:27-39` 的 `ChatOptions`：**无模型档位/尺寸字段**，无法按模型分档设默认温度（`llm.ts:18-25` 的 `LLMClientOptions` 同样没有）。
- 【码】0.8B 实测 `max_tokens` 扫描：256 → `finish=length` JSON ✗；**384 / 512 / 768 / 1024 → `finish=stop` JSON ✓**（实际 completion ~281）。
- 【码】默认参数组合实测（0.8B）：(temp 0.2, mt 512) → 4/6 JSON 合法、2 次 `finish=length`；(temp 0.1, mt 1024) → 5/6；**(temp 0.1, mt 512) → 6/6 无失败** → **瓶颈是 token 预算而非温度**。
- 【码】温度扫描（0.8B，mt 512，N=6）：temp 0.1 → 6/6 JSON、0 幻觉；0.3 → 5/6；0.5 → 6/6、2 幻觉；0.7 → 6/6、1 幻觉；0.9 → 5/6、3 幻觉 → **幻觉随温度上升，与「≥0.7 会崩坏」的调研方向一致**。
- 【码】场景层已显式设温度：`manifest.yaml:44`（extract，0.1）、`manifest.yaml:70`（rewrite，0.3），`max_tokens` 为 1024 / 2048（`manifest.yaml:45 / 71`）→ **场景层已安全，问题在客户端默认值的兜底路径**。

**建议改法**
1. `llm.ts:84-86` 改为按模型档位分档（新增 `LLMClientOptions.modelTier`，`llm.ts:18-25`）：
   ```ts
   const tier = this.opts.modelTier ?? 'medium'
   const defTemp = tier === 'tiny' ? 0.1 : tier === 'small' ? 0.2 : 0.3
   const defMaxTokens = tier === 'tiny' ? 768 : tier === 'small' ? 1024 : 2048
   ```
   档位建议：`tiny`=0.8B（temp 0.1 / mt 768）、`small`=2B（temp 0.2 / mt 1024）、`medium`=4B（temp 0.3 / mt 2048）、`large`=9B（temp 0.3~0.5 / mt 2048）。
2. `llm.ts:86` 的兜底值从 **512 提到 768**（实测 384 是安全线，768 留余量）。
3. `llm.ts:176-191` 的 `chatWithRetry` 增加**长度失败的处理**：`finishReason === 'length'` 时，把重试提示改成「上一次输出被截断，请精简内容后重新输出」（当前 `llm.ts:188` 的统一提示不区分截断与格式错）。
4. `llm.ts:8` 的注释「禁止依赖原生 tool_calls」需要更新——B2 修好后是**三通道**（原生 + JSON 回退 + XML 回退）。

---

### S5. `minMemoryGB` 语义必须扩展：拆成 `minRamGB` / `minModelTier` / `requiresVulkan`

**问题**
现字段只表达「内存够不够」，但新基线下「内存够 ≠ 能跑」：8GB 内存 + 无 Vulkan 的 Windows 机器跑不了加速版；而 0.8B 场景在 4GB 机器上完全能跑。

**证据**
- `app/src/orchestrator/types.ts:89-90`：
  ```ts
  /** 最低内存需求 GB */
  minMemoryGB?: number
  ```
  **无** `minModelTier` / `requiresVulkan` / `backend` / `businessRules` 字段。
- `app/scenarios/resume-rewrite/manifest.yaml:15`：`minMemoryGB: 8`（对 2B 主力是合理的，但对 0.8B 档过高）。
- `app/scenarios/resume-rewrite/manifest.yaml:41-43 / 67-69`：`prompt_ref` / `schema_ref` / `schema_name` 在 `types.ts:40-53` 的 `LLMStep` 中**都不存在**（`LLMStep` 只有 `system` / `user` / `schema` / `temperature` / `maxTokens` / `output`）；`manifest.yaml:82` 的 `requiresPermission: true` 在 `types.ts:55-64` 的 `ScriptStep` 中也不存在（只有 `permission`）。**这些是待 runner 实现时的类型对齐问题，不是本次迁移引入的，但既然要改 types.ts，建议一并补上。**

**建议改法**
1. `types.ts:89-90` 替换为：
   ```ts
   /** 最低物理内存需求 GB */
   minRamGB?: number
   /** 最低可运行模型档位 */
   minModelTier?: 'tiny' | 'small' | 'medium' | 'large'
   /** 是否有可用的 GPU 后端（Windows 核显需 Vulkan） */
   requiresGpu?: boolean
   /** 允许的后端，缺省表示任意 */
   backends?: ('cuda' | 'vulkan' | 'metal' | 'cpu')[]
   ```
2. `manifest.yaml:15` 改为 `minRamGB: 6` + `minModelTier: small`（2B 主力档）。若场景要支持 0.8B 降级运行，改成 `minRamGB: 4` + `minModelTier: tiny`，由运行时按实际硬件选档（0.8B 场景包单独出 `resume-rewrite-lite`）。
3. **同时补齐 manifest 与 types 的字段缺口**：`types.ts:40-53` 的 `LLMStep` 增 `prompt_ref?` / `schema_ref?` / `schema_name?` / `businessRules?`；`types.ts:55-64` 的 `ScriptStep` 增 `requiresPermission?`。

---

## 可选优化清单

- **O1. 场景 manifest 的 `prompt_ref`/`schema_ref` 与内联 `system`/`user` 双轨并存** —— `manifest.yaml:30-40` 内联了 system+user，同时 `manifest.yaml:41` 又引 `prompts/extract.tmpl`，且两者内容重复（`manifest.yaml:32-33` vs `extract.tmpl:11-13`）。建议只留 `prompt_ref` 一条路径，把 system 提示也并入 tmpl 文件，避免两处措辞漂移（这正是 S3 里「rewrite.tmpl 少一句」的成因）。
- **O2. `guard.ts` 的 `BusinessRule.check` 签名不足以做跨步骤校验** —— `guard.ts:28-32` 只有 `(value) => string | null`。要实现「改写后工作经历条数 == 原抽取条数」，需扩签名为 `(value, ctx?: { upstream?: Record<string, unknown> })` 或在调用侧用闭包注入上游值（`guard.ts:153-154` 处 `guardStructured` 的 `rules` 参数天然可用闭包包装）。
- **O3. `llm.ts:47-48` 的 `reasoningLength` 应做成硬约束** —— B1 修好后，若 `reasoningLength > 0` 说明模板/`--reasoning` 配置被改动（换模型、换模板、llama-server 升级都可能触发），应直接判失败而不是继续解析 `content`。
- **O4. 0.8B 的结构化输出建议独立成「校验后修正」两阶段** —— 实测 0.8B 在「抽出 + 改写」串联时错误会累积（extract 阶段编造的字段进入 rewrite 阶段，rewrite 阶段基于假信息再创作）。建议 0.8B 档只跑 `extract_profile`（单步），`rewrite` 步骤对 0.8B 降级为「只重排不创作」。
- **O5. `types.ts:11-19` 的 `JSONSchema` 子集偏窄** —— 无 `minItems`/`maxItems`/`minLength`/`oneOf`/`anyOf`/`null`。小模型场景下 `minItems: 1` 之类的约束**很有用**（强制数组至少一条）——但它恰恰是 S1 里导致幻觉的机制，所以更应该用它做「上限」而非「下限」（`maxItems` 限制模型输出 20 条工作经历这种明显异常）。扩接口时优先加 `maxItems` / `minLength`。
- **O6. 模型完整性校验应在下载环节固化** —— 排查过程中遇到的 GGUF 尾部零填充损坏（文件大小正确但 SHA-256 不符，1MB 块全零）会导致**输出全是乱码且不报错**。若项目走 HF 下载，必须比对 LFS `oid`（= SHA-256）并校验 HTTP 206 + `Content-Range`；这是本次排查的副产品，与 Qwen3.5 迁移无关，但同样会毁掉小模型体验。

---

## 附录：本次实测环境与关键数据

- llama.cpp **b12038**，原生支持 `qwen35` 架构（`general.architecture = qwen35`）
- 模型：Qwen3.5-0.8B Q4_K_M（0.53GB）、Qwen3.5-2B Q4_K_M（1.28GB）
- llama-bench（2B Q4_K_M）：1.18 GiB，pp128 **1467.68 t/s**，tg32 **118.44 t/s**
- KV cache：ctx 4096 → 48.00 MiB；ctx 8192 → 96.00 MiB（0.8B 与 2B 相同）
- compute buffer：0.8B 39.02 MiB、2B 60.02 MiB
- **model buffer 在默认 ctx 262144 下 = 3072 MiB** → **必须显式传 `--ctx-size`**（`sidecar.rs:162-163` 已做，正确）
- 官方模板字节级核对：`/tmp/llamatest/q35-official.jinja:149-153`，else 分支为 `<think>\n\n</think>\n\n`；**U+200B 零宽空格出现次数 = 0**（WebFetch 的相关说法为误报）

### 与用户前提冲突的两点（需明确采信）

1. **「Qwen3.5 默认关闭思考」对模型模板成立，但对 llama-server 运行时行为不成立** —— `--reasoning auto`（默认）会探测并覆盖模板默认值。见 B1（含实测复现数据）。
2. **「Qwen3.5 的 tool-call 文本格式与 Qwen3 一致」与现状不构成兼容** —— 格式一致，但 `llm.ts:205-274` 从来就没解析过这种格式（Qwen3 时代也没解析）。见 B2。
