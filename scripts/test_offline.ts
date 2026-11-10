/**
 * ★★★★★ 离线能力边界的测试 ★★★★★
 *
 * 用法：node --experimental-strip-types scripts/test_offline.ts
 *
 * 【这些测试守护的是什么】
 *
 * 「完全离线运行」是用户提的**最硬**的一条要求。
 * 如果它只存在于文档里，那么任何一次「顺手加个 API 调用」的改动
 * 都会悄悄破坏它，而且**不会有任何报错**。
 *
 * 所以这里把它变成**可执行的不变量**：
 *   ① 非本机端点 → LLMClient 构造即失败
 *   ② local-only 场景里有联网工具 → 加载即失败
 *   ③ 未登记的工具 → 默认按「有联网能力」处理
 */

import {
  assertLoopbackEndpoint,
  assertScenarioOffline,
  buildOfflineBoundary,
  buildPrivacyPromise,
  checkScenarioOffline,
  classifyEndpoint,
  isLoopbackHost,
  selfCheckLoopbackVerdictTable,
  toolNetworkScope,
  type OfflineCheckableScenario,
} from '../app/src/orchestrator/offline.ts'
import { LOOPBACK_VERDICT_TABLE } from '../app/src/orchestrator/loopback-table.ts'
import { LLMClient } from '../app/src/orchestrator/llm.ts'

let passed = 0
let failed = 0

function check(name: string, cond: boolean, detail = ''): void {
  if (cond) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.log(`  ✗ ${name}${detail ? `\n      ${detail}` : ''}`)
  }
}

function section(title: string): void {
  console.log(`\n── ${title} ──`)
}

function throws(fn: () => unknown): string {
  try {
    fn()
    return ''
  } catch (e) {
    return (e as Error).message
  }
}

// ─────────────────────────────────────────────────────────────
section('回环地址判定')

{
  check('127.0.0.1 是回环', isLoopbackHost('127.0.0.1'))
  check('127.0.0.2 是回环（整个 /8 都是）', isLoopbackHost('127.0.0.2'))
  check('127.1.2.3 是回环', isLoopbackHost('127.1.2.3'))
  check('localhost 是回环', isLoopbackHost('localhost'))
  check('LOCALHOST 大写也是', isLoopbackHost('LOCALHOST'))
  check('localhost. 尾点也是', isLoopbackHost('localhost.'))
  check('::1 是回环', isLoopbackHost('::1'))
  check('[::1] 带方括号也是', isLoopbackHost('[::1]'))
  check('192.168.1.1 不是回环', !isLoopbackHost('192.168.1.1'))
  check('10.0.0.5 不是回环', !isLoopbackHost('10.0.0.5'))
  check('example.com 不是回环', !isLoopbackHost('example.com'))
  check('0.0.0.0 不是回环（它监听所有网卡）', !isLoopbackHost('0.0.0.0'))
  check('空串不是回环', !isLoopbackHost(''))
  check('127.0.0.256 非法 IP 不是回环', !isLoopbackHost('127.0.0.256'))
}

// ─────────────────────────────────────────────────────────────
section('端点分类')

{
  check('http://127.0.0.1:8080 允许', classifyEndpoint('http://127.0.0.1:8080').allowed)
  check('http://localhost:8080 允许', classifyEndpoint('http://localhost:8080').allowed)
  check('https://127.0.0.1 允许', classifyEndpoint('https://127.0.0.1').allowed)
  check('http://[::1]:8080 允许', classifyEndpoint('http://[::1]:8080').allowed)

  check('https://api.openai.com 拒绝', !classifyEndpoint('https://api.openai.com').allowed)
  check('http://example.com 拒绝', !classifyEndpoint('http://example.com').allowed)
  check('http://192.168.1.10:11434 拒绝', !classifyEndpoint('http://192.168.1.10:11434').allowed)
  check('空地址拒绝', !classifyEndpoint('').allowed)
  check('file:// 拒绝', !classifyEndpoint('file:///etc/passwd').allowed)

  // ★ 伪装：把回环藏在 userinfo 或路径里
  check('userinfo 伪装被识破', !classifyEndpoint('http://127.0.0.1@evil.com').allowed)
  check('路径里的地址不算主机', classifyEndpoint('http://evil.com/127.0.0.1').host === 'evil.com')

  // ★ 端口不影响判定
  check('端口不影响回环判定', classifyEndpoint('http://127.0.0.1:1').allowed)
}

