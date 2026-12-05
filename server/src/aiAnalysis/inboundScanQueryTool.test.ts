import assert from 'node:assert/strict'
import test from 'node:test'
import { validateInboundScanQueryParams } from './inboundScanQueryTool'

test('validateInboundScanQueryParams: 缺 stationCode → ok:false', () => {
  const result = validateInboundScanQueryParams({ startDate: '2024-06-01', endDate: '2024-06-07' })
  assert.equal(result.ok, false)
})

test('validateInboundScanQueryParams: 缺时间范围 → ok:false', () => {
  const result = validateInboundScanQueryParams({ stationCode: 'S1' })
  assert.equal(result.ok, false)
})

test('validateInboundScanQueryParams: 给齐 stationCode + 时间范围（≤7天）→ ok:true', () => {
  const result = validateInboundScanQueryParams({ stationCode: 'S1', startDate: '2024-06-01', endDate: '2024-06-07' })
  assert.deepEqual(result, { ok: true, params: { stationCode: 'S1', startDate: '2024-06-01', endDate: '2024-06-07' } })
})

test('validateInboundScanQueryParams: 时间范围超过 7 天 → ok:false（跟 centerWaybillQuery 共用同一条上限判定）', () => {
  const result = validateInboundScanQueryParams({ stationCode: 'S1', startDate: '2024-06-01', endDate: '2024-06-09' })
  assert.equal(result.ok, false)
})

test('validateInboundScanQueryParams: stationCode 不枚举候选名单，任意非空字符串都放行', () => {
  const result = validateInboundScanQueryParams({ stationCode: 'Newcastle-2', startDate: '2024-06-01', endDate: '2024-06-01' })
  assert.equal(result.ok, true)
})
