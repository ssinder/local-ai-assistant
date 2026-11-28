# 本地 AI 助手前端设计调研 —— 交互模式采集报告

> 调研日期：2026-11-24
> 方法：bsk 浏览器自动化 + 源码级提取（GitHub blob JSON / jsDelivr CDN）
> 目标产品：Tauri 2 + 原生 TypeScript（无框架）+ 浅色主题 + 中文界面
> **本报告只做调研，未修改任何产品文件。**

---

## 0. 站点可达性说明（先说清楚哪些没拿到）

| 站点 | 结果 | 替代路径 |
|---|---|---|
| `github.com/lobehub/lobe-chat` | ⚠️ **仓库已改名**为 `lobehub/lobehub`（Super-Agents）；旧路径全部 404 | 改用 jsDelivr `lobehub/lobe-chat@v1.115.0` 版本 tag 拿到真实源码 |
| `github.com/open-webui/open-webui` | ✅ 拿到（`ChatInput.svelte` 已重构为 `MessageInput.svelte`） | 直接读 blob 页 JSON `rawLines` |
| `github.com/ollama/ollama` | ✅ README 拿到，但**该仓库不含 UI 代码**（纯 Go + CLI） | UI 参考来自 `ollama.com/library` 与 README 的极简交互描述 |
| `claude.ai` | ❌ **地区限制**："App unavailable in region" | 改用 Anthropic 文档站，同样被墙；**最终用 LobeChat / Open WebUI 的 tool-use 渲染实现替代**（见 §3.1） |
| `cursor.com` | ✅ 首页拿到（内含 agent 进度演示动画） | `cursor.com/llms.txt` 提供全站 markdown 索引，效率极高 |
| `anythingllm.com` | ✅ 官网拿到 | ❌ `docs.anythingllm.com` 被 Cloudflare 拦；改用 GitHub `images/screenshots/*.png` |

> 关键限制说明：`raw.githubusercontent.com` 与 `api.github.com` 在本环境**均不可达**（raw 404、API 触发限流）。
> 可用的取源码通道有两个：① `github.com/<repo>/blob/<ref>/<path>` 页面内嵌的 `rawLines` JSON；② `cdn.jsdelivr.net/gh/<repo>@<ref>/<path>`。
> 后续若要复现调研，本报告附的 `gh2.sh` / `jsd.sh` 脚本可直接复用。

---

## 1. 文件选择 + 授权：把「我只能读你授权的目录」变成可见状态

### 1.1 核心发现：LobeChat 的「disabled-not-hidden」规则

来源：`lobehub/lobe-chat` → `src/features/ChatInput/ActionBar/Upload/index.tsx`

```tsx
// Viewer doesn't have `file:upload` permission — backend would 403.
// Render the disabled paperclip with a tooltip so the entry stays visible
// (per disabled-not-hidden UX rule), but block the dropdown which would
// otherwise let users trigger the upload anyway.
const { allowed: canUpload, reason } = usePermission('create_content');

if (!canUpload) {
  return (
    <Tooltip title={reason}>
      <ChatInputAction disabled icon={icon} showTooltip={false} title={t('upload.action.tooltip')} />
    </Tooltip>
  );
}
```

**要点**：权限不足时**不隐藏按钮**，而是把按钮置灰 + tooltip 说明原因。
对本产品的意义：「只读已授权目录」不应该让「选择文件」按钮消失（小白会以为坏了），
而应该**置灰 + 明确说明原因**，并且在文件已选但超出授权时给出可恢复的动作。

### 1.2 文件条目的 6 态模型（LobeChat `UploadStatus.tsx`）

来源：`src/features/ChatInput/components/UploadDetail/UploadStatus.tsx`（真实源码，已核对）

| 状态 | 表达方式 | 具体做法 |
|---|---|---|
| `pending` | 转圈 + 灰字 | `<Spin size={12}/>` + `Text type="secondary"` |
| `uploading` | **环形进度** + 已传字节 | `<Progress type="circle" percent={...}/>` + `formatSize(size * progress/100)` |
| `processing` | 环形进度 + 完整大小 | 同上，但显示总大小（区分"还在传"和"在处理"） |
| `success` | ✅ 绿勾 + 大小 | `<Icon icon={CircleCheckIcon} color={success}/>` |
| `error` | ⚠️ 红图标 + **红色错误文本**（截断 110px，tooltip 显示全文） | `<Icon icon={CircleAlertIcon}/>` + `color: colorError` |
| `cancelled` | 纯灰字 | 无图标 |

关键细节：**错误文本用 `ellipsis={{tooltip: error}}`** —— 错误信息短到能一行放下，
长错误进 tooltip。这对中文界面特别重要：中文错误信息通常更长，直接撑破布局很丑。

### 1.3 Open WebUI 的文件卡片结构（`src/lib/components/common/FileItem.svelte`）

真实源码里的布局：

```svelte
<div class="relative group {className}">
  <button class="flex w-full items-center {colorClassName} ...">
    {#if !small}
      <div class="size-10 shrink-0 ... bg-black/20 rounded-xl">
        {#if !loading}<svg .../>  <!-- 文件类型图标 -->
        {:else}<Spinner />{/if}
      </div>
    {/if}
    <div class="flex flex-col justify-center px-2.5 w-full">
      <div class="text-sm font-normal line-clamp-1 mb-1">{decodeString(name)}</div>
      <div class="flex justify-between text-xs ... text-gray-500">
        <span>{类型标签}</span>
        {#if size}<span class="capitalize">{formatFileSize(size)}</span>{/if}
      </div>
    </div>
  </button>
  {#if dismissible}
    <div class="absolute -top-[3px] -right-[3px] flex">
      <button class="bg-white text-black border rounded-full">✕</button>
    </div>
  {/if}
</div>
```

**可落地的三点**：
1. **图标块 + 两行文字（名称 / 类型·大小）**，而不是「一个输入框显示路径」—— 路径太长会撑破布局。
2. 移除按钮是**绝对定位在卡片右上角的圆形 ✕**，hover 才显现（`hover-reveal transition`）。
3. 文件类型图标在**上传中时替换成 Spinner** —— 同一个位置表达两种状态，不新增元素。

### 1.4 Open WebUI 的「文件处理模式」开关（`FileItemModal.svelte`）

已选文件后点击可打开一个弹窗，里面有 `item.context === 'full'` 的开关：

```svelte
$: enableFullContent = automaticFullContent || item?.context === 'full';
// 提示文案（原文）：
// 'Inject the entire content as context for comprehensive processing, this is recommended for complex queries.'
// 'Default to segmented retrieval for focused and relevant content extraction, this is recommended for most cases.'
```

**这是本产品最该抄的一条**。本产品当前 `.file-pick` 是一个 readonly input + 按钮，
选定后只有路径文本。应该改成：**卡片形态 + 一个「怎么用这个文件」的开关**
（全文 / 只取相关段落），正好对应本产品「逐段处理 vs 全文处理」的真实差异。

