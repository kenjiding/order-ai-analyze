import assert from 'node:assert/strict'
import test from 'node:test'
import { resolveRegionTz } from '../imile/ausTimezone'
import {
  buildScanDateLookup,
  compute2D3DMet,
  computeBefore11ExitMet,
  computeDispatch24hMet,
  extractUniqueWaybillNosFromInboundRecords,
  getCachedWaybillRow,
  setCachedWaybillRow,
  validateCenterWaybillQueryParams,
} from './centerWaybillQueryTool'

test('validateCenterWaybillQueryParams: 给了运单号 → ok/waybillNos，不要求 stationCode', () => {
  const result = validateCenterWaybillQueryParams({ waybillNos: ['WB001', 'WB002'] })
  assert.deepEqual(result, { ok: true, params: { mode: 'waybillNos', waybillNos: ['WB001', 'WB002'] } })
})

test('validateCenterWaybillQueryParams: 空数组视为缺信息，继续看时间范围；dateRange 必须带 stationCode', () => {
  const result = validateCenterWaybillQueryParams({ waybillNos: [], startDate: '2024-06-01', endDate: '2024-06-07', stationCode: 'S1' })
  assert.deepEqual(result, { ok: true, params: { mode: 'dateRange', startDate: '2024-06-01', endDate: '2024-06-07', stationCode: 'S1' } })
})

test('validateCenterWaybillQueryParams: 没有运单号但有明确时间范围+站点 → ok/dateRange', () => {
  const result = validateCenterWaybillQueryParams({ startDate: '2024-06-01', endDate: '2024-06-07', stationCode: 'S1' })
  assert.deepEqual(result, { ok: true, params: { mode: 'dateRange', startDate: '2024-06-01', endDate: '2024-06-07', stationCode: 'S1' } })
})

test('validateCenterWaybillQueryParams: dateRange 缺 stationCode → ok:false（到件扫描按单个站点查，不能不给站点）', () => {
  const result = validateCenterWaybillQueryParams({ startDate: '2024-06-01', endDate: '2024-06-07' })
  assert.equal(result.ok, false)
})

test('validateCenterWaybillQueryParams: stationCode 不枚举候选名单——任意非空字符串都放行，真实存在性交给 stationQuery 动态核对', () => {
  const result = validateCenterWaybillQueryParams({ startDate: '2024-06-01', endDate: '2024-06-07', stationCode: 'Newcastle-2' })
  assert.equal(result.ok, true)
})

test('validateCenterWaybillQueryParams: dateRange 缺 endDate 视为缺信息', () => {
  const result = validateCenterWaybillQueryParams({ startDate: '2024-06-01', stationCode: 'S1' })
  assert.equal(result.ok, false)
})

test('validateCenterWaybillQueryParams: 什么都没给 → ok:false，不抛异常', () => {
  const result = validateCenterWaybillQueryParams({})
  assert.equal(result.ok, false)
})

test('computeDispatch24hMet: 签收时间在派件时间 24 小时内 → Y', () => {
  assert.equal(computeDispatch24hMet({ deliveryTime: '2025-01-01 10:00:00', signDate: '2025-01-02 09:00:00' }), 'Y')
})

test('computeDispatch24hMet: 刚好 24 小时整 → Y（<=）', () => {
  assert.equal(computeDispatch24hMet({ deliveryTime: '2025-01-01 10:00:00', signDate: '2025-01-02 10:00:00' }), 'Y')
})

test('computeDispatch24hMet: 超过 24 小时 → N', () => {
  assert.equal(computeDispatch24hMet({ deliveryTime: '2025-01-01 10:00:00', signDate: '2025-01-02 10:00:01' }), 'N')
})

test('computeDispatch24hMet: 缺派件或签收时间 → 空字符串（未知）', () => {
  assert.equal(computeDispatch24hMet({ deliveryTime: '', signDate: '2025-01-02 10:00:00' }), '')
  assert.equal(computeDispatch24hMet({ deliveryTime: '2025-01-01 10:00:00', signDate: '' }), '')
})

test('缓存：TTL 内命中', () => {
  const row = { waybillNo: '6111826925782', dispatch24hMet: 'Y' as const }
  setCachedWaybillRow('u1', '6111826925782', row, 1_000)
  assert.deepEqual(getCachedWaybillRow('u1', '6111826925782', 1_000 + 60_000), row)
})

