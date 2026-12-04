/**
 * 站点 + 日期的到件扫描行缓存。数据来自「下载表格」导出，不走分页 inbound/query。
 * 已结束的日期（含确认过的 0 条）直接复用；还没结束的日期每次主动查询都重新导出并覆盖。
 * 一天是否结束按澳大利亚珀斯的日历日判断：东边过了零点时，西边当天的扫描还在进来。
 */

import { and, desc, eq, inArray, lt } from 'drizzle-orm'
import { getDb, schema } from '../db'
import {
  createInboundScanExportJob,
  finishInboundScanExportJob,
  queryImileInboundScansExport,
  type InboundQueryError,
} from './inbound'
import type { ExportStepNotice } from './ipepExportJob'
import { runWithImileHubcode } from './shared'

export type InboundScanCacheRow = {
  waybillNo: string
  scanStation: string
  scanStationCode: string
  scanType: string
  clientCode: string
  deliveryStation: string
  consigneeZipCode: string
  consigneeCity: string
  consigneeProvince: string
  routeCode: string
  operator: string
  scanDate: string
}

export type InboundScanRouteInfo = { routeCode: string; clientCode: string }

const DATE_KEY_RE = /^\d{4}-\d{2}-\d{2}$/

function readText(raw: Record<string, unknown>, keys: string[]): string {
  for (const key of keys) {
    const value = raw[key]
    if (value == null) continue
    const text = String(value).trim()
    if (text) return text
  }
  return ''
}

export function inboundCacheToday(now = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Australia/Perth',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now)
}

export function enumerateDates(startDate: string, endDate: string): string[] {
  const [sy, sm, sd] = startDate.split('-').map(Number)
  const dates: string[] = []
  let cursor = Date.UTC(sy, sm - 1, sd)
  for (;;) {
    const dt = new Date(cursor)
    const key = `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`
    if (key > endDate) break
    dates.push(key)
    cursor += 86_400_000
  }
  return dates
}

function calendarDay(year: string, month: string, day: string): string | null {
  const y = Number(year)
  const m = Number(month)
  const d = Number(day)
  if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)) return null
  const dt = new Date(Date.UTC(y, m - 1, d))
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null
  const key = `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`
  return DATE_KEY_RE.test(key) ? key : null
}

export function scanDateToDay(scanDate: string): string | null {
  const text = scanDate.trim()
  const iso = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/.exec(text)
  if (iso) return calendarDay(iso[1], iso[2], iso[3])
  const cjk = /^(\d{4})年(\d{1,2})月(\d{1,2})日/.exec(text)
  if (cjk) return calendarDay(cjk[1], cjk[2], cjk[3])
  // 澳洲导出常见日/月/年。日小于等于 12 时和美式月/日分不清，按日/月（与分拣效率的解析顺序一致）。
  const dmy = /^(\d{1,2})\/(\d{1,2})\/(\d{4})/.exec(text)
  if (dmy) return calendarDay(dmy[3], dmy[2], dmy[1])
  return null
}

export function toInboundScanCacheRow(raw: Record<string, unknown>): InboundScanCacheRow | null {
  const waybillNo = readText(raw, ['waybillNo'])
  if (!waybillNo) return null
  return {
    waybillNo,
    scanStation: readText(raw, ['scanStation']),
    scanStationCode: readText(raw, ['scanStationCode']),
    scanType: readText(raw, ['scanType']),
    clientCode: readText(raw, ['clientCode']),
    deliveryStation: readText(raw, ['deliveryStation']),
    consigneeZipCode: readText(raw, ['consigneeZipCode']),
    consigneeCity: readText(raw, ['consigneeCity', 'city']),
    consigneeProvince: readText(raw, ['consigneeProvince']),
    routeCode: readText(raw, ['routeCode']),
    operator: readText(raw, ['operator']),
    scanDate: readText(raw, ['scanDate']),
  }
}