### 1.5 Cursor 的 Run Modes 权限表（`cursor.com/docs/agent/security/run-modes.md`）

原文是一张表，列头是：`Mode | What runs without asking | Sandbox | Classifier | Use it when`

三档模式：**Auto-review**（推荐）/ **Allowlist** / **Run Everything**，
每档都写清楚"什么会不问就执行"+"什么时候用"。

**对本产品的意义**：本产品的"只能读授权目录"就是 Allowlist 模式。
Cursor 的做法是把它做成**一张对照表**，而不是一句免责话术。
可以在「隐私说明」卡片里做一个极简版：只读已选文件 / 目录内可读 / 需要联网（永远不需要）。

### 1.6 落地片段

**CSS（新增组件，不动已有 `.file-pick`）**

```css
/* ★★★ 文件卡片 —— 替代 .file-pick 的路径输入框 ★★★
   为什么改：路径文本长、中文路径更容易撑破布局，
   而且「已选 / 选不了 / 格式不对」三种状态没法在一个 input 里表达。 */
.file-card {
  display: flex; align-items: center; gap: 10px;
  padding: 10px 12px; border: 1px solid var(--line);
  border-radius: 9px; background: #fff;
}
.file-card.invalid { border-color: var(--err); background: var(--err-soft); }
.file-card.locked  { border-style: dashed; background: var(--bg); }

.file-icon {
  width: 34px; height: 34px; flex: none; border-radius: 8px;
  background: var(--accent-soft); color: var(--accent);
  display: flex; align-items: center; justify-content: center;
  font-size: 15px; font-weight: 600;
}
.file-card.invalid .file-icon { background: var(--err-soft); color: var(--err); }

/* 名称一行、大小/类型一行 —— 与 Open WebUI FileItem 同构 */
.file-meta { flex: 1; min-width: 0; }
.file-name {
  font-size: 14px; font-weight: 500;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.file-sub { font-size: 12.5px; color: var(--text-2); margin-top: 1px; }

/* 状态徽标：把「这个文件现在什么情况」压缩成一个小方块 */
.file-badge {
  flex: none; padding: 2px 8px; border-radius: 6px;
  font-size: 11.5px; font-weight: 500;
}
.file-badge.ok   { background: var(--ok-soft);   color: var(--ok); }
.file-badge.warn { background: var(--warn-soft); color: var(--warn); }
.file-badge.err  { background: var(--err-soft);  color: var(--err); }

/* 移除按钮：绝对定位到卡片右上角，hover 显现 */
.file-remove {
  position: absolute; top: -7px; right: -7px;
  width: 20px; height: 20px; border-radius: 50%;
  border: 1px solid var(--line); background: #fff; color: var(--text-2);
  font-size: 12px; line-height: 1; cursor: pointer;
  opacity: 0; transition: opacity .12s;
}
.file-card:hover .file-remove, .file-remove:focus-visible { opacity: 1; }

/* 「只能读授权目录」徽标：全局常驻，不占卡片空间 */
.scope-badge {
  display: inline-flex; align-items: center; gap: 5px;
  padding: 4px 10px; border-radius: 999px;
  background: var(--ok-soft); color: var(--ok);
  font-size: 12.5px; font-weight: 500;
}
.scope-badge::before {
  content: '🔒'; font-size: 11px;   /* 换成 SVG 图标更稳 */
}
```

**HTML（替换现有 `.file-pick`）**

```html
<div class="field">
  <label for="in-resume-path">简历文件 <span class="required-mark">必填</span></label>

  <!-- 未选：显示「选择文件」按钮 + 授权范围说明（而不是空的 input） -->
  <div id="resume-empty">
    <button id="btn-pick-resume" class="file-pick-btn">选择文件</button>
    <span class="scope-badge" style="margin-left:10px">只读取你授权的文件夹</span>
  </div>

  <!-- 已选：文件卡片（由 TS 渲染） -->
  <div id="resume-card" class="file-card" hidden>
    <div class="file-icon">TXT</div>
    <div class="file-meta">
      <div class="file-name">张三-后端工程师-简历.txt</div>
      <div class="file-sub">12 KB · 纯文本</div>
    </div>
    <span class="file-badge ok">已就绪</span>
    <button class="file-remove" title="移除">✕</button>
  </div>

  <!-- 格式不支持：置灰 + 说明原因，而不是静默失败 -->
  <div id="resume-invalid" class="file-card invalid" hidden>
    <div class="file-icon">PDF</div>
    <div class="file-meta">
      <div class="file-name">合同扫描件.pdf</div>
      <div class="file-sub">这个工具暂时不能读 PDF，只支持 .txt / .md</div>
    </div>
    <span class="file-badge err">不支持</span>
    <button class="file-remove" title="移除">✕</button>
  </div>

  <p class="field-hint">选好后会需要授权这个文件所在的文件夹 —— 应用只能读你授权过的位置。</p>
</div>
```

### 1.7 为什么适合本产品

- **中文界面**：`file-badge` 用「已就绪 / 不支持 / 处理中」这类 2–3 字词，中文短词天然适合徽标；英文的 `ready / unsupported` 也够短，两边都成立。
- **桌面应用**：Tauri 的文件选择器返回的是真实路径，路径长且含中文目录名 → **ellipsis 单行截断是必需的**，不能像网页那样靠弹窗。
- **小模型可能失败**：格式不支持必须在**选择那一刻**就拦住（`.file-badge.err`），而不是等模型读完发现是乱码再报错 —— 这是本产品目前最大的漏洞之一。
- **数据不出本机**：`.scope-badge` 常驻在选择区旁边，让"只读授权目录"变成一个**每次都在看的状态**，而不是 `.callout` 里的一段话。

---

## 2. 动态表单：按场景声明渲染输入项

### 2.1 LobeChat 的 MCP 清单表单 —— 最贴近「按场景声明字段」的范式

来源：`src/features/PluginDevModal/MCPManifestForm/index.tsx`（真实源码）

```tsx
<Form form={form} layout={'vertical'}>
  <Form.Field required label={t('dev.mcp.type.title')} name={MCP_TYPE}>
    <MCPTypeSelect />
  </Form.Field>

  <Form.Field
    desc={t('dev.mcp.identifier.desc')}       // ← 说明文字（desc）
    label={t('dev.mcp.identifier.label')}
    name={'identifier'}
    required={t('dev.mcp.identifier.required')}   // ← 必填提示文案本身
    validate={(value?: string) => {              // ← 字段级校验函数
      if (!value) return;
      if (!/^[\w-]+$/.test(value)) return t('dev.mcp.identifier.invalid');
      if (!isEditMode && pluginIds.includes(value))
        return t('dev.meta.identifier.errorDuplicate');
    }}
  >
    <Input placeholder={t('dev.mcp.identifier.placeholder')} />
  </Form.Field>

  {/* ★ 按类型条件渲染字段 ★ */}
  {mcpType === 'http' && (
    <>
      <Form.Field desc={...} label={...} name={HTTP_URL_KEY} required={...} validate={...}>
        <Input placeholder="https://mcp.higress.ai/mcp-github/xxxxx" />
      </Form.Field>
      <Form.Field desc={...} label={...} name={AUTH_TYPE}>
        <RadioGroup options={[{label: 'none', value: 'none'}, {label: 'bearer', value: 'bearer'}]} />
      </Form.Field>
      {/* ★ 二级条件：选 bearer 才要 token ★ */}
      {authType === 'bearer' && (
        <Form.Field desc={...} label={...} name={AUTH_TOKEN} required={...}>
          <InputPassword autoComplete="new-password" />
        </Form.Field>
      )}
    </>
  )}

  {/* ★ 高级参数默认折叠 ★ */}
  <CollapsibleSection expanded={advancedExpanded} title={t('dev.mcp.advanced.title')}>
    ...
  </CollapsibleSection>
</Form>
```

