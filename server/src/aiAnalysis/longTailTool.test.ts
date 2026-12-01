import assert from 'node:assert/strict'
import test from 'node:test'
import { validateLongTailParams } from './longTailTool'

test('缺 stationCode → ok:false', () => {
  const result = validateLongTailParams({ minDays: 15 })
  assert.equal(result.ok, false)
})

test('缺 minDays → ok:false', () => {
  const result = validateLongTailParams({ stationCode: 'S210431701' })
  assert.equal(result.ok, false)
})

test('maxDays 小于 minDays → ok:false', () => {
  const result = validateLongTailParams({ stationCode: 'S210431701', minDays: 10, maxDays: 5 })
  assert.equal(result.ok, false)
})

test('只给 minDays（>=N天）→ ok，不带 maxDays', () => {
  const result = validateLongTailParams({ stationCode: 'S210431701', minDays: 15 })
  assert.deepEqual(result, { ok: true, params: { stationCode: 'S210431701', minDays: 15, maxDays: undefined } })
})

test('minDays/maxDays 都给（闭区间）→ ok', () => {
  const result = validateLongTailParams({ stationCode: 'S210431701', minDays: 3, maxDays: 6 })
  assert.deepEqual(result, { ok: true, params: { stationCode: 'S210431701', minDays: 3, maxDays: 6 } })
})

test('stationCode 不枚举候选名单——任意非空字符串都放行，真实存在性交给 stationQuery 动态核对', () => {
  const result = validateLongTailParams({ stationCode: 'Newcastle-2', minDays: 15 })
  assert.equal(result.ok, true)
})