// ─────────────────────────────────────────────────────────────
section('跨语言共享判定表（第二十轮新增）')

{
  // ★★★ 这是本轮的核心防线：
  //   此前 Rust 侧与 TS 侧**注释写着「语义一致」，实现却不一致** ——
  //   而两边的测试**都是绿的**。
  //   根因：两边各写各的判定逻辑，各自的测试也只测自己那套。
  //   → 现在判定表只有一份（loopback-table.json），两边读同一份字节。

  const mismatches = selfCheckLoopbackVerdictTable()
  check(
    '★★ TS 侧判定与共享表逐格一致',
    mismatches.length === 0,
    mismatches
      .map((m) => `  ${JSON.stringify(m.url)}：期望 ${m.expected}，实际 ${m.actual}`)
      .join('\n'),
  )

  check(
    '★ 共享表条目不少于 25 条（防止表被清空后「假绿」）',
    LOOPBACK_VERDICT_TABLE.length >= 25,
    `实际 ${LOOPBACK_VERDICT_TABLE.length} 条`,
  )
  check(
    '★ 共享表同时包含「放行」与「拒绝」用例（只有一类的表是无效自检）',
    LOOPBACK_VERDICT_TABLE.some((c) => c[1]) && LOOPBACK_VERDICT_TABLE.some((c) => !c[1]),
  )

  // ★ 这几条是第二十轮实测抓到的真实分歧点，单独钉住
  check(
    '★★ IPv6 回环 [::1] 被放行（Rust 侧修复前会拒绝）',
    classifyEndpoint('http://[::1]:8080').allowed,
  )
  check(
    '★★ 裸 ::1 被放行（TS 侧修复前会拒绝，与 ::1:8080 自相矛盾）',
    classifyEndpoint('http://::1').allowed,
  )
  check(
    '★★ 前导零 IP 被拒绝（127.000.000.001 不是合法写法）',
    !classifyEndpoint('http://127.000.000.001:8080').allowed,
  )
  check(
    '★★ 裸 IPv6 带端口被拒绝（RFC 3986 歧义，拿不准时倾向拒绝）',
    !classifyEndpoint('http://::1:8080').allowed,
  )
  check(
    '★★ 缺协议头的裸地址被拒绝（避免绕过判定）',
    !classifyEndpoint('127.0.0.1:8080').allowed,
  )
}

// ─────────────────────────────────────────────────────────────
section('端点不变量：LLMClient 构造即拒绝外网')

{
  const msg = throws(
    () =>
      new LLMClient({
        baseUrl: 'https://api.openai.com/v1',
        apiKey: 'sk-test',
      }),
  )
  check('★ 构造外网地址直接抛错', msg !== '', msg)
  check('★ 报错信息点明是离线限制', /离线/.test(msg), msg)
  check('★ 报错信息给出可操作建议', /127\.0\.0\.1|localhost/.test(msg), msg)

  // ★ 本机地址必须能构造成功
  const ok = throws(
    () =>
      new LLMClient({
        baseUrl: 'http://127.0.0.1:8080',
        apiKey: 'test-key',
      }),
  )
  check('★ 本机地址可以正常构造', ok === '', ok)
}

// ─────────────────────────────────────────────────────────────
section('工具网络能力白名单')

{
  check('read_file 是纯本地', toolNetworkScope('read_file') === 'none')
  check('write_file 是纯本地', toolNetworkScope('write_file') === 'none')
  check('http_get 是外网', toolNetworkScope('http_get') === 'network')

  // ★★★ 关键：未登记的工具默认按「有外网能力」处理
  check(
    '★ 未登记工具默认视为有外网能力（白名单方向）',
    toolNetworkScope('some_new_tool') === 'network',
    toolNetworkScope('some_new_tool'),
  )
}

// ─────────────────────────────────────────────────────────────
section('场景离线校验')

