import { Router, type Request, type Response } from 'express'
import type { AuthenticatedRequest } from '../auth/middleware'
import { checkInboundScanExportJobStatus, resolveInboundExportStationCode } from '../imile/inbound'
import {
  inboundCacheToday,
  beginInboundScanExport,
  commitInboundScanExport,
  enumerateDates,
  loadInboundScanCacheDays,
  loadInboundScanExportRecords,
  loadLatestInboundScanCacheDate,
} from '../imile/inboundScanCache'
import { loadPriceBook } from '../regionPackagePrices'
import { LEGACY_GLOBAL_SUPPLIER_REGION_CODE, listSupplierPushConfigs } from '../supplierPushConfigs'
import { fetchAbsPostcodePolygons } from '../vendorRegionMap/absPostcodePolygons'
import { fetchSuburbAreas, suburbKey } from '../vendorRegionMap/absSuburbPolygons'
import { aggregateVendorZipCells } from '../vendorRegionMap/aggregate'
import { backfillAreaSignalsInBackground, getCachedAreaSignals } from '../vendorRegionMap/osmAreaSignals'
import { aggregateVendorDailyVolume, type TrendDayInput } from '../vendorRegionMap/trendAggregate'
import { readImileTokenFromRequest } from './imileAuth'

export const vendorRegionMapRouter = Router()

const DATE_KEY_RE = /^\d{4}-\d{2}-\d{2}$/
const MAX_RANGE_DAYS = 31

function parseDateKey(raw: unknown): string | null {
  const value = String(raw ?? '').trim()
  if (!DATE_KEY_RE.test(value)) return null
  const [y, m, d] = value.split('-').map(Number)
  const dt = new Date(y, m - 1, d)
  if (dt.getFullYear() !== y || dt.getMonth() !== m - 1 || dt.getDate() !== d) return null
  return value
}

function diffDaysInclusive(start: string, end: string): number {
  const [sy, sm, sd] = start.split('-').map(Number)
  const [ey, em, ed] = end.split('-').map(Number)
  const startMs = Date.UTC(sy, sm - 1, sd)
  const endMs = Date.UTC(ey, em - 1, ed)
  return Math.floor((endMs - startMs) / 86_400_000) + 1
}

function resolveRegionCode(req: AuthenticatedRequest): string {
  return String(req.authUser?.regionCode ?? '').trim() || LEGACY_GLOBAL_SUPPLIER_REGION_CODE
}

function readToken(req: Request): { token: string; startDate: string; endDate: string } | { error: string } {
  const body = (req.body ?? {}) as { imileToken?: string; startDate?: string; endDate?: string }
  const token = readImileTokenFromRequest(req, body.imileToken)
  const startDate = parseDateKey(body.startDate)
  const endDate = parseDateKey(body.endDate)
  if (!token) return { error: '缺少 imileToken，请在全局设置中配置' }
  if (!startDate || !endDate) return { error: '请提供有效的 startDate / endDate（YYYY-MM-DD）' }
  if (startDate > endDate) return { error: '开始日期不能晚于结束日期' }
  return { token, startDate, endDate }
}