**五个可直接复用的结构**：
1. `label` + `desc`（说明）+ `placeholder`（示例）三层文案分工**固定**：标题回答"这是什么"，desc 回答"会怎样"，placeholder 给"长什么样"。
2. `required` 传的是**一句提示文案**（如 `必填`），不是布尔值 —— 可以渲染成徽标。
3. `validate` 是**字段级函数**，返回错误文案或 undefined —— 校验不绑死在提交时。
4. 字段**按枚举值条件渲染**，可以嵌套（http → bearer → token）。
5. 低频参数用 `<CollapsibleSection>` 默认折叠。

### 2.2 Open WebUI 的 Advanced Params —— 数值参数的「滑块 + 数字框」成对布局

来源：`src/lib/components/chat/Settings/Advanced/AdvancedParams.svelte`

```svelte
{#snippet rangeParam(key, label, min, max, rangeStep, numberStep = 'any', numberMax = max)}
  <div class="flex mt-0.5 space-x-2">
    <div class="flex-1">
      <input type="range" {min} {max} step={rangeStep} bind:value={params[key]} class="w-full h-2 rounded-lg ..."/>
    </div>
    <div>
      <input value={params[key]} type="number" {min} max={numberMax} step={numberStep} class="bg-transparent text-center w-14"/>
    </div>
  </div>
{/snippet}
```

外层还有**响应式网格**：
```svelte
<div class={layout === 'grid'
  ? 'grid grid-cols-1 gap-x-5 gap-y-1 text-xs sm:grid-cols-2 lg:grid-cols-3'
  : 'space-y-1 text-xs'}>
```

标签用**虚线下划线 + tooltip** 表达：
```svelte
labelClassName="self-center font-normal underline decoration-dotted decoration-gray-400/70 underline-offset-4"
```

### 2.3 本产品现状的问题（对照 `app/src/index.html`）

当前结构（`index.html:595-697`）：

- 每个场景手写 `<div class="field">` + `<label>` + `<input>` + `<p class="field-hint">`
- 必填用 `<span class="required-mark">`（红色底），**但只在部分字段出现**
- 字段级校验没有（只有提交时的全局拦截）
- 枚举选择是 `.scenario-tab` 一排按钮，**不是声明式的**
- 三个场景的 `.callout` 各写死一大段 HTML（313 行 + 328 行 + 337 行）

### 2.4 落地片段

**CSS（把 `.field` 升级为支持 desc / 校验 / 状态的字段）**

```css
/* ★★★ 动态表单字段 —— 场景用 TS 声明，CSS 只管三种状态 ★★★ */
.field { margin-bottom: 16px; }

/* 标题行：label + 必填徽标 */
.field-head {
  display: flex; align-items: baseline; gap: 8px; margin-bottom: 5px;
}
.field-head label { font-size: 13.5px; font-weight: 500; }

/* 必填：徽标而非红星（红星在中文界面太像错误） */
.field-req {
  padding: 1px 7px; border-radius: 5px;
  background: var(--err-soft); color: var(--err);
  font-size: 11px; font-weight: 500;
}
/* 可选 */
.field-opt {
  padding: 1px 7px; border-radius: 5px;
  background: var(--bg); color: var(--text-2);
  font-size: 11px; border: 1px solid var(--line);
}

/* 说明文字（desc）：一行灰字，回答"会怎样" */
.field-desc {
  font-size: 12.5px; color: var(--text-2);
  margin: 0 0 6px; line-height: 1.55;
}

/* 控件 */
.field input[type="text"], .field select, .field textarea {
  width: 100%; padding: 11px 12px; font-size: 14px;
  border: 1px solid var(--line); border-radius: 8px;
  background: #fff; color: var(--text); font-family: inherit;
}
.field input:focus, .field select:focus {
  outline: none; border-color: var(--accent);
  box-shadow: 0 0 0 3px var(--accent-soft);
}
.field input.invalid, .field select.invalid {
  border-color: var(--err);
  box-shadow: 0 0 0 3px var(--err-soft);
}
.field input:disabled, .field select:disabled {
  background: var(--bg); color: var(--text-2); cursor: not-allowed;
}

/* ★ 校验错误：紧贴控件下方，不放到页尾 —— 中文短句最省空间 */
.field-error {
  display: flex; align-items: center; gap: 5px;
  margin-top: 5px; font-size: 12.5px; color: var(--err);
}
.field-error::before { content: '⚠'; font-size: 12px; }

/* 枚举选择：分段控件（比下拉更适合「就这几个选项」） */
.enum-seg {
  display: inline-flex; padding: 3px; gap: 3px;
  background: var(--bg); border: 1px solid var(--line); border-radius: 9px;
}
.enum-seg button {
  padding: 7px 14px; font-size: 13.5px; border: none; border-radius: 7px;
  background: transparent; color: var(--text-2); cursor: pointer; font-family: inherit;
}
.enum-seg button[aria-pressed="true"] {
  background: #fff; color: var(--accent); font-weight: 500;
  box-shadow: 0 1px 2px rgba(0,0,0,.06);
}

/* 数值参数：滑块 + 数字框成对（抄 Open WebUI） */
.range-row { display: flex; align-items: center; gap: 10px; }
.range-row input[type="range"] { flex: 1; accent-color: var(--accent); height: 4px; }
.range-row input[type="number"] {
  width: 62px; flex: none; text-align: center;
  padding: 7px 6px; font-size: 13px;
  border: 1px solid var(--line); border-radius: 7px;
}

/* ★ 低频参数折叠区 —— 把 callout 长文塞进去的关键工具 */
.adv-details { margin-top: 4px; }
.adv-details > summary {
  cursor: pointer; font-size: 12.5px; color: var(--text-2);
  list-style: none; user-select: none; display: inline-flex; align-items: center; gap: 5px;
}
.adv-details > summary::-webkit-details-marker { display: none; }
.adv-details > summary::before { content: '▸'; font-size: 11px; }
.adv-details[open] > summary::before { content: '▾'; }
```

**HTML（声明式渲染的模板，TS 负责按场景填充）**

