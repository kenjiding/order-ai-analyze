import assert from 'node:assert/strict'
import test from 'node:test'
import { toStationRows } from './stationQueryTool'

test('toStationRows：丢弃没有 value 的脏数据，保留每条记录全部原始字段（不只挑 label/value）', () => {
  const result = toStationRows([
    { label: 'Adelaide', value: 'ADL', stateCode: 'SA' },
    { label: '没有编码的脏数据' },
    { label: 123, value: 'SYD' },
  ])
  assert.deepEqual(result, [
    { label: 'Adelaide', value: 'ADL', stateCode: 'SA' },
    { label: '123', value: 'SYD' },
  ])
})