async function renderVendorRegionMap(input: {
  records: unknown[]
  regionCode: string
  startDate: string
  endDate: string
}) {
  const [configs, priceBook] = await Promise.all([
    listSupplierPushConfigs(input.regionCode),
    loadPriceBook(),
  ])
  const aggregated = aggregateVendorZipCells({
    records: input.records,
    configs,
    priceBook,
  })

  const zipTotals = new Map<string, number>()
  const zipStateByCode = new Map<string, string>()
  for (const cell of aggregated.cells) {
    zipTotals.set(cell.zipCode, (zipTotals.get(cell.zipCode) ?? 0) + cell.count)
    if (cell.state && !zipStateByCode.has(cell.zipCode)) zipStateByCode.set(cell.zipCode, cell.state)
  }

  // 邮区边界（兜底用）和郊区真实边界是两个独立的外部请求，互不依赖，并发拉。
  // 郊区请求从 cells 取——cells 覆盖了 routes 会用到的每一个 (邮区,郊区) 组合，一份请求两边都够用
  const suburbRequests = aggregated.cells
    .filter((cell) => cell.suburb)
    .map((cell) => ({ state: cell.state, suburb: cell.suburb }))
  const [polygons, suburbAreas] = await Promise.all([
    fetchAbsPostcodePolygons([...zipTotals.keys()]),
    fetchSuburbAreas(suburbRequests),
  ])
  const polygonByZip = new Map(polygons.map((item) => [item.zipCode, item.geometry]))
  const suburbAreaOf = (zipCode: string, suburb: string) => {
    const state = zipStateByCode.get(zipCode)
    return suburb && state ? suburbAreas.get(suburbKey(state, suburb)) : undefined
  }

  // 郊区质心比邮编中心点准得多——查得到就升级 cell 的坐标；查不到（拼写/缩写对不上 ABS 官方名等）
  // 保持邮编中心点兜底，不能因为一个郊区匹配不上就让这批票在地图上完全没有坐标
  const cellsWithGeo = aggregated.cells.map((cell) => {
    const area = suburbAreaOf(cell.zipCode, cell.suburb)
    return area ? { ...cell, lat: area.center[1], lng: area.center[0] } : cell
  })
  // 路由码同理，查不到就保持 null，前端回落到邮区/郊区中心点——不能因为一个郊区匹配不上就丢掉整条路由码
  const routesWithGeo = aggregated.routes.map((route) => {
    const area = suburbAreaOf(route.zipCode, route.suburb)
    return { ...route, lat: area ? area.center[1] : null, lng: area ? area.center[0] : null }
  })

  // 密度色块 / 柱体按「邮区+郊区」分组，不再是整个邮区共用一个大面——邮区常覆盖好几个郊区，
  // 密度分母用整个邮区面积会被没人住的地方稀释，色块形状也会盖住实际没有票量的地方
  const areaTotals = new Map<string, { zipCode: string; suburb: string; totalCount: number }>()
  for (const cell of cellsWithGeo) {
    const areaKey = `${cell.zipCode}\0${cell.suburb}`
    const existing = areaTotals.get(areaKey)
    if (existing) existing.totalCount += cell.count
    else areaTotals.set(areaKey, { zipCode: cell.zipCode, suburb: cell.suburb, totalCount: cell.count })
  }
  const zipRegionsBase = [...areaTotals.values()]
    .flatMap(({ zipCode, suburb, totalCount }) => {
      // 优先用郊区真实边界；查不到郊区边界（或本来就没有郊区文本）时退回整个邮编的边界
      const geometry = suburbAreaOf(zipCode, suburb)?.geometry ?? polygonByZip.get(zipCode)
      if (!geometry) return []
      return [{ zipCode, suburb, totalCount, geometry }]
    })
    .sort((a, b) => b.totalCount - a.totalCount || a.zipCode.localeCompare(b.zipCode))

  // 商业街/公寓信号：这次响应只读缓存（快），缺缓存的区域丢给后台异步回填，不卡这次请求——
  // 详见 osmAreaSignals.ts。缺信号的区域这次显示「—」，下次再查同一批邮区就有缓存了。
  const areaSignals = await getCachedAreaSignals(zipRegionsBase)
  backfillAreaSignalsInBackground(zipRegionsBase)
  const zipRegions = zipRegionsBase.map((region) => {
    const signal = areaSignals.get(`${region.zipCode}\0${region.suburb}`)
    return {
      ...region,
      commercialDensity: signal?.commercialDensity ?? null,
      apartmentRatio: signal?.apartmentRatio ?? null,
      commercialBuildingRatio: signal?.commercialBuildingRatio ?? null,
    }
  })

  const unmatchedNoGeo = cellsWithGeo.filter((cell) => cell.lat == null || cell.lng == null).length
  const renderedZipCodes = new Set(zipRegions.map((region) => region.zipCode))
  const missingPolygons = [...zipTotals.keys()].filter((zipCode) => !renderedZipCodes.has(zipCode))

  return {
    vendors: aggregated.vendors,
    cells: cellsWithGeo,
    routes: routesWithGeo,
    zipRegions,
    meta: {
      startDate: input.startDate,
      endDate: input.endDate,
      scanFetched: input.records.length,
      uniqueWaybills: aggregated.uniqueWaybills,
      matchedPackages: aggregated.matchedPackages,
      unmatchedNoZip: aggregated.unmatchedNoZip,
      unmatchedNoVendor: aggregated.unmatchedNoVendor,
      unmatchedNoGeo,
      unpricedPackages: aggregated.unpricedPackages,
      polygonCount: zipRegions.length,
      missingPolygons,
    },
  }
}

async function renderTrend(input: {
  regionCode: string
  startDate: string
  endDate: string
  stationCode: string
  dates: string[]
}) {
  const [cached, configs] = await Promise.all([
    loadInboundScanCacheDays(input.stationCode, input.dates),
    listSupplierPushConfigs(input.regionCode),
  ])
  const perDay: TrendDayInput[] = input.dates.map((date) => ({
    date,
    records: cached.get(date) ?? [],
  }))
  return aggregateVendorDailyVolume({
    perDay,
    configs,
    failedDates: [],
    lastDayPartial: input.endDate >= inboundCacheToday(),
    startDate: input.startDate,
    endDate: input.endDate,
  })
}

