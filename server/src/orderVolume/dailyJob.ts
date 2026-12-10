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
import { aggregateOrderVolume } from './aggregate'
import { fetchOrderVolumeRows } from './fetchRows'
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

/** 拉取并覆盖写入某站点某一天；失败抛错（调用方决定释放时间槽/重试，不静默吞掉）。 */
export async function syncOrderVolumeDay(input: {
  stationCode: string
  regionCode: string
  statDate: string
  userIds: (string | null)[]
}): Promise<{ detailRows: number; groups: number }> {
  const token = await resolveToken(input.userIds)
  if (!token) throw new Error('缺少 iMile token，请先在「系统设置」里配置')
  const fetched = await fetchOrderVolumeRows({ token, ...input })
  if (!fetched.ok) throw new Error(fetched.message)
  const agg = aggregateOrderVolume(fetched.rows)
  await replaceOrderVolumeDay(input.stationCode, input.statDate, agg)
  if (fetched.rows.length === 0) {
    console.warn(`${LABEL} ${input.stationCode} ${input.statDate} 导出 0 行（可能当天确实无单，也可能导出被截断/权限问题）`)
  }
  return { detailRows: fetched.rows.length, groups: agg.length }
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
        const r = await syncOrderVolumeDay({
          stationCode: cfg.stationCode,
          regionCode: cfg.regionCode,
          statDate,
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
