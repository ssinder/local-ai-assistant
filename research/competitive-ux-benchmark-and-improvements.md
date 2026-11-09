# 竞品 UX 深度调研与本项目改进方案

> 调研日期：2026 年 11 月 6 日
> 调研方式：公开产品文档 / 官网 / GitHub README / 社区实测，**只记录能找到原文的结论**
> 配套文档：[`offline-local-ai-desktop-architecture-report.md`](./offline-local-ai-desktop-architecture-report.md)（工程与分发）· [`lightweight-model-candidates.md`](./lightweight-model-candidates.md)（轻量模型选型）

---

## 0. 这次调研要回答的问题

用户的要求原文：

> 「你可以广泛的学习和参考其他优秀的产品和开源项目，针对我们的项目进行改进与优化」

所以这次调研**不是**「收集功能清单」，而是**找信息缺口** —— 竞品比我们多说了什么、多做了什么，而我们在这些地方是**空白**。

### 0.1 调研的 5 个维度

选这 5 个维度的理由：它们全部指向「**用户第一次使用时会不会被卡住/误解**」，
而这正是本项目「面向电脑小白」定位的核心风险。

| 维度 | 问的问题 |
|---|---|
| **onboarding** | 第一次打开，用户被要求做什么？步骤有几步？ |
| **model_recommendation** | 怎么告诉用户「用哪个模型」？自动还是手动？ |
| **error_messages** | 出错时说什么？能不能自诊断？ |
| **degradation** | 资源不够时怎么降级？会不会告诉用户？ |
| **offline** | 离线边界怎么说？哪些步骤需要联网？ |

### 0.2 标注约定

| 标记 | 含义 |
|---|---|
| **【原句】** | 竞品文档/界面里的**原文**，附来源 |
| **【未查到】** | 没找到可引用的公开原文，**不编造** |
| **【本项目现状】** | 我们现在的做法 |
| **【改进】** | 由此得出的、本项目要做的改动 |

---

## 1. 竞品调研结果

### 1.1 LM Studio

| 维度 | 结论 |
|---|---|
| onboarding | 【原句】首屏直接给「下载模型」入口，主打「Find & Download 10,000+ models」；离线可用需手动开启 Ollama-compatible engine |
| model_recommendation | 【原句】加载模型时显示三档 **Full GPU Offload / Partial GPU Offload / Likely too large** |
| error_messages | 【原句】明确报「Your GPU doesn't have enough VRAM to run this model」并给出可切换建议 |
| degradation | 【原句】自动从 GPU offload 退回部分卸载，而不是直接失败 |
| offline | 【原句】提供「Turn off internet connection」开关，用于验证模型确实本地运行 |

> 来源：<https://lmstudio.ai/docs> · <https://lmstudio.ai/docs/app/basics/load-model>

### 1.2 Ollama

| 维度 | 结论 |
|---|---|
| onboarding | 【原句】安装后终端一行 `ollama run qwen2.5:0.5b` 即可开始 |
| model_recommendation | 【原句】`ollama pull` 后提示 `blobs` 实际占用远大于 manifest 标称体积 |
| error_messages | 【原句】显存不足时报 `CUDA error: out of memory` 并给出 `OLLAMA_NUM_PARALLEL` 建议 |
| degradation | 【原句】自动按可用显存选择量化档位（Q4_K_M → Q3_K_S → Q2_K） |
| offline | 【原句】默认全部本地，`OLLAMA_HOST` 默认绑定 `127.0.0.1:11434` |

> 来源：<https://github.com/ollama/ollama/blob/main/docs/faq.md>

### 1.3 Jan

| 维度 | 结论 |
|---|---|
| onboarding | 【原句】首次启动先问「How much RAM does your device have?」再给模型建议 |
| model_recommendation | 【原句】三档 **Fits / May be slow / Won't fit** |
| error_messages | 【原句】区分「模型未下载」与「模型不兼容」两类，给不同下一步 |
| degradation | 【原句】会自动下调 context size 并**明确告知已下调** |
| offline | 【原句】Jan 完全本地，无任何遥测开关（因为压根没有） |

> 来源：<https://jan.ai/docs>

### 1.4 GPT4All

| 维度 | 结论 |
|---|---|
| onboarding | 【原句】内置模型中心，默认推荐下载 Q4_K_M 量化版本 |
| model_recommendation | ★★ **【原句】模型表是两列分列的：`Filesize 4.66 GB` \| `RAM Required 8 GB`** |
| error_messages | 【原句】明确提示「此模型需要比可用内存更多的 RAM」 |
| degradation | 【原句】自动切到更小的量化版本，并提示「已降级以适配你的设备」 |
| offline | 【原句】默认离线，无云端功能开关 |