/** 导出里的 city 列还原给分拣效率；clientName 不进缓存，还原时留空。 */
export function cacheRowToExportRecord(row: InboundScanCacheRow): Record<string, string> {
  return {
    waybillNo: row.waybillNo,
    scanStation: row.scanStation,
    scanStationCode: row.scanStationCode,
    scanType: row.scanType,
    clientCode: row.clientCode,
    deliveryStation: row.deliveryStation,
    consigneeZipCode: row.consigneeZipCode,
    consigneeCity: row.consigneeCity,
    city: row.consigneeCity,
    consigneeProvince: row.consigneeProvince,
    routeCode: row.routeCode,
    operator: row.operator,
    scanDate: row.scanDate,
    clientName: '',
  }
}

export function bucketInboundScanExport(input: {
  records: Record<string, string>[]
  startDate: string
  endDate: string
}): { byDate: Map<string, InboundScanCacheRow[]>; skipped: number } {
  const byDate = new Map<string, InboundScanCacheRow[]>()
  for (const date of enumerateDates(input.startDate, input.endDate)) byDate.set(date, [])
  let skipped = 0
  for (const raw of input.records) {
    const row = toInboundScanCacheRow(raw)
    const day = row ? scanDateToDay(row.scanDate) : null
    if (!row || !day || !byDate.has(day)) {
      skipped += 1
      continue
    }
    byDate.get(day)!.push(row)
  }
  return { byDate, skipped }
}

/** 文件里有行，但一行都没落到导出区间。这时不能把这些日期写成确认过的 0 条。 */
export function inboundScanExportUnreadable(recordCount: number, skipped: number): boolean {
  return recordCount > 0 && skipped === recordCount
}

/** 只保留这次允许覆盖的日期。导出区间里已经缓存好的天不在这里面。 */
export function selectCacheDaysToWrite(
  byDate: Map<string, InboundScanCacheRow[]>,
  writeDates: readonly string[],
): Map<string, InboundScanCacheRow[]> {
  const allow = new Set(writeDates)
  const out = new Map<string, InboundScanCacheRow[]>()
  for (const [date, rows] of byDate) {
    if (allow.has(date)) out.set(date, rows)
  }
  return out
}

/** 刚写入的当天缓存在这段时间内可以复用，避免同一次操作里地图和日均各导一遍。 */
export const TODAY_CACHE_REUSE_MS = 2 * 60 * 1000

/** 已结束日期只有库里没有行才算缺失。空数组是确认过的 0 条。当天默认缺失，刚写入的除外。 */
export function missingInboundScanDates(input: {
  dates: string[]
  cached: Map<string, InboundScanCacheRow[] | null>
  today: string
  freshToday?: ReadonlySet<string>
}): string[] {
  return input.dates.filter((date) => {
    if (date === input.today && input.freshToday?.has(date)) return false
    return date >= input.today || input.cached.get(date) == null
  })
}

/** 同一运单保留先出现的非空路由码 / 商家编码；前面是空的，用后面的补上。 */
export function waybillIndexFromScanRows(rows: InboundScanCacheRow[]): {
  waybillNos: string[]
  routeInfoByNo: Map<string, InboundScanRouteInfo>
} {
  const routeInfoByNo = new Map<string, InboundScanRouteInfo>()
  const waybillNos: string[] = []
  for (const row of rows) {
    const waybillNo = row.waybillNo.trim()
    if (!waybillNo) continue
    const routeCode = row.routeCode.trim()
    const clientCode = row.clientCode.trim()
    const existing = routeInfoByNo.get(waybillNo)
    if (!existing) {
      routeInfoByNo.set(waybillNo, { routeCode, clientCode })
      waybillNos.push(waybillNo)
      continue
    }
    if (!existing.routeCode && routeCode) existing.routeCode = routeCode
    if (!existing.clientCode && clientCode) existing.clientCode = clientCode
  }
  return { waybillNos, routeInfoByNo }
}

function readStoredRows(raw: unknown): InboundScanCacheRow[] {
  if (!Array.isArray(raw)) return []
  const rows: InboundScanCacheRow[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const row = toInboundScanCacheRow(item as Record<string, unknown>)
    if (row) rows.push(row)
  }
  return rows
}

