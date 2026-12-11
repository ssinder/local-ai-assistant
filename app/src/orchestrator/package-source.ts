/**
 * ★★★ 已安装场景包的 source 与安全校验入口（2026-12-09）★★★
 *
 * ## 这一层解决什么
 *
 * 生态开放需要「运行时安装场景包」。而安装分两段：
 *   ① **读**（Rust `read_scenario_package`：只收声明/文本文件，代码进不来）
 *   ② **验 + 载**（本模块：先过纯声明式闸门，再用产品加载器 `loadScenario` 加载）
 *
 * ★★★ 顺序不能反：必须**先验后载**。
 *   `loadScenario` 遇到 `businessRules[].check` 会 `new Function` 编译 ——
 *   就算不执行，也已经编译了不受信任的源码。所以闸门必须在它之前。
 *
 * ## 为什么 installed source **不提供** loadModule
 *
 * 外部场景包不允许带代码（闸门会拦），所以这个 source 干脆**没有** `loadModule`：
 * 万一将来闸门被绕过，加载器也会在这里明确失败，而不是静默加载代码。
 */
import { parse as parseYaml } from 'yaml'
import type { ScenarioSource } from './host.ts'
import { findExecutableDeclarations, type PackageViolation } from './package-guard.ts'

/** Rust `read_scenario_package` 的返回形状 */
export interface InstalledPackage {
  id: string
  files: Array<{ path: string; content: string }>
}

/** 取包里的一个文件（相对路径，统一 `/`；找不到返回 null） */
export function packageFile(pkg: InstalledPackage, relPath: string): string | null {
  const want = (relPath ?? '').replace(/^\.\//, '').replace(/\\/g, '/')
  const hit = (pkg?.files ?? []).find((f) => f.path === want)
  return hit ? hit.content : null
}

/** 解析包里的 manifest.yaml（形状不对抛明确错误） */
export function parsePackageManifest(pkg: InstalledPackage): Record<string, unknown> {
  const raw = packageFile(pkg, 'manifest.yaml')
  if (raw === null) {
    throw new Error('场景包里没有 manifest.yaml')
  }
  let doc: unknown
  try {
    doc = parseYaml(raw)
  } catch (e) {
    throw new Error(`场景包的 manifest.yaml 不是合法 YAML：${(e as Error).message}`)
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    throw new Error('场景包的 manifest.yaml 顶层必须是对象')
  }
  return doc as Record<string, unknown>
}

/**
 * ★ 场景 id 必须与 Rust 侧 `sanitize_scenario_id` **同口径**：
 *   只允许小写字母、数字、`-`、`_`，最长 64。
 */
export function sanitizePackageId(raw: string): string {
  return (raw ?? '')
    .trim()
    .split('')
    .filter((c) => /[a-z0-9_-]/.test(c))
    .join('')
    .slice(0, 64)
}

/**
 * ★ 从 manifest 里取场景 id；不合法返回 null（调用方必须拒绝，不能瞎猜）。
 *
 * ★★ **严格**：净化后的结果必须与原值一致，否则返回 null ——
 *   否则 "Demo" 会被悄悄改成 "emo"，用户装的功能名就变了。
 */
export function packageIdFromManifest(manifest: Record<string, unknown>): string | null {
  const raw = typeof manifest?.id === 'string' ? manifest.id.trim() : ''
  if (raw.length === 0) return null
  const id = sanitizePackageId(raw)
  return id === raw ? id : null
}

export type PackageVerdict =
  | { ok: true }
  | { ok: false; violations: PackageViolation[] }

/**
 * ★★★ 安装前的安全闸门（产品路径）★★★ ——
 * 与 `scripts/scenario_tool.ts` 用**同一份**判据（`package-guard.ts`）。
 */
export function verifyPackage(pkg: InstalledPackage): PackageVerdict {
  const violations = findExecutableDeclarations(parsePackageManifest(pkg))
  return violations.length === 0 ? { ok: true } : { ok: false, violations }
}

/** 把一个已安装的包变成 ScenarioSource（**不提供** loadModule —— 外部包不许带代码） */
export function createPackageScenarioSource(pkg: InstalledPackage): ScenarioSource {
  return {
    async readText(scenarioId: string, relPath: string): Promise<string> {
      const content = packageFile(pkg, relPath)
      if (content === null) {
        throw new Error(`场景包「${scenarioId}」里没有这个文件：${relPath}`)
      }
      return content
    },
    async listScenarioIds(): Promise<string[]> {
      return [pkg.id]
    },
    // ★ 已安装包**绝不允许**运行时编译（第三方包本来就不许带 check）
    allowRuntimeRuleCompile: false,
    async readContract(): Promise<string | null> {
      return packageFile(pkg, 'contract.yaml')
    },
  }
}

/**
 * ★ 复合 source：内置（构建期 glob）+ 已安装的包。
 *
 * ★ 顺序有意义：内置在前 → 同名文件以内置为准（外部包不能顶替内置场景的文件）。
 */
export function createCompositeScenarioSource(sources: ScenarioSource[]): ScenarioSource {
  const list = sources.filter(Boolean)

  /** 这个源管不管这个场景 */
  const owns = async (s: ScenarioSource, scenarioId: string): Promise<boolean> => {
    try {
      return (await s.listScenarioIds()).includes(scenarioId)
    } catch {
      return false
    }
  }

  return {
    // ★ 任一源显式允许运行时编译才允许（产品路径的源都不允许）
    allowRuntimeRuleCompile: list.some((s) => s.allowRuntimeRuleCompile === true),
    async readText(scenarioId: string, relPath: string): Promise<string> {
      let lastError: unknown = null
      for (const s of list) {
        try {
          return await s.readText(scenarioId, relPath)
        } catch (e) {
          lastError = e
        }
      }
      throw lastError instanceof Error ? lastError : new Error(`读不到 ${scenarioId}/${relPath}`)
    },
    async listScenarioIds(): Promise<string[]> {
      const all: string[] = []
      for (const s of list) {
        for (const id of await s.listScenarioIds()) {
          if (!all.includes(id)) all.push(id)
        }
      }
      return all
    },
    async loadModule(scenarioId: string, relPath: string): Promise<unknown> {
      for (const s of list) {
        if (!s.loadModule) continue
        // ★ 只问**拥有这个场景**的源（否则可能加载到别的场景的模块）
        if (!(await owns(s, scenarioId))) continue
        try {
          return await s.loadModule(scenarioId, relPath)
        } catch {
          /* 换下一个源 */
        }
      }
      throw new Error(`场景「${scenarioId}」声明了自带工具，但当前宿主不支持加载代码模块`)
    },
    async readContract(scenarioId: string): Promise<string | null> {
      for (const s of list) {
        if (!s.readContract) continue
        // ★★★ 只问**拥有这个场景**的源 ★★★
        //   否则会把别的场景的契约文件返回回来 → 产品按错误的期望去校验
        //   （这个 bug 是守卫测试抓出来的）
        if (!(await owns(s, scenarioId))) continue
        const c = await s.readContract(scenarioId)
        if (c !== null) return c
      }
      return null
    },
  }
}
