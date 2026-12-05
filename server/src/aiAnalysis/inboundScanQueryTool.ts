import { classifyClientCodeBrand } from '../../../shared/clientCode/platformClientCodes'
import { runWithImileHubcode } from '../imile/shared'
import { loadPriorityClientCodes } from '../priorityClients'
import type { CapabilityDefinition, CapabilityParamsResult, CapabilityResult } from './core/capability'
import { assertWithinDatasetLimit } from './core/datasetLimits'
import { resolveInboundScanRecords, validateInboundDateRangeSpan } from './core/inboundScanResolver'

/**
 * 按站点 + 时间范围直接查入站扫描（到件扫描）明细，不触发 centerWaybillQueryTool 那条运单详情导出。
 *
 * 为什么要单独开一个能力，而不是复用 centerWaybillQuery：按时间范围查入站数据时，centerWaybillQuery
 * 一定会先查一遍入站扫描拿 waybillNo，再对这批号打一轮异步导出任务（建任务→轮询→下载，5000 单一批）
 * 去补派件司机/问题件/退件/NDR 这些入站扫描记录里根本没有的字段。如果问题本身只需要入站扫描自己就有
 * 的字段（商家归属、操作人、入站时间、路由编码……），这一整轮详情导出就是纯浪费——数据已经够答了，
 * 还要多打一次重接口、多等一轮轮询。这个能力直接把入站扫描记录自己当数据集返回，取数逻辑（查缓存→
 * 缺的天数导出→读回）复用 core/inboundScanResolver.ts，跟 centerWaybillQuery 共用同一份实现，不是
 * 另起一套；7 天上限、权限识别也是同一条判定，不会出现"这边改了那边没改"的漂移。
 */
export type InboundScanQueryParams = { stationCode: string; startDate: string; endDate: string }

export function validateInboundScanQueryParams(rawArgs: unknown): CapabilityParamsResult {
  const args = (typeof rawArgs === 'object' && rawArgs !== null ? rawArgs : {}) as {
    stationCode?: unknown
    startDate?: unknown
    endDate?: unknown
  }
  const stationCode = typeof args.stationCode === 'string' ? args.stationCode.trim() : ''
  if (!stationCode) {
    return {
      ok: false,
      error: '必须提供 stationCode——入站扫描记录按单个站点查，先用 stationQuery 核对清楚要查的是哪个站点',
    }
  }
  if (typeof args.startDate !== 'string' || !args.startDate.trim() || typeof args.endDate !== 'string' || !args.endDate.trim()) {
    return { ok: false, error: '需要提供明确的时间范围（startDate/endDate）' }
  }
  const startDate = args.startDate.trim()
  const endDate = args.endDate.trim()
  const spanCheck = validateInboundDateRangeSpan(startDate, endDate)
  if (!spanCheck.ok) return spanCheck
  return { ok: true, params: { stationCode, startDate, endDate } satisfies InboundScanQueryParams }
}

/** 一行短标签，跟 centerWaybillQueryTool 的 FIELD_LABELS 是同一套风格：进目录当路由信号用 */
const FIELD_LABELS: Record<string, string> = {
  waybillNo: '运单号',
  scanStation: '入站扫描网点（展示名）',
  scanStationCode: '入站扫描网点编码',
  scanType: '扫描类型原始编码，没有本地枚举字典，如遇到不认识的值要如实转述，不要编造含义',
  clientCode: '商家编码',
  clientCodeBrand: '平台归属：temu/shein/local/other，已算好',
  deliveryStation: '这次入站扫描当时记录的派件网点（历史快照，可能跟当前最新派件网点不一样）',
  consigneeZipCode: '收件人邮编',
  consigneeCity: '收件人城市',
  city: '收件人城市，跟 consigneeCity 同一个值，两个字段并存是上游导出接口的历史遗留，用哪个都一样',
  consigneeProvince: '收件人省份',
  routeCode: '路由编码',
  operator: '入站操作人（分拣员/小工，不是派件司机）',
  scanDate: '入站时间（到件扫描时间）',
  clientName: '商家名称——这个上游接口没有提供，这个字段永远是空的，不要当成"查无商家名称"来回答问题，用 clientCode/clientCodeBrand 代替',
}

