# 项目长期记忆 —— 本地 AI 助手

> 只记**跨任务通用的铁律**。一次性过程细节下沉到 `.workbuddy/memory/YYYY-MM-DD*.md`。

---

## 一、验证纪律（最重要）

1. **测试通过 ≠ 构建通过 ≠ 产品能跑** —— 三个层次分别验。
2. **假 LLM 凑不出真实缺陷** —— 单字碎片、参数形状错误、场景输入契约缺失，
   只有真机能暴露。**每轮都要跑真机 e2e**。
3. **测试也会「测错东西」** —— 测试与产品必须用**同一个实现**算同一个量；
   测试样例要用**真实代码生成**，不要手写。
4. **断言写「意图」而非「实现细节」** —— 例：注入防护要断言「没有未转义的 `<img`」，
   而不是「文本里没有 onerror」（转义后它只是文本，是安全的）。
5. **界面验证** —— 无 Playwright 时用「Chrome 无头截图 + 解析渲染后的文本」。

## 二、跨语言纪律（TS ↔ Rust）

1. **白名单 / 字段名必须「一份表，两边读同一份字节」**
   - `app/src/orchestrator/error-codes.json` —— 错误码白名单
   - `app/src/orchestrator/loopback-table.json` —— 回环判定表
   - `app/src/orchestrator/usage-shape.json` —— 用量统计字段契约
   - TS：`import x from './x.json' with { type: 'json' }`｜Rust：`include_str!` + `serde_json`
2. **手写 interface 与手写 struct 必然漂移** —— 且漂移**不会让任何测试变红**
   （前端读到 `undefined` → 显示 NaN）。
3. **`#[derive(Default)]` 对 `Deserialize` 不生效** —— 缺字段会 `missing field` 报错。
   需要向后兼容的字段必须加 `#[serde(default)]`。

## 三、引擎纪律

1. **声明了不等于生效了** —— 判定约束是否生效，要问「grep 它会命中**执行代码**吗」。
2. **护栏要看「它拦不拦」，不看「它被调用过」** —— 构造它该拦的输入，看它拦不拦。
   反向用例若全部命中另一道闸，这道闸坏掉也没人知道。
3. **展示层不能抛错** —— 一个分支渲染失败，不该让整个面板消失。
   形状不对一律降级为空串，数字字段「非有限数 → 0」。
4. **同一份实现要用两次，就该抽出来** —— 零依赖模块作唯一真相源
   （`produced-text.ts` / `output-preview.ts` / `usage-scenarios.ts`）。
5. **纯函数层不能从编排层取函数** —— 会形成循环依赖。

## 四、隐私红线

1. **usage 落盘只存指标**，连文件路径都不存（路径本身泄露身份）。
2. **场景 id 是产品常量**（resume-rewrite / paper-polish / contract-review），
   不含用户信息 → 可以用于分组统计。
3. **产出物只在内存里回传给界面**，绝不上报、绝不落盘。

## 五、环境事实

- macOS (darwin) / Apple Silicon；Node 22.22.2（WorkBuddy 托管）、24.12.0（nvm）并存
- `cargo`/`rustc` 需 `export PATH="$HOME/.cargo/bin:$PATH"`
- 无 `tsc` → 用 `node --experimental-strip-types ../scripts/typecheck.ts`
- `ps aux` 被拒 → 用 `lsof`
- 前端 5173（Vite）、后端 8000（python）是用户常驻服务，不要占用
- 直连 GitHub 不通 → 走 clash `127.0.0.1:7897`；clone/push 一律用 SSH
- `gh` CLI 在 `~/.local/bin/gh`；App token 读正常但写被拦 → 建 PR 走 SSH + `gh pr create --web`
- 本地引擎：`127.0.0.1:8399`，key `testkey123`，`/health` → `{"status":"ok"}`
- 沙箱环境 `git stash` 是破坏性操作 —— 提交前必须先确认 `git status`

## 六、当前进度快照（2026-11-11）

- 场景包跑通 **3/12**：resume-rewrite / contract-review / paper-polish
- 引擎侧：`runner.ts` + 七道关口 + 预算分档 + 护栏双向检查 + 产出物预览 + 分组统计
- 验证规模：前端 27 组测试链、Rust 161 项单测、真机 e2e 6 组
- 未做：Tauri release 打包（dmg/NSIS）、签名公证、**Windows 版 llama-server**
- **任务 #41**（真实 Windows 8GB 机器端到端验收）—— 需真实 Windows 机器，用户已指示跳过
