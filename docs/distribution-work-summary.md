# 分发基建改造 —— 工作整理

> **一句话**：从「技术底子很好但外部完全看不见」，到「能被外部使用、能被外部贡献、核心主张可被机器验证」。
>
> **范围**：`feat/distribution-infra` → `main`，33 个提交
> **最终 commit**：`7ac5de6`（main 与特性分支同点）
> **状态**：CI 9 个 job 全绿 · Release v0.2.0 已发布 · 端到端安装链路已验证

---

## 一、四条主线

### 1. 分发基建 —— 从「没人知道它能干什么」到「一条命令装上」

| 交付物 | 说明 |
|---|---|
| `install.sh` / `install.ps1` | 一键安装，不需要 Node/Rust/Python |
| `SHOWCASE.md` | 用户案例收集页（此前案例为零） |
| README 对比表 + FAQ + Star History | 核心论点前置到第一屏 |

**关键设计决策**：安装脚本**不硬编码资产名**。Tauri 的 productName 是中文，产物文件名含中文、空格与版本号 → 硬编码则 Release 一改命名规则就全线装不上。改为**运行时向 GitHub API 要真实资产清单**，按后缀匹配。

**实测验证**：
```
从 GitHub Release 下载 → 匹配正确资产 → 安装到 /Applications
→ Local AI Assistant.app → app 进程正常启动 ✓
```

### 2. MCP stdio 只读接入 —— 扩宽「能力来源」，不扩宽「模型自由度」

- `app/src-tauri/src/mcp.rs` + 独立可执行文件 `src/bin/mcp-server.rs`
- 4 个只读工具：`read_file` / `list_directory` / `stat_file` / `search_files`
- 协议 **dual-era**：同时支持 legacy `initialize` 握手与 modern `server/discover`
  （2026 年 MCP 客户端双代并存，只实现一代 = 一半客户端连不上）
- modern 客户端报不支持版本 → 回规范定义的 `-32022` + `supported` 列表

**安全边界全部复用既有 `permission.rs`，无新增绕过路径**：

| 约束 | 实现 |
|---|---|
| 授权必须显式 | 启动即最小权限（`--allow`） |
| 输出上限 | 由**服务端**决定（调用方要多大都不给） |
| 符号链接 | 按**真实路径**判定（非词法路径） |
| 审计日志 | 只记 `tool` / `ok` / `bytes` —— **不记路径** |
| 写操作 | 第一版**不暴露任何写工具** |

**实测验证**（从 Release 下载的二进制）：
```
initialize 握手 → protocolVersion 2025-06-18 ✓
tools/list → 4 个工具的 schema 完整 ✓
```

### 3. 场景生态开放 —— 外部贡献者 10 分钟提交一个场景包

**★★ 关键决策：只收「纯声明式」场景包 ★★**

场景包有两个代码执行入口（`businessRules[].check` → `new Function`；`tools[]` → 动态 `import()`），都能拿到宿主全局对象 → 外部场景包等于任意代码执行。

解法不是「先开放再修安全」，而是**只收不触发 eval 的场景** → 安全洞**天然关闭** → 生态**立刻可开**，不必先做 QuickJS/Worker 隔离。

| 交付物 | 说明 |
|---|---|
| `app/scenarios-schema/manifest.schema.json` | 场景结构的**唯一真相源**（代码里字段白名单从它派生，漂移由 CI 拦截） |
| `npm run scenario:new` / `scenario:check` | 骨架开箱即过校验 |
| 校验路径 | 走**产品真正的加载器**（`loadScenario`），不是自己再读一遍 YAML |
| 内置场景豁免 | 用 **git 跟踪状态**判定（客观事实），不是硬编码名单 |
| 配套 | `docs/scenario-contributing.md` + 文档站页面 + 贡献 issue 模板 |

### 4. 核心论证强化 —— 把「确定性」从主张变成可运行的证据

**★★★ 发现原论证不够强，并做了修正 ★★★**

原文是「小模型多轮 tool-call 仅 41.8%，失败率 58%」—— 这个论证**站不住**：若多轮可靠性随规模单调递增，结论就是「用大模型就好了」。