```html
<!-- 一个字段的完整骨架：标题行 + 说明 + 控件 + 校验 -->
<div class="field" data-field="target-role">
  <div class="field-head">
    <label for="in-target-role">目标岗位</label>
    <span class="field-req">必填</span>
  </div>
  <p class="field-desc">AI 会按这个岗位来调整简历的措辞和重点。</p>
  <input type="text" id="in-target-role" placeholder="例如：后端开发工程师" autocomplete="off" />
  <p class="field-error" hidden>请填写目标岗位</p>
</div>

<!-- 枚举字段：分段控件 -->
<div class="field" data-field="tone">
  <div class="field-head">
    <label>润色幅度</label>
    <span class="field-opt">可选</span>
  </div>
  <p class="field-desc">改动越小越贴近原文，越大越通顺。</p>
  <div class="enum-seg" role="group" aria-label="润色幅度">
    <button type="button" aria-pressed="true">轻微</button>
    <button type="button" aria-pressed="false">适中</button>
    <button type="button" aria-pressed="false">较大</button>
  </div>
</div>

<!-- 数值字段：滑块 + 数字框 -->
<div class="field" data-field="strength">
  <div class="field-head"><label>改动强度</label></div>
  <div class="range-row">
    <input type="range" id="in-strength" min="0" max="100" step="5" value="40" />
    <input type="number" id="in-strength-num" min="0" max="100" value="40" />
  </div>
</div>

<!-- ★ 低频内容折叠：把「会做什么/不会做什么」从长段落变成可选详情 ★ -->
<details class="adv-details">
  <summary>这个工具会做什么、不会做什么</summary>
  <div class="callout" style="margin-top:10px">
    <p><strong>会做：</strong>调整用词、语序、句式和标点。</p>
    <p><strong>不会做：</strong>不改你的论点、不改任何数字和公式、不改参考文献。</p>
    <p><strong>检查发现内容变化过大</strong>时，这一段会被判定为不合格并重新处理。</p>
  </div>
</details>
```

**TS 侧的场景声明（示意，非最终实现）**

```ts
type FieldDef =
  | { key: string; label: string; kind: 'text'; required?: boolean;
      desc?: string; placeholder?: string; validate?: (v: string) => string | undefined }
  | { key: string; label: string; kind: 'file'; required?: boolean;
      desc?: string; accept: string[]; scopeNote?: string }
  | { key: string; label: string; kind: 'enum'; required?: boolean;
      desc?: string; options: { label: string; value: string }[]; default?: string }
  | { key: string; label: string; kind: 'range'; required?: boolean;
      desc?: string; min: number; max: number; step: number; default: number };

const SCENARIOS: Record<string, { fields: FieldDef[] }> = {
  'resume-rewrite': {
    fields: [
      { key: 'target-role', label: '目标岗位', kind: 'text', required: true,
        desc: 'AI 会按这个岗位来调整简历的措辞和重点。',
        placeholder: '例如：后端开发工程师',
        validate: (v) => v.trim() ? undefined : '请填写目标岗位' },
      { key: 'resume', label: '简历文件', kind: 'file', required: true,
        accept: ['.txt', '.md'], scopeNote: '只读取你授权的文件夹' },
    ],
  },
};
```

### 2.5 为什么适合本产品

- **中文界面**：必填用**红色徽标「必填」**而不是红星 —— 中文界面里红色星号读起来像"这里出错了"，而且和 `.callout` 的红色冲突。可选字段用灰色描边徽标「可选」，两种字段一眼能分。
- **桌面应用**：桌面窗口宽度有限，`enum-seg`（分段控件）比 `<select>` 下拉更快 —— 2–3 个选项用下拉是多余的两次点击。Open WebUI 的 `AdvancedParams` 也是在宽时用 3 列网格、窄时用单列，本产品 `.wrap` 固定 720px，单列即可。
- **小模型可能失败**：字段级 `validate` 让"没填"和"填错"在**提交前**就有反馈，而不是等模型跑完 30 秒才说"参数缺失"。本产品现在是提交后才发现。
- **数据不出本机**：`scopeNote` 是**字段级**的 —— 只有文件字段才需要显示"只读授权目录"，文本字段不需要。不再整页一句免责话术。

---

## 3. 运行过程的反馈：长任务、流式、失败/降级

### 3.1 LobeChat 的 tool-use 折叠 —— 「正在做什么」默认收起来

来源：`src/features/Conversation/Messages/Assistant/Tool/Render/index.tsx`（真实源码）

```tsx
const loading = useChatStore(chatSelectors.isToolCallStreaming(messageId, toolIndex));

// 如果处于 loading 或者找不到 toolMessage 则展示 Arguments
if (loading || !toolMessage) return <Arguments arguments={requestArgs} />;

if (!!toolMessage) {
  if (toolMessage.error) {
    return <ErrorResponse {...toolMessage.error} id={messageId} plugin={toolMessage.plugin} />;
  }
  // 如果是 LOADING_FLAT 则说明还在加载中
  if (toolMessage.content === LOADING_FLAT && toolMessage.plugin?.type !== 'standalone')
    return <Arguments arguments={requestArgs} shine />;   // ← shine = 高亮闪烁

  return (
    <Suspense fallback={<Arguments arguments={requestArgs} shine />}>
      <CustomRender ... />
    </Suspense>
  );
}
```

**三级结构**：
1. **运行中** → 只显示参数摘要（Arguments），带 `shine` 闪烁效果
2. **完成** → 换成真正的结果渲染（CustomRender）
3. **出错** → 换成 `ErrorResponse`

关键：**中间过程永远只占一行**，详细参数在 `Arguments` 组件里（`max-height: 200px; overflow: auto` 的等宽代码块）。

### 3.2 Open WebUI 的 StatusHistory —— 时间线 + 折叠 + 隐藏标记

来源：`src/lib/components/chat/Messages/ResponseMessage/StatusHistory.svelte`（真实源码）

```svelte
{#if status?.hidden !== true}          <!-- ★ hidden 标记：这条状态完全不显示 -->
  <div class="relative w-full">
    <button class="absolute inset-0" aria-expanded={showHistory}"
            on:click={() => showHistory = !showHistory}></button>
    <div class="relative pointer-events-none flex items-start gap-2">
      <StatusItem {status} clamp={!showHistory || history.length > 1} />
    </div>
  </div>

  {#if showHistory}                    <!-- 展开后显示完整时间线 -->
    {#each history as status, idx}
      <div class="flex items-stretch gap-2 mb-1">
        <div>
          <div class="pt-3 px-1 mb-1.5">
            <span class="relative flex size-1.5 rounded-full ...">
              <span class="relative inline-flex size-1.5 rounded-full bg-gray-500"></span>
            </span>
          </div>
          {#if idx !== history.length - 1}
            <div class="w-[0.03125rem] ml-[0.40625rem] h-[calc(100%-14px)] bg-gray-300"></div>
          {/if}
        </div>
        <StatusItem {status} done={true} clamp={false} />
      </div>
    {/each}
  {/if}
{/if}
```

