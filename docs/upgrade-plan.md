# 万星改造方案（2026-12）

> **这份文档回答**：这个项目距离「普通人下载即用 + 万星」还差什么，按什么顺序补，每一步怎么验收。
>
> **口径纪律**（与仓库其它文档一致）：区分「实测 / 外推 / 未验证」。本文所有事实都带来源（文件行号或实测命令输出）。
>
> **工作方式**：本地仓库 `/Users/jung/Desktop/minimax/localagent`（clone 自 `ssinder/local-ai-assistant`，`main` 与 `origin/main` 同点）。**先在本地做完，不 push**。

---

## 0. 决策前提（2026-12-09 与维护者确认）

| 决策 | 结论 |
|---|---|
| Agent 形态 | **保持「固定流程 + 模型只填内容」的确定性内核**，只把体验做得像 Agent |
| 主线顺序 | 四条主线**依次进行**（上手闭环 → 产品形态 → 生态开放 → 社区传播） |
| 目标市场 | **双语并行**：中文先跑通，英文同步跟进 |
| 交付方式 | 先出方案，再**依次执行任务**，全部先在本地完成 |

### 未决事实（按「无」处理，方案不依赖它们）

| 事实 | 当前假设 | 影响 |
|---|---|---|
| Apple Developer 账号 / Windows 代码签名证书 | **暂无** | 签名与公证做成「有密钥才生效」，不影响现有构建 |
| 真实 8GB Windows 核显测试机 | **暂无** | 「8GB 核显能跑」仍是外推，不在文档里当实测写 |
| Intel Mac / Linux 支持 | **暂不做** | 发布产物仍为 macOS arm64 + Windows x64 |

---

## 1. 现状诊断（实测）

### 1.1 仓库与社区

| 项 | 实测值 | 来源 |
|---|---|---|
| Star / Fork / Issue / PR | **0 / 0 / 0 / 0** | `gh repo view` |
| 创建时间 | 2026-12-02（至今 7 天） | 同上 |
| 最新发布 | v0.2.0（2026-12-04），产物 4 个 | `gh release view v0.2.0` |
| CI | 9 个 job，最近一次全绿 | `gh run list` |
| 代码量 | 约 4.5 万行（TS + Rust） | `wc -l` |

**判断**：工程底子（测试纪律、CI、发布流水线、架构论证）明显高于其知名度。缺的不是代码质量，而是**陌生人能否在 5 分钟内用上**，以及**愿不愿意传播**。

### 1.2 ★★★ 阻断级缺陷：模型源指向一个不存在的仓库

这是本次诊断最重要的发现，**它让「下载即用」这条链路对 100% 的新用户失效**。

| 事实 | 证据 |
|---|---|
| 推荐模型写的是 `Qwen/Qwen3.5-2B-GGUF` | `app/src/orchestrator/model-catalog.json` |
| **该仓库不存在** | HF API 返回 `{"error":"Repository not found"}`（经 hf-mirror 实测） |
| 官方只有 `Qwen/Qwen3.5-2B`（safetensors），GGUF 在社区仓库 | HF 搜索 `Qwen3.5` 列表 |
| 真实来源是 `unsloth/Qwen3.5-{0.8B,2B,4B}-GGUF` | 文件字节数与仓库知识库**完全一致**（见下表） |
| 真实文件名是 `Qwen3.5-2B-Q4_K_M.gguf` | 同上 |
| 知识库只认 `qwen3.5-2b-q4km.gguf` | `app/src-tauri/src/autopilot.rs:140` |

**三处同时失效**：
1. 应用内「一键下载」→ `commands.rs:1697` 运行时调 HF API 取官方 SHA → 仓库 404 → **下载必然失败**。
2. `install.sh` / `install.ps1` 的模型下载 → 同一个仓库 → **失败**。
3. 「打开模型下载页」外链 → **404 页面**。

**而且即使手动下到了文件也用不好**：真实文件名不在知识库里 → 被当成「未实测模型」（准确率占位 60、丢失实测依据）。

