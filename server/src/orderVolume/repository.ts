/**
 * 下单量监控的配置与日聚合读写。
 * 表里只有最细粒度（站点×日×商家×路由码×邮编），日/周/月与维度汇总在查询时 GROUP BY。
 */
import { and, desc, eq, inArray, sql } from 'drizzle-orm'
import { getDb, schema } from '../db'
import type { OrderVolumeConfig } from '../db/schema'
import type { OrderVolumeAggRow } from './aggregate'
import { buildHealth, HEALTH_WEEKS } from './health'
import { addDays, completePeriods, listDates } from './periods'
import { LEGACY_GLOBAL_SUPPLIER_REGION_CODE } from '../supplierPushConfigs'

/** 路由码/邮编明细保留半年；更早的压缩成「站点×日×商家」保留两年（要能看去年同期） */
export const ORDER_VOLUME_RETENTION_DAYS = 180
export const ORDER_VOLUME_SUMMARY_RETENTION_DAYS = 730
const INSERT_CHUNK = 1000

// ── 配置 ────────────────────────────────────────────────────────────────

/** 同州共享；global/空是历史兜底；超管看全部（与 dispatchPerformance 同一套规则） */
function regionVisible(configRegion: string, userRegion: string | null, isSuperAdmin: boolean): boolean {
  if (isSuperAdmin) return true
  const r = configRegion.trim()
  return r === '' || r === LEGACY_GLOBAL_SUPPLIER_REGION_CODE || r === (userRegion ?? '')
}

export async function listOrderVolumeConfigs(userRegion: string | null, isSuperAdmin: boolean): Promise<OrderVolumeConfig[]> {
  const rows = await getDb().select().from(schema.orderVolumeConfigs).orderBy(schema.orderVolumeConfigs.stationCode)
  return rows.filter((r) => regionVisible(r.regionCode, userRegion, isSuperAdmin))
}

export async function listEnabledOrderVolumeConfigs(): Promise<OrderVolumeConfig[]> {
  return getDb().select().from(schema.orderVolumeConfigs).where(eq(schema.orderVolumeConfigs.isEnabled, true))
}

export async function findOrderVolumeConfig(id: string): Promise<OrderVolumeConfig | null> {
  const [row] = await getDb().select().from(schema.orderVolumeConfigs).where(eq(schema.orderVolumeConfigs.id, id)).limit(1)
  return row ?? null
}

export async function findOrderVolumeConfigByStation(stationCode: string): Promise<OrderVolumeConfig | null> {
  const [row] = await getDb().select().from(schema.orderVolumeConfigs).where(eq(schema.orderVolumeConfigs.stationCode, stationCode)).limit(1)
  return row ?? null
}

/** 勾选的站点整体覆盖：新增缺的、保留已有的（保住 created_by）；不在勾选里的删除（数据保留到过期清理）。 */
export async function saveOrderVolumeStations(input: {
  stations: { code: string; name: string }[]
  regionCode: string
  userId: string | null
  /** 只在这些已有配置范围内允许删除（调用方已按权限过滤） */
  removableStationCodes: string[]
}): Promise<void> {
  const db = getDb()
  const wanted = new Set(input.stations.map((s) => s.code))
  const toRemove = input.removableStationCodes.filter((c) => !wanted.has(c))
  await db.transaction(async (tx) => {
    if (toRemove.length > 0) {
      await tx.delete(schema.orderVolumeConfigs).where(inArray(schema.orderVolumeConfigs.stationCode, toRemove))
    }
    if (input.stations.length > 0) {
      await tx
        .insert(schema.orderVolumeConfigs)
        .values(
          input.stations.map((s) => ({
            stationCode: s.code,
            stationName: s.name,
            regionCode: input.regionCode,
            createdBy: input.userId,
            updatedBy: input.userId,
          })),
        )
        .onConflictDoUpdate({
          target: schema.orderVolumeConfigs.stationCode,
          set: { stationName: sql`excluded.station_name`, updatedBy: input.userId, updatedAt: sql`now()` },
        })
    }
  })
}