export const inboundScanQueryCapability: CapabilityDefinition = {
  id: 'inboundScanQuery',
  summary: '查询入站扫描（到件扫描）明细',
  description:
    '按站点 + 时间范围查入站扫描（到件扫描）明细，比 centerWaybillQuery 便宜很多——不会触发运单详情导出。' +
    '能回答的字段：运单号、商家编码及平台归属（temu/shein/本地件/其他）、入站操作人（分拣员/小工）、' +
    '入站时间、路由编码、收件人城市/省份/邮编、入站扫描网点。' +
    '什么时候该用这个：问题只涉及上面这些字段就够，比如"某站点本地件数量""每个操作人入站了多少单""某天入站量"。' +
    '什么时候不该用这个，要去调 centerWaybillQuery：问题涉及派件司机、承运供应商、问题件、退件状态、拦截状态、' +
    'NDR 状态、签收时间这些入站扫描记录里没有的字段，或者涉及 24H 派签/2D/3D/4D/ND 时效（它们需要签收时间 ' +
    'signDate，这个接口没有这个字段，起点"入站时间"虽然同名但这边不够算完整口径）。' +
    '"全澳"的入站数据指 Sydney Center / Melbourne Center / Adelaide Center / Perth Center / Brisbane Center 这 5 个' +
    '中心站点的入站数据合集；用户说"悉尼/墨尔本/阿德莱德/珀斯/布里斯班的数据"就是对应那一个 center 站点的入站数据，' +
    '不是同名的派件网点（DS）。这 5 个站点的真实 stationCode 要先用 stationQuery 核对，不能自己编；一次只能查一个' +
    '站点，问全澳/多个城市要对这 5 个站点分别各调一次本能力再汇总，不能只调一次当成全澳数据。' +
    '按时间范围查一次最多支持 7 天，超过会被拒绝并提示——范围更长时要主动提醒用户"由于数据量巨大一次最多只能分析' +
    '一周的数据"，并分成多段按周分别查询再汇总。' +
    'iMile 接口本身按 token 控制站点数据权限：如果某个站点查不到数据、或者接口报未授权/401，大概率是当前账号' +
    '没有这个站点的权限，不是这个站点当天真的没有包裹，要如实告知用户是权限问题，不要编造"查无记录"之类的结论。',
  glossary: {
    operator: '入站操作人，也就是扫描这个包裹入站的分拣员/小工，不是派件司机',
    scanDate: '入站时间，来自到件扫描记录；查不到对应记录时为空',
    clientCodeBrand: '按 clientCode 分出的平台归属：temu/shein/local（本地件）/other，已经按项目唯一的 clientCode 名单判断好',
    routeCode: '路由编码，可用来把这条扫描记录归属到供应商',
  },
  availableFields: FIELD_LABELS,
  claims: [
    { field: 'waybillNo', type: 'waybill.no', role: 'key' },
    {
      // 这次查询本来就是按单个站点查的，这个值等于传入的 stationCode，是记录属性不是站点全集
      field: 'scanStationCode',
      type: 'station.code',
      role: 'attribute',
    },
    {
      // 跟 centerWaybillQuery 的 consigneeRouteCode / supplierConfig 的 routeCode 同一个语义类型，
      // 入站扫描数据也能按供应商维度统计，不需要再专门开一个能力
      field: 'routeCode',
      type: 'route.code',
      role: 'key',
    },
  ],
  inputClaims: [
    {
      // 底层到件扫描接口按单个站点查，站点传错不报错、而是静默返回另一个站点的数据，
      // 所以这个值必须来自 stationQuery 核对过的真实编码，不能由模型猜
      param: 'stationCode',
      type: 'station.code',
      providedBy: ['stationQuery'],
      mustComeFromAuthoritativeSource: true,
    },
  ],

  async loadCandidates(): Promise<Record<string, unknown>> {
    return {} // 站点不枚举候选名单，真实存在性交给 stationQuery 动态核对，理由同 centerWaybillQueryTool
  },

  buildParamsSchema(): Record<string, unknown> {
    return {
      type: 'object',
      properties: {
        stationCode: {
          type: 'string',
          description: '站点编码，必填。不确定就先调用 stationQuery 核对出真实存在的站点编码再传。',
        },
        startDate: { type: 'string', description: 'YYYY-MM-DD' },
        endDate: { type: 'string', description: 'YYYY-MM-DD，一次最多跨 7 天' },
      },
    }
  },

  validateParams(rawArgs): CapabilityParamsResult {
    return validateInboundScanQueryParams(rawArgs)
  },

  async fetch(params, _regionCode, _isSuperAdmin, userId, reportSubProgress, checkPauseRequested): Promise<CapabilityResult> {
    const typedParams = params as InboundScanQueryParams
    const resolved = await runWithImileHubcode(typedParams.stationCode, () =>
      resolveInboundScanRecords(typedParams, userId, reportSubProgress, checkPauseRequested),
    )
    if (!resolved.ok) {
      if ('paused' in resolved) return { kind: 'paused' }
      return { kind: 'computed', result: { kind: 'content', content: resolved.permissionDenied, caveats: [] } }
    }
    if (!resolved.records.length) {
      return { kind: 'computed', result: { kind: 'content', content: '没有查到任何入站扫描记录。', caveats: [] } }
    }
    assertWithinDatasetLimit(resolved.records.length)
    const priorityClientCodes = await loadPriorityClientCodes()
    const rows = resolved.records.map((row) => ({
      ...row,
      clientCodeBrand: classifyClientCodeBrand(row.clientCode, priorityClientCodes),
    }))
    return { kind: 'dataset', rows, fieldDescriptions: FIELD_LABELS }
  },
}
