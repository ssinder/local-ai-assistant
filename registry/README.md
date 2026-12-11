# 场景包索引（registry）

> 这里是**第三方场景包**的索引。应用里点「看看有什么可装的」会读取 `index.json`。

## 现在有什么

**暂时是空的。** 机制已经完整（下载 → SHA-256 校验 → 纯声明式闸门 → 暂存 → 提交），
但还没有人提交包 —— **第一个包由你来写**。

## 怎么提交一个包

1. **写一个纯声明式场景包**（不能带代码）：
   - 不能有 `businessRules[].check`（那是一段 JS 源码）
   - 不能有 `tools[]` / `tools/` 目录（那是自带代码模块）
   - 只接受 `.yaml / .yml / .json / .tmpl / .md`
   - 本地先跑 `npm run scenario:check -- <你的场景 id>` 验一遍
2. **打包成 JSON bundle**，放到 GitHub 上（仓库、Release 资产都行，**必须是 https + GitHub 域名**）：

   ```json
   { "files": [
     { "path": "manifest.yaml", "content": "id: my-pack\n..." },
     { "path": "prompts/a.tmpl", "content": "..." }
   ] }
   ```

3. **算出 SHA-256**（应用会校验，不匹配就拒绝安装）：
   ```bash
   shasum -a 256 my-pack.json
   ```
4. **提 PR 改 `index.json`**，加一条：

   ```json
   {
     "id": "my-pack",
     "name": "我的功能",
     "description": "一句话说清它做什么",
     "version": "1.0.0",
     "url": "https://raw.githubusercontent.com/你的账号/你的仓库/main/my-pack.json",
     "sha256": "64 位十六进制"
   }
   ```

## 硬性规则（应用会拦，PR 也会被拒）

| 规则 | 为什么 |
|---|---|
| 只接受声明文件，不许带代码 | 场景包的两个代码入口能拿到宿主全局对象 = 任意代码执行 |
| `url` 必须是 https + GitHub 域名 | 下载通道的域名白名单（与模型下载的白名单分开） |
| 必须给 `sha256` | 没有它就无法校验完整性，下载器会直接拒绝 |
| 单文件 ≤ 1 MiB、整包 ≤ 4 MiB、≤ 200 个文件 | 防止把应用数据目录撑爆 |
| `id` 只允许小写字母、数字、`-`、`_`，且不能与内置场景重名 | 内置场景不可被顶替 |

## 卸载

应用里「已安装的功能」列表每行都有「移除」。
