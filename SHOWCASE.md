# ★ 用户案例 · Showcase

> **这个页面是空的 —— 缺的案例只有你能补上。**
>
> 万星项目的增长引擎不是代码，是**「别人真的用它做成了事」的证据**。
> 一条真实截图 + 一句真实结果，比十段功能描述有用得多。
>
> **怎么贡献**：把你的用��贴进来 → [开一个 PR](https://github.com/ssinder/local-ai-assistant/blob/main/CONTRIBUTING.md) 或直接发 issue。
> 我们会帮你排版，并署你的名（除非你不想）。

---

## 案例格式

复制下面这段填空即可：

```markdown
### <一句话说结果>

> **你的名字** · <你的身份> · <系统 / 硬件>

**我拿它做了**：<你用它处理了什么>

**结果**：<具体结果，带数字最好 —— 「20 份合同从 3 小时压到 20 分钟」>

**为什么它适合我**：<为什么你需要离线 / 确定性 / 不用注册>

<!-- 可选：截图放 docs/showcase/ 下，用相对路径引用 -->
![截图](docs/showcase/<你的图>.png)
```

---

## 已收录案例

<!-- ★★★ 案例从这里开始往下加 ★★★ -->

### 🪟 一台 8GB 核显 Windows 笔记本，真的跑起来了

> **待补充** —— 这是本项目**最缺**的一块证据。

本项目的核心主张「8GB 核显也能跑」目前**只有公式外推，没有真机实测**。
而中国 65–80% 的 PC 是纯核显 —— 如果这句话不成立，整个「8GB 流畅」的说法就是空的。

**如果你有一台 Windows 电脑（约 20 分钟，不需要会编程）**：

```bash
git clone https://github.com/ssinder/local-ai-assistant.git && cd local-ai-assistant
python scripts/diagnose.py
```

跑完把输出贴进一个 [🪟 Windows 验收 issue](https://github.com/ssinder/local-ai-assistant/issues/new?template=windows_acceptance.yml) 就行。
**测出问题也算成功贡献** —— 尤其「界面说 Vulkan、实际跑纯 CPU」这类声明与实况不符的 bug。

📖 完整步骤：[docs/windows-acceptance.md](docs/windows-acceptance.md)

---

### 🎯 场景贡献者

> **待补充**

如果你贡献了新的场景包（一个 YAML + 一个 schema），这里会有你的条目。
它不只是「谢谢」，而是告诉后来的人：「这个项目是活的，社区真的在长。」

---

## 为什么会有这个页面

- **对用户**：想用的人会先看「别人真做成了什么」，再看功能列表。
- **对社区**：这是把「star」变成「贡献者」的第一级台阶 —— 案例贡献者是最容易转成贡献者的一批人。
- **对项目**：这是我们唯一能持续更新的、关于真实用户规模的一手证据。

📖 相关：[路线图](.github/ROADMAP.md) · [贡献指南](CONTRIBUTING.md) · [文档站](https://ssinder.github.io/local-ai-assistant/)