BFCL V4 官方榜单（2026-04-12）显示它**不单调**：
```
Qwen3-14B(34.8%) < Qwen3-8B(41.8%)
Llama-3.3-70B(21.5%) < Qwen3-8B
xLAM-2-8b(70.0%) > Claude Opus 4.5(68.4%) > Qwen3-235B(44.9%)
```

这让论证**更强**而非更弱：真正的理由不是「模型不够强」，而是「**它的强度不可预测**」—— 而用户是不知道该选哪个模型的电脑小白。

| 交付物 | 说明 |
|---|---|
| `docs/architecture.md` | 完整论证，**主动列出反面证据**（NVIDIA 立场论文、xLAM、小模型 agent 成功案例、评测噪声）与我们付出的代价 |
| `scripts/eval_harness.ts` | 评测台：同一输入跑 N 次必须**逐字节相同**（确定性 stub → 差异一定来自引擎侧；不需下模型，秒级，可进 CI） |
| `scripts/test_architecture_doc.ts` | 论证不退化守卫（重点守「**反面证据不许被删**」—— 删掉它论证就变成只挑有利证据） |

---

## 二、修掉的 15 个真 bug（不是文案问题）

### 测试与 CI 层面

| # | Bug | 影响 |
|---|---|---|
| 1 | `cargo test --lib` 只跑 190 个，README 声称 213 个 | **23 个集成测试从未在 CI 执行过**；其中 `invariant_test.rs` 守的是一条曾真实失败过的护栏 |
| 2 | `cargo test --tests` 会编译失败 | `tests/` 下两类文件编译方式不同（`crate::` 只能 `include!` 进 lib，`local_ai_assistant_lib::` 只能独立编译） |
| 3 | README 事实守卫取整语义写错 | `Math.floor(n/10)===n` 实际只接受「327」 |
| 4 | 守卫只检查「正确值在不在」，不检查「过期值还在不在」 | 实测抓到英文 README 残留「87-segment」 |
| 5 | CI job 名「Rust 测试（162 项）」与实际不符 | 误导 |
| 6 | 评测报告含时间戳 | 每次跑测试都产生 diff 噪音 |
| 7 | CI 失败不可诊断 | artifact / 日志 / 摘要三条路都要额外权限 → 改为 `::error` 注解（零权限、机器可读） |
| 8 | **`publish` 被 Intel 排队拖住** | GitHub 语义是「job 必须等所有 needs 完成」，`if: always()` 只保证「依赖失败时也跑」，**不保证「不等依赖」** → 表现为「两个平台都构建成功了，但 Release 一直不出现」 |

### Release 打包层面

| # | Bug | 根因 |
|---|---|---|
| 9 | `tauri build` 失败 | Cargo 有两个 bin target，Tauri 不知道打包哪个 → 加 `default-run`。★ 本地 `cargo build` **正常**，只有 `tauri build` 失败，极难自查 |
| 10 | 运行时下载无重试 | llama.cpp release 偶发 `HTTP2 framing layer` → HTTP/2 → HTTP/1.1 各重试 3 次 |
| 11 | MCP 产物收集找不到文件 | 步骤没设 `working-directory` → 在仓库根找 `target` |
| 12 | MCP 上传路径不对 | `upload-artifact` 的 path 相对**仓库根**解析，不是相对 working-directory |
| 13 | 断言看不到 draft Release | `gh release view` 查不到 draft → 改用 `gh api` |
| 14 | shell 里跑 `gh` 认证失败 | action 自带 token，**CLI 不共享** → 补 `GH_TOKEN` |
| 15 | **产物名被吞成「AI.」** | ★ 查 Tauri v2 官方文档才确认：**`productName` 决定安装包名，`mainBinaryName` 只管 app 内可执行文件名** → 改用英文 productName + `bundle.macOS.bundleName` 保留中文显示名 |

### 另有三个真实的产品缺陷

| Bug | 影响 |
|---|---|
| **Linux 上总内存恒为 16GB** | `total_memory_gb()` 缺 Linux 分支 → 64GB 机器被当成 16GB → **选型档位全错** |
| **浏览器测试三个 flaky 源头** | 固定端口（9401/9402）+ `sleep(3500)` 死等 + Chrome 路径硬编码 → CI macOS 偶发失败 |
| **`install.sh` 的 dmg 挂载检测** | `hdiutil -quiet` 抑制了输出 → 挂载点取不到 → 「挂载失败」但 dmg 其实挂载成功了 |

