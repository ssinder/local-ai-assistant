---
title: Windows 验收清单
---

# Windows 验收清单

> **目标**：把「8GB Windows 核显能不能跑」从**外推**变成**实测**。
>
> 现状：二进制已备（`win-vulkan-x64`），**真机零验收**。
> 本项目的核心主张是「大多数人的设备都能流畅使用」——
> 而中国 65–80% 的 PC 是**纯核显**。这个主张目前**没有实测支撑**。
>
> **你的一次测试 = 补上一块拼图 = 一次 star。**

---

## 你需要准备

| 项 | 要求 |
|---|---|
| 系统 | Windows 10 (1809+) 或 Windows 11，x64 |
| 内存 | 8 GB 起步（4 GB 也请测 —— 那是最弱的场景） |
| 显卡 | **核显也行**（Intel UHD / Iris Xe / AMD Vega 都行，独显更好） |
| 磁盘 | 至少 6 GB 空闲（模型 1.28 GB + 安装包 + 临时文件） |
| 网络 | 仅下载模型与安装包时需要；之后可断网 |
| 时间 | 约 20–30 分钟（含下载） |

**不需要**：管理员权限、Python、Node.js、编译环境 —— 全部有脚本兜住。

---

## 三步走

### 第 1 步：装依赖 + 跑诊断（2 分钟）

```powershell
git clone <仓库地址>
cd <仓库目录>
python scripts\diagnose.py
```

> 没装 Python？去 [python.org](https://www.python.org/downloads/windows/) 装 3.12，
> 安装时**勾选 `Add Python to PATH`**。

**把输出整段贴进 issue** —— 这一段比任何描述都有用。

<details>
<summary>诊断输出长什么样（看个样）</summary>

```
【系统】Windows 11 10.0.22631 x86_64
【内存】总计 8.0 GB / 当前可用 5.2 GB
【CPU】8 核
【显卡】Intel(R) UHD Graphics
【加速】核显（需 Vulkan，Windows 11 自带 runtime）
【档位】balanced（可跑 medium (4B)）— 主流配置，2B 模型流畅运行
...
【结论】✅ 可以跑
```

</details>

---

### 第 2 步：装运行时 + 模型（10 分钟）

```powershell
# 运行时（llama-server，约 40MB，按你的后端自动选 → Windows 默认 Vulkan）
python scripts\setup_sidecar_binaries.py --from-release b12038

# 模型（1.28GB，自动校验 SHA-256）
python scripts\fetch_model.py Qwen/Qwen3.5-2B-GGUF qwen3.5-2b-q4km.gguf .\models\
```

> **代理**：如果你需要代理，先设环境变量再跑（脚本不写死端口）：
> ```powershell
> $env:HTTPS_PROXY = "http://127.0.0.1:7897"
> ```

---

### 第 3 步：验收（10–15 分钟）

**A. 引擎能起来**

```powershell
.\app\src-tauri\binaries\llama-server.exe --list-devices
```

**期望**：输出里有 `Vulkan`（或 `CPU`）。
- 只有 `CPU`？→ **这正是我们要的数据**，请照实填 —— 界面显示的后端与实际不符是最重要的 bug 类型。

**B. 推理能出字**

```powershell
.\app\src-tauri\binaries\llama-server.exe --model .\models\qwen3.5-2b-q4km.gguf --port 8399 --reasoning off -c 8192
```

另开一个 PowerShell 窗口：

```powershell
curl.exe http://127.0.0.1:8399/v1/chat/completions -H "Content-Type: application/json" -d '{\"model\":\"x\",\"messages\":[{\"role\":\"user\",\"content\":\"说一句话\"}],\"max_tokens\":50}'
```

**期望**：返回一段中文。

> ⚠️ **`--reasoning off` 必须带** —— 漏了会让 content 为空，
> 表现成「所有场景都报同一个错」。这是本项目已知的坑。

**C. 桌面应用能跑通一个场景**

```bash
cd app
npm install
npm run tauri dev
```

在窗口里走：检测配置 → 开始使用 → 选「审合同」→ 跑一个 `.txt` 合同。

**记录**：
- 从点「开始审查」到出结果，大约**多少秒**？
- 界面显示的是「已选模型」还是别的？
- 有没有报错？报什么？

**D. 记录 tok/s（可选但很有价值）**

引擎窗口会打印 `eval time = X ms / N runs (Y ms per token, Z tokens per second)`。
**把最后那个 `Z` 抄下来** —— 这是我们最缺的数据。

---

## 回填表格

复制下面这段，贴进 issue：

```markdown
### Windows 验收结果

- [ ] A. `--list-devices` 输出：<!-- 贴出来 -->
- [ ] B. 推理返回了中文：是 / 否
- [ ] C. 桌面应用跑通场景：是 / 否；耗时：__ 秒
- [ ] D. 实测 tok/s：__

**环境**
- 内存：__ GB
- 显卡：__
- 后端：Vulkan / CPU / 其他

**环境信息（自动生成）**
<!-- 粘贴 python scripts\diagnose.py --markdown 的输出 -->
```

---

## 你可能会遇到的问题

| 现象 | 多半是 | 怎么办 |
|---|---|---|
| `python` 不是命令 | 没装 / 没加 PATH | 装 Python 时勾 `Add Python to PATH`，或用 `py` 代替 `python` |
| 下载模型卡住 | 需要代理 | 先设 `$env:HTTPS_PROXY` |
| 引擎起来但极慢 | 只识别到 CPU | **照实填** —— 这是我们要找的 bug |
| 推理返回空 | 漏了 `--reasoning off` | 补上这个参数 |
| Tauri 窗口起不来 | 缺 WebView2 | 装 [Microsoft Edge WebView2 Runtime](https://developer.microsoft.com/microsoft-edge/webview2/) |
| `cargo` 不是命令 | 没装 Rust | 装 [rustup](https://rustup.rs/) |

---

## 为什么值得做

1. **这个项目的主张需要证据** —— 「8GB 核显也能跑」目前是外推。
2. **你会是第一批真机用户** —— 有问题可以直接跟作者对话。
3. **它是 star 之外最实在的贡献方式** —— 我们目前**没有** Windows 开发者能问。

> 测出问题也算贡献 —— **如实报告比顺利通过更有价值**。
> 尤其是「界面说 Vulkan、实际跑 CPU」这类**声明与实况不符**的问题。

---

## 相关的

- [`docs/testing-guide.md`](/dev/testing-guide) —— 完整的测试与排障指南
- [`scripts/diagnose.py`](https://github.com/ssinder/local-ai-assistant/blob/main/scripts/diagnose.py) —— 诊断脚本源码
- [`README.md`](https://github.com/ssinder/local-ai-assistant#平台支持) §平台支持 —— 平台状态总表
