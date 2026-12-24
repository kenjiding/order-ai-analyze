/**
 * 丢失量固化：取「异常完结」里的库内/库外丢失单（与丢包监控同一个接口），
 * 再按单号查「中心运单查询」补路由码/供应商/司机，归属规则与出仓派签同一套。
 *
 * 日期口径是**完结日**。完结记录是历史事实、重查结果稳定，所以漏跑的日子会在回看期内补拉
 * （与派签「不回补」不同）。
 */
import { and, eq, inArray } from 'drizzle-orm'
import { getDb, schema } from '../db'
import { getRegionNow } from '../imile/inboundWaybillIndex'
import { fetchCenterWaybillQueryRows } from '../imile/centerWaybillQuery'
import { queryClosedPacketLossRows } from '../imile/closure'
import { runWithImileHubcode } from '../imile/shared'
import { resolveConfigScopesForRow } from '../vendorAnalysis/supplierScope'
import type { StationTarget } from './dailyStatsJob'

export const LOSS_LOOKBACK_DAYS = 3

const LOSS_REASONS = {
  in: 'aus_Packet_loss_in_the_station',
  out: 'aus_packet_loss_out_the_station',
} as const

export type LossType = keyof typeof LOSS_REASONS
export type LossRow = typeof schema.dispatchPerformanceLossWaybills.$inferInsert
type ExportRow = Record<string, string>

const norm = (v: string | undefined) => v?.trim() ?? ''

/** 纯函数：只留派送站点是本站的单（中心站点的导出会带上下属网点），再按供应商范围归属 */
export function attributeLossRows(input: {
  target: Pick<StationTarget, 'stationCode' | 'stationName' | 'scopes' | 'supplierUnits'>
  closeDate: string
  lossType: LossType
  closureRows: ExportRow[]
  waybillRows: ExportRow[]
}): LossRow[] {
  const { target, closeDate, lossType, closureRows, waybillRows } = input
  const stationName = target.stationName.trim().toLowerCase()
  const detailByNo = new Map(waybillRows.map((r) => [norm(r.waybillNo), r]))
  const out = new Map<string, LossRow>()

  for (const loss of closureRows) {
    const waybillNo = norm(loss.waybillNo)
    if (!waybillNo || norm(loss.deliveryStationName).toLowerCase() !== stationName) continue
    const detail = detailByNo.get(waybillNo)
    const routeCode = norm(detail?.consigneeRouteCode)
    const base = {
      stationCode: target.stationCode,
      closeDate,
      waybillNo,
      lossType,
      routeCode,
      courierCode: lossType === 'out' ? norm(detail?.daCode) : '',
      courierName: lossType === 'out' ? norm(detail?.daName) : '',
      deliveryStationName: norm(loss.deliveryStationName),
      lastScanStationName: norm(loss.lastScanStationName),
    }
    const matches = resolveConfigScopesForRow(target.scopes, norm(detail?.courierVendorCode), routeCode, {
      ignoreWhitelist: true,
    })
    if (matches.length === 0) out.set(`${waybillNo}\t`, { ...base, supplierKey: '' })
    for (const { scope } of matches) {
      const unit = target.supplierUnits.units.get(scope.key)
      out.set(`${waybillNo}\t${scope.key}`, {
        ...base,
        supplierKey: scope.key,
        supplierName: unit?.supplierName ?? scope.key,
        vendorCode: unit?.vendorCode ?? '',
        isWhitelist: scope.routeCodeWhitelist?.has(routeCode) ?? false,
      })
    }
  }
  return [...out.values()]
}

async function settleOneCloseDate(token: string, target: StationTarget, closeDate: string): Promise<void> {
  const { stationCode } = target
  if (!target.stationName.trim()) throw new Error('站点配置缺少站点名称，无法按派送站点过滤丢失单')

  const rows: LossRow[] = []
  // 串行：同一账号同时建两个导出任务会撞上 iMile 的「任务进行中」限制
  for (const lossType of ['in', 'out'] as const) {
    const closed = await runWithImileHubcode(stationCode, () =>
      queryClosedPacketLossRows({
        imileToken: token,
        start: `${closeDate} 00:00:00`,
        end: `${closeDate} 23:59:59`,
        exceptionCloseReason: LOSS_REASONS[lossType],
      }),
    )
    if (!closed.ok) throw new Error(`丢失单查询失败: ${closed.message}`)
    if (closed.rows.length === 0) continue
    const detail = await runWithImileHubcode(stationCode, () =>
      fetchCenterWaybillQueryRows(token, closed.rows.map((r) => r.waybillNo)),
    )
    if (!detail.ok) throw new Error(detail.message)
    const attributed = attributeLossRows({
      target,
      closeDate,
      lossType,
      closureRows: closed.rows,
      waybillRows: detail.rows,
    })
    if (attributed.length === 0) {
      console.warn(
        `[dispatch-performance/loss] station=${stationCode} date=${closeDate} ${lossType} 拉到 ${closed.rows.length} 单，` +
          `派送站点没有一单是「${target.stationName}」：${[...new Set(closed.rows.map((r) => r.deliveryStationName))].join(',')}`,
      )
    }
    rows.push(...attributed)
  }

  const t = schema.dispatchPerformanceLossWaybills
  const ledger = schema.dispatchPerformanceLossSettled
  await getDb().transaction(async (tx) => {
    await tx.delete(t).where(and(eq(t.stationCode, stationCode), eq(t.closeDate, closeDate)))
    for (let i = 0; i < rows.length; i += 500) await tx.insert(t).values(rows.slice(i, i + 500))
    await tx
      .insert(ledger)
      .values({ stationCode, closeDate })
      .onConflictDoUpdate({ target: [ledger.stationCode, ledger.closeDate], set: { settledAt: new Date() } })
  })
}

/** 补齐该站点昨天起往前 LOSS_LOOKBACK_DAYS 天里还没固化的日期，返回本次跑了哪些天 */
export async function settleStationLosses(
  token: string,
  target: StationTarget,
  nowMs: number,
  opts: { refreshYesterday?: boolean } = {},
): Promise<string[]> {
  const [y, m, d] = getRegionNow(target.tz, new Date(nowMs)).dateStr.split('-').map(Number)
  const dates = Array.from({ length: LOSS_LOOKBACK_DAYS }, (_, i) =>
    new Date(Date.UTC(y, m - 1, d - 1 - i)).toISOString().slice(0, 10),
  )
  const ledger = schema.dispatchPerformanceLossSettled
  const done = new Set(
    (
      await getDb()
        .select({ closeDate: ledger.closeDate })
        .from(ledger)
        .where(and(eq(ledger.stationCode, target.stationCode), inArray(ledger.closeDate, dates)))
    ).map((r) => r.closeDate),
  )
  const pending = dates.filter((date, i) => !done.has(date) || (i === 0 && opts.refreshYesterday))
  for (const date of pending) await settleOneCloseDate(token, target, date)
  return pending
}