| 知识库文件名 | 知识库字节数 | 真实来源文件 | 真实字节数 | 是否一致 |
|---|---|---|---|---|
| `qwen3.5-0.8b-q4km.gguf` | 532,517,120 | `unsloth/Qwen3.5-0.8B-GGUF` / `Qwen3.5-0.8B-Q4_K_M.gguf` | 532,517,120 | ✅ |
| `qwen3.5-2b-q4km.gguf` | 1,280,835,840 | `unsloth/Qwen3.5-2B-GGUF` / `Qwen3.5-2B-Q4_K_M.gguf` | 1,280,835,840 | ✅ |
| `qwen3.5-4b-q4km.gguf` | 2,740,937,888 | `unsloth/Qwen3.5-4B-GGUF` / `Qwen3.5-4B-Q4_K_M.gguf` | 2,740,937,888 | ✅ |

真实 SHA-256（已实测取得，可直接钉死进目录）：

```
Qwen3.5-0.8B-Q4_K_M.gguf  bd258782e35f7f458f8aced1adc053e6e92e89bc735ba3be89d38a06121dc517
Qwen3.5-2B-Q4_K_M.gguf    aaf42c8b7c3cab2bf3d69c355048d4a0ee9973d48f16c731c0520ee914699223
Qwen3.5-4B-Q4_K_M.gguf    00fe7986ff5f6b463e62455821146049db6f9313603938a70800d1fb69ef11a4
```

### 1.3 国内网络下模型下载不可用

| 实测（本机，2026-12-09） | 结果 |
|---|---|
| 直连 `huggingface.co` API | **超时**（20s，HTTP 000） |
| 经代理访问 `huggingface.co` API | **401 Invalid username or password** |
| 直连 `hf-mirror.com` API | 可用（偶发 429 限流） |
| `modelscope.cn` 上是否有同款 GGUF | **没有**（`record not found`） |

**判断**：下载器把 HF 当成唯一源（`downloader.rs:64` 的 `ALLOWED_HOSTS` 只有 huggingface.co 域名），国内用户即使仓库名修对了，也很可能连不上。**必须做镜像回退**。

### 1.4 没有签名与公证

`release.yml` 中搜 `sign / notar / APPLE_ / CSC_LINK / WINDOWS_CERTIFICATE` **全部无匹配**。后果：
- macOS：Gatekeeper 拦成「无法验证开发者」，小白双击 dmg 即终点。
- Windows：SmartScreen 蓝屏警告。

### 1.5 其它上手摩擦

| 问题 | 证据 |
|---|---|
| 没有自动更新 | 依赖里无 updater 插件；用户装到 v0.2.0 后永远停在那一版 |
| 默认推荐 2B（1.28GB） | `model-catalog.json` 只有一档，没有「先装个最小的立刻跑起来」的路径 |
| 界面是单列长表单 | `screenshots/*.png`：自动配置 → 你的电脑 → 已选模型 → 开始 → 场景表单 → 使用统计 |
| 界面纯中文 | 无 i18n 层，文案硬编码在 TS 里 |
| 第三方场景包装不进来 | `.github/ROADMAP.md` 自述「这是从优质项目到万星项目的关键一步」 |
| 文档体量劝退贡献者 | `CHANGELOG.md` 95KB、`docs/development-plan.md` 2800+ 行、`scripts/` 平铺 150 个文件 |

---

## 2. 改造路线图

### P0 · 上手闭环（最高优先，直接对应「普通人下载即用」）

| 编号 | 任务 | 验收标准 |
|---|---|---|
| **P0-1** | **修正模型源**：目录改为真实 repo/file，**钉死 SHA-256**，三档模型可选；下载器支持 **镜像回退**（huggingface.co → hf-mirror.com）；知识库认得真实文件名 | `cargo test --lib` + `npm test` 全绿；下载器对「主源不可达」能自动切镜像；SHA 不匹配必被拦 |
| **P0-2** | **首启体验**：默认先用最小可用模型（0.8B / 533MB）跑通第一个结果，再引导升级；首启三步向导 | 首启路径有测试覆盖；向导文案对小白可读 |
| **P0-3** | **签名与公证**：`release.yml` 接线，**有密钥才生效**（无密钥时构建产物与现在完全一致） | `npm run test:workflow-yaml` 绿；无密钥时 `tauri build` 行为不变 |
| **P0-4** | **自动更新**：updater 接线，**有密钥对才启用** | 无密钥时不影响构建；密钥注入后能出更新包 |
| **P0-5** | **安装脚本对齐**：`install.sh` / `install.ps1` 读同一份模型目录，支持镜像与校验 | `npm run test:install-scripts` 绿 |

