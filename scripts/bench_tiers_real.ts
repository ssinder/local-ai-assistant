#!/usr/bin/env node
/**
 * ★★★★ 各档位速度真机实测（第四十轮）
 *
 * ## 为什么需要这个脚本
 *
 * README 里写着「流畅（实测 17–27 tok/s）」，
 * 而 benchmarks-summary.md 里同一个数字标注的是**【外推】**。
 * ★ 这违反了项目自己的口径纪律（「本机实测 / 公式外推 / 未验证」严格分开）。
 *
 * → 本脚本产出**真实的一手数据**，让 README 的数字有据可依。
 *
 * ## 测什么
 *
 * 每个模型测三档：
 *   ① 短 prompt（≈50 tok）   —— 看纯生成速度
 *   ② 长 prompt（≈2000 tok）—— 看长上下文下的衰减
 *   ③ 连续两次长 prompt    —— 看 prompt cache 复用效果
 *
 * ## 用法
 *
 *   node --experimental-strip-types scripts/bench_tiers_real.ts <端口> <模型...>
 *
 * 例：
 *   node --experimental-strip-types scripts/bench_tiers_real.ts 8399 \
 *     ./qwen3.5-0.8b-q4km.gguf ./qwen3.5-2b-q4km.gguf
 */
import { readFileSync } from 'node:fs'

const PORT = Number(process.argv[2] ?? '8399')
const MODELS = process.argv.slice(3)
const API_KEY = 'testkey123'

const LONG_FILLER =
  '数据分析 机器学习 统计建模 假设检验 回归分析 生存分析 生物信息学 序列比对 ' +
  '基因组学 转录组 蛋白质结构 分子对接 流行病学 队列研究 生存曲线 '

interface Bench {
  promptTokens: number
  promptMs: number
  promptPerSec: number
  predictedN: number
  predictedMs: number
  predictedPerSec: number
  cachedN: number
}

async function once(prompt: string, maxTokens: number): Promise<Bench | null> {
  const res = await fetch(
    `http://127.0.0.1:${PORT}/v1/chat/completions`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${API_KEY}`,
      },
      body: JSON.stringify({
        model: 'local',
        messages: [{ role: 'user', content: prompt }],
        max_tokens: maxTokens,
        temperature: 0.2,
        stream: false,
      }),
    },
  )
  if (!res.ok) return null
  const data: any = await res.json()
  const t = data.timings ?? {}
  return {
    promptTokens: t.n_prompt ?? 0,
    promptMs: t.prompt_ms ?? 0,
    promptPerSec: t.prompt_per_second ?? 0,
    predictedN: t.predicted_n ?? 0,
    predictedMs: t.predicted_ms ?? 0,
    predictedPerSec: t.predicted_per_second ?? 0,
    cachedN: t.cache_n ?? 0,
  }
}

function median(xs: number[]): number {
  if (xs.length === 0) return 0
  const s = [...xs].sort((a, b) => a - b)
  const mid = Math.floor(s.length / 2)
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2
}

const results: Record<string, unknown>[] = []

for (const model of MODELS) {
  console.log(`\n${'='.repeat(60)}`)
  console.log(`模型：${model}`)
  console.log('='.repeat(60))

  // ① 短 prompt —— 纯生成速度
  const short: number[] = []
  for (let i = 0; i < 3; i++) {
    const b = await once('用三句话说明什么是本地大模型。', 200)
    if (b) {
      short.push(b.predictedPerSec)
      console.log(
        `  [短] 生成 ${b.predictedPerSec.toFixed(1)} tok/s` +
          `  prompt ${b.promptTokens} tok / ${b.promptMs.toFixed(0)}ms` +
          `  缓存命中 ${b.cachedN} tok`,
      )
    }
  }

  // ② 长 prompt —— 长上下文衰减
  const longPrompt = `请阅读并总结以下材料：\n${LONG_FILLER.repeat(60)}`
  const long: number[] = []
  let longBench: Bench | null = null
  for (let i = 0; i < 3; i++) {
    const b = await once(longPrompt, 200)
    if (b) {
      long.push(b.predictedPerSec)
      longBench = b
      console.log(
        `  [长] 生成 ${b.predictedPerSec.toFixed(1)} tok/s` +
          `  prompt ${b.promptTokens} tok / ${b.promptMs.toFixed(0)}ms` +
          `  (${b.promptPerSec.toFixed(0)} tok/s)` +
          `  缓存命中 ${b.cachedN} tok`,
      )
    }
  }

  const shortMed = median(short)
  const longMed = median(long)
  const decay =
    shortMed > 0 && longMed > 0
      ? ((longMed - shortMed) / shortMed) * 100
      : 0

  console.log(
    `  → 中位：短 ${shortMed.toFixed(1)} tok/s ｜ 长 ${longMed.toFixed(1)} tok/s` +
      ` ｜ 长上下文衰减 ${decay.toFixed(1)}%`,
  )

  results.push({
    model,
    shortGenPerSec: shortMed,
    longGenPerSec: longMed,
    longPromptTokens: longBench?.promptTokens ?? 0,
    longPromptPerSec: longBench?.promptPerSec ?? 0,
    longContextDecayPercent: decay,
  })
}

console.log('\n' + '='.repeat(60))
console.log('JSON 汇总（供文档引用）')
console.log('='.repeat(60))
console.log(JSON.stringify(results, null, 2))
