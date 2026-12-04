import assert from 'node:assert/strict'
import test from 'node:test'
import {
  buildScanDateLookup,
  extractUniqueWaybillNosFromInboundRecords,
  getCachedWaybillRow,
  isLikelyImilePermissionDenied,
  MAX_INBOUND_QUERY_DAYS,
  setCachedWaybillRow,
  validateCenterWaybillQueryParams,
} from './centerWaybillQueryTool'

/**
 * 原来这里有 10 条测试覆盖 computeDispatch24hMet / compute2D3DMet / computeBefore11ExitMet
 * （24 小时边界、入站时间起点、当地 11 点、空值三态）。那三个函数已经移除——这些是业务口径，
 * 现在登记在 core/businessGlossary.ts，由模型按口径现场写代码算。
 *
 * 同样的边界现在由 metricEval/ 的数值评测集盯着（`npm run eval:ai-metric`）：fixture 里专门放了
 * 48 小时边界两侧各一单、跨周末到下周一、跨州时区对照（同一个墨尔本时刻 SA 达标 VIC 不达标）、
 * 以及从未签收/从未派件/缺到件时间三种空值。覆盖没有减少，只是从"测函数"变成了"测口径算出来的数字"。
 */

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

// 缓存现在存 Redis（见 shortTermCache.ts），测试环境不配 REDIS_URL，这里只验证「没有 Redis 时
// 必须优雅降级为未命中」这条正确性要求本身；真实的 TTL/按 regionCode 共享行为需要一个真实 Redis
// 实例，留给手动/集成验证（见 AI 分析缓存共享的 plan 文档）。
test('缓存：没有配置 Redis 时，get 永远未命中，不抛错', async () => {
  const row = { waybillNo: '6111826925782', dispatch24hMet: 'Y' as const }
  await setCachedWaybillRow('SA', '6111826925782', row)
  assert.equal(await getCachedWaybillRow('SA', '6111826925782'), undefined)
})

test('buildScanDateLookup: 同一运单号多条扫描记录取最早一条，操作人跟这条最早记录走', () => {
  const lookup = buildScanDateLookup([
    { waybillNo: 'WB001', scanDate: '2025-01-02 10:00:00', operator: 'Later-Guy' },
    { waybillNo: 'WB001', scanDate: '2025-01-01 08:00:00', operator: 'Early-Guy' },
    { waybillNo: 'WB002', scanDate: '2025-01-03 00:00:00', operator: 'Sorter-2' },
  ])
  assert.deepEqual(lookup.get('WB001'), { scanDate: '2025-01-01 08:00:00', operator: 'Early-Guy' })
  assert.deepEqual(lookup.get('WB002'), { scanDate: '2025-01-03 00:00:00', operator: 'Sorter-2' })
})

test('buildScanDateLookup: 缺 waybillNo 或 scanDate 的记录直接跳过', () => {
  const lookup = buildScanDateLookup([{ waybillNo: '', scanDate: '2025-01-01 00:00:00' }, { waybillNo: 'WB003', scanDate: '' }])
  assert.equal(lookup.size, 0)
})

test('validateCenterWaybillQueryParams: 按时间范围查入站数据超过 7 天 → ok:false', () => {
  const result = validateCenterWaybillQueryParams({ startDate: '2024-06-01', endDate: '2024-06-09', stationCode: 'S1' })
  assert.equal(result.ok, false)
})

test('validateCenterWaybillQueryParams: 恰好 7 天（含首尾两天）→ ok:true', () => {
  const result = validateCenterWaybillQueryParams({ startDate: '2024-06-01', endDate: '2024-06-07', stationCode: 'S1' })
  assert.equal(result.ok, true)
  assert.equal(MAX_INBOUND_QUERY_DAYS, 7)
})

test('isLikelyImilePermissionDenied: HTTP 401 算没有权限', () => {
  assert.equal(isLikelyImilePermissionDenied({ status: 401, message: '到件扫描导出 HTTP 错误' }), true)
})

test('isLikelyImilePermissionDenied: 业务失败文案里带 unauthorized/无权限 也算没有权限', () => {
  assert.equal(isLikelyImilePermissionDenied({ status: 200, message: '到件扫描导出业务失败：unauthorized data access' }), true)
  assert.equal(isLikelyImilePermissionDenied({ status: 200, message: '到件扫描导出业务失败：当前账号没有权限' }), true)
})

test('isLikelyImilePermissionDenied: 其它错误（如系统繁忙）不算没有权限', () => {
  assert.equal(isLikelyImilePermissionDenied({ status: 502, message: '到件扫描导出重试耗尽' }), false)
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