### P1 · 产品形态（把工具箱做成 Agent 产品，内核不变）

- 把「选场景 → 填表单 → 点开始」改成「**拖进来 → 说一句话 → 看结果**」，场景由已有的意图路由在后台决定。
- 补历史记录、结果对比、失败可解释（trace 已有，缺产品化）。
- **i18n 框架**：文案与代码分离，中英双语（中文先跑通，英文同步跟进）。

### P2 · 生态开放

- 场景包**运行时安装**（当前构建期静态展开）+ 信任分级 + 一个极简索引（先做 JSON 索引 + PR 流程，不急着做后端）。

### P3 · 社区与传播

- 真实桌面首屏录屏（现有 GIF 是带「模拟数据」横幅的浏览器预览）。
- 文档瘦身：把 `development-plan.md` 的决策日志与使用者文档彻底分开。
- good first issue 批次 + Windows 真机实测数据。

---

## 2.1 执行进度

| 任务 | 状态 | 证据 |
|---|---|---|
| **P0-1 修正模型源** | ✅ 完成 | `cargo test --lib` **251 passed / 0 failed**；`npm test` 全链 **EXIT=0 / 0 失败**；镜像实测：HEAD 200 + 长度 1,280,835,840（与目录一致）、Range 206 + `Content-Range: bytes 0-15/1280835840`、首 16 字节为 `GGUF` 魔数 |
| **P0-5 安装脚本对齐** | ✅ 完成 | `test_install_scripts.ts` **51/51**（判据改为从目录推导，不再硬编码那个不存在的仓库） |
| **P0-2 首启体验（第一刀）** | ✅ 完成 | 空态改为**三档模型可选**，最小档标「最快上手」；`test_model_guide.ts` 21/21、`test_model_download.ts` 56/56、`test_wiring.ts` 已同步；真实样式渲染截图人工核对通过 |
| **P0-2 首启三步向导** | ✅ 完成 | `test_wizard.ts` **40/40**（含「展开只放开已完成步骤」「可见性只有 applyWizard 一个出口」「预览页走同一份向导」）；`tsc` 0 错误；`npm test` 全链 **EXIT=0**；真实预览页与三种步骤状态截图人工核对通过 |
| **P1 第一刀：丢文件入口** | ✅ 完成 | `test_drop_entry.ts` **37/37**；`tsc` 0 错误；`npm test` **EXIT=0**；`cargo test --lib` **251/251**；权限清单已被 Tauri 接受（`gen/schemas/capabilities.json`）。★ **原生拖放需真机验证**（本机无法启动 Tauri 窗口） |
| **P1 第二刀：i18n 框架（中英双语）** | ✅ 完成 | `test_i18n.ts` **27/27**；`tsc` 0 错误；`npm test` **EXIT=0**；英文模式渲染截图人工核对 |
| **P1 第三刀：tab 收纳 + 一键开始** | ✅ 完成 | `test_focus.ts` **21/21**；`tsc` 0 错误；`npm test` **EXIT=0**；收纳态渲染截图人工核对 |
| **权限清单与原生拖放：自验证闭环** | ✅ 完成 | 真实 IPC + 真实权限上下文的 Rust 测试 **3/3**：本项目命令不受 ACL 影响、main 窗口可监听事件、未授权窗口被明确拒绝（报错含 `allowed on: [windows: "main"]`）。Rust 全量 **254/254**，前端全链 **EXIT=0** |
| **P2 第一刀：场景包运行时安装** | ✅ 完成 | `test_package_guard.ts` **19/19**、`test_package_install.ts` **34/34**；Rust `scenario_package` **7/7**（全量 **261/261**）；`tsc` 0 错误；`npm test` **EXIT=0**；全部 10 个内置场景 `scenario:check --all` 仍通过 |
| **P2 第二刀：安装持久化 + 卸载** | ✅ 完成 | `test_package_install.ts` **47/47**；Rust `scenario_package` **15/15**（全量 **269/269**）；`tsc` 0 错误；`npm test` **EXIT=0** |
| **P2 第三刀：场景包索引（registry）** | ✅ 完成 | `test_registry.ts` **34/34**；Rust `scenario_package` **21/21**（全量 **275/275**）；`tsc` 0 错误；`npm test` **EXIT=0** |
| **P3 社区与传播（本地可做的部分）** | ✅ 完成 | 三份新文档（10 分钟上手 / good first issues / 录制指南）+ CONTRIBUTING 与中英 README 接入；`npm test` **EXIT=0** |
| **真机修复轮 0.3.1 → 0.3.4** | ✅ 完成 | 五轮真机测试共修掉 9 个真问题（confirm 悬空 / 加载失败静默 / 端口与超时 / 符号链接大小 / CSP 根因 / 弹窗路径 / 输出目录 / undefined / 隐私 i18n / 按钮式披露）；每轮都补了守卫 |
| **业务规则构建期预编译（0.3.5）** | ✅ 完成 | `test_compiled_rules.ts` **16/16**（含**关掉运行时编译后 10 个场景仍全部加载**的冒烟）；CSP `script-src` 已收回 `'self'`，**不再需要 unsafe-eval** |
| **registry 漏入库修复** | ✅ 完成 | `.gitignore` 豁免 + 索引文件入库 + 守卫断言「必须已被 git 跟踪」 |
| **推送** | ✅ 部分完成 | `main` 已推到 `04ea7b8`（CI **9/9 全绿**）；0.3.5（预编译）待推送 |
| P3 剩余（真实桌面录屏 —— 需要真机） / P0-3 / P0-4 | ⏳ 未开始 | — |