/** 没有行返回 null；有行（含 0 条）返回数组。 */
async function loadFreshToday(stationCode: string, dates: string[], today: string): Promise<Set<string>> {
  if (!dates.includes(today)) return new Set()
  const db = getDb()
  const rows = await db
    .select({ fetchedAt: schema.stationInboundScanCache.fetchedAt })
    .from(schema.stationInboundScanCache)
    .where(
      and(
        eq(schema.stationInboundScanCache.stationCode, stationCode),
        eq(schema.stationInboundScanCache.dataDate, today),
      ),
    )
    .limit(1)
  const fetchedAt = rows[0]?.fetchedAt
  if (!fetchedAt || Date.now() - fetchedAt.getTime() > TODAY_CACHE_REUSE_MS) return new Set()
  return new Set([today])
}

export async function loadInboundScanCacheDay(
  stationCode: string,
  dataDate: string,
): Promise<InboundScanCacheRow[] | null> {
  const loaded = await loadInboundScanCacheDays(stationCode, [dataDate])
  return loaded.get(dataDate) ?? null
}

/** 该站点缓存里最新的业务日；没有行返回 null。 */
export async function loadLatestInboundScanCacheDate(stationCode: string): Promise<string | null> {
  const db = getDb()
  const rows = await db
    .select({ dataDate: schema.stationInboundScanCache.dataDate })
    .from(schema.stationInboundScanCache)
    .where(eq(schema.stationInboundScanCache.stationCode, stationCode))
    .orderBy(desc(schema.stationInboundScanCache.dataDate))
    .limit(1)
  return rows[0]?.dataDate ?? null
}

export async function loadInboundScanCacheDays(
  stationCode: string,
  dates: string[],
): Promise<Map<string, InboundScanCacheRow[] | null>> {
  const out = new Map<string, InboundScanCacheRow[] | null>(dates.map((date) => [date, null]))
  if (!dates.length) return out
  const db = getDb()
  const rows = await db
    .select({
      dataDate: schema.stationInboundScanCache.dataDate,
      records: schema.stationInboundScanCache.records,
    })
    .from(schema.stationInboundScanCache)
    .where(
      and(
        eq(schema.stationInboundScanCache.stationCode, stationCode),
        inArray(schema.stationInboundScanCache.dataDate, dates),
      ),
    )
  for (const row of rows) out.set(row.dataDate, readStoredRows(row.records))
  return out
}

export async function saveInboundScanCacheDays(
  stationCode: string,
  byDate: Map<string, InboundScanCacheRow[]>,
): Promise<void> {
  if (byDate.size === 0) return
  const db = getDb()
  const now = new Date()
  for (const [dataDate, records] of byDate) {
    await db
      .insert(schema.stationInboundScanCache)
      .values({
        stationCode,
        dataDate,
        records,
        recordCount: records.length,
        fetchedAt: now,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: [schema.stationInboundScanCache.stationCode, schema.stationInboundScanCache.dataDate],
        set: {
          records,
          recordCount: records.length,
          fetchedAt: now,
          updatedAt: now,
        },
      })
  }
}

export async function purgeOldInboundScanCache(cutoffDate: string): Promise<number> {
  const db = getDb()
  const deleted = await db
    .delete(schema.stationInboundScanCache)
    .where(lt(schema.stationInboundScanCache.dataDate, cutoffDate))
    .returning({ stationCode: schema.stationInboundScanCache.stationCode })
  return deleted.length
}

export async function loadInboundScanExportRecords(
  stationCode: string,
  dates: string[],
): Promise<Record<string, string>[] | null> {
  const cached = await loadInboundScanCacheDays(stationCode, dates)
  if (dates.some((date) => cached.get(date) == null)) return null
  const records: Record<string, string>[] = []
  for (const date of dates) {
    for (const row of cached.get(date) ?? []) records.push(cacheRowToExportRecord(row))
  }
  return records
}