三个设计要点：
1. **圆点 + 竖线连接符**做时间线（不是 `border-left` 的实线，是**跟圆点对齐的细竖线**）
2. **只显示最后一条**，点开才展开全部 —— 默认一屏就看到"现在在干什么"
3. **`status.hidden === true` 的状态根本不渲染** —— 给内部状态一个"不上屏"的出口

### 3.3 Open WebUI 的 shimmer 动画 —— 「模型正在写字」的最小实现

来源：`src/app.css`（真实源码，第 219–257 行）

```css
@keyframes shimmer {
  0%   { background-position: 100% 0; }
  100% { background-position: -100% 0; }
}

.shimmer {
  background: linear-gradient(110deg,
    #b4b4b4 0%, #b4b4b4 43%, #e8e8e8 50%, #b4b4b4 57%, #b4b4b4 100%);
  background-size: 200% 100%;
  background-clip: text;
  -webkit-background-clip: text;
  -webkit-text-fill-color: transparent;
  animation: shimmer 1.5s cubic-bezier(0.7, 0, 1, 0.4) infinite;
  color: #b4b4b4;
}
```

用法：`class={(done || status?.done) === false ? 'shimmer' : ''}`

**这是纯 CSS、零 JS、零依赖**的"正在处理中"表达。对本产品来说，
比现在的 `.streaming-preview`（等宽字体 + 灰色 + 滚动）**更轻**：
不需要维护滚动、不需要跟着模型输出更新文本内容，只要给状态行加个 class。

### 3.4 Open WebUI 的错误条 —— 灰色而非红色

来源：`src/lib/components/chat/Messages/Error.svelte`（真实源码）

```svelte
<div class="my-1.5 flex w-full items-start gap-2 rounded-2xl bg-black/[0.03] px-3 py-2 text-gray-500">
  <Info className="mt-0.5 size-4 shrink-0 text-gray-400" strokeWidth="1.8" />
  <div class="min-w-0 break-words text-[0.8125rem] leading-5">{message}</div>
</div>
```

**错误用中性灰底 + 灰色 Info 图标，不是红色。**
原因：AI 的失败往往是"这次没成"，不是"你错了"，用红色会指责用户。
但**本产品不能照抄这一点** —— 本产品的失败分两类：
- 降级（模型不行但工具兜住了）→ 警告色（现有 `.result-box.degraded` 已经对了）
- 硬失败（数据被拦、格式不支持）→ 必须用红色，因为那是**需要用户处理的拦截**

### 3.5 Cursor 的 agent 进度面板 —— 「IN PROGRESS / READY FOR REVIEW」两段式

来源：`cursor.com` 首页演示截图（`/tmp/research-shots/cursor-home.png`）

可见文案与结构：
```
IN PROGRESS 1
  ⚡ Plan Mission Control        ← 进行中（带旋转图标 + 灰色副标题）
    Generating plan
READY FOR REVIEW 4
  ✓ Build Landing Page           ← 已完成（对勾图标 + 标题加粗）
    Done. Fonts preload in the he...
    10m                            ← 右侧灰色耗时
  ✓ PyTorch MNIST Experi...
    +135 · 2.1 · Bioinformatics Tools      ← 右侧灰色统计
```

**两段式分区**：「进行中」和「待查看」分成两个有明确标题的区块。
进行中的条目用**旋转的闪电图标 + 灰色副标题**；完成的条目用**✓ + 标题加粗 + 灰色副标题 + 右侧耗时**。

### 3.6 落地片段

**CSS**

```css
/* ★★★ 运行状态行 —— 抄 Open WebUI 的 shimmer + 抄 Cursor 的两段式分区 ★★★ */

/* 当前正在做什么：一行，闪动 */
.status-line {
  display: flex; align-items: center; gap: 8px;
  font-size: 13.5px; color: var(--text-2);
  padding: 5px 0;
}
.status-line .spinner {
  width: 12px; height: 12px; flex: none;
  border: 2px solid var(--accent-soft);
  border-top-color: var(--accent);
  border-radius: 50%;
  animation: spin .7s linear infinite;
}
@keyframes spin { to { transform: rotate(360deg); } }

/* ★ shimmer：纯 CSS 的"模型在动"，零 JS 成本 */
@keyframes shimmer {
  0%   { background-position: 100% 0; }
  100% { background-position: -100% 0; }
}
.shimmer {
  background: linear-gradient(110deg,
    #9a9a94 0%, #9a9a94 43%, #c8c8c2 50%, #9a9a94 57%, #9a9a94 100%);
  background-size: 200% 100%;
  background-clip: text;
  -webkit-background-clip: text;
  -webkit-text-fill-color: transparent;
  animation: shimmer 1.5s cubic-bezier(0.7, 0, 1, 0.4) infinite;
  color: #9a9a94;
}

/* 两段式分区标题：抄 Cursor */
.run-section {
  margin-top: 14px;
  font-size: 11px; font-weight: 600; letter-spacing: .06em;
  color: var(--text-2); text-transform: uppercase;
}
.run-section.done { color: var(--ok); }

/* 时间线：圆点 + 与圆点对齐的细竖线（抄 Open WebUI StatusHistory） */
.timeline { margin: 8px 0 0; padding: 0; list-style: none; }
.timeline li { display: flex; gap: 9px; align-items: stretch; }
.timeline .tl-rail {
  flex: none; width: 8px; display: flex; flex-direction: column;
  align-items: center; padding-top: 7px;
}
.timeline .tl-dot {
  width: 6px; height: 6px; border-radius: 50%;
  background: var(--line); flex: none;
}
.timeline li.ok    .tl-dot { background: var(--ok); }
.timeline li.warn  .tl-dot { background: var(--warn); }
.timeline li.err   .tl-dot { background: var(--err); }
.timeline li.run   .tl-dot { background: var(--accent); }
.timeline .tl-line {
  flex: 1; width: 1px; background: var(--line); margin: 3px 0 -1px;
}
.timeline li:last-child .tl-line { display: none; }
.timeline .tl-body { flex: 1; min-width: 0; padding-bottom: 9px; }
.timeline .tl-text { font-size: 13.5px; }
.timeline li.err .tl-text { color: var(--err); font-weight: 500; }
.timeline li.warn .tl-text { color: var(--warn); }
.timeline .tl-detail {
  font-size: 12.5px; color: var(--text-2); margin-top: 2px;
  white-space: pre-wrap; word-break: break-word;
}

/* 折叠的中间过程（抄 LobeChat Arguments：等宽 + 限高 + 可滚动） */
.tool-args {
  margin-top: 6px; padding: 8px 10px; border-radius: 8px;
  background: var(--bg); border: 1px solid var(--line);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 12px; line-height: 1.6; color: var(--text-2);
  max-height: 180px; overflow: auto;
  white-space: pre-wrap; word-break: break-word;
}
```

**HTML**