### P2 第三刀实际改了什么

1. **下载通道（Rust）**：域名白名单**只含 GitHub 一族**（与模型下载的白名单分开，互不扩大攻击面）；
   跳转终点也过白名单；SHA-256 校验（没有就拒绝）；大小上限。
2. **包格式是 JSON bundle（`{files:[{path,content}]}`），不是 zip**：解压要引新依赖，
   而 zip slip / 符号链接 / 代码文件每一项都是攻击面；bundle 的规则可以在 Rust 侧一次验完。
3. **★ 暂存区机制**：下载先落 `.staging/<id>/`，产品侧过完纯声明式闸门才 **commit**，
   不通过就 **discard** —— 闸门拒绝的包不会在应用数据目录里留垃圾。
4. **索引解析（TS）**：坏条目**只丢自己**并带原因，不拖垮整个索引；解析失败不抛（界面据此提示）。
5. **隐私边界表新增一行**「第三方功能（场景包）」如实标注需要联网 —— 这是新增的联网通道，必须写在明面上。
6. 仓库新增 `registry/index.json`（**目前是空的**，机制完整但还没有第一个包）与 `registry/README.md`（提交规则）。

### P3 实际做了什么

1. **`docs/ONBOARDING.md`**：新人 10 分钟上手（环境 / 跑起来 / 测试 / 目录地图 / 三条铁律 / 常见坑）。
2. **`docs/good-first-issues.md`**：9 个任务，每个都带**验收标准与验证命令**（含「不需要编程」的两类）。
3. **`docs/recording-guide.md`**：真实演示的录制要求与自检清单 —— ★ 明确写了「不许用预览页冒充真实输出」。
4. CONTRIBUTING 与中英 README 接入这三份文档，并新增「装第三方功能」入口说明。

★ **没能做的**：真实桌面录屏本身（需要真机窗口）。这件事已经写进 good first issues 第 2 条。

### P2 第二刀实际改了什么

★ 上一刀的「安装」其实**重启就丢**（只在内存里）—— 那就是假安装。这一刀补齐：

1. **Rust `install_scenario_package`**：把通过校验的包**复制进应用数据目录**（`packages/<id>/`），
   源目录被删/改名也不影响；重名拒绝；失败不留半个包；写入前再验一次相对路径（防御纵深）。
