import { defineConfig } from 'vitepress'

/**
 * ★★★ 文档站配置 ★★★
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【为什么单独建站，而不是把 docs/ 搬进来】
 * ═══════════════════════════════════════════════════════════════════
 *
 * ★ 本仓库的 `docs/` 有 **25 万字符**（development-plan.md 2812 行 +
 *   benchmarks.md 6000+ 行），其中绝大部分是**开发者决策日志** ——
 *   一轮轮迭代的踩坑记录、实测数字、待拍板清单。
 *
 *   → 这些对**维护者**极有价值，对**使用者**是噪音。
 *   → 用户打开文档站，第一眼要看到的是「怎么用、怎么装、遇到问题怎么办」。
 *
 * ★★ 所以这里用**两层**结构：
 *   docs-site/         → 用户向文档（从 docs/ 精选 + 新写）
 *   docs-site/dev-log/ → 开发者决策日志（从 docs/ 迁移，保留全部历史）
 *
 *   → **不删任何一份文档** —— 只是重新分层。
 *   → 用户向文档里会**链接**到 dev-log，方便想深挖的人。
 */

export default defineConfig({
  lang: 'zh-CN',
  title: '本地 AI 助手',
  description:
    '把你的简历 / 论文 / 合同放在自己电脑上处理 —— 数据一步都不出本机。完全离线，无需账号，无需 API Key。',

  // ★★★ 站点根路径必须带仓库名 → 因为部署在
  //   https://ssinder.github.io/local-ai-assistant/
  //   而不是自定义域名。base 写错 → 所有静态资源 404 → 白屏。
  base: '/local-ai-assistant/',

  // ★★ GitHub Pages 的 SPA 回退问题：直接访问 /guide/xxx 时
  //   服务器要返回 index.html，否则 404。VitePress 1.x 默认已处理。
  cleanUrls: true,
  lastUpdated: true,
  contributors: false,

  themeConfig: {
    // ★ 导航栏：按「用户想干什么」组织，不是按「文档有什么」组织
    nav: [
      { text: '开始', link: '/guide/getting-started' },
      { text: '它能做什么', link: '/guide/scenarios' },
      { text: '隐私', link: '/guide/privacy' },
      { text: '扩展', link: '/guide/authoring' },
      { text: '路线图', link: '/roadmap' },
      {
        text: '开发',
        items: [
          { text: '开发指南', link: '/dev/development-plan' },
          { text: '测试指南', link: '/dev/testing-guide' },
          { text: '实测基准', link: '/dev/benchmarks' },
          { text: 'MCP 决策记录', link: '/dev/mcp-evaluation' },
        ],
      },
    ],

    sidebar: {
      '/guide/': [
        {
          text: '开始使用',
          collapsed: false,
          items: [
            { text: '快速开始', link: '/guide/getting-started' },
            { text: '它能做什么', link: '/guide/scenarios' },
            { text: '通用处理', link: '/guide/generic' },
          ],
        },
        {
          text: '了解它',
          collapsed: false,
          items: [
            { text: '隐私与离线', link: '/guide/privacy' },
            { text: '硬件与模型档位', link: '/guide/tiers' },
            { text: '为什么这样设计', link: '/guide/design' },
            { text: '架构：模型不控制流程', link: '/guide/architecture' },
            { text: '评测台（确定性自证）', link: '/guide/eval' },
          ],
        },
        {
          text: '扩展与参与',
          collapsed: false,
          items: [
            { text: '新增一个场景包', link: '/guide/authoring' },
            { text: '社区投稿指南', link: '/guide/scenario-contributing' },
            { text: 'Windows 验收', link: '/guide/windows-acceptance' },
            { text: '路线图', link: '/roadmap' },
            { text: '参与贡献', link: '/guide/contributing' },
          ],
        },
      ],
      '/dev/': [
        {
          text: '开发者文档',
          collapsed: false,
          items: [
            { text: '开发指南', link: '/dev/development-plan' },
            { text: '测试指南', link: '/dev/testing-guide' },
            { text: '场景包规范', link: '/guide/authoring' },
            { text: 'MCP 决策记录', link: '/dev/mcp-evaluation' },
            { text: '审计与分析', link: '/dev/analysis' },
          ],
        },
        {
          text: '实测数据',
          collapsed: false,
          items: [
            { text: '基准摘要', link: '/dev/benchmarks-summary' },
            { text: '完整基准记录', link: '/dev/benchmarks' },
          ],
        },
      ],
    },

    // ★★ 搜索是文档站的**核心功能** —— 用户找不到就等于没有
    search: {
      provider: 'local',
      options: {
        translations: {
          button: { buttonText: '搜索文档', buttonAriaLabel: '搜索文档' },
          modal: {
            noResultsText: '没有找到相关结果',
            resetButtonTitle: '清除查询',
            footer: {
              selectText: '选择',
              navigateText: '切换',
              closeText: '关闭',
            },
          },
        },
      },
    },

    // ★ 社交链接 —— GitHub 是这个项目唯一的"分发渠道"
    socialLinks: [
      { icon: 'github', link: 'https://github.com/ssinder/local-ai-assistant' },
    ],

    // ★★ 页脚：放"怎么参与" —— 文档站最有效的转化点
    footer: {
      message: '数据一步都不出本机。MIT 许可。',
      copyright: 'Copyright © 2026 本地 AI 助手',
    },

    outline: {
      level: [2, 3],
      label: '本页目录',
    },

    editLink: {
      pattern: 'https://github.com/ssinder/local-ai-assistant/edit/main/docs-site/:path',
      text: '在 GitHub 上编辑此页',
    },

    docFooter: {
      prev: '上一页',
      next: '下一页',
    },

    lastUpdatedText: '最后更新于',
  },

  // ★★ 暗色模式：默认跟随系统
  appearance: 'dark',

  markdown: {
    lineNumbers: false,
    // ★ 代码块高亮用 shiki（默认），中文注释不受影响
    codeTransformers: [],

    // ★★★★★ 必须处理 Vue 的 mustache 插值冲突 ★★★★★
    //
    // ═══════════════════════════════════════════════════════════════════
    // 【实测踩到的坑 —— 花了好几轮才定位，还先踩错了一个方案】
    // ═══════════════════════════════════════════════════════════════════
    //
    // ★ 本项目的**模板引擎语法就是 `{{路径}}`**（`{{input.file}}`、
    //   `{{steps.x.value.field}}`）—— 在文档里出现 26 次。
    //
    // ★★ 而 VitePress 是 Vue 应用 → markdown 编译出的 HTML 会**再交给 Vue
    //   模板编译器** → `{{input.file}}` 被当成 **Vue 插值** →
    //   `input.file` 不是合法 JS 表达式 → 构建直接失败：
    //
    //     [vite:vue] Error parsing JavaScript expression: Unexpected token (1:4)
    //
    // ★★★ VitePress **只对围栏代码块**做了 mustache 转义
    //   （源码里 `removeMustache` 只在 code fence 的 transformer 里被调用），
    //   → **行内代码**（`{{xxx}}` 反引号包裹）**不被处理** → 漏进 Vue 编译器
    //   → 构建失败。
    //
    // ★★ 实测证据（逐个消融验证，每一步都实测过）：
    //   · 只留围栏块里的 `{{}}` → 构建通过
    //   · 只留行内代码里的 `{{}}` → 构建失败
    //   → 结论：**行内代码是元凶**，不是围栏块。
    //
    // ★★★★ 走过的**弯路**（值得记下来）：
    //   第一版方案：改 `vue.template.compilerOptions.delimiters`，
    //   把插值语法改成 `\u0001`/`\u0002` → 想着「全局关掉插值编译」。
    //   → ★★ **结果把整个站搞坏了**：VitePress **自己的组件**也用 `{{ }}`
    //     （导航栏的 `{{ site.title }}`、搜索框的
    //     `{{ translate("button.buttonText") }}`、按钮的 `{{ text }}`）
    //     → 全部变成**字面量显示在页面上**。
    //   → ★★ 教训：**全局开关的爆炸半径覆盖了框架自身**。
    //     判据：「这个改动会影响谁？」—— 框架的组件也是消费者。
    //   → ★ 正确解法必须**只作用于 markdown 内容**，不碰框架组件。
    //
    // ★★★★★ 最终解法：给行内代码加 `v-pre` ★★★★★
    //
    // ═══════════════════════════════════════════════════════════════════
    // 【走过的两条弯路 —— 都值得记下来】
    // ═══════════════════════════════════════════════════════════════════
    //
    // ★★ 弯路 1：改 `vue.template.compilerOptions.delimiters`，把插值语法
    //   改成 `\u0001`/`\u0002` → 想着「全局关掉插值编译」。
    //   → ★★ **把整个站搞坏了**：VitePress **自己的组件**也用 `{{ }}`
    //     （导航栏 `{{ site.title }}`、搜索框 `{{ translate(...) }}`、
    //     按钮 `{{ text }}`）→ 全部变成**字面量显示在页面上**。
    //   → ★★ 教训：**全局开关的爆炸半径覆盖了框架自身**。
    //     判据：「这个改动会影响谁？」—— 框架组件也是消费者。
    //
    // ★★ 弯路 2：把 `{{` 换成 HTML 实体 `&#123;&#123;`（markdown-it 层面）。
    //   → ★★ **构建通过了，但插值被吞了**（页面显示空白）。
    //   → 根因：VitePress 把 markdown 渲染结果塞进 **Vue 模板字符串**：
    //       `<template><div>${html}</div></template>`
    //     而 **Vue 的模板编译器会先解码 HTML 实体、再解析插值** →
    //     `&#123;&#123;` 被还原成 `{{` → 又变成活的插值 → 静默渲染成空。
    //   → ★★ 教训：**HTML 实体不是"防 Vue 插值"的手段** ——
    //     Vue 模板的解析顺序是「解码实体 → 解析指令/插值」。
    //
    // ═══════════════════════════════════════════════════════════════════
    // 【正解：`v-pre`】
    // ═══════════════════════════════════════════════════════════════════
    //
    // ★ `v-pre` 是 Vue 官方的「**跳过编译**」指令：
    //   `<code v-pre>{{xxx}}</code>` → Vue 原样输出 `{{xxx}}`，
    //   **不做插值解析** → 既不报错，也不被吞。
    //
    // ★★ 为什么只加在**行内代码**上：
    //   · 围栏代码块由 VitePress **自己**处理 mustache
    //     （`removeMustache` + `v-pre` transformer）→ 不用管
    //   · 行内代码是**唯一**漏网的路径 → 精准打击
    //   · `v-pre` 作用在**叶子元素**上 → 只影响它的内容
    //   → **框架组件完全不受影响**（导航栏、搜索框、按钮都正常）
    //
    // ★★★ 关键：钩子名是 `preConfig`，**不是 `markdownIt`** ★★★
    //
    //   实测踩到：`markdownIt` 写在 config 里**不报错也不生效** ——
    //   VitePress 把 `siteConfig.markdown` 整个展开成 MarkdownIt 的
    //   options（`MarkdownIt({...options})`），而它只认 `preConfig`。
    //   → 写错钩子名 = **静默失效**（构建过，但问题还在）
    //   → 这正是记忆里那条：「**声明了 ≠ 生效了**」
    preConfig: (md) => {
      // ★ 行内代码 —— 本次的**唯一元凶**（11 处）
      //   → 给 <code> 加 v-pre → Vue 跳过编译它的内容 → `{{ }}` 原样显示
      const origCodeInline = md.renderer.rules.code_inline
      md.renderer.rules.code_inline = (tokens, idx, options, env, self) =>
        origCodeInline(tokens, idx, options, env, self).replace('<code>', '<code v-pre>')

      // ★★★ 正文文本 —— 当前 0 处，但**未来一定会出现**
      //   （比如正文里写「模板语法是 {{path}}」这种说明）
      //
      // ★★★★ 实测踩到：**实体方案在正文里也是错的** ★★★★
      //
      //   我第一版用 `&#123;&#123;` 转义正文里的 `{{`，以为「正文不是插值
      //   上下文就不会被 Vue 解码」—— **错的**，实测输出是：
      //
      //     输入：这是正文里的 {{text.path}} 模板
      //     输出：这是正文里的 &#123;&#123;text.path}} 模板
      //                        ^^^^^^^^^^^^^^^ 只转义了前半段！
      //
      //   → 因为 `text` 规则拿到的 content **已经被 escapeHtml 处理过**
      //     → 我再 replace 时 `}}` 已被转义成 `&#125;&#125;` 之类
      //     → 匹配不上 → 只剩 `{{` 被换掉 → **输出是坏的**
      //   → 而且就算拼对了，Vue 模板编译器**也会先解码实体**
      //     → 实体方案在这条路上**根本走不通**
      //
      //   ★★★ 正解：正文里的 mustache 用 **`v-pre` 的 span** 包住
      //     → `<span v-pre>{{path}}</span>`
      //     → Vue 跳过编译它的内容 → 原样显示
      //     → ★ 与行内代码**同一条机制**，不用两套解法
      const origText = md.renderer.rules.text
      md.renderer.rules.text = (tokens, idx, options, env, self) => {
        const rendered = origText(tokens, idx, options, env, self)
        // 只有**真的含 mustache** 才包 span → 避免给每个 text 节点加壳
        if (!rendered.includes('{{')) return rendered
        return `<span v-pre>${rendered}</span>`
      }
    },
  },
})
