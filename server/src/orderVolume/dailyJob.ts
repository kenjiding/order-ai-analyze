/**
 * 下单量监控每日同步。
 *
 * 每分钟扫一遍启用的站点配置，站点所属州本地时间到 00:10 后拉「昨天」的数据（与出仓派签结算同一套
 * 「按各州本地时间」做法，不用一条绑定单一时区的全局 cron）。00:10–06:00 是补跑窗口：失败释放时间槽，
 * 但同一站点至少隔 RETRY_GAP_MS 才重试，避免每分钟重打 iMile。
 */
import { getGlobalImileToken } from '../feishu/globalImileToken'
import { localDateInTz, localDatePlusDaysMs, localDateTimeInTz, resolveRegionTz } from '../imile/ausTimezone'
import { normalizeImileToken } from '../imile/shared'
import { claimScheduledSlot, releaseScheduledSlot } from '../jobs/scheduledClaim'
import { aggregateOrderVolume, splitByCreateDate } from './aggregate'
import { fetchOrderVolumeRows } from './fetchRows'
import { listDates } from './periods'
import { listEnabledOrderVolumeConfigs, replaceOrderVolumeDay } from './repository'

const LABEL = '[order-volume]'
const TRIGGER_FROM = '00:10'
const TRIGGER_UNTIL = '06:00'
const RETRY_GAP_MS = 15 * 60 * 1000

const lastFailAt = new Map<string, number>()
let running = false

export function yesterdayInTz(nowMs: number, regionCode: string): string {
  return localDateInTz(localDatePlusDaysMs(nowMs, resolveRegionTz(regionCode), -1, 12, 0, 0), resolveRegionTz(regionCode))
}

/** token 取法与全仓定时任务一致：站点配置创建/更新人的「系统设置」全局 token 优先，环境变量垫底 */
async function resolveToken(userIds: (string | null)[]): Promise<string> {
  for (const id of userIds) {
    if (!id) continue
    const t = await getGlobalImileToken(id)
    if (t) return normalizeImileToken(t)
  }
  const env = process.env.IMILE_ORDER_VOLUME_TOKEN?.trim()
  return env ? normalizeImileToken(env) : ''
}

/** 一次导出拉一段日期，按天覆盖写入；失败抛错（调用方决定释放时间槽/重试，不静默吞掉）。 */
export async function syncOrderVolumeRange(input: {
  stationCode: string
  regionCode: string
  startDate: string
  endDate: string
  userIds: (string | null)[]
  /** 只写这些日期（跳过区间内已有数据的日子）；不传=区间内全部 */
  onlyDates?: string[]
}): Promise<{ date: string; detailRows: number; groups: number }[]> {
  // 当天还没过完，拉下来会被记成「完整的一天」
  if (input.endDate > yesterdayInTz(Date.now(), input.regionCode)) throw new Error(`${input.endDate} 还没结束，只能拉昨天及以前`)
  const token = await resolveToken(input.userIds)
  if (!token) throw new Error('缺少 iMile token，请先在「系统设置」里配置')
  const fetched = await fetchOrderVolumeRows({ token, ...input })
  if (!fetched.ok) throw new Error(fetched.message)
  // 整段 0 行多半是权限/导出异常：按失败处理（定时任务会重试），不能当成功
  if (fetched.rows.length === 0) throw new Error('导出 0 行（请检查 token 对该站点的权限）')

  const out: { date: string; detailRows: number; groups: number }[] = []
  for (const [date, rows] of splitByCreateDate(fetched.rows, listDates(input.startDate, input.endDate))) {
    if (input.onlyDates && !input.onlyDates.includes(date)) continue
    const agg = aggregateOrderVolume(rows)
    // 某天 0 行不写入：不覆盖掉已有数据，该日期保持原状（没数据的仍算缺）
    if (rows.length === 0) console.warn(`${LABEL} ${input.stationCode} ${date} 导出 0 行，未写入`)
    else await replaceOrderVolumeDay(input.stationCode, date, agg, rows.length)
    out.push({ date, detailRows: rows.length, groups: agg.length })
  }
  return out
}

export async function runOrderVolumeDaily(now: Date = new Date()): Promise<void> {
  if (running) return
  running = true
  try {
    const nowMs = now.getTime()
    for (const cfg of await listEnabledOrderVolumeConfigs()) {
      const tz = resolveRegionTz(cfg.regionCode)
      const hhmm = localDateTimeInTz(nowMs, tz).slice(11)
      if (hhmm < TRIGGER_FROM || hhmm >= TRIGGER_UNTIL) continue

      const statDate = yesterdayInTz(nowMs, cfg.regionCode)
      const jobKey = `order-volume:${cfg.stationCode}`
      const failKey = `${jobKey}|${statDate}`
      if (nowMs - (lastFailAt.get(failKey) ?? 0) < RETRY_GAP_MS) continue
      if (!(await claimScheduledSlot(jobKey, statDate))) continue

      try {
        const [r] = await syncOrderVolumeRange({
          stationCode: cfg.stationCode,
          regionCode: cfg.regionCode,
          startDate: statDate,
          endDate: statDate,
          userIds: [cfg.updatedBy, cfg.createdBy],
        })
        lastFailAt.delete(failKey)
        console.log(`${LABEL} ${cfg.stationCode} ${statDate} 完成：明细 ${r.detailRows} 行 → ${r.groups} 组`)
      } catch (err) {
        lastFailAt.set(failKey, nowMs)
        await releaseScheduledSlot(jobKey, statDate)
        console.error(`${LABEL} ${cfg.stationCode} ${statDate} 失败，${RETRY_GAP_MS / 60000} 分钟后重试:`, err)
      }
    }
  } finally {
    running = false
  }
}
