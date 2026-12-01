import { listDispatchPerformanceConfigs } from '../dispatch24hStats/configRepository'
import { listSupplierPushConfigs, supplierDisplayName } from '../supplierPushConfigs'
import { DISPATCH_24H_GLOSSARY } from './dispatch24hMetricSpec'
import { queryDispatch24h, type Dispatch24hQueryResult } from './dispatch24hQuery'
import { computeOverallDispatch24hSummary, summarizeDispatch24hStats } from './dispatch24hSummary'
import type { CapabilityDefinition, CapabilityParamsResult } from './core/capability'

/** 候选名单：大脑模型只能从这里选，名单本身已经按当前用户的 region 权限过滤过——这个能力私有的类型 */
export type Dispatch24hCandidates = {
  stations: Array<{ stationCode: string; stationName: string }>
  suppliers: Array<{ id: string; name: string; vendorCode: string }>
}

export type Dispatch24hParams = {
  startDate: string
  endDate: string
  /** 空数组 = 候选名单内全部站点 */
  stationCodes: string[]
  /** 空数组 = 候选名单内全部供应商 */
  supplierPushConfigIds: string[]
  comparePreviousPeriod: boolean
}

/** 只要站点候选名单（不要供应商）的能力共用这个——滞留/长尾单按站点查，不按供应商查 */
export async function loadStationCandidates(
  regionCode: string,
  isSuperAdmin: boolean,
): Promise<Array<{ stationCode: string; stationName: string }>> {
  const configs = await listDispatchPerformanceConfigs(regionCode, isSuperAdmin)
  return configs.map((c) => ({ stationCode: c.stationCode, stationName: c.stationName }))
}

/** 候选名单只来自已经做过 region 过滤的入口，不在这里重新发明过滤逻辑 */
async function loadDispatch24hCandidates(regionCode: string, isSuperAdmin: boolean): Promise<Dispatch24hCandidates> {
  const [stations, supplierConfigs] = await Promise.all([
    loadStationCandidates(regionCode, isSuperAdmin),
    // listSupplierPushConfigs 本身不认 isSuperAdmin：传 regionCode 字符串会被当成按这个州过滤，
    // 超管必须传 undefined 才能拿到全量供应商候选，否则会被错误收窄
    listSupplierPushConfigs(isSuperAdmin ? undefined : regionCode),
  ])
  return {
    stations,
    suppliers: supplierConfigs.map((c) => ({ id: c.id, name: supplierDisplayName(c), vendorCode: c.vendorCode })),
  }
}

function buildDispatch24hParamsSchema(candidates: Dispatch24hCandidates): Record<string, unknown> {
  return {
    type: 'object',
    properties: {
      startDate: { type: 'string', description: 'YYYY-MM-DD，到件日起，不确定就先别调用这个能力，反问用户' },
      endDate: { type: 'string', description: 'YYYY-MM-DD，到件日止' },
      stationCodes: {
        type: 'array',
        items: { type: 'string', enum: candidates.stations.map((s) => s.stationCode) },
        description: `留空数组表示候选名单内全部站点。候选名单：${JSON.stringify(candidates.stations)}`,
      },
      supplierPushConfigIds: {
        type: 'array',
        items: { type: 'string', enum: candidates.suppliers.map((s) => s.id) },
        description:
          `留空数组表示候选名单内全部供应商。候选名单（用户可能直接说供应商编码 vendorCode，也要映射到这里的 id）：` +
          JSON.stringify(candidates.suppliers),
      },
      comparePreviousPeriod: { type: 'boolean' },
    },
    required: ['startDate', 'endDate', 'stationCodes', 'supplierPushConfigIds'],
  }
}

function isSubsetOf(values: string[], allowed: Set<string>): boolean {
  return values.every((v) => allowed.has(v))
}

/**
 * 严格转成字符串数组，不是数组就直接报错——不能静默当成空数组，因为空数组在这个能力里
 * 有专门的含义（"候选名单内全部"），把一个类型错误悄悄吃成"查询全部"会在用户没察觉的情况下
 * 把结果范围偷偷放大（比如模型本想只查 ADL 站点却传错类型，结果变成查了全部站点）。
 */
