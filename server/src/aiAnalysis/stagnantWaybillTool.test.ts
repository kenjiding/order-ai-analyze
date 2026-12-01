import assert from 'node:assert/strict'
import test from 'node:test'
import { validateStagnantWaybillParams } from './stagnantWaybillTool'

const candidates = { stations: [{ stationCode: 'S210431701', stationName: 'ADL DS' }] }

test('缺 stationCode → ok:false', () => {
  const result = validateStagnantWaybillParams({ minDays: 3 }, candidates)
  assert.equal(result.ok, false)
})

test('站点不在候选名单 → ok:false', () => {
  const result = validateStagnantWaybillParams({ stationCode: 'NOT-REAL', minDays: 3 }, candidates)
  assert.equal(result.ok, false)
})

test('缺 minDays → ok:false', () => {
  const result = validateStagnantWaybillParams({ stationCode: 'S210431701' }, candidates)
  assert.equal(result.ok, false)
})

test('maxDays 小于 minDays → ok:false', () => {
  const result = validateStagnantWaybillParams({ stationCode: 'S210431701', minDays: 6, maxDays: 3 }, candidates)
  assert.equal(result.ok, false)
})

test('只给 minDays（>=N天）→ ok，不带 maxDays', () => {
  const result = validateStagnantWaybillParams({ stationCode: 'S210431701', minDays: 7 }, candidates)
  assert.deepEqual(result, { ok: true, params: { stationCode: 'S210431701', minDays: 7, maxDays: undefined } })
})

test('minDays/maxDays 都给（闭区间）→ ok', () => {
  const result = validateStagnantWaybillParams({ stationCode: 'S210431701', minDays: 3, maxDays: 6 }, candidates)
  assert.deepEqual(result, { ok: true, params: { stationCode: 'S210431701', minDays: 3, maxDays: 6 } })
})
