import { Router, type Request, type Response } from 'express'
import type { AuthenticatedRequest } from '../auth/middleware'
import { resolveEnqueueRegionCode, sendJobAccessDenied } from '../jobs/access'
import { ORDER_VOLUME_BACKFILL_JOB_TYPE } from '../jobs/handlers'
import { enqueueJob, listJobs } from '../jobs/queue'
import { toPublicJob } from '../jobs/types'
import {
  findOrderVolumeConfigByStation,
  latestOrderVolumeDates,
  listOrderVolumeClients,
  listOrderVolumeConfigs,
  queryOrderVolumeTrend,
  saveOrderVolumeStations,
  type TrendDim,
  type TrendGrain,
} from '../orderVolume/repository'
import { fetchDcStations } from '../orderVolume/stations'
import { SUPER_ADMIN_ROLE } from '../permissions/registry'
import { LEGACY_GLOBAL_SUPPLIER_REGION_CODE } from '../supplierPushConfigs'
import { readImileTokenFromRequest } from './imileAuth'

export const orderVolumeRouter = Router()

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const MAX_QUERY_DAYS = 366
const MAX_BACKFILL_DAYS = 31

function parseDate(raw: unknown): string | null {
  const v = String(raw ?? '').trim()
  if (!DATE_RE.test(v)) return null
  return Number.isNaN(Date.parse(`${v}T00:00:00Z`)) ? null : v
}