/** 当前 hubcode 站点最近一次到件缓存日的地图结果；只读缓存，不触发导出。 */
vendorRegionMapRouter.get('/latest-cached', async (req: Request, res: Response) => {
  try {
    const stationCode = resolveInboundExportStationCode()
    const dataDate = await loadLatestInboundScanCacheDate(stationCode)
    if (!dataDate) {
      res.json({ dataDate: null, result: null })
      return
    }
    const records = await loadInboundScanExportRecords(stationCode, [dataDate])
    if (!records) {
      res.json({ dataDate: null, result: null })
      return
    }
    const result = await renderVendorRegionMap({
      records,
      regionCode: resolveRegionCode(req as AuthenticatedRequest),
      startDate: dataDate,
      endDate: dataDate,
    })
    res.json({ dataDate, result })
  } catch (error) {
    res.status(500).json({ error: (error as Error).message || '读取最近到件缓存失败' })
  }
})

vendorRegionMapRouter.post('/aggregate', async (req: Request, res: Response) => {
  try {
    const parsed = readToken(req)
    if ('error' in parsed) {
      res.status(400).json({ error: parsed.error })
      return
    }
    if (parsed.startDate !== parsed.endDate) {
      res.status(400).json({ error: '地图只能查询一天' })
      return
    }

    const stationCode = resolveInboundExportStationCode()
    const begun = await beginInboundScanExport({
      imileToken: parsed.token,
      stationCode,
      dates: [parsed.startDate],
    })
    if (!begun.ok) {
      res.status(502).json({ error: begun.message, status: begun.status, rawText: begun.rawText })
      return
    }
    if (begun.mode === 'export') {
      res.json({
        done: false,
        jobId: begun.jobId,
        userCode: begun.userCode,
        stationCode,
        date: parsed.startDate,
        exportStart: begun.exportStart,
        exportEnd: begun.exportEnd,
      })
      return
    }

    const records = await loadInboundScanExportRecords(stationCode, [parsed.startDate])
    if (!records) {
      res.status(500).json({ error: '到件缓存缺失' })
      return
    }
    const result = await renderVendorRegionMap({
      records,
      regionCode: resolveRegionCode(req as AuthenticatedRequest),
      startDate: parsed.startDate,
      endDate: parsed.endDate,
    })
    res.json({ done: true, result })
  } catch (error) {
    res.status(500).json({ error: (error as Error).message || '供应商区域地图聚合失败' })
  }
})

vendorRegionMapRouter.post('/aggregate/status', async (req: Request, res: Response) => {
  try {
    const body = (req.body ?? {}) as { imileToken?: string; jobId?: string; userCode?: string }
    const token = readImileTokenFromRequest(req, body.imileToken)
    const jobId = String(body.jobId ?? '').trim()
    const userCode = String(body.userCode ?? '').trim()
    if (!token) {
      res.status(400).json({ error: '缺少 imileToken，请在全局设置中配置' })
      return
    }
    if (!jobId || !userCode) {
      res.status(400).json({ error: '缺少 jobId / userCode' })
      return
    }
    const status = await checkInboundScanExportJobStatus({ imileToken: token, jobId, userCode })
    if (!status.ok) {
      res.status(502).json({ error: status.message, status: status.status, rawText: status.rawText })
      return
    }
    res.json(
      status.done
        ? { done: true, outFilePath: status.outFilePath }
        : { done: false, outCount: status.outCount, totalCount: status.totalCount },
    )
  } catch (error) {
    res.status(500).json({ error: (error as Error).message || '到件扫描导出进度查询失败' })
  }
})

