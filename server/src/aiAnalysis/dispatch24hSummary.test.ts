import assert from 'node:assert/strict'
import test from 'node:test'
import type { Dispatch24hDriverStat, Dispatch24hVendorStat } from '../vendorAnalysis/dispatch24hAggregate'
import { computeOverallDispatch24hSummary, summarizeDispatch24hStats } from './dispatch24hSummary'

function driver(courierCode: string, total: number, met: number): Dispatch24hDriverStat {
  return {
    courierCode,
    courierName: courierCode,
    routeCode: 'R1',
    total,
    met,
    problemCount: 0,
    neverSignedCount: total - met,
    lateSignedCount: 0,
    priorityTotal: 0,
    priorityUnsigned: 0,
    neverSignedWaybills: Array.from({ length: total - met }, (_, i) => ({ waybillNo: `WB${i}`, routeCode: 'R1' })),
    lateSignedWaybills: [],
    problemWaybills: [],
  }
}

function stat(patch: Partial<Dispatch24hVendorStat> = {}): Dispatch24hVendorStat {
  return {
    total: 0,
    met: 0,
    problemCount: 0,
    neverSignedCount: 0,
    lateSignedCount: 0,
    priorityTotal: 0,
    priorityUnsigned: 0,
    unmetNos: [],
    drivers: [],
    unassigned: null,
    ...patch,
  }
}

test('total=0 时达标率是 null，不是 0%', () => {
  const [summary] = summarizeDispatch24hStats(new Map([['vendor-a', stat({ total: 0 })]]), new Map())
  assert.equal(summary.dispatchRate24h, null)
})

test('空 Map 返回空数组', () => {
  const result = summarizeDispatch24hStats(new Map(), new Map())
  assert.deepEqual(result, [])
})

test('unmetNos 明细数组不进摘要，只保留数量', () => {
  const [summary] = summarizeDispatch24hStats(
    new Map([['vendor-a', stat({ total: 10, met: 6, unmetNos: ['WB1', 'WB2', 'WB3', 'WB4'] })]]),
    new Map(),
  )
  assert.equal(summary.unmetCount, 4)
  assert.equal('unmetNos' in summary, false)
  assert.equal(summary.dispatchRate24h, 0.6)
})

test('多供应商按 total 从高到低排序', () => {
  const result = summarizeDispatch24hStats(
    new Map([
      ['small', stat({ total: 5, met: 5 })],
      ['big', stat({ total: 50, met: 40 })],
    ]),
    new Map([['small', '小供应商'], ['big', '大供应商']]),
  )
  assert.deepEqual(result.map((s) => s.scopeKey), ['big', 'small'])
  assert.equal(result[0].supplierName, '大供应商')
})

test('worstDrivers 固定截断到前 5', () => {
  const drivers = Array.from({ length: 8 }, (_, i) => driver(`D${i}`, 10, 10 - i))
  const [summary] = summarizeDispatch24hStats(
    new Map([['vendor-a', stat({ total: 80, met: 44, drivers })]]),
    new Map(),
  )
  assert.equal(summary.worstDrivers.length, 5)
  assert.deepEqual(summary.worstDrivers[0], { courierName: 'D0', total: 10, met: 10, rate: 1 })
})

test('computeOverallDispatch24hSummary：多供应商合计必须代码算好，不能让 LLM 自己心算加总', () => {
  // 回归用例：实测中报告生成 LLM 曾把这组数字心算加总错（真实合计 59737，模型写成了 54700 左右），
  // 这里固定住真实业务数据，断言合计必须是代码算出来的精确值。
  const summaries = summarizeDispatch24hStats(
    new Map([
      ['a', stat({ total: 2336, met: 2320, neverSignedCount: 16 })],
      ['b', stat({ total: 13963, met: 13390, neverSignedCount: 400, lateSignedCount: 173 })],
      ['c', stat({ total: 4626, met: 4404, neverSignedCount: 222 })],
      ['d', stat({ total: 15491, met: 14319, neverSignedCount: 779, lateSignedCount: 393 })],
      ['e', stat({ total: 10926, met: 9780, neverSignedCount: 702, lateSignedCount: 444 })],
      ['f', stat({ total: 9805, met: 8519, neverSignedCount: 1033, lateSignedCount: 253 })],
      ['g', stat({ total: 1840, met: 1591, neverSignedCount: 79, lateSignedCount: 170 })],
      ['h', stat({ total: 750, met: 333, neverSignedCount: 417 })],
    ]),
    new Map(),
  )
  const overall = computeOverallDispatch24hSummary(summaries)
  assert.equal(overall.supplierCount, 8)
  assert.equal(overall.total, 59737)
  assert.equal(overall.met, 54656)
  assert.equal(Math.round((overall.dispatchRate24h ?? 0) * 10000) / 100, 91.49)
})

test('computeOverallDispatch24hSummary：空数组时 total=0、达标率为 null', () => {
  const overall = computeOverallDispatch24hSummary([])
  assert.equal(overall.total, 0)
  assert.equal(overall.dispatchRate24h, null)
})