function daysInclusive(a: string, b: string): number {
  return Math.floor((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000) + 1
}

function parseRange(src: Record<string, unknown>, maxDays: number): { startDate: string; endDate: string } | { error: string } {
  const startDate = parseDate(src.startDate)
  const endDate = parseDate(src.endDate)
  if (!startDate || !endDate) return { error: '日期格式应为 YYYY-MM-DD' }
  if (startDate > endDate) return { error: '开始日期不能晚于结束日期' }
  const days = daysInclusive(startDate, endDate)
  if (days > maxDays) return { error: `区间最多 ${maxDays} 天，当前 ${days} 天` }
  return { startDate, endDate }
}

function userRegion(req: Request): string {
  return String((req as AuthenticatedRequest).authUser?.regionCode ?? '').trim() || LEGACY_GLOBAL_SUPPLIER_REGION_CODE
}
const isSuperAdmin = (req: Request) => (req as AuthenticatedRequest).authUser?.role === SUPER_ADMIN_ROLE
const userId = (req: Request) => (req as AuthenticatedRequest).authUser?.id ?? null

/** 当前账号可见的站点配置（同州共享，超管全部） */
const visibleConfigs = (req: Request) => listOrderVolumeConfigs(userRegion(req), isSuperAdmin(req))

orderVolumeRouter.get('/stations', async (req: Request, res: Response) => {
  const token = readImileTokenFromRequest(req)
  if (!token) return res.status(400).json({ ok: false, error: '缺少 iMile token' })
  const result = await fetchDcStations(token, typeof req.query.country === 'string' ? req.query.country : undefined)
  if (!result.ok) return res.status(502).json({ ok: false, error: result.message })
  return res.json({ ok: true, data: result.data })
})

orderVolumeRouter.get('/configs', async (req: Request, res: Response) => {
  try {
    const configs = await visibleConfigs(req)
    const latest = await latestOrderVolumeDates(configs.map((c) => c.stationCode))
    return res.json({ configs: configs.map((c) => ({ ...c, latestDate: latest[c.stationCode] ?? null })) })
  } catch (err) {
    console.error('[order-volume] 配置查询失败:', err)
    return res.status(500).json({ error: '查询失败' })
  }
})

/** 配置页只有一个「站点」多选：提交的是勾选后的完整站点集合 */
orderVolumeRouter.put('/configs', async (req: Request, res: Response) => {
  const raw = (req.body as { stations?: unknown } | undefined)?.stations
  if (!Array.isArray(raw)) return res.status(400).json({ error: 'stations 应为数组' })
  const stations = raw
    .map((s) => ({ code: String((s as { code?: unknown })?.code ?? '').trim(), name: String((s as { name?: unknown })?.name ?? '').trim() }))
    .filter((s) => s.code)
  try {
    const existing = await visibleConfigs(req)
    await saveOrderVolumeStations({
      stations,
      regionCode: userRegion(req),
      userId: userId(req),
      removableStationCodes: existing.map((c) => c.stationCode),
    })
    return res.json({ ok: true })
  } catch (err) {
    console.error('[order-volume] 保存配置失败:', err)
    return res.status(500).json({ error: '保存失败' })
  }
})

orderVolumeRouter.get('/trend', async (req: Request, res: Response) => {
  const range = parseRange(req.query, MAX_QUERY_DAYS)
  if ('error' in range) return res.status(400).json({ error: range.error })
  const grain = String(req.query.grain ?? 'day') as TrendGrain
  const dim = String(req.query.dim ?? 'total') as TrendDim
  if (!['day', 'week', 'month'].includes(grain)) return res.status(400).json({ error: 'grain 非法' })
  if (!['total', 'client', 'route', 'zip'].includes(dim)) return res.status(400).json({ error: 'dim 非法' })
  const clientCodes = String(req.query.clientCodes ?? '').split(',').map((s) => s.trim()).filter(Boolean)
  // 默认单量前 10；按商家维度且勾选了商家时，勾几个就展示几条（上限 50）
  const topN = Math.min(Math.max(dim === 'client' ? clientCodes.length : 0, Number(req.query.topN) || 10), 50)
  try {
    const visible = (await visibleConfigs(req)).map((c) => c.stationCode)
    const wanted = String(req.query.stations ?? '').split(',').map((s) => s.trim()).filter(Boolean)
    const stationCodes = wanted.length ? wanted.filter((c) => visible.includes(c)) : visible
    const [trend, clients] = await Promise.all([
      queryOrderVolumeTrend({ stationCodes, ...range, grain, dim, topN, clientCodes }),
      listOrderVolumeClients(stationCodes, range.startDate, range.endDate),
    ])
    return res.json({ ...trend, clients })
  } catch (err) {
    console.error('[order-volume] 趋势查询失败:', err)
    return res.status(500).json({ error: '查询失败' })
  }
})

/** 补数：入队由 worker 串行执行；同站点已有排队/执行中的任务则复用 */
orderVolumeRouter.post('/backfill', async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as Record<string, unknown>
  const stationCode = String(body.stationCode ?? '').trim()
  const range = parseRange(body, MAX_BACKFILL_DAYS)
  if (!stationCode) return res.status(400).json({ error: '请选择站点' })
  if ('error' in range) return res.status(400).json({ error: range.error })
  try {
    const cfg = await findOrderVolumeConfigByStation(stationCode)
    const visible = (await visibleConfigs(req)).some((c) => c.stationCode === stationCode)
    if (!cfg || !visible) return res.status(404).json({ error: '站点未配置或无权访问' })

    const { rows } = await listJobs({ type: ORDER_VOLUME_BACKFILL_JOB_TYPE, limit: 100 })
    const running = rows.find(
      (r) => (r.status === 'pending' || r.status === 'running') && (r.payload as { stationCode?: unknown } | null)?.stationCode === stationCode,
    )
    if (running) return res.json({ job: toPublicJob(running), reused: true })

    const regionCode = resolveEnqueueRegionCode(req as AuthenticatedRequest, null)
    if (regionCode === 'forbidden' || regionCode === 'invalid') return sendJobAccessDenied(res)
    const job = await enqueueJob({
      type: ORDER_VOLUME_BACKFILL_JOB_TYPE,
      regionCode,
      payload: { stationCode, ...range },
      createdBy: userId(req),
      maxAttempts: 1,
    })
    return res.status(201).json({ job: toPublicJob(job), reused: false })
  } catch (err) {
    console.error('[order-volume] 补数入队失败:', err)
    return res.status(500).json({ error: (err as Error).message || '入队失败' })
  }
})
