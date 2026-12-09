# 新人 10 分钟上手

> 目标：**10 分钟内跑起来 + 知道改哪里**。不需要先读 2800 行的决策日志。

---

## 1. 环境（3 分钟）

| 需要 | 版本 | 怎么查 |
|---|---|---|
| Node.js | ≥ 22.6 | `node --version` |
| Rust | ≥ 1.90 | `cargo --version`（macOS 还需要 Xcode Command Line Tools） |
| Python 3 | 任意 | 只用来拉 llama.cpp 运行时 |

```bash
cd app && npm install
python3 scripts/setup_sidecar_binaries.py --from-release b12038 --plat macos-arm64   # Windows 用 win-vulkan-x64
```

## 2. 跑起来（2 分钟）

```bash
cd app && npm run tauri dev      # 真实应用（要模型；应用里点「下载这个模型」即可）
cd app && npm run dev            # 只看界面：打开 http://127.0.0.1:5173/preview.html
```

★ `preview.html` 是**模拟后端 + 真实渲染**：看界面、改文案、调布局用它最快，不需要模型和引擎。

## 3. 测试（2 分钟）

```bash
cd app && npm test                       # 前端测试链（101 段）
cd app/src-tauri && cargo test --lib     # Rust 单测（275 项）
node --experimental-strip-types scripts/scenario_tool.ts check --all   # 场景包校验
```

## 4. 目录地图（3 分钟）

```
app/src/
├── main.ts              ← 界面装配与接线（最大的文件，先别通读）
├── orchestrator/        ← 编排层：纯函数、可单测（runner / guard / manifest-loader / intent-router / i18n…）
├── ui/                  ← 视图模型与渲染（wizard / drop-entry / focus / scenario-controller…）
└── ../scenarios/        ← 12 个场景包（声明式：manifest.yaml + prompts/ + schemas/）
app/src-tauri/src/       ← Rust 能力层（permission = 唯一安全边界；downloader / scenario_package…）
scripts/                 ← 守卫与工具（每个 test_*.ts 守一条不变量）
docs/                    ← 使用者文档；upgrade-plan.md 是本次改造方案
registry/                ← 第三方场景包索引（目前是空的，等你提交第一个）
```

## 5. 三条铁律（踩了会被守卫拦）

1. **测试通过 ≠ 构建通过 ≠ 产品能跑** —— 三个层次分别验。
2. **判据必须锁定真相源** —— 守卫不能硬编码字面量（会被注释骗过），要从代码/JSON 实测出来。
3. **不确定就不猜** —— 路由不准就列候选；类型不匹配就拒绝并说明支持什么。

## 6. 常见坑

| 坑 | 说明 |
|---|---|
| `import.meta.glob` 拿不到 | 它是 Vite 编译期宏，必须写在**被 Vite 处理的源文件**里（如 main.ts），放通用模块里拿不到 |
| `node:path` 打包失败 | WebView 里没有 node 内置模块；路径工具用 `orchestrator/paths.ts` |
| 加了模块但产品没用 | `test_wiring.ts` §8 会判「死模块」—— 实现了就必须从 main.ts 可达 |
| 新增测试文件自带 `check()` | 必须用 `createAsserter()`（`test_assert_guard.ts` 会拦） |
| 改了 Rust 测试数 | CI job 名与 README 里的数字必须同步（`test_workflow_yaml` / `test_readme_facts` 会拦） |

## 7. 下一步

- 找活干 → [good-first-issues.md](good-first-issues.md)
- 加一个场景 → [scenario-authoring.md](scenario-authoring.md)
- 提交第三方场景包 → [../registry/README.md](../registry/README.md)
- 看这次改造的全局 → [upgrade-plan.md](upgrade-plan.md)
