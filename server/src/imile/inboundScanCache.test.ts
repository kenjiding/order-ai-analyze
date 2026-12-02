import assert from 'node:assert/strict'
import test from 'node:test'
import {
  bucketInboundScanExport,
  inboundScanExportUnreadable,
  missingInboundScanDates,
  scanDateToDay,
  selectCacheDaysToWrite,
  toInboundScanCacheRow,
  waybillIndexFromScanRows,
  type InboundScanCacheRow,
} from './inboundScanCache'

test('导出列 city 写入 consigneeCity，扫描员和扫描时间原样保留', () => {
  const row = toInboundScanCacheRow({
    waybillNo: 'WB1',
    city: 'Adelaide',
    operator: '张三',
    scanDate: '2026-12-01 08:30:00',
    routeCode: 'R1',
    clientCode: 'C1',
  })
  assert.equal(row?.consigneeCity, 'Adelaide')
  assert.equal(row?.operator, '张三')
  assert.equal(row?.scanDate, '2026-12-01 08:30:00')
  assert.equal(row?.scanStationCode, '')
  assert.equal(row?.consigneeProvince, '')
})

test('没有运单号的行丢掉', () => {
  assert.equal(toInboundScanCacheRow({ city: 'Adelaide' }), null)
})

test('按扫描时间的日期拆天，区间内没有行的日期记成空数组，拆不进去的行计数', () => {
  const bucketed = bucketInboundScanExport({
    startDate: '2026-12-01',
    endDate: '2026-12-03',
    records: [
      { waybillNo: 'A', scanDate: '2026-12-01 01:00:00', city: 'A' },
      { waybillNo: 'B', scanDate: '2026-12-03 23:00:00', consigneeCity: 'B' },
      { waybillNo: 'C', scanDate: 'not-a-date' },
      { waybillNo: 'D', scanDate: '2026-11-30 12:00:00' },
      { scanDate: '2026-12-01 02:00:00' },
    ],
  })
  assert.equal(bucketed.skipped, 3)
  assert.deepEqual(
    [...bucketed.byDate.keys()],
    ['2026-12-01', '2026-12-02', '2026-12-03'],
  )
  assert.deepEqual(
    bucketed.byDate.get('2026-12-01')?.map((row) => row.waybillNo),
    ['A'],
  )
  assert.deepEqual(bucketed.byDate.get('2026-12-02'), [])
  assert.equal(bucketed.byDate.get('2026-12-03')?.[0]?.consigneeCity, 'B')
})

test('当天默认视为缺失；刚写入的当天可以复用。已结束日期的空数组是确认过的 0 条', () => {
  const cached = new Map<string, InboundScanCacheRow[] | null>([
    ['2026-12-01', []],
    ['2026-12-02', null],
    ['2026-12-03', [{ waybillNo: 'A' } as InboundScanCacheRow]],
  ])
  assert.deepEqual(
    missingInboundScanDates({ dates: ['2026-12-01', '2026-12-02', '2026-12-03'], cached, today: '2026-12-03' }),
    ['2026-12-02', '2026-12-03'],
  )
  assert.deepEqual(
    missingInboundScanDates({
      dates: ['2026-12-01', '2026-12-02', '2026-12-03'],
      cached,
      today: '2026-12-03',
      freshToday: new Set(['2026-12-03']),
    }),
    ['2026-12-02'],
  )
})

test('从字段缓存还原运单号和路由码：同一运单保留先出现的非空值，空的用后面补', () => {
  const indexed = waybillIndexFromScanRows([
    { waybillNo: 'WB1', routeCode: 'R1', clientCode: 'C1' } as InboundScanCacheRow,
    { waybillNo: 'WB1', routeCode: 'R9', clientCode: 'C9' } as InboundScanCacheRow,
    { waybillNo: ' WB2 ', routeCode: ' R2 ', clientCode: ' C2 ' } as InboundScanCacheRow,
    { waybillNo: 'WB3', routeCode: '', clientCode: '' } as InboundScanCacheRow,
    { waybillNo: 'WB3', routeCode: 'R3', clientCode: '' } as InboundScanCacheRow,
    { waybillNo: 'WB3', routeCode: 'R8', clientCode: 'C3' } as InboundScanCacheRow,
  ])
  assert.deepEqual(indexed.waybillNos, ['WB1', 'WB2', 'WB3'])
  assert.deepEqual(indexed.routeInfoByNo.get('WB1'), { routeCode: 'R1', clientCode: 'C1' })
  assert.deepEqual(indexed.routeInfoByNo.get('WB2'), { routeCode: 'R2', clientCode: 'C2' })
  assert.deepEqual(indexed.routeInfoByNo.get('WB3'), { routeCode: 'R3', clientCode: 'C3' })
})

test('日/月/年、中文日期和不补零的日期能归天，非法日期归不了', () => {
  assert.equal(scanDateToDay('01/12/2026 08:30:00'), '2026-12-01')
  assert.equal(scanDateToDay('13/01/2026 08:30'), '2026-01-13')
  assert.equal(scanDateToDay('2026年12月1日 08:30:00'), '2026-12-01')
  assert.equal(scanDateToDay('2026-12-1 8:30:00'), '2026-12-01')
  assert.equal(scanDateToDay('31/02/2026'), null)
})

test('扫描时间全部无法归到区间时，不能当成确认过的 0 条', () => {
  const records = [
    { waybillNo: 'A', scanDate: 'not-a-date' },
    { waybillNo: 'B', scanDate: '2026-11-30 12:00:00' },
  ]
  const bucketed = bucketInboundScanExport({ records, startDate: '2026-12-01', endDate: '2026-12-01' })
  assert.equal(inboundScanExportUnreadable(records.length, bucketed.skipped), true)
})

test('只覆盖允许写入的日期，区间里其余天留在原缓存', () => {
  const bucketed = bucketInboundScanExport({
    startDate: '2026-12-01',
    endDate: '2026-12-03',
    records: [
      { waybillNo: 'A', scanDate: '2026-12-01 01:00:00' },
      { waybillNo: 'B', scanDate: '2026-12-02 01:00:00' },
      { waybillNo: 'C', scanDate: '2026-12-03 01:00:00' },
    ],
  })
  const selected = selectCacheDaysToWrite(bucketed.byDate, ['2026-12-01', '2026-12-03'])
  assert.deepEqual([...selected.keys()], ['2026-12-01', '2026-12-03'])
  assert.equal(selected.has('2026-12-02'), false)
})