test('缓存：超过 30 分钟没再被读到才视为未命中（shortTermCache.ts 默认 TTL，滑动续命，期间没读过等价于固定从写入算起）', () => {
  const row = { waybillNo: '6111826074415', dispatch24hMet: 'N' as const }
  setCachedWaybillRow('u1', '6111826074415', row, 1_000)
  assert.equal(getCachedWaybillRow('u1', '6111826074415', 1_000 + 30 * 60_000 + 1), undefined)
})

test('缓存：按 userId 隔离，不同用户不互相命中', () => {
  const row = { waybillNo: '6050626947198', dispatch24hMet: '' as const }
  setCachedWaybillRow('u1', '6050626947198', row, 1_000)
  assert.equal(getCachedWaybillRow('u2', '6050626947198', 1_000), undefined)
})

test('compute2D3DMet: 2D 口径用入站时间(scanDate)算，不是派件时间，<=48小时 → Y', () => {
  assert.equal(compute2D3DMet({ scanDate: '2025-01-01 10:00:00', signDate: '2025-01-03 09:00:00' }, 48), 'Y')
})

test('compute2D3DMet: 3D 口径，超过72小时 → N', () => {
  assert.equal(compute2D3DMet({ scanDate: '2025-01-01 10:00:00', signDate: '2025-01-04 10:00:01' }, 72), 'N')
})

test('compute2D3DMet: 缺 scanDate（查不到入站记录） → 空字符串（未知），不是 N', () => {
  assert.equal(compute2D3DMet({ scanDate: '', signDate: '2025-01-04 10:00:01' }, 72), '')
})

test('buildScanDateLookup: 同一运单号多条扫描记录取最早一条', () => {
  const lookup = buildScanDateLookup([
    { waybillNo: 'WB001', scanDate: '2025-01-02 10:00:00' },
    { waybillNo: 'WB001', scanDate: '2025-01-01 08:00:00' },
    { waybillNo: 'WB002', scanDate: '2025-01-03 00:00:00' },
  ])
  assert.equal(lookup.get('WB001'), '2025-01-01 08:00:00')
  assert.equal(lookup.get('WB002'), '2025-01-03 00:00:00')
})

test('buildScanDateLookup: 缺 waybillNo 或 scanDate 的记录直接跳过', () => {
  const lookup = buildScanDateLookup([{ waybillNo: '', scanDate: '2025-01-01 00:00:00' }, { waybillNo: 'WB003', scanDate: '' }])
  assert.equal(lookup.size, 0)
})

test('computeBefore11ExitMet: 派件时间明显早于出仓日当地11点 → Y', () => {
  const tz = resolveRegionTz('SA')
  // 到件日 2025-01-01（周三），出仓日=次日 2025-01-02（周四）；墨尔本 09:00 换算成阿德莱德是 08:30，早于 11:00
  assert.equal(computeBefore11ExitMet({ deliveryTime: '2025-01-02 09:00:00', firstDsArriveDate: '2025-01-01 08:00:00' }, tz), 'Y')
})

test('computeBefore11ExitMet: 派件时间明显晚于出仓日当地11点 → N', () => {
  const tz = resolveRegionTz('SA')
  // 墨尔本 12:00 换算成阿德莱德是 11:30，晚于 11:00
  assert.equal(computeBefore11ExitMet({ deliveryTime: '2025-01-02 12:00:00', firstDsArriveDate: '2025-01-01 08:00:00' }, tz), 'N')
})

test('computeBefore11ExitMet: 缺到件日或派件时间 → 空字符串（未知）', () => {
  const tz = resolveRegionTz('SA')
  assert.equal(computeBefore11ExitMet({ deliveryTime: '2025-01-02 09:00:00' }, tz), '')
  assert.equal(computeBefore11ExitMet({ firstDsArriveDate: '2025-01-01 08:00:00' }, tz), '')
})

test('extractUniqueWaybillNosFromInboundRecords: 去重并过滤空值', () => {
  const records: Record<string, string>[] = [
    { waybillNo: 'WB001' },
    { waybillNo: 'WB002' },
    { waybillNo: 'WB001' },
    { waybillNo: '' },
    { routeCode: 'R1' },
  ]
  assert.deepEqual(extractUniqueWaybillNosFromInboundRecords(records), ['WB001', 'WB002'])
})
