import { and, gte, inArray, lte } from 'drizzle-orm'
import { getDb, schema } from '../db'
import { assertWithinDatasetLimit } from './core/datasetLimits'
import { toCacheRow } from '../imile/stationDayWaybillSync'
import { loadPriorityClientCodes } from '../priorityClients'
import {
  aggregateDispatch24hByScopes,
  isDispatch24hTerminal,
  resolveDispatch24hWindowRule,
  type Dispatch24hVendorStat,
  type Dispatch24hWaybillRow,
} from '../vendorAnalysis/dispatch24hAggregate'
import { buildSupplierUnitIndex, supplierUnitsToScopes } from '../vendorAnalysis/supplierScope'
import { listDispatchPerformanceConfigs } from '../dispatch24hStats/configRepository'
import { resolveStationCalendar, pickStationSupplierConfigs } from '../dispatch24hStats/dailyStatsJob'
import { listSupplierPushConfigs, parsePushConfigIds } from '../supplierPushConfigs'
import type { FleetSupplierPushConfig } from '../db/schema'

/** 按站点+日期范围读已同步的缓存表，不触发任何 iMile 实时调用 */
async function loadWaybillPointsInRange(
  stationCodes: string[],
  startDate: string,
  endDate: string,
): Promise<Array<Dispatch24hWaybillRow & { dataDate: string; stationCode: string }>> {
  const db = getDb()
  const p = schema.driverMapWaybillPoints
  const rows = await db
    .select()
    .from(p)
    .where(
      and(
        stationCodes.length ? inArray(p.stationCode, stationCodes) : undefined,
        gte(p.dataDate, startDate),
        lte(p.dataDate, endDate),
      ),
    )
  return rows.map((row) => ({ ...toCacheRow(row), dataDate: row.dataDate, stationCode: row.stationCode }))
}

export type Dispatch24hQueryResult = {
  statsByScopeKey: Map<string, Dispatch24hVendorStat>
  supplierNameByScopeKey: Map<string, string>
  missingDates: string[]
  settlingCount: number
}

/**
 * 取数 + 聚合。intent 里的 stationCodes/supplierPushConfigIds 已经是候选名单（region 已过滤）的子集，
 * 这里只管按它们算数字，不做任何权限判断。
 */
export async function queryDispatch24h(
  intent: { startDate: string; endDate: string; stationCodes: string[]; supplierPushConfigIds: string[] },
  regionCode: string,
  isSuperAdmin: boolean,
): Promise<Dispatch24hQueryResult> {
  const allConfigs = await listDispatchPerformanceConfigs(regionCode, isSuperAdmin)
  const configs = intent.stationCodes.length
    ? allConfigs.filter((c) => intent.stationCodes.includes(c.stationCode))
    : allConfigs

  const allSupplierConfigs = await listSupplierPushConfigs(isSuperAdmin ? undefined : regionCode)
  const priorityClientCodes = await loadPriorityClientCodes()

  const allRows: Array<Dispatch24hWaybillRow & { dataDate: string; stationCode: string }> = []
  // 同一供应商（supplierKey）可能在多个站点各挂一条配置、各自的 routeCode 不同（见 supplierScope.ts 顶部
  // 注释："ADL-Lu 在 SA 和 system 各一条"）。必须把所有选中站点涉及的配置行收集齐了，统一喂给
  // buildSupplierUnitIndex 一次性按 supplierKey 取 routeCode 并集；按站点分别建索引再覆盖写入会把
  // 后处理站点的 routeCode 集合顶掉先处理站点的，等于把前面站点的路由全部漏统计。
  const allStationConfigs: FleetSupplierPushConfig[] = []
  const missingDates = new Set<string>()
  const todayStr = new Date().toISOString().slice(0, 10)

  for (const config of configs) {
    const parsedPushConfigIds = parsePushConfigIds(config.pushConfigIds)
    const configPushConfigIds = intent.supplierPushConfigIds.length
      ? parsedPushConfigIds.filter((id) => intent.supplierPushConfigIds.includes(id))
      : parsedPushConfigIds
    const stationConfigs = pickStationSupplierConfigs(configPushConfigIds, allSupplierConfigs)
    if (stationConfigs.length === 0) continue
    allStationConfigs.push(...stationConfigs)

    const { tz, overrides } = await resolveStationCalendar(config)
    const rows = await loadWaybillPointsInRange([config.stationCode], intent.startDate, intent.endDate)

    const seenDates = new Set(rows.map((r) => r.dataDate))
    for (let d = intent.startDate; d <= intent.endDate; ) {
      // 今天的数据本来就可能还没同步完，不算「缺失」，只标过去的日期
      if (d < todayStr && !seenDates.has(d)) missingDates.add(`${config.stationCode} ${d}`)
      const next = new Date(d)
      next.setUTCDate(next.getUTCDate() + 1)
      d = next.toISOString().slice(0, 10)
    }

    for (const row of rows) {
      row.windowRule = resolveDispatch24hWindowRule(row.dataDate, tz, overrides)
    }
    allRows.push(...rows)
    // 范围可以是多站点+任意长日期区间，不像运单明细查询那样走 registerDataset 那道闸——
    // 这里必须单独检查，且在循环内尽早检查，超限后不用浪费后面站点的查询
    assertWithinDatasetLimit(allRows.length)
  }

  const supplierUnitIndex = buildSupplierUnitIndex(allStationConfigs)
  const scopes = supplierUnitsToScopes(supplierUnitIndex)

  const statsByScopeKey = aggregateDispatch24hByScopes({
    rows: allRows,
    stationCodes: [],
    rule: { kind: 'rolling24h' }, // 占位值：每行已带各自 windowRule，优先于这个参数
    scopes,
    priorityClientCodes,
  })

  const settlingCount = allRows.filter(
    (row) => !isDispatch24hTerminal(row, row.windowRule ?? { kind: 'rolling24h' }),
  ).length

  const supplierNameByScopeKey = new Map<string, string>()
  for (const [key, unit] of supplierUnitIndex.units) supplierNameByScopeKey.set(key, unit.supplierName)

  return { statsByScopeKey, supplierNameByScopeKey, missingDates: [...missingDates], settlingCount }
}