{
  const localOnly: OfflineCheckableScenario = {
    id: 'resume-rewrite',
    privacy: 'local-only',
    steps: [
      { id: 'read_resume', type: 'script', tool: 'read_file' },
      { id: 'extract', type: 'llm' },
      { id: 'export', type: 'script', tool: 'write_file' },
    ],
  }
  check('★ 纯本地场景通过校验', checkScenarioOffline(localOnly).length === 0)

  // ★ 违规场景：local-only 却用了联网工具
  const leaky: OfflineCheckableScenario = {
    id: 'leaky-scenario',
    privacy: 'local-only',
    steps: [
      { id: 'read_resume', type: 'script', tool: 'read_file' },
      { id: 'upload', type: 'script', tool: 'http_post' },
    ],
  }
  const v = checkScenarioOffline(leaky)
  check('★ 违规场景被查出', v.length === 1, JSON.stringify(v))
  check('★ 违规项指出步骤 id', v[0]?.stepId === 'upload', JSON.stringify(v))
  check('★ 违规项指出工具名', v[0]?.tool === 'http_post', JSON.stringify(v))

  const msg = throws(() => assertScenarioOffline(leaky))
  check('★ 断言时抛错', msg !== '', msg)
  check('★ 报错信息同时含场景 id 与步骤 id', /leaky-scenario/.test(msg) && /upload/.test(msg), msg)

  // ★ local-with-download 允许联网工具
  const withDownload: OfflineCheckableScenario = {
    id: 'download-scenario',
    privacy: 'local-with-download',
    steps: [{ id: 'download', type: 'script', tool: 'download_model' }],
  }
  check(
    '★ local-with-download 允许联网工具',
    checkScenarioOffline(withDownload).length === 0,
    JSON.stringify(checkScenarioOffline(withDownload)),
  )

  // ★ 未声明 privacy 的场景 → 不做严格校验（保守：不能因为漏声明就拒绝加载）
  const noPrivacy: OfflineCheckableScenario = {
    id: 'no-privacy',
    steps: [{ id: 'x', type: 'script', tool: 'http_post' }],
  }
  check(
    '未声明 privacy 时不拦截',
    checkScenarioOffline(noPrivacy).length === 0,
    JSON.stringify(checkScenarioOffline(noPrivacy)),
  )
}

// ─────────────────────────────────────────────────────────────
section('面向用户的边界说明')

{
  const rows = buildOfflineBoundary(false)
  check('边界表非空', rows.length >= 5)

  const content = rows.find((r) => r.item.includes('简历'))
  check('★ 简历内容标为永不上网', content?.network === 'never', JSON.stringify(content))

  const infer = rows.find((r) => r.item.includes('推理'))
  check('★ 推理标为仅本机', infer?.network === 'local-only', JSON.stringify(infer))

  const download = rows.find((r) => r.item.includes('模型文件'))
  check('★ 无内置下载时模型文件标为不需要联网', download?.network === 'never', JSON.stringify(download))

  // ★ 有内置下载时必须如实说明需要联网
  const rows2 = buildOfflineBoundary(true)
  const download2 = rows2.find((r) => r.item.includes('模型文件'))
  check('★ 有内置下载时如实标注需要联网', download2?.network === 'yes', JSON.stringify(download2))

  const telemetry = rows.find((r) => r.item.includes('统计'))
  check('★ 统计上报标为永不上网', telemetry?.network === 'never', JSON.stringify(telemetry))

  // ★★★ 关键：不得出现「100% 离线」这类绝对化承诺
  const allText = rows.map((r) => `${r.item}${r.detail}`).join(' ')
  check(
    '★ 边界说明不含绝对化承诺',
    !/100%|完全离线|绝对|绝不|保证/.test(allText),
    allText,
  )

  check('★ 隐私承诺是一句话', buildPrivacyPromise().length > 0)
  check(
    '★ 隐私承诺点明「这台电脑」',
    /这台电脑|本机/.test(buildPrivacyPromise()),
    buildPrivacyPromise(),
  )
}

// ── 汇总 ──────────────────────────────────────────────────

console.log(`\n${'─'.repeat(50)}`)
console.log(`通过 ${passed} · 失败 ${failed}`)
if (failed > 0) {
  console.log('\n✗ 有测试失败')
  process.exit(1)
}
console.log('✓ 全部通过')
