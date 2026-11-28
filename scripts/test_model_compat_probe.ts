/**
 * 验证 `model-compat.ts` 的兼容性预检在**真实模型**上的行为。
 *
 * ★ 为什么必须用真实模型验证：
 *   预检的判定逻辑再对，如果它构造的探测样本触发不了塌陷，
 *   预检就是「永远返回通过」的假阳性 —— 比没有预检更危险。
 *
 *   实测目标：
 *     - MiniCPM5-2B（已知会塌陷）→ 预检应当**判定不兼容**
 *     - Qwen3.5-2B（已知不复现）→ 预检应当**判定兼容**
 *
 * 用法：
 *   node --experimental-strip-types scripts/test_model_compat_probe.ts
 */
import { readFileSync, existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { spawn, type ChildProcess } from 'node:child_process'
import {
  probeModelCompatibility,
  parseLooseJSON,
  type CompatProbeResult,
} from '../app/src/orchestrator/model-compat.ts'

const ROOT = resolve(import.meta.dirname, '..')

// ★ 二进制路径可配置：优先环境变量 → 项目内 sidecar 目录 → 旧的开发临时路径。
//   绝不写死到某一台机器的 /tmp —— 外部用户 clone 后 `npm test` 会在这里 ENOENT 崩掉。
const LLAMA = (() => {
  if (process.env.LLAMA_SERVER) return process.env.LLAMA_SERVER
  const candidates = [
    resolve(ROOT, 'app/src-tauri/binaries/llama-server'),
    resolve(ROOT, 'app/src-tauri/binaries/llama-server.exe'),
    '/tmp/llamatest/llama-b12038/llama-server',
  ]
  return candidates.find((p) => existsSync(p)) ?? candidates[0]
})()

// ★ 真机探测是「有引擎才跑」的增强测试，不是纯逻辑单测。
//   CI / 外部用户没有 llama-server 与模型文件时优雅跳过，避免把整条 npm test 链弄红。
function resolveModel(file: string): string | null {
  const candidates = [
    resolve(ROOT, file),
    resolve(ROOT, 'models', file),
    resolve(ROOT, '.models', file),
  ]
  return candidates.find((p) => existsSync(p)) ?? null
}

const HAS_ENGINE = existsSync(LLAMA)
const SCHEMA = JSON.parse(
  readFileSync(resolve(ROOT, 'app/scenarios/resume-rewrite/schemas/profile.json'), 'utf8'),
)
delete SCHEMA.$schema

interface ModelCase {
  file: string
  expectCompatible: boolean
  label: string
}

const CASES: ModelCase[] = [
  { file: 'minicpm5-2b-q4km.gguf', expectCompatible: false, label: 'MiniCPM5-2B（已知塌陷）' },
  { file: 'qwen3.5-2b-q4km.gguf', expectCompatible: true, label: 'Qwen3.5-2B（不复现）' },
]

function waitHealthy(host: string, timeoutMs = 120000): Promise<boolean> {
  const t0 = Date.now()
  return new Promise((resolve) => {
    const tick = async () => {
      if (Date.now() - t0 > timeoutMs) return resolve(false)
      try {
        const r = await fetch(`${host}/health`)
        if (r.status === 200) return resolve(true)
      } catch {
        /* retry */
      }
      setTimeout(tick, 1000)
    }
    void tick()
  })
}

async function callModel(host: string, prompt: string): Promise<string> {
  const res = await fetch(`${host}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer k' },
    body: JSON.stringify({
      model: 'local',
      messages: [
        { role: 'system', content: '你是一个严格的结构化信息抽取器。只输出符合给定 schema 的 JSON。' },
        { role: 'user', content: prompt },
      ],
      temperature: 0.1,
      max_tokens: 1024,
      response_format: {
        type: 'json_schema',
        json_schema: { name: 'profile', schema: SCHEMA, strict: true },
      },
    }),
  })
  const j = (await res.json()) as {
    choices: { message: { content?: string } }[]
  }
  return j.choices[0]?.message?.content ?? ''
}

let pass = 0
let fail = 0
function check(name: string, cond: boolean, detail = '') {
  if (cond) {
    pass++
    console.log(`    ✓ ${name}`)
  } else {
    fail++
    console.log(`    ✗ ${name}  ${detail}`)
  }
}

if (!HAS_ENGINE) {
  console.log(`\n[skip] 真机兼容性探测：未找到 llama-server（${LLAMA}）。`)
  console.log('       这是增强测试，不是纯逻辑单测；提供 LLAMA_SERVER 环境变量或放置模型后会自动启用。')
}

for (const c of CASES) {
  if (!HAS_ENGINE) break
  console.log(`\n=== ${c.label} ===`)
  const modelPath = resolveModel(c.file)
  if (!modelPath) {
    console.log(`    [skip] 未找到模型 ${c.file}（可放在项目根 / models/ / .models/）`)
    continue
  }
  const path = modelPath
  let srv: ChildProcess | null = null
  const port = 8420 + Math.floor(Math.random() * 100)
  const host = `http://127.0.0.1:${port}`
  try {
    srv = spawn(
      LLAMA,
      [
        '--model', path, '--host', '127.0.0.1', '--port', String(port),
        '--ctx-size', '4096', '--parallel', '1', '--threads', '8',
        '--api-key', 'k', '--cors-origins', 'http://localhost',
        '--no-webui', '--jinja', '--reasoning', 'off',
      ],
      { stdio: 'ignore' },
    )
    if (!(await waitHealthy(host))) {
      console.log('    ✗ server 未就绪')
      fail++
      continue
    }

    const res: CompatProbeResult = await probeModelCompatibility(c.file, {
      // ★ 必须用「反类型」样本 —— 用典型后端工程师内容时
      //   MiniCPM5-2B 不塌陷（预检假阳性放行）。
      //   详见 model-compat.ts 的 DEFAULT_PROBE_TEXT 注释。
      text: [
        '林小芸，女，1995年5月生，现居成都市锦江区。',
        '2013-2017 就读于四川大学护理学专业，本科。',
        '2017-2020 任职于成都市第三人民医院护士。',
        '在急诊科轮转期间，独立完成危重症患者生命体征监测与护理记录。',
      ].join('\n'),
      schema: SCHEMA,
      expectedFieldNames: ['姓名', '所在城市', '学校', '专业', '学历', '毕业时间'],
      emptyFieldNames: ['公司', '项目名称'],
      call: (prompt) => callModel(host, prompt),
    })

    console.log(`    得分 ${res.score}/${res.expectedFields}`)
    console.log(`    塌陷字段: ${res.collapsedFields.join('、') || '（无）'}`)
    console.log(`    结论: ${res.diagnosis}`)
    check(
      `预检判定与预期一致（期望 compatible=${c.expectCompatible}）`,
      res.compatible === c.expectCompatible,
      `实际 compatible=${res.compatible}`,
    )
    check('分数在有效范围内', res.score >= 0 && res.score <= res.expectedFields)
  } catch (e) {
    console.log(`    ✗ 异常: ${(e as Error).message}`)
    fail++
  } finally {
    srv?.kill()
    await new Promise((r) => setTimeout(r, 1500))
  }
}

// 附带验证 parseLooseJSON 对两种格式都能处理
console.log('\n=== parseLooseJSON 兼容性 ===')
check('裸 JSON', parseLooseJSON('{"a":1}') !== null)
check('```json 包裹', parseLooseJSON('```json\n{"a":1}\n```') !== null)
check('``` 包裹无语言标记', parseLooseJSON('```\n{"a":1}\n```') !== null)
check('前后有说明文字', parseLooseJSON('结果如下：\n{"a":1}\n希望有帮助') !== null)
check('纯垃圾返回 null', parseLooseJSON('完全不是 JSON') === null)

console.log(`\n${'='.repeat(50)}\n通过 ${pass} / 失败 ${fail}\n${'='.repeat(50)}`)
if (fail > 0) process.exit(1)