```html
<!-- 运行时：当前状态一行（shimmer），下面挂完整时间线（默认折叠） -->
<div class="status-line">
  <span class="spinner"></span>
  <span class="shimmer" id="run-current">正在润色第 3 段 / 共 12 段</span>
</div>

<!-- 完成后：两段式分区 -->
<div class="run-section done">已完成</div>
<ul class="timeline" id="run-timeline">
  <li class="ok">
    <span class="tl-rail"><span class="tl-dot"></span><span class="tl-line"></span></span>
    <span class="tl-body">
      <span class="tl-text">读取论文文件</span>
      <span class="tl-detail">共 12 段 · 8.4 KB</span>
    </span>
  </li>
  <li class="warn">
    <span class="tl-rail"><span class="tl-dot"></span><span class="tl-line"></span></span>
    <span class="tl-body">
      <span class="tl-text">第 5 段超出长度上限，已截断</span>
      <span class="tl-detail">原文 420 字 → 保留 300 字</span>
    </span>
  </li>
  <li class="err">
    <span class="tl-rail"><span class="tl-dot"></span></span>
    <span class="tl-body">
      <span class="tl-text">第 8 段数据校验不通过</span>
      <span class="tl-detail">原文数字「12.5%」被改写为「15%」，已拦截并重新处理</span>
    </span>
  </li>
</ul>

<!-- 中间过程默认折叠（抄 LobeChat Arguments） -->
<details class="adv-details" style="margin-top:10px">
  <summary>查看本次处理的技术细节</summary>
  <div class="tool-args">model=qwen3.5-2b-q4km
temperature=0.3
max_tokens=2048
attempts=2</div>
</details>
```

### 3.7 为什么适合本产品

- **中文界面**：shimmer 用**灰色系**（`#9a9a94` / `#c8c8c2`），符合本产品 `--text-2: #6b6b66` 的暖灰基调；Open WebUI 的纯灰 `#b4b4b4` 在本产品暖底上会显得发冷。
- **桌面应用**：桌面窗口不能自动滚动（用户可能在看别的），所以**状态必须在一行内自解释**（"正在润色第 3 段 / 共 12 段"），不能靠进度条百分比 —— 用户不知道 40% 是快还是慢。分段计数是本地小模型场景最诚实的表达。
- **小模型可能失败**：时间线把**拦截、降级、重试**都变成等价的、可扫读的条目（`ok`/`warn`/`err` 三色圆点），而不是一坨文字。本产品现在的 `.progress-list` 已经有 `ok/warn/error/info` 四色圆点，方向是对的 —— 缺的是**竖线连接符**和**分区标题**。
- **数据不出本机**：折叠区里的技术细节（模型名、参数、重试次数）正好放在 `<details>` 里 —— 想验证"确实没联网"的用户可以展开看，不关心的人一眼跳过。

---

## 4. 重点问题：`.callout` 长段落怎么办

### 4.1 现状诊断

当前 `app/src/index.html` 有 3 个 `.callout`，共约 35 行 HTML，最长的（论文润色）有 **8 个 `<br/>` 分隔的句子块**，是一整块浅蓝底文字：

```html
<div class="callout">
  <strong>这个工具会做什么：</strong>调整用词、语序、句式和标点。
  <br />
  <strong>不会做什么：</strong>不改你的论点、不改任何数字和公式、不改参考文献、不加任何原文没有的内容。
  <br />
  <strong>如果检查发现内容变化过大</strong>，这一段会被判定为不合格并重新处理，
  实在改不成就会停下来告诉你 —— <strong>不会</strong>给你一份「看着通顺但内容被改过」的结果。
  <br />
  ...
</div>
```

**问题诊断**：
1. **浅蓝底 + 深蓝字**（`--accent-soft` / `#0c447c`）是**强调色**，用在纯说明文字上会跟主按钮抢注意力。
2. 一整块长文在 720px 宽屏里占 1/3 屏，用户还没开始操作就被"教育"了一遍。
3. 「会做什么/不会做什么/关于格式/会给你两份文件」是 **4 个独立主题**，被压成同一视觉层级。
4. 每换场景就重写一段 HTML（不可复用、不可校验）。

### 4.2 调研结论：更好的表达方式有 4 种

调研中**没有任何一个产品**用"一整块彩色长段落"来表达这类说明。
它们的做法分成两类：

| 做法 | 出现位置 | 特点 |
|---|---|---|
| **折叠详情** | Open WebUI `AdvancedParams`、LobeChat `CollapsibleSection`、n8n "Node options" | 默认收起，明示"还有更多" |
| **拆成多个语义条目** | Open WebUI `FileItemModal` 的两条说明、Cursor 的 Run Modes 表 | 每条一个独立视觉单元，可扫读 |
| **步骤化清单** | Cursor 的 "IN PROGRESS / READY FOR REVIEW" | 隐含顺序，用户知道先后 |
| **字段级说明** | LobeChat `Form.Field desc` | 说明跟着它解释的控件走 |

### 4.3 落地：把 `.callout` 拆成三层

**第一层（页面最上，永远可见）：一句承诺**

保留现有 `index.html:484` 的做法，但把它从 `.sub` 升级为**带图标的承诺条**：

```html
<!-- 全局承诺：只说一次，一行 -->
<div class="promise-bar">
  <span class="promise-icon">🔒</span>
  <span>你的简历和文档只在这台电脑上处理，不会上传到任何服务器。</span>
</div>
```

```css
.promise-bar {
  display: flex; align-items: center; gap: 8px;
  padding: 9px 12px; margin-bottom: 16px;
  border-radius: 9px;
  background: var(--ok-soft); color: var(--ok);
  font-size: 13px; font-weight: 500;
}
```

**第二层（场景区，默认可见但极简）：能力对照表 —— 抄 Cursor 的 Run Modes 表**

把「会做什么 / 不会做什么」从段落变成**两行对照**：

```html
<div class="cap-table">
  <div class="cap-row cap-yes">
    <span class="cap-tag">会做</span>
    <span class="cap-text">调整用词、语序、句式和标点</span>
  </div>
  <div class="cap-row cap-no">
    <span class="cap-tag">不会做</span>
    <span class="cap-text">不改论点、不改数字公式、不改参考文献</span>
  </div>
  <div class="cap-row cap-guard">
    <span class="cap-tag">有护栏</span>
    <span class="cap-text">改动过大或数字被改，这段会被拦下重做</span>
  </div>
</div>
```

```css
/* ★★★ 能力对照 —— 替代长段落 .callout ★★★
   为什么：三行能一眼扫完；一段话不能。
   中文短句在这里天然占优势（每行 10-18 字）。 */
.cap-table {
  margin: 4px 0 14px;
  border: 1px solid var(--line); border-radius: 9px;
  overflow: hidden; background: #fff;
}
.cap-row {
  display: flex; align-items: flex-start; gap: 10px;
  padding: 9px 12px;
  border-bottom: 1px solid var(--line);
  font-size: 13.5px; line-height: 1.55;
}
.cap-row:last-child { border-bottom: none; }

/* 标签用**边框**而不是填充 —— 不抢主按钮的注意力 */
.cap-tag {
  flex: none; padding: 1px 8px; border-radius: 5px;
  font-size: 11.5px; font-weight: 500; margin-top: 1px;
  border: 1px solid currentColor;
}
.cap-yes   .cap-tag { color: var(--ok); }
.cap-no    .cap-tag { color: var(--err); }
.cap-guard .cap-tag { color: var(--accent); }

.cap-text { flex: 1; min-width: 0; color: var(--text); }
```

