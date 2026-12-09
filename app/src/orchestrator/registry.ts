/**
 * ★★★ 场景包索引（registry）（2026-12-09 第三刀）★★★
 *
 * ## 索引长什么样
 *
 * `registry/index.json`（本仓库里，发布到 GitHub Pages）：
 *
 * ```json
 * { "version": 1, "packages": [
 *   { "id": "my-pack", "name": "我的功能", "description": "…",
 *     "version": "1.0.0", "url": "https://…/my-pack.json", "sha256": "…" }
 * ] }
 * ```
 *
 * `url` 指向一个 **JSON bundle**（`{ "files": [{ "path", "content" }] }`）——
 * 不做 zip：解压要引新依赖，而 zip slip / 符号链接 / 代码文件每一项都是攻击面；
 * JSON bundle 的规则可以在 Rust 侧一次验完。
 *
 * ## 纪律
 *
 * ★ **坏条目不拖垮整个索引**：一条不合法就只丢那一条，并把原因带回去。
 * ★ **解析失败不抛**：返回空列表 + 一条「整个索引」的拒绝原因（界面据此提示）。
 * ★ 域名白名单、SHA-256、文件规则都在 Rust 侧；这里只管**形状**。
 */
export interface RegistryEntry {
  id: string
  name: string
  description: string
  version: string
  url: string
  sha256: string
}

export interface RegistryParseResult {
  entries: RegistryEntry[]
  /** 被拒绝的条目（不静默丢） */
  rejected: Array<{ id: string; reason: string }>
}

/** ★ 本项目的索引地址（唯一真相源） */
export const REGISTRY_INDEX_URL =
  'https://ssinder.github.io/local-ai-assistant/registry/index.json'

const ID_RE = /^[a-z0-9_-]{1,64}$/
const SHA_RE = /^[0-9a-f]{64}$/i

/** 解析索引；形状不对的条目只丢自己 */
export function parseRegistryIndex(raw: string): RegistryParseResult {
  const rejected: Array<{ id: string; reason: string }> = []
  let doc: unknown
  try {
    doc = JSON.parse(raw)
  } catch (e) {
    return { entries: [], rejected: [{ id: '(整个索引)', reason: `不是合法 JSON：${(e as Error).message}` }] }
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    return { entries: [], rejected: [{ id: '(整个索引)', reason: '顶层不是对象' }] }
  }

  const packages = (doc as Record<string, unknown>).packages
  if (!Array.isArray(packages)) {
    return { entries: [], rejected: [{ id: '(整个索引)', reason: '缺 packages 数组' }] }
  }

  const entries: RegistryEntry[] = []
  const seen = new Set<string>()

  for (const item of packages) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      rejected.push({ id: '(未知)', reason: '条目不是对象' })
      continue
    }
    const o = item as Record<string, unknown>
    const id = typeof o.id === 'string' ? o.id : ''
    const label = id || '(缺 id)'

    if (!ID_RE.test(id)) {
      rejected.push({ id: label, reason: 'id 不合法（只允许小写字母、数字、- 和 _，最长 64）' })
      continue
    }
    if (seen.has(id)) {
      rejected.push({ id: label, reason: 'id 重复' })
      continue
    }
    if (typeof o.name !== 'string' || o.name.trim().length === 0) {
      rejected.push({ id: label, reason: '缺 name' })
      continue
    }
    if (typeof o.url !== 'string' || !o.url.startsWith('https://')) {
      rejected.push({ id: label, reason: 'url 必须是 https（域名白名单在 Rust 侧）' })
      continue
    }
    if (typeof o.sha256 !== 'string' || !SHA_RE.test(o.sha256)) {
      // ★ 没有 SHA-256 的条目一律拒绝 —— Rust 侧也会拒，但界面不该把它列出来
      rejected.push({ id: label, reason: '缺 sha256 或格式不对（64 位十六进制）' })
      continue
    }

    seen.add(id)
    entries.push({
      id,
      name: o.name,
      description: typeof o.description === 'string' ? o.description : '',
      version: typeof o.version === 'string' ? o.version : '0.0.0',
      url: o.url,
      sha256: o.sha256,
    })
  }

  return { entries, rejected }
}
