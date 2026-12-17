import { eq } from 'drizzle-orm'
import { getDb, schema } from '../db'
import type { RegionClearancePushSchedule } from '../db/schema'
import {
  fetchDeliveredByRegion,
  fetchOfdReportByRegion,
  fetchOutboundStockInventory,
  fetchPendingDeliveryInventory,
} from '../imile/regionClearancePush'
import { resolveRegionTz, type AusTz } from '../imile/ausTimezone'
import { getRegionNow } from '../imile/inboundWaybillIndex'
import { envFirst } from '../imile/shared'
import { loadPriorityClientCodes } from '../priorityClients'
import { getGlobalImileToken } from './globalImileToken'
import { parseSupplierMentionContacts } from './feishuMentionHelpers'
import { sendFeishuChatImageMessage } from './sendFeishuOpenApiMessage'
import { aggregateDispatchDelivered, aggregateInventory, buildTrendSummary } from '../regionClearancePush/aggregate'
import { buildRegionClearancePushHtml } from '../regionClearancePush/buildRegionClearancePushHtml'
import { renderHtmlToPngDataUrl } from '../regionClearancePush/renderHtmlToImage'
import { parseRegionClearanceSnapshot, parseStationEntries } from '../regionClearancePush/types'
import { claimScheduledSlot, formatScheduledPushSlotKey, releaseScheduledSlot } from '../jobs/scheduledClaim'
import { resolveDueScheduledSlots } from '../jobs/scheduledDueSlots'

type EnabledSchedule = { schedule: RegionClearancePushSchedule; regionCode: string | null }

async function listEnabledSchedules(): Promise<EnabledSchedule[]> {
  const db = getDb()
  const rows = await db
    .select({ schedule: schema.regionClearancePushSchedules, regionCode: schema.users.regionId })
    .from(schema.regionClearancePushSchedules)
    .leftJoin(schema.users, eq(schema.regionClearancePushSchedules.userId, schema.users.id))
    .where(eq(schema.regionClearancePushSchedules.isEnabled, true))
  return rows
}

export async function readRegionClearancePushImileToken(
  schedule?: Pick<RegionClearancePushSchedule, 'imileToken' | 'userId'> | null,
): Promise<string> {
  if (schedule?.userId) {
    const fromGlobalSettings = await getGlobalImileToken(schedule.userId)
    if (fromGlobalSettings) return fromGlobalSettings
  }
  const fromSchedule = schedule?.imileToken?.trim()
  if (fromSchedule) return fromSchedule
  return envFirst('IMILE_REGION_CLEARANCE_PUSH_TOKEN') ?? ''
}

export async function logRegionClearancePushSchedulerReadiness(): Promise<void> {
  const label = '[region-clearance-push/scheduler]'
  try {
    const enabled = await listEnabledSchedules()
    if (enabled.length === 0) {
      console.log(`${label} 尚无已启用的定时配置，等待各账号页面保存后生效`)
      return
    }
    for (const { schedule } of enabled) {
      if (!(await readRegionClearancePushImileToken(schedule))) {
        console.warn(`${label} 配置 ${schedule.id} 已启用，但缺少 iMile token（保存配置时需携带全局 token）`)
        continue
      }
      if (!schedule.chatId?.trim()) {
        console.warn(`${label} 配置 ${schedule.id} 已启用，但未配置推送群 chatId`)
      }
    }
  } catch (err) {
    console.error(`${label} 启动自检失败:`, err)
  }
}

/**
 * 单次执行：拉昨日+今日的派件/签收数据、今日库存，聚合后建卡推送。
 * 供定时任务与「立即推送」路由共用，不校验 weekdays/pushTimes。
 */
