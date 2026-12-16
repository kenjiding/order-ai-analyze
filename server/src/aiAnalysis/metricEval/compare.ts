import type { MetricExpectation, ScalarExpectation } from './types'

/**
 * 纯函数：把 AI 返回的任意结构跟黄金标准比对。
 *
 * AI 返回的是 `unknown`（它自己写的 analyze 函数返回什么就是什么），所以这里要先验形状再比数字。
 * 逐单判定（perRow）是真正的事实依据——聚合数字是从它派生的，先比逐单能直接定位到"哪一单算错了"，
 * 只比总数的话只知道"总数不对"，排查不动。
 */

const RATE_EPSILON = 0.0005

type Mismatch = { field: string; expected: unknown; actual: unknown }

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined
}

function asNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() && Number.isFinite(Number(value))) return Number(value)
  return undefined
}

function normalizeVerdict(value: unknown): 'Y' | 'N' | '' | undefined {
  if (value === 'Y' || value === 'N' || value === '') return value
  if (value === null || value === undefined) return ''
  return undefined
}

export type CompareResult = { pass: true } | { pass: false; detail: string }

export function compareMetricResult(expected: MetricExpectation | ScalarExpectation, actual: unknown): CompareResult {
  const got = asRecord(actual)
  if (!got) return { pass: false, detail: `返回值不是对象：${JSON.stringify(actual)?.slice(0, 200)}` }

  if (!expected.perRow) {
    const diffs = Object.entries(expected as ScalarExpectation).filter(([key, value]) => {
      const actualValue = asNumber(got[key])
      return actualValue === undefined || Math.abs(actualValue - value) > (key === 'rate' ? 0.000001 : 0)
    })
    if (!diffs.length) return { pass: true }
    return { pass: false, detail: `数字不符：${diffs.map(([key, value]) => `${key} 期望 ${value} 实际 ${got[key]}`).join('；')}` }
  }

  // 逐单先比：它决定了判定逻辑对不对，聚合只是它的派生结果
  const gotPerRow = asRecord(got.perRow)
  if (!gotPerRow) return { pass: false, detail: '返回值缺少 perRow 字段（逐单判定），无法定位差异' }

  const rowMismatches: Mismatch[] = []
  for (const [waybillNo, expectedVerdict] of Object.entries(expected.perRow)) {
    const actualVerdict = normalizeVerdict(gotPerRow[waybillNo])
    if (actualVerdict === undefined) {
      rowMismatches.push({ field: waybillNo, expected: expectedVerdict, actual: gotPerRow[waybillNo] })
      continue
    }
    if (actualVerdict !== expectedVerdict) {
      rowMismatches.push({ field: waybillNo, expected: expectedVerdict, actual: actualVerdict })
    }
  }
  const extraRows = Object.keys(gotPerRow).filter((no) => !(no in expected.perRow))

  // 聚合数字：即使逐单全对，也可能数错（比如把未知也算进分母）
  const numberMismatches: Mismatch[] = []
  for (const key of ['met', 'unmet', 'unknown', 'total'] as const) {
    const actualValue = asNumber(got[key])
    if (actualValue !== expected[key]) numberMismatches.push({ field: key, expected: expected[key], actual: got[key] })
  }
  const actualRate = asNumber(got.rate)
  if (actualRate === undefined || Math.abs(actualRate - expected.rate) > RATE_EPSILON) {
    numberMismatches.push({ field: 'rate', expected: expected.rate, actual: got.rate })
  }

  if (!rowMismatches.length && !numberMismatches.length && !extraRows.length) return { pass: true }

  const parts: string[] = []
  if (rowMismatches.length) {
    parts.push(`逐单判错 ${rowMismatches.length} 单：${rowMismatches.map((m) => `${m.field} 期望 "${m.expected}" 实际 "${m.actual}"`).join('；')}`)
  }
  if (extraRows.length) parts.push(`perRow 里多出不存在的运单号：${extraRows.join('、')}`)
  if (numberMismatches.length) {
    parts.push(`聚合数字不符：${numberMismatches.map((m) => `${m.field} 期望 ${m.expected} 实际 ${m.actual}`).join('；')}`)
  }
  return { pass: false, detail: parts.join(' | ') }
}
