import type { Dispatch24hVendorStat } from '../vendorAnalysis/dispatch24hAggregate'

const TOP_N_DRIVERS = 5 // ponytail: 先写死，真有人要看第 6 名再加分页参数

export type Dispatch24hReportSummary = {
  scopeKey: string
  supplierName: string
  total: number
  met: number
  /** met/total，代码算好；total=0 时是 null（无数据），不是 0% */
  dispatchRate24h: number | null
  neverSignedCount: number
  lateSignedCount: number
  problemCount: number
  priorityTotal: number
  priorityUnsigned: number
  worstDrivers: Array<{ courierName: string; total: number; met: number; rate: number | null }>
  /** 不达标运单号只给总数，不把数组本身喂给模型 */
  unmetCount: number
}

export type Dispatch24hOverallSummary = {
  supplierCount: number
  total: number
  met: number
  dispatchRate24h: number | null
  neverSignedCount: number
  lateSignedCount: number
  problemCount: number
  priorityTotal: number
  priorityUnsigned: number
}

/**
 * 跨供应商的合计数字，代码算好直接给报告生成 LLM 用，不能指望模型自己把 N 个供应商的 total
 * 心算加总——它会算错（同一批数据，两次报告给出的"合计单量"对不上就是这么来的）。
 */
export function computeOverallDispatch24hSummary(summaries: Dispatch24hReportSummary[]): Dispatch24hOverallSummary {
  const total = summaries.reduce((s, x) => s + x.total, 0)
  const met = summaries.reduce((s, x) => s + x.met, 0)
  return {
    supplierCount: summaries.length,
    total,
    met,
    dispatchRate24h: total > 0 ? met / total : null,
    neverSignedCount: summaries.reduce((s, x) => s + x.neverSignedCount, 0),
    lateSignedCount: summaries.reduce((s, x) => s + x.lateSignedCount, 0),
    problemCount: summaries.reduce((s, x) => s + x.problemCount, 0),
    priorityTotal: summaries.reduce((s, x) => s + x.priorityTotal, 0),
    priorityUnsigned: summaries.reduce((s, x) => s + x.priorityUnsigned, 0),
  }
}

/** Dispatch24hVendorStat → 最小充分摘要。纯函数，不调用 LLM，明细数组（unmetNos/xxxWaybills）整体不进输出 */
export function summarizeDispatch24hStats(
  statsByScopeKey: Map<string, Dispatch24hVendorStat>,
  supplierNameByScopeKey: Map<string, string>,
): Dispatch24hReportSummary[] {
  return [...statsByScopeKey.entries()]
    .map(([scopeKey, stat]) => ({
      scopeKey,
      supplierName: supplierNameByScopeKey.get(scopeKey) ?? scopeKey,
      total: stat.total,
      met: stat.met,
      dispatchRate24h: stat.total > 0 ? stat.met / stat.total : null,
      neverSignedCount: stat.neverSignedCount,
      lateSignedCount: stat.lateSignedCount,
      problemCount: stat.problemCount,
      priorityTotal: stat.priorityTotal,
      priorityUnsigned: stat.priorityUnsigned,
      worstDrivers: stat.drivers.slice(0, TOP_N_DRIVERS).map((d) => ({
        courierName: d.courierName,
        total: d.total,
        met: d.met,
        rate: d.total > 0 ? d.met / d.total : null,
      })),
      unmetCount: stat.unmetNos.length,
    }))
    .sort((a, b) => b.total - a.total)
}