export async function fetchAndStoreInboundScanDays(input: {
  imileToken: string
  stationCode: string
  startDate: string
  endDate: string
  /** 只覆盖这些日期。区间里已经缓存好的天不要传进来。 */
  writeDates: string[]
  onStep?: (notice: ExportStepNotice) => void | Promise<void>
  shouldAbort?: () => boolean | Promise<boolean>
}): Promise<{ ok: true; skipped: number } | InboundQueryError> {
  const result = await runWithImileHubcode(input.stationCode, () =>
    queryImileInboundScansExport({
      imileToken: input.imileToken,
      startTime: `${input.startDate} 00:00:00`,
      endTime: `${input.endDate} 23:59:59`,
      onStep: input.onStep,
      shouldAbort: input.shouldAbort,
    }),
  )
  if (!result.ok) return result
  return storeInboundScanExport({
    stationCode: input.stationCode,
    records: result.records,
    startDate: input.startDate,
    endDate: input.endDate,
    writeDates: input.writeDates,
  })
}

export async function storeInboundScanExport(input: {
  stationCode: string
  records: Record<string, string>[]
  startDate: string
  endDate: string
  writeDates: string[]
}): Promise<{ ok: true; skipped: number } | InboundQueryError> {
  const bucketed = bucketInboundScanExport({
    records: input.records,
    startDate: input.startDate,
    endDate: input.endDate,
  })
  if (bucketed.skipped > 0) {
    console.warn(
      `[inbound-scan-cache] station=${input.stationCode} ${input.startDate}..${input.endDate} skipped=${bucketed.skipped}`,
    )
  }
  if (inboundScanExportUnreadable(input.records.length, bucketed.skipped)) {
    return {
      ok: false,
      status: 502,
      message: '到件导出有数据，但扫描时间无法归到查询日期上，未写入缓存',
    }
  }
  await saveInboundScanCacheDays(input.stationCode, selectCacheDaysToWrite(bucketed.byDate, input.writeDates))
  return { ok: true, skipped: bucketed.skipped }
}

export async function beginInboundScanExport(input: {
  imileToken: string
  stationCode: string
  dates: string[]
}): Promise<
  | { ok: true; mode: 'cached' }
  | {
      ok: true
      mode: 'export'
      jobId: string
      userCode: string
      exportStart: string
      exportEnd: string
    }
  | InboundQueryError
> {
  const today = inboundCacheToday()
  const cached = await loadInboundScanCacheDays(input.stationCode, input.dates)
  const freshToday = await loadFreshToday(input.stationCode, input.dates, today)
  const missing = missingInboundScanDates({ dates: input.dates, cached, today, freshToday })
  if (missing.length === 0) return { ok: true, mode: 'cached' }
  const exportStart = missing[0]!
  const exportEnd = missing[missing.length - 1]!
  const created = await runWithImileHubcode(input.stationCode, () =>
    createInboundScanExportJob({
      imileToken: input.imileToken,
      startTime: `${exportStart} 00:00:00`,
      endTime: `${exportEnd} 23:59:59`,
    }),
  )
  if (!created.ok) return created
  return {
    ok: true,
    mode: 'export',
    jobId: created.jobId,
    userCode: created.userCode,
    exportStart,
    exportEnd,
  }
}

export async function commitInboundScanExport(input: {
  imileToken: string
  stationCode: string
  outFilePath: string
  exportStart: string
  exportEnd: string
}): Promise<{ ok: true; skipped: number } | InboundQueryError> {
  const finished = await finishInboundScanExportJob({
    imileToken: input.imileToken,
    outFilePath: input.outFilePath,
  })
  if (!finished.ok) return finished
  // 导出窗口是「第一天缺失到最后一天缺失」，中间可能夹着已经缓存好的日期。只覆盖当前仍缺失的天。
  const dates = enumerateDates(input.exportStart, input.exportEnd)
  const today = inboundCacheToday()
  const cached = await loadInboundScanCacheDays(input.stationCode, dates)
  const freshToday = await loadFreshToday(input.stationCode, dates, today)
  const writeDates = missingInboundScanDates({ dates, cached, today, freshToday })
  return storeInboundScanExport({
    stationCode: input.stationCode,
    records: finished.records,
    startDate: input.exportStart,
    endDate: input.exportEnd,
    writeDates,
  })
}
