import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { runCodeGenReducer } from '../codeGenReducer'
import { createAiAnalysisLlm } from '../llmClient'
import { listMetricEvalTargets } from './definitions'
import { compareMetricResult } from './compare'
import type { MetricEvalFixture, MetricEvalRunResult } from './types'

/**
 * 数值评测集 —— `npm run eval:ai-metric`
 *
 * 量的是一件事：**给 AI 一段业务口径，它自己写代码算出来的数字对不对、重复问是否稳定**。
 * 直接调 runCodeGenReducer（不走 orchestrator、不走取数能力），所以不碰数据库、不打 iMile，
 * 只需要 AI 分析的 LLM key —— 这样测出来的差异一定来自"口径→代码"这一环，不掺路由和取数的噪音。
 *
 * 刻意不叫 *.test.ts：它要真的打模型、花钱。离线单测是 metricEval/compare.test.ts（比对器本身）。
 *
 * 新增一条口径时，必须同时往 fixture 里补它的黄金标准，否则这条口径的数值就没人盯着。
 */

const ATTEMPTS = Number(process.env.METRIC_EVAL_ATTEMPTS ?? 3)
const FIXTURES_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures')

function loadFixtures(): MetricEvalFixture[] {
  return readdirSync(FIXTURES_DIR)
    .filter((name) => name.endsWith('.json'))
    .sort()
    .map((name) => JSON.parse(readFileSync(path.join(FIXTURES_DIR, name), 'utf8')) as MetricEvalFixture)
}

export async function runMetricEval(): Promise<MetricEvalRunResult[]> {
  createAiAnalysisLlm()
  const results: MetricEvalRunResult[] = []

  const targets = listMetricEvalTargets()
  const fixtures = loadFixtures()
  for (const target of targets) {
    if (!fixtures.some((f) => f.expected[target.term])) {
      results.push({
        fixtureId: '-',
        term: target.term,
        attempt: 0,
        pass: false,
        detail: '没有任何 fixture 带这条口径的黄金标准——新增口径必须同时补 fixture',
      })
    }
  }
  for (const fixture of fixtures) {
    for (const target of targets) {
      const expected = fixture.expected[target.term]
      if (!expected) continue
      // 同一条口径连跑多遍：单次对不代表稳定，生成的代码每次可能不一样
      for (let attempt = 1; attempt <= ATTEMPTS; attempt += 1) {
        // 口径走 metrics 参数（跟线上 analyze_dataset 带 metricTerms 时同一条路），question 只放问法。
        // 故意不传 compute：评测量的是"模型照口径原文自己写代码"这条路稳不稳（没有现成函数的口径，比如 ND，
        // 线上就是这条路；有函数的口径，口径原文写得够不够清楚也值得盯着，函数的正确性由单测盯）
        const generated = await runCodeGenReducer(
          target.question,
          fixture.datasets ?? { d1: { rows: fixture.rows ?? [], fieldDescriptions: fixture.fieldDescriptions } },
          undefined,
          [{ term: target.term, definition: target.definition }],
        )
        if (!generated.ok) {
          results.push({ fixtureId: fixture.id, term: target.term, attempt, pass: false, detail: `代码生成/执行失败：${generated.error}` })
          continue
        }
        const compared = compareMetricResult(expected, generated.result)
        results.push({
          fixtureId: fixture.id,
          term: target.term,
          attempt,
          pass: compared.pass,
          detail: compared.pass ? '' : compared.detail,
          actual: compared.pass ? undefined : generated.result,
        })
      }
    }
  }
  return results
}

async function main(): Promise<void> {
  const results = await runMetricEval()
  if (!results.length) {
    console.log('[metric-eval] 没有 fixture，跳过')
    return
  }

  const byTerm = new Map<string, MetricEvalRunResult[]>()
  for (const result of results) {
    const key = `${result.fixtureId} / ${result.term}`
    byTerm.set(key, [...(byTerm.get(key) ?? []), result])
  }

  for (const [key, runs] of byTerm) {
    const passed = runs.filter((r) => r.pass).length
    // 全过 = 既算对又稳定；部分过 = 算得对但不稳定，这个信息比单纯 PASS/FAIL 重要
    const mark = passed === runs.length ? 'PASS' : passed === 0 ? 'FAIL' : 'FLAKY'
    console.log(`[${mark}] ${key} — ${passed}/${runs.length} 次通过`)
    for (const run of runs.filter((r) => !r.pass)) {
      console.log(`       第 ${run.attempt} 次：${run.detail}`)
      if (run.actual !== undefined) console.log(`       实际返回：${JSON.stringify(run.actual).slice(0, 400)}`)
    }
  }

  const failedGroups = [...byTerm.values()].filter((runs) => runs.some((r) => !r.pass))
  console.log(`\n数值评测：${byTerm.size - failedGroups.length}/${byTerm.size} 条口径全部通过（每条跑 ${ATTEMPTS} 次）`)
  if (failedGroups.length) process.exitCode = 1
}

// 直接执行这个文件时才跑（被 import 时不跑），同 routingEval.ts 的约定
if (process.argv[1]?.endsWith('metricEvalCli.ts')) void main()