export async function executeRegionClearancePush(params: {
  token: string
  schedule: Pick<
    RegionClearancePushSchedule,
    'id' | 'regionCode' | 'regionName' | 'stationCodes' | 'chatId' | 'mentionOpenIds' | 'lastSnapshot' | 'lastSnapshotAt'
  >
  todayDateStr: string
  yesterdayDateStr: string
  pushTime: string
  /** 用于判断 lastSnapshot 是否来自另一个自然日（跨天的话派件/签收涨跌没有业务意义，见下方 isCrossDaySnapshot） */
  tz: AusTz
  label: string
  /** 只有真正的定时任务传 true；「立即推送」传 false，只读快照做对比展示，不覆盖趋势基准 */
  updateSnapshot: boolean
}): Promise<{ ok: true } | { ok: false; error: string }> {
  const { token, schedule, todayDateStr, yesterdayDateStr, pushTime, tz, label, updateSnapshot } = params
  const regionCode = schedule.regionCode
  const stations = parseStationEntries(schedule.stationCodes)
  const stationCodes = stations.map((s) => s.code)

  // 导出任务同账号同时只能跑一个，所以串行；任一失败立即停，免得后面几个挨个等超时、拖住其他大区的定时推送
  const fetchReports = async () => {
    const today = { token, regionCode, startTime: `${todayDateStr} 00:00:00`, endTime: `${todayDateStr} 23:59:59` }
    const yesterday = { token, regionCode, startTime: `${yesterdayDateStr} 00:00:00`, endTime: `${yesterdayDateStr} 23:59:59` }
    const pending = await fetchPendingDeliveryInventory({ token, regionCode })
    if (!pending.ok) return { ok: false as const, error: `仓内库存查询失败: ${pending.message}` }
    const todayOfd = await fetchOfdReportByRegion(today)
    if (!todayOfd.ok) return { ok: false as const, error: `今日派件统计查询失败: ${todayOfd.message}` }
    const todayDelivered = await fetchDeliveredByRegion(today)
    if (!todayDelivered.ok) return { ok: false as const, error: `今日签收统计查询失败: ${todayDelivered.message}` }
    const yesterdayOfd = await fetchOfdReportByRegion(yesterday)
    if (!yesterdayOfd.ok) return { ok: false as const, error: `昨日派件统计查询失败: ${yesterdayOfd.message}` }
    const yesterdayDelivered = await fetchDeliveredByRegion(yesterday)
    if (!yesterdayDelivered.ok) return { ok: false as const, error: `昨日签收统计查询失败: ${yesterdayDelivered.message}` }
    return {
      ok: true as const,
      pending: pending.data,
      todayOfd: todayOfd.data,
      todayDelivered: todayDelivered.data,
      yesterdayOfd: yesterdayOfd.data,
      yesterdayDelivered: yesterdayDelivered.data,
    }
  }

  const [reports, outbound, priorityClientCodes] = await Promise.all([
    fetchReports(),
    fetchOutboundStockInventory({ token, regionCode }),
    // 本地件判定是核心数据之外的附加维度；查询失败不该拖垮整次推送，降级为空集合（本地件全记 0）
    loadPriorityClientCodes().catch((err) => {
      console.error(`${label} 优先客户配置查询失败，本地件拆分本次降级为空: ${err instanceof Error ? err.message : String(err)}`)
      return new Set<string>()
    }),
  ])

  if (!reports.ok) return reports
  if (!outbound.ok) return { ok: false, error: `仓外库存查询失败: ${outbound.message}` }

  const todayStat = aggregateDispatchDelivered({
    ofdRows: reports.todayOfd,
    deliveredRows: reports.todayDelivered,
    stationCodes,
    priorityClientCodes,
  })
  const yesterdayStat = aggregateDispatchDelivered({
    ofdRows: reports.yesterdayOfd,
    deliveredRows: reports.yesterdayDelivered,
    stationCodes,
    priorityClientCodes,
  })
  const inventoryStat = aggregateInventory({
    pendingRows: reports.pending,
    outboundRows: outbound.data,
    stationCodes,
    todayDateStr,
    priorityClientCodes,
  })

  const mentions = parseSupplierMentionContacts(schedule.mentionOpenIds)
  const previousSnapshot = parseRegionClearanceSnapshot(schedule.lastSnapshot)
  const previousSnapshotRegionNow = schedule.lastSnapshotAt ? getRegionNow(tz, schedule.lastSnapshotAt) : null
  const isCrossDaySnapshot = previousSnapshotRegionNow !== null && previousSnapshotRegionNow.dateStr !== todayDateStr
  const pushAt = new Date()
  const elapsedHours = schedule.lastSnapshotAt ? (pushAt.getTime() - schedule.lastSnapshotAt.getTime()) / 3_600_000 : null
  const html = buildRegionClearancePushHtml({
    regionName: schedule.regionName,
    stations,
    pushTimeLabel: `${todayDateStr} ${pushTime}`,
    yesterdayDateStr,
    todayDateStr,
    yesterdayStat,
    todayStat,
    inventoryStat,
    previousSnapshot,
    isCrossDaySnapshot,
    previousPushTimeLabel: previousSnapshotRegionNow?.timeHHmm ?? null,
    elapsedHours,
  })

  const rendered = await renderHtmlToPngDataUrl(html)
  if (!rendered.ok) {
    console.error(`${label} ✗ 截图渲染失败: ${rendered.error}`)
    return { ok: false, error: `截图渲染失败: ${rendered.error}` }
  }

  const trendSummary = buildTrendSummary(todayStat, inventoryStat, previousSnapshot?.todayStat, previousSnapshot?.inventoryStat)
  const leadingText = [`${schedule.regionName} 大盘数据如下图所示`, trendSummary].filter(Boolean).join('\n')

  const sendRes = await sendFeishuChatImageMessage({
    chatId: schedule.chatId,
    imageBase64: rendered.dataUrl,
    leadingText,
    mentions,
  })
  if (!sendRes.ok) {
    console.error(`${label} ✗ 推送失败: ${sendRes.error}`)
    return { ok: false, error: sendRes.error }
  }
  console.log(`${label} ✓ 推送成功: ${schedule.regionName}`)

  if (updateSnapshot) {
    await getDb()
      .update(schema.regionClearancePushSchedules)
      .set({ lastSnapshot: { todayStat, inventoryStat }, lastSnapshotAt: pushAt })
      .where(eq(schema.regionClearancePushSchedules.id, schedule.id))
  }

  return { ok: true }
}

