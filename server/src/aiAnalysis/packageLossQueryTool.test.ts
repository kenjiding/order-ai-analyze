import test from 'node:test'
import assert from 'node:assert/strict'
import { validatePackageLossQueryParams } from './packageLossQueryTool'

const base = { stationCode: 'S1', startDate: '2025-01-01', endDate: '2025-01-31' }

test('丢包查询参数：lossType 缺省为 all，31 天内通过', () => {
  const result = validatePackageLossQueryParams(base)
  assert.ok(result.ok)
  assert.equal((result.params as { lossType: string }).lossType, 'all')
})

test('丢包查询参数：缺站点、超过 31 天、日期倒置、未知类型都拒绝', () => {
  for (const bad of [
    { ...base, stationCode: '' },
    { ...base, endDate: '2025-02-01' },
    { ...base, endDate: '2024-12-31' },
    { ...base, lossType: 'x' },
  ]) {
    assert.equal(validatePackageLossQueryParams(bad).ok, false, JSON.stringify(bad))
  }
})