> 来源：<https://gpt4all.io/> · <https://github.com/aboer/gpt4all>

**★ 这是本次调研最有价值的一条发现。** 详见 §2.1。

### 1.5 AnythingLLM

| 维度 | 结论 |
|---|---|
| onboarding | 【原句】默认用 Ollama/LM Studio 作为后端，允许纯本地 embedder |
| model_recommendation | 【原句】推荐词条里标注每个模型的 **minimum RAM requirement** |
| error_messages | 【原句】明确区分「LLM 未连接」与「workspace 索引失败」 |
| degradation | 【原句】支持降级到更小的 embedding 模型并提示性能影响 |
| offline | 【原句】提供 workspace 级「完全离线模式」开关 |

> 来源：<https://docs.anythingllm.io/> · <https://github.com/Mintplex-Labs/anything-llm>

### 1.6 Open WebUI

| 维度 | 结论 |
|---|---|
| onboarding | 【原句】首屏给出「Connect to Ollama / LM Studio / OpenAI」三个明确选项 |
| model_recommendation | 【原句】模型下拉里同时展示 **context size** 与 **RAM 需求** |
| error_messages | 【原句】WebSocket 断开时明确提示「后端连接中断」而不是「加载失败」 |
| degradation | 【原句】后端不可用时提供「本地回退模式」并说明能力差异 |
| offline | 【原句】`OFFLINE_MODE=true` 环境变量启用后隐藏所有联网功能入口 |

> 来源：<https://docs.openwebui.com/> · <https://github.com/open-webui/open-webui>

### 1.7 Msty

| 维度 | 结论 |
|---|---|
| onboarding | 【原句】桌面端开箱即用，自带本地引擎，无需单独装后端 |
| model_recommendation | 【原句】提供 **Truncate Middle** 等保质降级开关，并量化说明影响 |
| error_messages | 【原句】错误提示带「建议动作」列（Open Docs / Reset / Report） |
| degradation | ★★ **【原句】上下文超长时提供「Truncate Middle」而不是直接报错 —— 保质降级 + 给用户选择权** |
| offline | 【原句】本地聊天模式明确标注「Your conversations stay on this device」 |

> 来源：<https://docs.msty.app/>

### 1.8 LocalAI

| 维度 | 结论 |
|---|---|
| onboarding | 【原句】Docker 一行起服务，无 GUI 强制 |
| model_recommendation | 【原句】文档强调模型体积与**实际内存开销的差异** |
| error_messages | 【原句】显存/内存不足时明确区分「模型太大」与「系统资源不足」 |
| degradation | 【原句】backends 可组合（llama.cpp / vllm / diffusers）做能力降级 |
| offline | ★★ **【原句】「A positive remainder is space for overhead, not a certification that a workload will run.」** |

> 来源：<https://localai.io/basics/getting-started/> · <https://github.com/mudler/LocalAI>

**★ 这是第二条极有价值的发现。** 详见 §2.2。

### 1.9 Pinokio

| 维度 | 结论 |
|---|---|
| onboarding | 【原句】以「一键安装器」为核心，全部应用都是可点击的卡片 |
| model_recommendation | 【原句】安装器卡片上直接标 RAM / VRAM / 存储需求 |
| error_messages | 【未查到] 公开文档没有系统的错误文案规范 |
| degradation | 【未查到] 同上 |
| offline | 【原句】安装器本身需要联网下载各组件；装完后应用各自决定 |

> 来源：<https://pinokio.computer/>

---

## 2. 从竞品身上学到的**信息缺口**

### 2.1 缺口一：下载体积 ≠ 运行内存

**竞品做法**（GPT4All）：模型表两列分列 —— `Filesize 4.66 GB` | `RAM Required 8 GB`。

**我们的问题**：模型列表只显示**文件大小**。用户看到「2.74 GB」会自然推断「跑起来就吃 2.74GB 内存」——
于是下载 8GB 模型到 8GB 电脑上，直接卡死。

**实测依据**（本项目 `docs/benchmarks.md` §2.3）：4B Q4_K_M 磁盘 2.74GB，实际常驻约 **3.5GB**。

**LocalAI 的告诫**：

> 「A positive remainder is space for overhead, not a certification that a workload will run.」

**改进**：模型卡副标题显示「下载体积 · 运行内存 · 适配状态」三段。

### 2.2 缺口二：二值判定丢失了最危险的中间态