function toStringArrayOrError(value: unknown, fieldLabel: string): { ok: true; value: string[] } | { ok: false; error: string } {
  if (value === undefined) return { ok: true, value: [] }
  if (!Array.isArray(value) || value.some((v) => typeof v !== 'string')) {
    return { ok: false, error: `${fieldLabel} 必须是字符串数组（可以是空数组表示候选名单内全部）` }
  }
  return { ok: true, value: value as string[] }
}

/** 纯函数，单测用：校验大脑给的参数是否完整、站点/供应商是否在候选名单内——不发网络请求 */
export function validateDispatch24hParams(rawArgs: unknown, candidates: Dispatch24hCandidates): CapabilityParamsResult {
  const args = (typeof rawArgs === 'object' && rawArgs !== null ? rawArgs : {}) as Partial<Dispatch24hParams>
  if (typeof args.startDate !== 'string' || !args.startDate.trim() || typeof args.endDate !== 'string' || !args.endDate.trim()) {
    return { ok: false, error: '缺少 startDate/endDate，必须是具体的 YYYY-MM-DD 日期，不能留空' }
  }
  const stationCodesResult = toStringArrayOrError(args.stationCodes, 'stationCodes')
  if (!stationCodesResult.ok) return stationCodesResult
  const supplierPushConfigIdsResult = toStringArrayOrError(args.supplierPushConfigIds, 'supplierPushConfigIds')
  if (!supplierPushConfigIdsResult.ok) return supplierPushConfigIdsResult

  const stationSet = new Set(candidates.stations.map((s) => s.stationCode))
  const supplierSet = new Set(candidates.suppliers.map((s) => s.id))
  if (!isSubsetOf(stationCodesResult.value, stationSet) || !isSubsetOf(supplierPushConfigIdsResult.value, supplierSet)) {
    return { ok: false, error: '提到的站点或供应商不在当前账号权限范围内的候选名单里，换一个候选名单内的名称/编码重试' }
  }
  const params: Dispatch24hParams = {
    startDate: args.startDate,
    endDate: args.endDate,
    stationCodes: stationCodesResult.value,
    supplierPushConfigIds: supplierPushConfigIdsResult.value,
    comparePreviousPeriod: Boolean(args.comparePreviousPeriod),
  }
  return { ok: true, params }
}

export const dispatch24hCapability: CapabilityDefinition = {
  id: 'dispatch24h',
  description:
    '查询/分析某站点+时间范围内各供应商的 24H 派签达标率，可按司机、优先客户包裹拆分明细；' +
    '结果里也包含该范围内是否有日期缺数据、是否有单还没到 24H 结算窗口这类数据完整性提示——' +
    '这是官方口径，有这个能力能直接回答的指标，不要改用 analyze_dataset 在原始运单数据上重新推导。',
  glossary: DISPATCH_24H_GLOSSARY,

  async loadCandidates(regionCode, isSuperAdmin): Promise<Record<string, unknown>> {
    return loadDispatch24hCandidates(regionCode, isSuperAdmin)
  },

  buildParamsSchema(candidates): Record<string, unknown> {
    return buildDispatch24hParamsSchema(candidates as Dispatch24hCandidates)
  },

  validateParams(rawArgs, candidates): CapabilityParamsResult {
    return validateDispatch24hParams(rawArgs, candidates as Dispatch24hCandidates)
  },

  async fetch(params, regionCode, isSuperAdmin) {
    const executeResult: Dispatch24hQueryResult = await queryDispatch24h(params as Dispatch24hParams, regionCode, isSuperAdmin)
    const { statsByScopeKey, supplierNameByScopeKey, missingDates, settlingCount } = executeResult
    const summaries = summarizeDispatch24hStats(statsByScopeKey, supplierNameByScopeKey)
    const overall = computeOverallDispatch24hSummary(summaries)
    const caveats: string[] = []
    if (missingDates.length) caveats.push(`缺数据：${missingDates.join('、')}`)
    if (settlingCount > 0) caveats.push(`有 ${settlingCount} 件单的 24H 窗口尚未到期，结果后续可能变化`)
    return { kind: 'computed', result: { kind: 'analytics', overall, items: summaries, caveats } }
  },
}