2. **`list_installed_packages` / `remove_installed_package`**：坏掉的包**不静默丢**，把原因带回去；
   包名必须已净化且必须在安装根目录内。
3. **产品侧**：启动时恢复已安装的包（**恢复时同样过安全闸门**）；卸载会摘掉 source、
   从清单与控制器移除；「已安装的功能」列表带移除按钮。
4. **id 严格化**：id 取自 manifest（不是用户随手选的目录名），且**净化后必须与原值一致** ——
   否则 `"Demo"` 会被悄悄改成 `"emo"`，用户装的功能名就变了。
5. 控制器新增 `removeScenario()`（当前场景被移除时自动切到剩下的第一个）。

### P2 第一刀实际改了什么

1. **抽出共用的安全闸门** `app/src/orchestrator/package-guard.ts`：产品与脚本用**同一份**「纯声明式」判据。
   ★★★ **修掉一个真实漏洞**：原实现只遍历顶层 `steps`，**不递归 `foreach` 的 `body`** ——
   外部包把 `businessRules[].check` 或 `tools[]` 藏进 body 就能绕过整道闸门。已递归并有专门回归测试。
2. **Rust `read_scenario_package`**：只收 `.yaml/.yml/.json/.tmpl/.md`（**代码文件整包拒绝**）、拒符号链接、单文件 1 MiB / 整包 4 MiB / 200 个文件上限、必须已授权、必须有 `manifest.yaml`。
3. **产品侧安装流程**（顺序即安全）：授权 → 读 → **闸门** → `loadScenario` → 加进功能列表。
   ★ 闸门必须在加载前（加载器会 `new Function` 编译业务规则）；★ 外部包的 source **不提供 `loadModule`**（就算闸门被绕过也不会静默加载代码）；★ 不允许顶替同名内置场景。
4. **复合 source**：内置优先；★ `readContract`/`loadModule` 只问**拥有该场景**的源 ——
   这个 bug 是守卫测试抓出来的（原本会把别的场景的契约文件返回回来，导致产品按错误期望校验）。
5. **控制器 `addScenario()`**：运行时把新场景加进 tab，不重建控制器（不丢事件绑定与已填输入）。
6. 界面加「加一个功能」入口；预览页如实说明（不假装能用）。

### 权限清单这一轮是怎么验掉的

之前「无法验证」是因为我以为只能开真机窗口。实际上 Tauri 提供 `get_ipc_response`，走的是**和真实 WebView 同一条 `on_message` 路径**，且 `generate_context!()` 会带上本项目真实的 `tauri.conf.json` 与 capabilities。于是写了三条测试：

1. **本项目命令不被 ACL 拦**（加权限清单不会破坏原有功能）
2. **main 窗口能 `plugin:event|listen`**（原生拖放订阅被放行）
3. **★ 未授权窗口必须被拒，且必须是被 ACL 拒而不是参数错** —— 这条是判决性实验：它也通过就说明 ACL 根本没生效，前两条毫无意义

补充证据：`gen/schemas/acl-manifests.json` 里**没有 `__app__` 条目**（本项目命令不受 ACL 管）；窗口未指定 label 时默认就是 `main`。

### P1 第三刀实际改了什么

1. **新增 `app/src/ui/focus.ts`（纯函数）**：「场景已确定了吗」= 路由命中 / 拖了文件 / 自己点过 tab，任一成立才收起 tab 列表。
2. **tab 列表收进 `换一个功能` 折叠区**：★ **收起 ≠ 删除** —— tab 永远留在 DOM 里，兜底能力不丢；还没确定时保持展开，用户不会失去「自己选」的路。折叠标题带上当前功能名。
3. **一键开始**：输入框回车 = 路由；**已确定场景且就绪时回车直接开始**；拖完文件且就绪时把焦点交给「开始」按钮（键盘用户直接回车即可）。
4. **预览页同步**：mock 点 tab 或候选也会收起，与产品一致。
5. 文案进 i18n（`picker.toggle`）。

### P1 第二刀实际改了什么

