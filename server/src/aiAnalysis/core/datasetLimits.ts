/**
 * 单次能力调用能往 Node 堆里搬多少行原始数据的硬性上限——不放进 datasetAnalyzer.ts，因为这个检查
 * 同时被两条互不相关的路径引用：registerDataset()（centerWaybillQuery/inboundScanQuery/longTailOrders/
 * stagnantWaybill/stationQuery 这几个走 kind:'dataset' 的能力）和 dispatch24hQuery.ts 的 queryDispatch24h()
 * （dispatch24h 内部的 allRows 聚合，对外只返回 kind:'computed'，不走 registerDataset，但同样会
 * 把大批量运单明细整体搬进内存，必须单独补一道同样的闸）。放在这个中立的小文件里，以后任何一条路径
 * 被重写成 SQL 下推/分批流式计算，只需要删/改自己那一侧的调用，不牵连另一侧。
 *
 * 500,000 这个数字是按「单行约 4KB（含计算阶段中间对象膨胀）× 大数据集并发上限 3 」反推的估算起点，
 * 覆盖「大促一周约40万单」的真实业务量级，落地后要用真实数据观察 Node 实际 RSS 回头校准，不是定案。
 */
export const MAX_DATASET_ROWS = 500_000

export class DatasetTooLargeError extends Error {
  readonly rowCount: number
  readonly limit: number

  constructor(rowCount: number, limit: number = MAX_DATASET_ROWS) {
    super(`本次查询命中约 ${rowCount} 条记录，超过单次分析上限（${limit} 条），请缩小时间范围或增加过滤条件后重试`)
    this.name = 'DatasetTooLargeError'
    this.rowCount = rowCount
    this.limit = limit
  }
}

/** 超限直接抛错，不做任何截断——截断会让涉及这批数据的统计结果悄悄算错，且没有任何提示 */
export function assertWithinDatasetLimit(rowCount: number, limit: number = MAX_DATASET_ROWS): void {
  if (rowCount > limit) throw new DatasetTooLargeError(rowCount, limit)
}