vendorRegionMapRouter.post('/aggregate/finish', async (req: Request, res: Response) => {
  try {
    const body = (req.body ?? {}) as {
      imileToken?: string
      outFilePath?: string
      stationCode?: string
      date?: string
      exportStart?: string
      exportEnd?: string
    }
    const token = readImileTokenFromRequest(req, body.imileToken)
    const outFilePath = String(body.outFilePath ?? '').trim()
    const stationCode = String(body.stationCode ?? '').trim()
    const date = parseDateKey(body.date)
    const exportStart = parseDateKey(body.exportStart)
    const exportEnd = parseDateKey(body.exportEnd)
    if (!token) {
      res.status(400).json({ error: '缺少 imileToken，请在全局设置中配置' })
      return
    }
    if (!outFilePath || !stationCode || !date || !exportStart || !exportEnd) {
      res.status(400).json({ error: '缺少导出结果参数' })
      return
    }

    const committed = await commitInboundScanExport({
      imileToken: token,
      stationCode,
      outFilePath,
      exportStart,
      exportEnd,
    })
    if (!committed.ok) {
      res.status(502).json({ error: committed.message, status: committed.status, rawText: committed.rawText })
      return
    }
    const records = await loadInboundScanExportRecords(stationCode, [date])
    if (!records) {
      res.status(500).json({ error: '到件缓存写入后仍缺这一天' })
      return
    }
    const result = await renderVendorRegionMap({
      records,
      regionCode: resolveRegionCode(req as AuthenticatedRequest),
      startDate: date,
      endDate: date,
    })
    res.json({ done: true, result, skipped: committed.skipped })
  } catch (error) {
    res.status(500).json({ error: (error as Error).message || '供应商区域地图聚合失败' })
  }
})

vendorRegionMapRouter.post('/trend', async (req: Request, res: Response) => {
  try {
    const parsed = readToken(req)
    if ('error' in parsed) {
      res.status(400).json({ error: parsed.error })
      return
    }
    if (diffDaysInclusive(parsed.startDate, parsed.endDate) > MAX_RANGE_DAYS) {
      res.status(400).json({ error: `日期区间不能超过 ${MAX_RANGE_DAYS} 天` })
      return
    }

    const stationCode = resolveInboundExportStationCode()
    const dates = enumerateDates(parsed.startDate, parsed.endDate)
    const begun = await beginInboundScanExport({
      imileToken: parsed.token,
      stationCode,
      dates,
    })
    if (!begun.ok) {
      res.status(502).json({ error: begun.message, status: begun.status, rawText: begun.rawText })
      return
    }
    if (begun.mode === 'export') {
      res.json({
        ready: false,
        jobId: begun.jobId,
        userCode: begun.userCode,
        stationCode,
        exportStart: begun.exportStart,
        exportEnd: begun.exportEnd,
        startDate: parsed.startDate,
        endDate: parsed.endDate,
      })
      return
    }

    const result = await renderTrend({
      regionCode: resolveRegionCode(req as AuthenticatedRequest),
      stationCode,
      dates,
      startDate: parsed.startDate,
      endDate: parsed.endDate,
    })
    res.json({ ready: true, result })
  } catch (error) {
    res.status(500).json({ error: (error as Error).message || '供应商货量趋势聚合失败' })
  }
})

vendorRegionMapRouter.post('/trend/finish', async (req: Request, res: Response) => {
  try {
    const body = (req.body ?? {}) as {
      imileToken?: string
      outFilePath?: string
      stationCode?: string
      exportStart?: string
      exportEnd?: string
      startDate?: string
      endDate?: string
    }
    const token = readImileTokenFromRequest(req, body.imileToken)
    const outFilePath = String(body.outFilePath ?? '').trim()
    const stationCode = String(body.stationCode ?? '').trim()
    const exportStart = parseDateKey(body.exportStart)
    const exportEnd = parseDateKey(body.exportEnd)
    const startDate = parseDateKey(body.startDate)
    const endDate = parseDateKey(body.endDate)
    if (!token) {
      res.status(400).json({ error: '缺少 imileToken，请在全局设置中配置' })
      return
    }
    if (!outFilePath || !stationCode || !exportStart || !exportEnd || !startDate || !endDate) {
      res.status(400).json({ error: '缺少导出结果参数' })
      return
    }
    if (diffDaysInclusive(startDate, endDate) > MAX_RANGE_DAYS) {
      res.status(400).json({ error: `日期区间不能超过 ${MAX_RANGE_DAYS} 天` })
      return
    }

    const committed = await commitInboundScanExport({
      imileToken: token,
      stationCode,
      outFilePath,
      exportStart,
      exportEnd,
    })
    if (!committed.ok) {
      res.status(502).json({ error: committed.message, status: committed.status, rawText: committed.rawText })
      return
    }
    const dates = enumerateDates(startDate, endDate)
    const cached = await loadInboundScanCacheDays(stationCode, dates)
    if (dates.some((date) => cached.get(date) == null)) {
      res.status(500).json({ error: '到件缓存写入后仍缺日期' })
      return
    }
    const result = await renderTrend({
      regionCode: resolveRegionCode(req as AuthenticatedRequest),
      stationCode,
      dates,
      startDate,
      endDate,
    })
    res.json({ ready: true, result, skipped: committed.skipped })
  } catch (error) {
    res.status(500).json({ error: (error as Error).message || '供应商货量趋势聚合失败' })
  }
})
