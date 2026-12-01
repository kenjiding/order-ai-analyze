import assert from 'node:assert/strict'
import test from 'node:test'
import { computeDayRange } from './dayRange'

test('computeDayRange: 只给 minDays（>=N天）→ start 为空，end 是 N 天前', () => {
  assert.deepEqual(computeDayRange('2026-11-30', 15), { start: '', end: '2026-11-15' })
})

test('computeDayRange: minDays+maxDays（闭区间）→ start 是 maxDays 天前，end 是 minDays 天前', () => {
  assert.deepEqual(computeDayRange('2026-11-30', 3, 6), { start: '2026-11-24', end: '2026-11-27' })
})

test('computeDayRange: minDays=0 → end 就是今天', () => {
  assert.deepEqual(computeDayRange('2026-11-30', 0), { start: '', end: '2026-11-30' })
})
