import assert from 'node:assert/strict'
import test from 'node:test'
import { MAX_INBOUND_QUERY_DAYS, validateInboundDateRangeSpan } from './inboundScanResolver'

test('validateInboundDateRangeSpan: 超过 7 天 → ok:false', () => {
  const result = validateInboundDateRangeSpan('2024-06-01', '2024-06-09')
  assert.equal(result.ok, false)
  assert.equal(MAX_INBOUND_QUERY_DAYS, 7)
})

test('validateInboundDateRangeSpan: 恰好 7 天（含首尾两天）→ ok:true', () => {
  const result = validateInboundDateRangeSpan('2024-06-01', '2024-06-07')
  assert.equal(result.ok, true)
})

test('validateInboundDateRangeSpan: 单天 → ok:true', () => {
  const result = validateInboundDateRangeSpan('2024-06-01', '2024-06-01')
  assert.equal(result.ok, true)
})