**第三层（默认折叠，展开才是完整说明）：保留现有 `.callout` 但收进 `<details>`**

现有的详尽文字（"关于 Word 文件：结果会另存为 .txt…"、"会给你两份文件…"）
全部搬进折叠区 —— 想要的用户能看，不想看的人零视觉成本。

```html
<details class="adv-details">
  <summary>详细说明：输出格式、护栏怎么工作</summary>
  <div class="callout">
    <p><strong>关于 Word 文件：</strong>结果会另存为 <code>.txt</code>，
       方便你逐段核对后再贴回 Word —— 我们不会直接改写你的原文件。</p>
    <p><strong>会给你两份文件：</strong>一份是润色后的论文，另一份是
       <strong>改动报告</strong> —— 逐段列出「哪一段改了什么、原文是什么、改后是什么」。</p>
    <p><strong>改了什么会直接显示在下面</strong>（不用你打开文件找）。</p>
  </div>
</details>
```

**新的 `.callout` 样式（折叠后仍需柔和，不能用强调蓝）**

```css
/* ★ callout 降级为"次级说明" —— 不再是强调色，而是中性底 */
.callout {
  margin: 10px 0 0; padding: 12px 14px; border-radius: 9px;
  background: var(--bg);                    /* ← 从 --accent-soft 改为中性底 */
  border: 1px solid var(--line);
  font-size: 13px; line-height: 1.7; color: var(--text-2);
}
.callout p { margin: 0 0 8px; }
.callout p:last-child { margin-bottom: 0; }
.callout strong { color: var(--text); }    /* ← 从 accent 改为正文色 */
.callout code {
  background: var(--accent-soft); color: var(--accent);
  padding: 1px 5px; border-radius: 4px; font-size: 12px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
}
```

### 4.4 层级收益

改造后，论文润色场景从「8 句长段落」变成：

```
[🔒 你的简历和文档只在这台电脑上处理…]        ← 全局，1 行
┌──────────────────────────────────────┐
│ 会做    调整用词、语序、句式和标点        │        ← 场景级，3 行，可扫读
│ 不会做  不改论点、不改数字公式…          │
│ 有护栏  改动过大或数字被改，这段会被拦下重做 │
└──────────────────────────────────────┘
▸ 详细说明：输出格式、护栏怎么工作            ← 折叠，默认 0 行
```

首屏可见信息量从「1 块 200+ 字的蓝底」降到「1 行 + 3 行 + 1 个折叠入口」。

---

## 5. 最值得抄的 5 个模式（排序）

### 🥇 第 1 名：能力对照表替代长段落 `.callout`
**来源**：Cursor Run Modes 表 + 本报告 §4.3

| | |
|---|---|
| **具体是什么** | 把「会做什么/不会做什么/有什么护栏」压成 3 行，每行一个**带边框的短标签** + 一句中文短描述 |
| **抄哪里** | `cursor.com/docs/agent/security/run-modes.md` 的 Mode 对照表结构；标签样式参照本产品已有的 `.risk-sev`（`index.html:359`）|
| **CSS** | `.cap-table` / `.cap-row` / `.cap-tag`（§4.3 已给完整代码）|
| **为什么排第一** | 直接解决本产品**当前最大的信息层级问题** —— 三处 `.callout` 共 35 行 HTML 变成了可复用的 3 行组件。改动量最小、视觉收益最大、且**保留全部原有信息**（长文进 `<details>`）|

### 🥈 第 2 名：文件卡片 + 6 态状态机
**来源**：LobeChat `UploadStatus.tsx` + Open WebUI `FileItem.svelte`

| | |
|---|---|
| **具体是什么** | 选定文件后不再显示路径 input，而是「图标块 + 文件名 + 类型/大小 + 状态徽标 + 右上角 ✕」卡片；状态分 pending/uploading/processing/success/error/cancelled 六态 |
| **抄哪里** | LobeChat 的六态枚举与错误文本截断+tooltip；Open WebUI 的卡片结构与 hover 显形删除按钮 |
| **CSS** | `.file-card` / `.file-icon` / `.file-badge` / `.file-remove`（§1.6 已给完整代码）|
| **为什么排第二** | 本产品的 `.file-pick` 现在把「路径过长」「格式不支持」「授权失败」三件事压在同一个 readonly input 里 —— 三者都表达不了。卡片形态是唯一能同时表达这三者的容器。**桌面应用**（路径长、中文目录名）尤其需要 |

### 🥉 第 3 名：声明式场景表单 + 字段级校验
**来源**：LobeChat `MCPManifestForm/index.tsx`

| | |
|---|---|
| **具体是什么** | 场景不再是手写 HTML，而是声明 `FieldDef[]`（text/file/enum/range），由 TS 渲染；字段自带 `label / desc / placeholder / required / validate`；枚举字段用分段控件；低频参数折叠 |
| **抄哪里** | LobeChat 的 `Form.Field desc` + `validate` 返回错误文案 + 条件渲染 + `CollapsibleSection` |
| **CSS** | `.field-head` / `.field-req` / `.field-desc` / `.field-error` / `.enum-seg` / `.range-row`（§2.4 已给完整代码）|
| **为什么排第三** | 本产品三个场景的表单结构 90% 相同（label + 控件 + hint），只有简历多了「目标岗位」文本框、论文多了格式说明。声明式能消掉重复，**而且顺带解决"必填项表达不一致"和"校验滞后到提交后"两个问题** |

### 🏅 第 4 名：单行 shimmer 状态 + 时间线 + 两段式分区
**来源**：Open WebUI `StatusHistory.svelte` + `app.css` shimmer + Cursor 首页演示面板

| | |
|---|---|
| **具体是什么** | 运行中只占**一行**（旋转图标 + shimmer 文字 + 分段计数），下方挂可折叠的完整时间线（圆点 + 竖线），完成后分成「进行中 / 已完成」两个分区 |
| **抄哪里** | OWUI 的 `.shimmer` 纯 CSS 动画（§3.3 有完整 keyframes）+ 圆点竖线时间线（§3.6）+ Cursor 的 IN PROGRESS / READY FOR REVIEW 分区 |
| **CSS** | `.status-line` / `.shimmer` / `.run-section` / `.timeline`（§3.6 已给完整代码）|
| **为什么排第四** | 本产品已有 `.progress-list` + `.streaming-preview`（等宽灰底 + 滚动），方向对但**太重**：要维护滚动、要跟着输出刷文本。shimmer 是零 JS 成本。**小模型逐段处理十几秒**的场景下，"正在润色第 3 段 / 共 12 段"比百分比进度条诚实得多 |