---

## 三、工程规模变化

| 项 | 改造前 | 改造后 |
|---|---|---|
| 前端测试链 | 87 段 | **94 段** |
| Rust 单测（CI 实际执行） | 190 | **242** + 1 集成测试 |
| CI job | 4 | **9** |
| 守卫脚本 | 79 | **90** |
| 场景包 | 10（仅内部） | **10 + 外部可贡献** |
| 一键安装 | 无 | **install.sh + install.ps1** |
| MCP | 无 | **只读 stdio server** |
| Release | 0 | **v0.2.0 已发布（4 个产物）** |

---

## 四、这一轮最贵的学费：CI 诊断机制

我改了 **6 版**诊断才让 CI 失败真正可诊断，代价是 6 轮 CI 往返。

### 三个关键知识点（都是踩过才知道）

**① GitHub 注解有 1024 字符上限 —— 超限整条静默丢弃**
现象极具误导性：诊断步骤 `success`，但 API 里 **0 条注解**。

**② `echo "::error ..." | head -c N` 的注解到不了 GitHub**
GitHub 只解析**直接写到工作流 stdout** 的命令。管道会把它吃掉 → 必须让 echo 直达 stdout，截断在命令替换里完成。

**③ artifact / Actions 日志 / job 摘要三条路都要额外权限**
只有 `::error` 注解是零权限门槛 + 机器可读。

### 诊断的四个必要条件（缺一不可）

```
① 能被程序取走        → ::error 注解（不是只写 artifact）
② 包含真正的失败现场   → 上下文 + stderr（不是只有尾部）
③ 不经过管道          → echo 直达 stdout
④ 长度不超通道限制     → ≤1000 字符
```

### 另一个反复栽的坑：「注释干扰判据」

判据读源码做字面量匹配时，正则会先匹配到**注释里**的相同字面量 → 守卫误报自己。**实测栽了四次**：

1. 注释「不给 contents: write」→ 被判为越权
2. 注释「`set -euo pipefail` 下 find 无匹配返回非 0」→ 被判为启用了 set -e
3. 注释「`No files were found with the provided path: mcp-out/.`」→ 被判为路径错误
4. 注释「原来的做法：await sleep(3500)」→ 被判为有长死等

**这类误报比漏报更危险** —— 会让人去修一个不存在的问题。现已抽成共享函数 `stripComments(src, prefix)`（`scripts/test_assert.ts`），判据不再各自实现。

---

## 五、已验证的完整闭环

```
① 从 GitHub Release 下载 → 匹配正确资产 → 安装到 /Applications → app 进程启动 ✓
② 从 Release 下载 mcp-server → initialize 握手 → tools/list 正常 ✓
③ CI 9 个 job 全绿（含此前反复失败的 macOS 与 ubuntu Rust）✓
④ 本地：94 段前端测试链全绿 + 242 个 Rust 单测全绿 ✓
```

---

## 六、已知未做 / 待决策

| 项 | 说明 |
|---|---|
| **Windows 真机实测** | ★ 仍是「8GB 核显能跑」这个核心主张唯一未被实测支撑的部分。README 标注「二进制已备，真机验收进行中」，并已公开征募一台 Windows 机器（约 20 分钟，不需要会编程） |
| **Linux 支持** | README 标注「未验证」。Linux 内存探测修复已在 main，但发布产物只有 macOS/Windows |
| **tag `v0.2.0` 落后 main 12 个提交** | 其中含 Linux 内存修复与浏览器 flaky 修复。★ 对已发布安装包**无影响**（Linux 未验证 / 产物只有 mac+Win；flaky 只影响 CI 不影响产物），但下次发版应包含 |
| **本地 `main` 分支引用落后** | 远程 main 正确（`7ac5de6`），仅本地引用未更新，`git fetch` 即可 |
| **god file 拆分** | `runner.ts` / `autopilot.rs` —— 刻意推迟：先用评测台把行为锁住，拆分才有安全网 |
| **`businessRules` 声明式 DSL** | 把 `check` 从 eval 变成声明（当前靠「只收纯声明式场景包」规避） |
| **gh CLI token 失效** | `gh auth login` 需浏览器交互。不影响 push，但影响 `workflow_dispatch` 手动触发 Release |