1. **新增 `app/src/ui/i18n.ts`**：极简 i18n（不引依赖）。中文是唯一真相源，英文缺失回落中文；`{name}` 占位符插值，**缺参数时原样保留**（不静默吞掉）；`localStorage` 存选择，拿不到存储就只在内存生效、绝不抛错。
2. **首启漏斗五个模块迁移到 `t()`**：向导、丢文件入口、意图入口、模型引导、下载按钮与进度。★ 中文文案**逐字未变**，所以既有守卫全部照旧通过。
3. **模型目录加 `labelEn`**：英文界面下模型卡显示英文标签（serde 不拒绝未知字段，Rust 侧无需改动）。
4. **语言开关**：页面顶部 中文 / English。★ 切换**只重绘动态部分**、不 reload —— reload 会丢掉已启动的引擎、已拖进来的文件、已输入的那句话。
5. **如实标注覆盖度**：英文模式下显示「英文界面还在补全中 —— 部分面板仍是中文」，守卫里同时打印静态中文剩余量（`index.html` 约 3455 字 / `main.ts` 约 14874 字），让剩余工作量可度量。

### P1 第一刀实际改了什么

1. **新增 `app/src/ui/drop-entry.ts`（纯函数）**：按当前场景声明的 `accept` 把文件分配到字段；必填优先；`files` 收全部、`file` 只收一个；**类型不匹配不硬塞**，明确说「它不处理 .xlsx（支持 .csv）」；分配后仍缺的必填如实列出。
2. **控制器新增 `assignFiles()`**：写值 + 文件状态置 `ready` + **逐个目录走 `grantDir` 授权**（与「选文件」同一条安全路径，不新增绕过 `permission.rs` 的通道）+ 重绘。
3. **三条入口共用同一个分配函数**：Tauri 原生拖放事件、HTML5 拖放、「选择文件」按钮 —— 避免两条路径漂移。
4. **新增权限清单 `capabilities/default.json`**：只授 `core:event:default`（本地 IPC，不涉网络、不授任何文件读写）。此前应用**没有任何 capabilities**，所以拿不到原生拖放事件；拿不到时静默降级到「选择文件」按钮。
5. **预览页同步**：拖放区如实说明「这是界面预览」，不假装能用。

### P0-2 实际改了什么

1. **新增 `app/src/ui/wizard.ts`（纯函数）**：三步定义、步骤推导、每步该显示哪些卡片、可见性、步骤条 HTML。
   - ★ 第 1 步的「你的电脑 / 已选模型」只有在检测跑完后才显示（空卡片比不显示更糟）。
   - ★ **展开只放开「已完成的步骤」**，未来步骤必须保持隐藏 —— 写测试时抓到实现把未来步骤也放出来了，已修。
   - ★ 隐私卡片不在向导管理范围内，任何时候都可见。
2. **`main.ts`**：卡片可见性收敛到 `applyWizard()` **一个出口**（原来 `style.display = 'block'` 散落 4 处，互相覆盖）；自动配置 / 恢复目录 / 启动引擎 / 刷新状态 / 使用统计都改走它。
3. **预览页同步**：`preview.html` + `mock-preview.ts` 走**同一份**向导模块（预览页是外部人唯一能看产品的窗口，不许骗人）。
4. **样式**：步骤条、卡片、徽标在 `index.html` 与 `preview.html` 同步补齐。

### P0-1 实际改了什么

1. **目录重写**（`app/src/orchestrator/model-catalog.json`）：三个真实仓库 + 真实文件名 + **钉死的 SHA-256** + 镜像列表 + `localName`（落盘名）。
2. **下载器**（`downloader.rs`）：目录解析成结构体；URL 按镜像顺序拼装；`head_content_length_any` / `fetch_official_sha_any` 逐源回退；**跳转终点也过白名单**（新增 `xethub.hf.co` / `hf.co`）—— 否则第三方镜像一个 302 就能让下载器去拉任意内容。
3. **下载命令**（`commands.rs`）：前端只传**模型 id**（未知 id 拒绝）；镜像声明的长度必须等于目录钉死的体积；SHA 优先用钉死值（国内不必再连 HF API）；落盘用 `localName`。
4. **知识库**（`autopilot.rs`）：文件名**归一化匹配** —— 用户手动从下载页下的 `Qwen3.5-2B-Q4_K_M.gguf` 也能查到实测档案，不再被当成「未实测模型」。
5. **安装脚本**（`install.sh` / `install.ps1` / `fetch_model.py`）：真实仓库 + 钉死 SHA + 按镜像顺序回退。
6. **守卫同步**：`test_model_download.ts`（51 项，含**跨语言**校验：落盘名必须在知识库里且体积一致）、`test_model_guide.ts`（15 项）、`test_install_scripts.ts`（51 项）；CI job 名与 README 的 Rust 测试数同步为 **251**。