// ── 日聚合写入 ──────────────────────────────────────────────────────────

/** 覆盖某站点某天：先删后插放同一事务，重跑不会叠加，也不会残留上次多出来的组合。 */
export async function replaceOrderVolumeDay(
  stationCode: string,
  statDate: string,
  rows: OrderVolumeAggRow[],
  detailRows: number,
): Promise<void> {
  await getDb().transaction(async (tx) => {
    await tx
      .delete(schema.orderVolumeDaily)
      .where(and(eq(schema.orderVolumeDaily.stationCode, stationCode), eq(schema.orderVolumeDaily.statDate, statDate)))
    for (let i = 0; i < rows.length; i += INSERT_CHUNK) {
      await tx
        .insert(schema.orderVolumeDaily)
        .values(rows.slice(i, i + INSERT_CHUNK).map((r) => ({ stationCode, statDate, ...r })))
    }
    await tx
      .insert(schema.orderVolumePulls)
      .values({ stationCode, statDate, detailRows })
      .onConflictDoUpdate({
        target: [schema.orderVolumePulls.stationCode, schema.orderVolumePulls.statDate],
        set: { detailRows, pulledAt: sql`now()` },
      })
  })
}

// ── 趋势查询 ────────────────────────────────────────────────────────────

export type TrendGrain = 'day' | 'week' | 'month'
export type TrendDim = 'total' | 'client' | 'route' | 'zip'

export type TrendPoint = { period: string; key: string; label: string; waybills: number; pieces: number }

export type TrendResult = {
  /** 实际展示的期（不完整的已剔除） */
  periods: string[]
  excluded: string[]
  missingDates: string[]
  /** 维度值（按区间内合计降序，TopN 之外并入「其他」放最后） */
  series: { key: string; label: string; waybills: number; pieces: number }[]
  points: TrendPoint[]
}

export const OTHER_KEY = '__other__'

export async function queryOrderVolumeTrend(input: {
  stationCodes: string[]
  startDate: string
  endDate: string
  grain: TrendGrain
  dim: TrendDim
  topN: number
  /** 在维度之外再按商家过滤（可多选，如「Temu 的邮编分布」）；不传=全部商家 */
  clientCodes?: string[]
}): Promise<TrendResult> {
  if (input.stationCodes.length === 0) return { periods: [], excluded: [], missingDates: [], series: [], points: [] }
  const t = schema.orderVolumeDaily
  const d = sql`${t.statDate}::date`
  const period =
    input.grain === 'day'
      ? sql<string>`${t.statDate}`
      : input.grain === 'week'
        ? sql<string>`to_char(date_trunc('week', ${d}), 'YYYY-MM-DD')`
        : sql<string>`to_char(date_trunc('month', ${d}), 'YYYY-MM-DD')`
  const keyCol = input.dim === 'client' ? t.clientCode : input.dim === 'route' ? t.routeCode : input.dim === 'zip' ? t.zipCode : null
  const key = keyCol ? sql<string>`${keyCol}` : sql<string>`'ALL'`
  const label =
    input.dim === 'client'
      ? sql<string>`max(${t.clientName})`
      : input.dim === 'total'
        ? sql<string>`'全部'`
        : sql<string>`max(${keyCol!})`

  const where = and(
    inArray(t.stationCode, input.stationCodes),
    sql`${t.statDate} >= ${input.startDate}`,
    sql`${t.statDate} <= ${input.endDate}`,
    input.clientCodes?.length ? inArray(t.clientCode, input.clientCodes) : undefined,
  )

  const rows = await getDb()
    .select({
      period,
      key,
      label,
      waybills: sql<number>`sum(${t.waybillCount})::int`,
      pieces: sql<number>`sum(${t.pieceCount})::int`,
    })
    .from(t)
    .where(where)
    // total 维度的 key 是常量，Postgres 不允许把字符串常量放进 GROUP BY
    .groupBy(...(keyCol ? [period, key] : [period]))
  const complete = await completeDates(input.stationCodes, input.startDate, input.endDate)
  const span = completePeriods(input.grain, input.startDate, input.endDate, complete)
  const shown = new Set(span.periods)
  return { ...span, ...foldTopN(rows.filter((r) => shown.has(r.period)), input.topN) }
}

