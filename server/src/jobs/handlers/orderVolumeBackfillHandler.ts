/** 下单量补数：对一个站点按日期区间逐天拉取覆盖。走作业队列，由 worker 串行执行，避免多进程同时打 iMile。 */
import { findOrderVolumeConfigByStation } from '../../orderVolume/repository'
import { syncOrderVolumeDay } from '../../orderVolume/dailyJob'
import type { JobHandler, JobHandlerResult } from '../types'

export const ORDER_VOLUME_BACKFILL_JOB_TYPE = 'order-volume.backfill'

export function listDates(start: string, end: string): string[] {
  const out: string[] = []
  for (let t = Date.parse(`${start}T00:00:00Z`); t <= Date.parse(`${end}T00:00:00Z`); t += 86_400_000) {
    out.push(new Date(t).toISOString().slice(0, 10))
  }
  return out
}

export const orderVolumeBackfillHandler: JobHandler = {
  type: ORDER_VOLUME_BACKFILL_JOB_TYPE,
  async run({ job, signal, reportProgress }): Promise<JobHandlerResult> {
    const p = (job.payload ?? {}) as { stationCode?: string; startDate?: string; endDate?: string }
    const stationCode = String(p.stationCode ?? '').trim()
    if (!stationCode || !p.startDate || !p.endDate) throw new Error('缺少 stationCode/startDate/endDate')
    const cfg = await findOrderVolumeConfigByStation(stationCode)
    if (!cfg) throw new Error(`站点 ${stationCode} 未配置下单量监控`)

    const dates = listDates(p.startDate, p.endDate)
    const done: { date: string; detailRows: number; groups: number }[] = []
    const failed: { date: string; error: string }[] = []
    for (const date of dates) {
      if (signal.aborted) throw new Error('任务已取消')
      try {
        const r = await syncOrderVolumeDay({
          stationCode,
          regionCode: cfg.regionCode,
          statDate: date,
          userIds: [job.createdBy, cfg.updatedBy, cfg.createdBy],
        })
        done.push({ date, ...r })
      } catch (err) {
        // 单天失败不中断整段补数，但要在结果里明确列出
        failed.push({ date, error: (err as Error).message })
      }
      await reportProgress({ step: done.length + failed.length, totalSteps: dates.length, label: `已处理 ${date}` })
    }
    if (done.length === 0 && failed.length > 0) throw new Error(`补数全部失败：${failed[0].error}`)
    return { artifactPayload: { stationCode, done, failed } }
  },
}
