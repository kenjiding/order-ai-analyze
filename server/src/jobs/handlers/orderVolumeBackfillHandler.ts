/** 下单量补数：对一个站点按日期区间每 7 天导出一次、按天写入。默认跳过已有数据的日期，overwrite 时全部重拉覆盖。走作业队列，由 worker 串行执行，避免多进程同时打 iMile。 */
import { completeDates, findOrderVolumeConfigByStation } from '../../orderVolume/repository'
import { syncOrderVolumeRange, yesterdayInTz } from '../../orderVolume/dailyJob'
import { chunkBySpan, listDates } from '../../orderVolume/periods'
import type { JobHandler, JobHandlerResult } from '../types'

export const ORDER_VOLUME_BACKFILL_JOB_TYPE = 'order-volume.backfill'
/** 单次导出覆盖的天数 */
const CHUNK_DAYS = 7

export const orderVolumeBackfillHandler: JobHandler = {
  type: ORDER_VOLUME_BACKFILL_JOB_TYPE,
  async run({ job, signal, reportProgress }): Promise<JobHandlerResult> {
    const p = (job.payload ?? {}) as { stationCode?: string; startDate?: string; endDate?: string; overwrite?: boolean }
    const stationCode = String(p.stationCode ?? '').trim()
    if (!stationCode || !p.startDate || !p.endDate) throw new Error('缺少 stationCode/startDate/endDate')
    const cfg = await findOrderVolumeConfigByStation(stationCode)
    if (!cfg) throw new Error(`站点 ${stationCode} 未配置下单量监控`)

    const all = listDates(p.startDate, p.endDate)
    const have = p.overwrite ? new Set<string>() : await completeDates([stationCode], p.startDate, p.endDate)
    // 没过完的日子先剔掉，否则会连累同一批的其他日期整批失败
    const lastDay = yesterdayInTz(Date.now(), cfg.regionCode)
    const dates = all.filter((d) => d <= lastDay && !have.has(d))
    const skipped = all.filter((d) => have.has(d))
    const done: { date: string; detailRows: number; groups: number }[] = []
    const failed: { date: string; error: string }[] = []
    for (const chunk of chunkBySpan(dates, CHUNK_DAYS)) {
      if (signal.aborted) throw new Error('任务已取消')
      // 一批要跑几分钟，开跑前先报一次，页面才知道在做什么
      await reportProgress({ step: done.length + failed.length, totalSteps: dates.length, label: `正在导出 ${chunk[0]} ~ ${chunk[chunk.length - 1]}` })
      try {
        done.push(
          ...(await syncOrderVolumeRange({
            stationCode,
            regionCode: cfg.regionCode,
            startDate: chunk[0],
            endDate: chunk[chunk.length - 1],
            userIds: [job.createdBy, cfg.updatedBy, cfg.createdBy],
            onlyDates: chunk,
          })),
        )
      } catch (err) {
        // 单批失败不中断整段补数，但要在结果里明确列出
        failed.push(...chunk.map((date) => ({ date, error: (err as Error).message })))
      }
      await reportProgress({ step: done.length + failed.length, totalSteps: dates.length, label: `已处理到 ${chunk[chunk.length - 1]}` })
    }
    if (done.length === 0 && failed.length > 0) throw new Error(`补数全部失败：${failed[0].error}`)
    return { artifactPayload: { stationCode, done, failed, skipped } }
  },
}
