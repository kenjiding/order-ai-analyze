import assert from 'node:assert/strict'
import test from 'node:test'
import { validateDispatch24hParams, type Dispatch24hCandidates, type Dispatch24hParams } from './dispatch24hTool'

const candidates: Dispatch24hCandidates = {
  stations: [{ stationCode: 'ADL', stationName: 'Adelaide' }],
  suppliers: [{ id: 'sup-1', name: 'ADL-City', vendorCode: 'SRM2500856' }],
}

test('缺时间范围 → ok:false', () => {
  const result = validateDispatch24hParams({ stationCodes: [], supplierPushConfigIds: [] }, candidates)
  assert.equal(result.ok, false)
})

test('候选名单外的站点 → ok:false（不是直接采信越权 id）', () => {
  const result = validateDispatch24hParams(
    {
      startDate: '2024-06-01',
      endDate: '2024-06-07',
      stationCodes: ['NOT-A-REAL-STATION'],
      supplierPushConfigIds: [],
      comparePreviousPeriod: false,
    },
    candidates,
  )
  assert.equal(result.ok, false)
})

test('候选名单内的参数齐全 → ok，且保留原始字段', () => {
  const result = validateDispatch24hParams(
    {
      startDate: '2024-06-01',
      endDate: '2024-06-07',
      stationCodes: ['ADL'],
      supplierPushConfigIds: ['sup-1'],
      comparePreviousPeriod: true,
    },
    candidates,
  )
  assert.equal(result.ok, true)
  if (result.ok) {
    const params = result.params as Dispatch24hParams
    assert.deepEqual(params.stationCodes, ['ADL'])
    assert.deepEqual(params.supplierPushConfigIds, ['sup-1'])
    assert.equal(params.comparePreviousPeriod, true)
  }
})

test('rawArgs 不是对象 → ok:false，不抛异常', () => {
  const result = validateDispatch24hParams('不是对象', candidates)
  assert.equal(result.ok, false)
})

test('stationCodes 不是数组（比如模型传了个字符串）→ ok:false，不能被静默当成"查全部"', () => {
  const result = validateDispatch24hParams(
    { startDate: '2024-06-01', endDate: '2024-06-07', stationCodes: 'ADL', supplierPushConfigIds: [] },
    candidates,
  )
  assert.equal(result.ok, false)
})

test('supplierPushConfigIds 数组里混入非字符串 → ok:false', () => {
  const result = validateDispatch24hParams(
    { startDate: '2024-06-01', endDate: '2024-06-07', stationCodes: [], supplierPushConfigIds: [123] },
    candidates,
  )
  assert.equal(result.ok, false)
})