### 🏅 第 5 名：权限徽标 + disabled-not-hidden
**来源**：LobeChat `Upload/index.tsx` 的 `usePermission` 分支 + Cursor Run Modes + OWUI `FileItemModal` 的文件处理模式开关

| | |
|---|---|
| **具体是什么** | ①「只读取你授权的文件夹」做成**常驻徽标**贴在文件选择区旁，而不是 `.callout` 里的一句话；②权限不足时按钮**置灰但不隐藏**，tooltip 说明原因；③文件选定后提供一个「全文 / 只取相关段落」的开关 |
| **抄哪里** | LobeChat 的 `disabled-not-hidden` 注释与实现；OWUI 的 `item.context === 'full'` 开关 |
| **CSS** | `.scope-badge` / `.file-badge.warn`（§1.6 已给）+ `<details class="adv-details">` 做模式开关 |
| **为什么排第五** | 「数据不出本机」是本产品**唯一不可协商的信任基础**。现状是 `.sub` 里一句承诺 + `.callout` 里一段解释 —— 都是"文字声明"。改成**常驻徽标**后，它变成用户每次选文件都会看到的状态。「全文/分段」开关则是实打实的能力提升：论文长文只取相关段落能大幅提速 |

---

## 6. 一页速查：模式 → 产品

| 调研到的模式 | 出处 | 本产品对应改造 |
|---|---|---|
| 六态文件状态机（pending/uploading/processing/success/error/cancelled） | LobeChat `UploadStatus.tsx` | `.file-badge` 四态 + `.streaming-preview` 保留 |
| 错误文本截断 + tooltip | LobeChat `ellipsis={{tooltip}}` | `.field-error` 单行截断 |
| disabled-not-hidden + tooltip 说明原因 | LobeChat `Upload/index.tsx` | 文件按钮置灰而非隐藏 |
| 「全文 / 分段检索」文件模式开关 | OWUI `FileItemModal.svelte` | 文件卡片上的二级开关 |
| 卡片：图标 + 两行元信息 + hover 删除 | OWUI `FileItem.svelte` | `.file-card` |
| `label / desc / placeholder` 三层文案分工 | LobeChat `Form.Field` | `.field-head` + `.field-desc` |
| 必填 = 徽标「必填」而非红星 | LobeChat `required={文案}` | `.field-req` |
| 字段级 `validate` 返回错误文案 | LobeChat `validate` | `.field-error` |
| 枚举用 RadioGroup / 分段控件 | LobeChat `RadioGroup` | `.enum-seg` |
| 滑块 + 数字框成对 | OWUI `AdvancedParams.svelte` | `.range-row` |
| 低频参数默认折叠 | LobeChat `CollapsibleSection` / OWUI | `.adv-details` |
| 中间过程默认折叠、只显示参数摘要 | LobeChat `Tool/Render/index.tsx` + `Arguments` | `.tool-args` |
| 只显示最后一条状态，点开看全部 | OWUI `StatusHistory.svelte` | `.timeline` |
| 圆点 + 与圆点对齐的细竖线 | OWUI `StatusHistory.svelte` | `.tl-dot` / `.tl-line` |
| `status.hidden` 完全不上屏 | OWUI `StatusHistory.svelte` | 内部状态不渲染 |
| shimmer 纯 CSS「正在处理」 | OWUI `app.css` | `.shimmer` |
| 灰底灰色错误条（不指责用户） | OWUI `Error.svelte` | 降级用 `.warn`，硬失败仍用 `.err` |
| 两段式「进行中 / 待查看」分区 | Cursor 首页演示 | `.run-section` |
| 权限模式对照表 | Cursor Run Modes | `.cap-table` |

---

## 7. 附录：调研脚本（可复用）

环境限制：`raw.githubusercontent.com` 与 `api.github.com` 均不可达（raw 404 / API 限流）。
可用通道：`github.com/<repo>/blob/<ref>/<path>` 的内嵌 `rawLines` JSON，或 `cdn.jsdelivr.net/gh/<repo>@<ref>/<path>`。

```bash
# ① 从 blob 页提取干净源码（gh2.sh）
BSK=/Users/jung/.local/bin/bsk
scope=g1; repo=open-webui/open-webui; ref=main
path=src/lib/components/chat/Messages/ResponseMessage/StatusHistory.svelte
$BSK open --scope "$scope" --width 1400 --height 1000 \
  "https://github.com/$repo/blob/$ref/$path" > /dev/null 2>&1
$BSK get-html --scope "$scope" --out /tmp/raw/$scope.html --max-bytes 9000000 --quiet
# 再从 HTML 里 grep '<script type="application/json">' → rawLines 数组 → join('\n')
```

```bash
# ② 截图（screenshot 需要 session id，不能用 --scope）
$BSK open --scope s-cursor "https://cursor.com" | sed -n 's/.*session=\([a-z0-9]*\).*/\1/p'
$BSK screenshot --session <SESSION> --out /tmp/research-shots/cursor.png
```

```bash
# ③ 高效入口：Cursor / n8n 都提供 llms.txt / .md 版本
https://cursor.com/llms.txt            # 全站文档索引
https://docs.n8n.io/<page>.md           # 任意页面的 markdown
```

### 已采集到本地的源码素材（`/tmp/pages/`）

| 文件 | 内容 |
|---|---|
| `owui-MessageInput.svelte` | Open WebUI 输入区（拖拽上传、文件状态机、102 KB）|
| `owui-Chat.svelte` | Open WebUI 聊天主组件（上传状态流转、statusHistory）|
| `owui-FileItem.svelte` | **文件卡片结构（§1.3 依据）** |
| `owui-FileItemModal.svelte` | 文件处理模式开关 |
| `owui-StatusHistory.svelte` | **时间线 + 折叠 + hidden 标记（§3.2 依据）** |
| `owui-StatusItem.svelte` | 状态条目 + shimmer 类绑定 |
| `owui-Error.svelte` | 错误条 |
| `owui-AdvancedParams.svelte` | 滑块+数字框、网格布局 |
| `owui-app.css` | shimmer 关键帧原文 |
| `lobe-UploadStatus.tsx` | **六态文件状态机（§1.2 依据）** |
| `lobe-Upload.tsx` | **disabled-not-hidden 权限分支（§1.1 依据）** |
| `lobe-ToolRender.tsx` | **tool-use 三级折叠（§3.1 依据）** |
| `lobe-Arguments.tsx` | 等宽参数块、限高滚动 |
| `lobe-MCPManifestForm.tsx` | **动态表单范式（§2.1 依据）** |
| `lobe-ArgsInput.tsx` | 动态数组输入 |
| `lobe-FileList.tsx` | 横向文件列表布局 |
| `cursor-run-modes.md` | 权限模式对照表原文 |
| `ollama-README.md` | 极简 CLI 交互描述 |

截图（`/tmp/research-shots/`）：`cursor-home.png`（agent 进度面板）、`cursor-agent.png`、`ollama-library.png`、`anything-upload.png`。