/**
 * 区间内「所选站点全部拉到数据」的日期。导出 0 行按没拉到处理。
 * ponytail: 站点真的整天 0 单会被当成缺数据；DC 站点基本不会出现。
 */
export async function completeDates(stationCodes: string[], startDate: string, endDate: string): Promise<Set<string>> {
  const t = schema.orderVolumePulls
  const rows = await getDb()
    .select({ d: t.statDate })
    .from(t)
    .where(and(inArray(t.stationCode, stationCodes), sql`${t.statDate} >= ${startDate}`, sql`${t.statDate} <= ${endDate}`, sql`${t.detailRows} > 0`))
    .groupBy(t.statDate)
    .having(sql`count(*) = ${new Set(stationCodes).size}`)
  return new Set(rows.map((r) => r.d))
}

// ── 商家健康 ────────────────────────────────────────────────────────────

export async function queryOrderVolumeHealth(stationCodes: string[]) {
  if (stationCodes.length === 0) return { asOf: null, needFrom: null, health: null }
  const pulls = schema.orderVolumePulls
  // 最近一个全部站点都有数据的日子
  const [latest] = await getDb()
    .select({ d: pulls.statDate })
    .from(pulls)
    .where(and(inArray(pulls.stationCode, stationCodes), sql`${pulls.detailRows} > 0`))
    .groupBy(pulls.statDate)
    .having(sql`count(*) = ${new Set(stationCodes).size}`)
    .orderBy(desc(pulls.statDate))
    .limit(1)
  if (!latest) return { asOf: null, needFrom: null, health: null }

  const asOf = latest.d
  const from = addDays(asOf, -(HEALTH_WEEKS * 7 - 1))
  const complete = await completeDates(stationCodes, from, asOf)
  const validWeeks = Array.from({ length: HEALTH_WEEKS }, (_, i) =>
    listDates(addDays(asOf, -7 * i - 6), addDays(asOf, -7 * i)).every((d) => complete.has(d)),
  )
  const t = schema.orderVolumeDaily
  const rows = await getDb()
    .select({
      clientCode: t.clientCode,
      zipCode: t.zipCode,
      week: sql<number>`(${asOf}::date - ${t.statDate}::date) / 7`,
      clientName: sql<string>`max(${t.clientName})`,
      waybills: sql<number>`sum(${t.waybillCount})::int`,
    })
    .from(t)
    .where(and(inArray(t.stationCode, stationCodes), sql`${t.statDate} >= ${from}`, sql`${t.statDate} <= ${asOf}`))
    // week 带绑定参数，按列序号分组（重复写表达式 Postgres 会认为是两个不同的表达式）
    .groupBy(t.clientCode, t.zipCode, sql`3`)
  return { asOf, needFrom: from, health: buildHealth(rows, validWeeks) }
}