### 顺带修掉的一个假绿守卫

`test_install_scripts.ts` 原来硬编码 `Qwen/Qwen3.5-2B-GGUF`，而它匹配到的是**注释里的那串字** —— 仓库根本不存在，守卫却一直绿。已改为**从目录推导 + 只认赋值语句**。

---

## 2.2 ★ CSP `unsafe-eval`：临时方案与移除计划（2026-12-10）

**真机测试定位到「9/10 场景加载失败」的根因**：内置场景的 `businessRules[].check` 由
`compileRule` 用 `new Function` **运行时编译**，而 CSP 没有 `script-src 'unsafe-eval'`
→ 编译被浏览器安全策略挡掉。唯一没有 step 级业务规则的 table-analyze 因此能加载。

### 现在的做法（临时）

`tauri.conf.json` 的 CSP 加了 `script-src 'self' 'unsafe-eval'`。可接受的理由：

- eval 只用于编译**内置、随源码发版、经人工审查**的规则源码；
- 第三方场景包**不能**带 `check`（`package-guard` 会拒，`test_package_guard` 守着）；
- WebView 不加载任何远程内容，`connect-src` 仍锁死本机回环。

★ 但它确实**削弱了纵深防御**（任何能执行脚本的地方都能 eval）。

### ✅ 已完成（2026-12-11）：构建期预编译规则 → **unsafe-eval 已移除**

**做法**：`npm run gen:rules` 从各场景 manifest 抽出每条 `businessRules[].check`，
**原样**生成成工厂函数（`app/src/orchestrator/compiled-rules.generated.ts`，键就是源码本身）。
产品运行时 `compileRule` **只查表**；查不到就**明确报错**（绝不静默 eval）。
测试宿主要编译临时规则必须**显式**声明（`allowRuntimeRuleCompile` / `compileRuleForTest`）。

- 结果：CSP 的 `script-src` 已改回 `'self'`，**不再需要 unsafe-eval**（纵深防御恢复）
- 守卫 `scripts/test_compiled_rules.ts`：内置规则必须全部有预编译版本（防漂移）、
  生成文件不许有过期条目、共享函数名必须与 RULE_SCOPE 一致、
  未预编译且无显式声明必须抛错、产品 source 不允许运行时编译、生成文件必须已入库
- 改动规则后必须跑 `npm run gen:rules`（否则守卫会红）

### 真正的修法（历史记录）：构建期预编译规则

把内置场景的 `check` 源码在**构建期**编译成普通模块（生成 `compiled-rules.generated.ts`），
产品运行时只做**查表**，**完全不再 eval** → 就可以把 `unsafe-eval` 从 CSP 里删掉。

- 生成脚本：遍历 `app/scenarios/*/manifest.yaml`，抽出每个 `businessRules[].check`，
  以 `sha1(源码)` 为键生成函数表。
- `compileRule` 改成查表；查不到就明确报错（第三方包本来就不允许带 `check`）。
- 守卫：每个内置规则的源码都必须在生成表里（防漂移）；产品路径不得出现 `new Function`。
- Node 测试宿主若要编译临时规则，必须**显式**声明（与确认门禁同一套纪律）。

---

## 3. 执行约定

1. **每一步都在本地完成并提交**，不 push（维护者要求）。
2. **不破坏既有守卫**：仓库有大量「反向验证」测试（构造它该拦的输入，看它拦不拦）。改动模型源/域名白名单时，**同步更新守卫的判据**，而不是删掉断言。
3. **口径纪律**：本文档与代码注释里，「实测 / 外推 / 未验证」必须分开写。
4. **签名与更新保持惰性**：没有密钥时，构建产物与现在**逐字节等价**，不引入占位公钥。