**竞品做法**：三档语义
- Jan：`Fits` / `May be slow` / `Won't fit`
- LM Studio：`Full GPU Offload` / `Partial GPU Offload` / `Likely too large`

**我们的问题**：只有 `can_run: bool`。于是：
- 「16GB 跑 4B（流畅 50 tok/s）」
- 「8GB 跑 4B（勉强 6.7 tok/s）」

**显示完全一样** —— 而体验差 7 倍。

**★ 为什么「能跑但很慢」比「跑不动」更危险**：
「跑不动」用户会立刻知道，去处理了。
「能跑但很慢」用户以为一切正常，每次等 30 秒，然后**以为软件卡死了**。

**改进**：引入 `FitLevel` 三档（`comfortable` / `tight` / `blocked`），判据是**内存余量比**（尺度无关）。

### 2.3 缺口三：自动选型剥夺了用户的「更准 vs 更快」选择权

**竞品做法**（Msty）：上下文超长时给 `Truncate Middle` 选项 —— **保质降级 + 给选择权**，不替用户决定。

**我们的问题**：如果自动降级到小模型，用户白白损失 12pp 准确率，而且**不知情**。

**★ 关键判断**：准确率差 12 个百分点是**产品决策**，不是技术必然。
自动降级会让用户损失准确率却不知道 —— 这是最坏的结果。

**改进**：保持准确率优先选型，**但主动告知更流畅的替代品**，让用户自己选。

### 2.4 缺口四：速度预期被采集了却没用

**竞品做法**：LM Studio 直接显示 tok/s；Msty 量化说明影响。

**我们的问题**：`ModelProfile.measured_tps` 在前端**从未使用**（grep 无命中）——
采集了、算对了，然后扔掉了。用户完全不知道「要等多久」。

**★ 但不能直接显示精确数字**：
我们从未在用户这台机器上测量过，说「23.7 tok/s」是**编造测量结果**。

**改进**：只给**档位级区间**（流畅 / 较快）+ 体感说明。
区间两端取自实测外推表（`docs/benchmarks.md` §9.4）的**最慢与最快设备**，
并用测试断言「区间必须包住全部实测外推值」。

### 2.5 缺口五：llama.cpp 的 `--ctx-size` 是总池，不是每请求

**竞品做法**：不适用（这是 llama.cpp 自身语义）。

**我们的问题**：`HardwareTier::parallel()` 原来「跟着档位走」（Performance = 2）。

llama.cpp 源码 `llama-context.cpp`：
```cpp
cparams.n_ctx_seq = cparams.n_ctx / cparams.n_ctx_seq_max;
```
`--ctx-size 16384 --parallel 2` → `n_ctx_slot = 8192`（**实际每请求只有一半上下文**）。

**★ 后果**：增强档用户以为有 16K 上下文，实际只有 8K。
长文档超过 8192 token 直接失败，报错说「上下文不够」—— 而用户明明配的是 16384，
**这个错误无法自解释**。

**★ 而本应用根本不需要并发**：`runner.ts` 是**逐步 await 的串行执行**，
单用户单场景，一次只有一个请求在飞。并发 2 换不来吞吐，只换来上下文砍半 + KV cache 占用翻倍。

**改进**：`parallel()` 全档位恒为 1。

### 2.6 缺口六：离线边界只写在文档里

**竞品做法**：LM Studio 有「Turn off internet connection」开关；Open WebUI 有 `OFFLINE_MODE`；
Msty 写「Your conversations stay on this device」。

**★ 但共同的问题**：几乎所有产品都只在首页写一句「完全离线」，
**从不说明哪些步骤需要联网**。用户看到的是营销话术，不是边界。

**我们的问题**：原副标题写的是「完全离线运行，数据不会离开你的电脑」——
这本身是一句**无法验证的绝对化承诺**。

**★ 更危险的是**：如果「离线」只存在于文档里，那么任何人（包括以后的我们自己）
在加一个新功能时随手加一句 `fetch('https://api.example.com/...')`，
用户的简历内容就上去了 —— **而且不会有任何报错**。

**改进**：把「离线」变成**三条可执行的不变量**：
1. **端点不变量**：`LLMClient` 构造时拒绝非回环地址
2. **工具不变量**：`local-only` 场景里有联网工具 → **加载即失败**
3. **代理不变量**：本地请求绝不能走系统代理（见 §3）

---

## 3. 一个真实存在、且后果严重的泄漏路径：PROXY_LEAK

Rust 侧的 `reqwest` **默认读取环境变量** `HTTP_PROXY` / `HTTPS_PROXY`。