/** 纯函数：按区间合计取 TopN，其余并入「其他」。单测覆盖。 */
export function foldTopN(rows: TrendPoint[], topN: number): Pick<TrendResult, 'series' | 'points'> {
  const totals = new Map<string, { key: string; label: string; waybills: number; pieces: number }>()
  for (const r of rows) {
    const acc = totals.get(r.key) ?? { key: r.key, label: r.label || r.key || '（空）', waybills: 0, pieces: 0 }
    acc.waybills += r.waybills
    acc.pieces += r.pieces
    totals.set(r.key, acc)
  }
  const sorted = [...totals.values()].sort((a, b) => b.waybills - a.waybills)
  const keep = new Set(sorted.slice(0, topN).map((s) => s.key))
  const rest = sorted.slice(topN)
  const series = sorted.slice(0, topN)
  if (rest.length > 0) {
    series.push({
      key: OTHER_KEY,
      label: `其他（${rest.length}）`,
      waybills: rest.reduce((n, s) => n + s.waybills, 0),
      pieces: rest.reduce((n, s) => n + s.pieces, 0),
    })
  }
  const merged = new Map<string, TrendPoint>()
  for (const r of rows) {
    const k = keep.has(r.key) ? r.key : OTHER_KEY
    const id = `${r.period}\u0000${k}`
    const acc = merged.get(id)
    if (acc) {
      acc.waybills += r.waybills
      acc.pieces += r.pieces
    } else {
      merged.set(id, {
        period: r.period,
        key: k,
        label: k === OTHER_KEY ? '其他' : (totals.get(k)?.label ?? k),
        waybills: r.waybills,
        pieces: r.pieces,
      })
    }
  }
  return { series, points: [...merged.values()].sort((a, b) => a.period.localeCompare(b.period)) }
}

/** 商家下拉：区间内有单的商家（code+name），按单量降序 */
export async function listOrderVolumeClients(stationCodes: string[], startDate: string, endDate: string) {
  if (stationCodes.length === 0) return []
  const t = schema.orderVolumeDaily
  return getDb()
    .select({ clientCode: t.clientCode, clientName: sql<string>`max(${t.clientName})` })
    .from(t)
    .where(and(inArray(t.stationCode, stationCodes), sql`${t.statDate} >= ${startDate}`, sql`${t.statDate} <= ${endDate}`))
    .groupBy(t.clientCode)
    .orderBy(desc(sql`sum(${t.waybillCount})`))
    .limit(200)
}

/** 各站点已有数据的最新日期，供页面提示「数据更新到哪天」 */
export async function latestOrderVolumeDates(stationCodes: string[]): Promise<Record<string, string>> {
  if (stationCodes.length === 0) return {}
  const t = schema.orderVolumeDaily
  const rows = await getDb()
    .select({ stationCode: t.stationCode, d: sql<string>`max(${t.statDate})` })
    .from(t)
    .where(inArray(t.stationCode, stationCodes))
    .groupBy(t.stationCode)
  return Object.fromEntries(rows.map((r) => [r.stationCode, r.d]))
}

/** 返回处理掉的明细行数（压缩 + 过期删除） */
export async function purgeOldOrderVolume(): Promise<number> {
  const cutoff = (days: number) => new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString().slice(0, 10)
  const db = getDb()
  const expire = cutoff(ORDER_VOLUME_SUMMARY_RETENTION_DAYS)
  const deleted = await db
    .delete(schema.orderVolumeDaily)
    .where(sql`${schema.orderVolumeDaily.statDate} < ${expire}`)
    .returning({ id: schema.orderVolumeDaily.id })
  await db.delete(schema.orderVolumePulls).where(sql`${schema.orderVolumePulls.statDate} < ${expire}`)

  // 单条语句内删明细、写汇总，不会出现删了没写上的中间态
  const rolled = await db.execute(sql`
    WITH gone AS (
      DELETE FROM order_volume_daily
      WHERE stat_date < ${cutoff(ORDER_VOLUME_RETENTION_DAYS)} AND (route_code <> '' OR zip_code <> '')
      RETURNING *
    ), ins AS (
      INSERT INTO order_volume_daily AS t (station_code, stat_date, client_code, client_name, waybill_count, piece_count)
      SELECT station_code, stat_date, client_code, max(client_name), sum(waybill_count)::int, sum(piece_count)::int
      FROM gone GROUP BY station_code, stat_date, client_code
      ON CONFLICT (station_code, stat_date, client_code, route_code, zip_code)
      DO UPDATE SET waybill_count = t.waybill_count + excluded.waybill_count, piece_count = t.piece_count + excluded.piece_count
    )
    SELECT count(*)::int AS n FROM gone
  `)
  return deleted.length + Number((rolled[0] as { n?: number } | undefined)?.n ?? 0)
}
