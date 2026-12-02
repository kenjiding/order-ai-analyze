import assert from 'node:assert/strict'
import test from 'node:test'
import { resolveDatasetColumnRefs } from './datasetColumnRef'
import { registerDataset } from './datasetAnalyzer'

test('resolveDatasetColumnRefs：展开 $datasetColumn 引用成真实数组，普通参数原样保留', () => {
  const datasetId = registerDataset([{ waybillNo: 'W1' }, { waybillNo: 'W2' }], { waybillNo: '运单号' })
  const result = resolveDatasetColumnRefs({
    waybillNos: { $datasetColumn: { datasetId, field: 'waybillNo' } },
    stationCode: 'SYD01',
  })
  assert.deepEqual(result, { ok: true, args: { waybillNos: ['W1', 'W2'], stationCode: 'SYD01' } })
})

test('resolveDatasetColumnRefs：datasetId 不存在/过期时返回明确错误', () => {
  const result = resolveDatasetColumnRefs({ waybillNos: { $datasetColumn: { datasetId: 'not-a-real-id', field: 'waybillNo' } } })
  assert.equal(result.ok, false)
})

test('resolveDatasetColumnRefs：没有任何引用时原样返回', () => {
  const result = resolveDatasetColumnRefs({ stationCode: 'SYD01', minDays: 15 })
  assert.deepEqual(result, { ok: true, args: { stationCode: 'SYD01', minDays: 15 } })
})