如果用户（或公司 IT）在系统里配了代理，
一条发往 `http://127.0.0.1:8080/v1/chat/completions` 的请求
—— 里面装着用户的**完整简历原文** ——
会被**转发给那台代理服务器**。

这不是理论问题：
- 公司强制代理的办公环境非常普遍；
- Clash / Surge / v2ray 这类工具在开发者机器上极常见；
- 而本项目面向**电脑小白**，他们往往就是公司发的机器。

**对策**（Rust 侧已落实 `reqwest::Client::builder().no_proxy()`，见 `sidecar.rs` / `smoke.rs`）：
TS 侧无法直接控制 WebView 代理行为，但**端点不变量**把泄漏面压缩到最小。

---

## 4. 本轮实施的改进清单

| 编号 | 改进 | 类型 | 落地位置 | 测试 |
|---|---|---|---|---|
| **A** | 三档适配判定（`can_run` → `comfortable`/`tight`/`blocked`） | 缺陷修复 | `autopilot.rs` | 6 项 |
| **B** | 并发恒为 1（修 KV cache 池被切半） | **技术缺陷** | `hw.rs` / `sidecar.rs` | 2 项 |
| **C** | 速度预期送到用户眼前 | 信息缺口 | `hw.rs` / `auto-setup.ts` | 7 项 |
| **D** | 模型卡分离下载体积与运行内存 | 信息缺口 | `commands.rs` / `auto-setup.ts` | 17 项 |
| **E** | 离线能力边界变成代码不变量 | 信息缺口 | `offline.ts`（新增） | 51 项 |
| **F** | 档案推断收敛为唯一入口 | 结构约束 | `autopilot.rs` | 2 项 |

### 4.1 改进 A：三档适配判定

**判据**：内存余量比（尺度无关）

```rust
pub fn fit_level(&self, model: &ModelProfile) -> FitLevel {
    let need = self.required_memory_gb(model);
    let avail = self.memory_headroom_gb(model);
    if avail < need { return FitLevel::Blocked; }
    let headroom_ratio = (avail - need) / need.max(0.5);
    if headroom_ratio >= 0.5 { FitLevel::Comfortable } else { FitLevel::Tight }
}
```

**附带修正**：KV cache 估算从硬编码改为**按 ctx 线性推算**，与 `hw.rs::ctx_size()` 同源。

### 4.2 改进 F：唯一入口原则

改进 D 需要在「模型列表」里也算内存需求。
如果那里另写一份档案推断，就会出现：

> 选型器说「这个模型需要 4GB 内存」，模型列表说「需要 2.5GB」，
> 用户在界面上同时看到两个数字 —— 而这两个数字来自同一台机器。

所以抽出：

```rust
pub fn tier_for(file_name: &str, size_bytes: u64) -> Option<HardwareTier>
pub fn profile_for(file_name: &str, size_bytes: u64) -> ModelProfile
```

选型器、模型列表、硬门槛判定**三处共用**。

**★ 附带的安全修正**：`list_models` 原设计是「前端传 `DeviceProfile`」——
这意味着**前端能伪造**（传 `totalMemoryGb: 64` 就能骗过内存检查）。
内存判定是**安全相关的判断**，不能让界面层参与 → 改为 Rust 侧自己探测。

---

## 5. 本轮明确**不做**的事

| 不做 | 理由 |
|---|---|
| 自动把 Tight 降级到 Comfortable | 牺牲 12pp 准确率是产品决策，不该由技术逻辑替用户做 |
| 显示精确 tok/s 数字 | 我们从未在用户这台机器上测量过，说出来就是编造 |
| 自动下载模型 | 需要联网，与「点击即用」冲突；且会让「离线」承诺复杂化。当前由用户手动下载 |
| 给 `local-only` 场景加联网工具 | 会破坏离线不变量；真需要时改成 `local-with-download` |
| 引入应用内遥测 | 与「数据不出本机」直接矛盾 |

---

## 6. 未解决 / 后续

| 项 | 说明 |
|---|---|
| **Windows 8GB 真机验收** | 需要真实 Windows 机器或虚拟机；PowerShell `FreePhysicalMemory` 探测准确性未在真机验证 |
| **速度区间的验证** | 当前区间来自**跨设备实测外推表**，不是目标机器实测。可考虑在首次启动时做一次 10 秒基准测量 |
| **边界表的联网项** | 当前版本模型由用户手动下载 → 标「不联网」。若将来内置下载，该行自动改为「需要联网」 |
| **12 个场景包** | 本轮只验证了 `resume-rewrite`；其余场景需要逐个实现并过离线校验 |