async function runOneScheduledPush(schedule: RegionClearancePushSchedule, regionCode: string | null): Promise<void> {
  const label = `[region-clearance-push/scheduler user=${schedule.userId}]`
  if (!schedule.regionCode?.trim() || !schedule.chatId?.trim()) return

  const tz = resolveRegionTz(regionCode)
  const weekdays = schedule.weekdays as number[]
  const pushTimes = schedule.pushTimes as Array<{ id: string; time: string }>
  const dueSlots = resolveDueScheduledSlots({
    tz,
    weekdays,
    pushTimes,
    effectiveSince: schedule.updatedAt,
    label,
  })
  if (dueSlots.length === 0) return

  for (const slot of dueSlots) {
    const { timeHHmm, dateStr: todayDateStr, prevDateStr: yesterdayDateStr } = slot
    const jobKey = `region-clearance-push:${schedule.id}`
    const slotKey = formatScheduledPushSlotKey(slot)

    const rawToken = await readRegionClearancePushImileToken(schedule)
    if (!rawToken) {
      console.warn(`${label} 命中推送时间 time=${timeHHmm}，但缺少 iMile token，无法拉数推送`)
      continue
    }

    const claimed = await claimScheduledSlot(jobKey, slotKey)
    if (!claimed) {
      console.log(`${label} 时间槽 ${slotKey} 已推送成功过，跳过`)
      continue
    }

    console.log(`${label} 命中推送时间 time=${timeHHmm} 大区=${schedule.regionName}`)
    const result = await executeRegionClearancePush({
      token: rawToken,
      schedule,
      todayDateStr,
      yesterdayDateStr,
      pushTime: timeHHmm,
      tz,
      label,
      updateSnapshot: true,
    })
    if (!result.ok) {
      console.error(`${label} 推送失败: ${result.error}`)
      await releaseScheduledSlot(jobKey, slotKey)
    }
  }
}

let isRunning = false

/** 每分钟由 scheduler 调用；遍历所有已启用的账号级定时配置，各自独立判断是否命中推送 */
export async function runRegionClearancePushScheduledPush(): Promise<void> {
  const label = '[region-clearance-push/scheduler]'
  if (isRunning) {
    console.warn(`${label} 上一次执行仍在进行中，跳过本次触发`)
    return
  }
  isRunning = true
  try {
    const enabled = await listEnabledSchedules()
    for (const { schedule, regionCode } of enabled) {
      try {
        await runOneScheduledPush(schedule, regionCode)
      } catch (err) {
        console.error(`${label} 配置 ${schedule.id}（user=${schedule.userId}）推送异常:`, err)
      }
    }
  } finally {
    isRunning = false
  }
}
