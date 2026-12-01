import assert from 'node:assert/strict'
import test from 'node:test'
import { validateLongTailParams } from './longTailTool'

const candidates = { stations: [{ stationCode: 'S210431701', stationName: 'ADL DS' }] }

test('缺 stationCode → ok:false', () => {
  const result = validateLongTailParams({ minDays: 15 }, candidates)
  assert.equal(result.ok, false)
})

test('站点不在候选名单 → ok:false', () => {
  const result = validateLongTailParams({ stationCode: 'NOT-REAL', minDays: 15 }, candidates)
  assert.equal(result.ok, false)
})

test('缺 minDays → ok:false', () => {
  const result = validateLongTailParams({ stationCode: 'S210431701' }, candidates)
  assert.equal(result.ok, false)
})

test('maxDays 小于 minDays → ok:false', () => {
  const result = validateLongTailParams({ stationCode: 'S210431701', minDays: 10, maxDays: 5 }, candidates)
  assert.equal(result.ok, false)
})

test('只给 minDays（>=N天）→ ok，不带 maxDays', () => {
  const result = validateLongTailParams({ stationCode: 'S210431701', minDays: 15 }, candidates)
  assert.deepEqual(result, { ok: true, params: { stationCode: 'S210431701', minDays: 15, maxDays: undefined } })
})

test('minDays/maxDays 都给（闭区间）→ ok', () => {
  const result = validateLongTailParams({ stationCode: 'S210431701', minDays: 3, maxDays: 6 }, candidates)
  assert.deepEqual(result, { ok: true, params: { stationCode: 'S210431701', minDays: 3, maxDays: 6 } })
})
