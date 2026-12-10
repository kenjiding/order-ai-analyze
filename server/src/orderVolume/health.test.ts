import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildHealth, HEALTH_WEEKS, type HealthInputRow } from './health'
import { chunkBySpan, completePeriods, listDates } from './periods'

const valid = new Array<boolean>(HEALTH_WEEKS).fill(true)
/** weekly(i) = 第 i 周单量，i=0 最近 */
const series = (clientCode: string, zipCode: string, weekly: (i: number) => number): HealthInputRow[] =>
  Array.from({ length: HEALTH_WEEKS }, (_, week) => ({ clientCode, clientName: clientCode, zipCode, week, waybills: weekly(week) }))

test('慢慢减量 → 预警；单周抖动 → 观察；平稳 → 正常', () => {
  const r = buildHealth(
    [
      ...series('SLOW', '5000', (i) => 1000 - (11 - i) * 30),
      ...series('BLIP', '5000', (i) => (i === 0 ? 700 : 1000)),
      ...series('FLAT', '5000', (i) => (i % 2 ? 1020 : 980)),
    ],
    valid,
  )!
  const status = Object.fromEntries(r.clients.map((c) => [c.clientCode, c.status]))
  assert.deepEqual(status, { SLOW: 'alert', BLIP: 'watch', FLAT: 'ok' })
})

test('总量不变时，单个邮编归零也能进流失清单', () => {
  const r = buildHealth([...series('A', '5000', (i) => (i < 4 ? 200 : 100)), ...series('A', '5001', (i) => (i < 4 ? 0 : 100))], valid)!
  assert.equal(r.clients[0].status, 'ok')
  assert.deepEqual(r.clients[0].lostZips, [{ zipCode: '5001', baselineWeekly: 100, recentWeekly: 0 }])
})

test('缺数据的周不参与计算；基线周不够返回 null', () => {
  const holes = valid.map((_, i) => i !== 1)
  const r = buildHealth(series('A', '5000', (i) => (i === 1 ? 0 : 100)), holes)!
  assert.equal(r.clients[0].change, 0)
  assert.equal(buildHealth([], valid.map((_, i) => i < 8)), null)
})

test('不完整的周/月剔除', () => {
  const all = new Set(listDates('2026-11-01', '2026-12-09'))
  assert.deepEqual(completePeriods('week', '2026-11-04', '2026-11-22', all).periods, ['2026-11-09', '2026-11-16'])
  all.delete('2026-11-10')
  const w = completePeriods('week', '2026-11-09', '2026-11-22', all)
  assert.deepEqual([w.periods, w.excluded, w.missingDates], [['2026-11-16'], ['2026-11-09'], ['2026-11-10']])
  assert.deepEqual(completePeriods('month', '2026-11-01', '2026-12-09', new Set(listDates('2026-11-01', '2026-12-09'))).periods, ['2026-11-01'])
})

test('缺口日期按跨度分批', () => {
  assert.deepEqual(chunkBySpan(['2026-11-01', '2026-11-07', '2026-11-08', '2026-11-20'], 7), [
    ['2026-11-01', '2026-11-07'],
    ['2026-11-08'],
    ['2026-11-20'],
  ])
  assert.deepEqual(chunkBySpan([], 7), [])
})
