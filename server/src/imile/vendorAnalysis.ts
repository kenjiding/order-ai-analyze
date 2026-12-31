import { requestImileApi } from './client'
import { fetchPaginatedResultRows } from './paginatedQuery'
import {
  buildImilePortalHeaders,
  IMILE_DS_CLOSURE_PORTAL,
  IMILE_DS_SAAS_TMS_PORTAL,
  IMILE_GLOBALCS_PORTAL,
  IMILE_DC_SCAN_QUERY_PORTAL,
  IMILE_STATION_LIST_PORTAL,
} from './portal'
import {
  envFirstOr,
  normalizeImileToken,
  resolveImileCountry,
  runWithImileCountry,
  type ImileBusinessFailure,
} from './shared'
import { resolveRegionTz } from './ausTimezone'
import { computeBefore11ThresholdMs } from './before11Exit'
import { fetchWaybillDetailsByInboundIndex } from './inboundWaybillIndex'
import {
  tagBefore11Rows,
  type Before11TaggedRow,
} from '../vendorAnalysis/before11Aggregate'

const DEFAULT_STATION_URL =
  'https://ds.imile.com/lm/express/base/v1/search/auth/permission/station'

const DEFAULT_VENDOR_URL =
  'https://ds.imile.com/lm/express/base/v1/biz/vendor/getSimpleList'

const DEFAULT_COMPLAINT_URL =
  'https://globalcs.imile.com/ticket/biz/work/order/ticketQueryByWorkOrderType'

const DEFAULT_WAYBILL_URL =
  'https://ds.imile.com/saastms/v1/biz/waybillInfo/searchWaybill'

const DEFAULT_LONG_TAIL_URL =
  'https://ds.imile.com/saastms/v1/report/stock/daWaybillInventory'

export type VendorAnalysisError = {
  ok: false
  status: number
  message: string
  rawText?: string
  /** 业务失败时的原始错误码，供调用方区分 token 失效 / 系统繁忙等分支 */
  businessFailure?: ImileBusinessFailure
}
export type VendorAnalysisSuccess<T> = { ok: true; data: T }

function makeStationListHeaders(token: string): Record<string, string> {
  return buildImilePortalHeaders({
    token,
    envPrefix: 'IMILE_VENDOR_STATION',
    defaults: IMILE_STATION_LIST_PORTAL,
    sharedEnvPrefixes: ['IMILE_VENDOR_ANALYSIS', 'IMILE_CANCEL_SCAN', 'IMILE_TRACK'],
  })
}

function makeDsLmHeaders(token: string): Record<string, string> {
  return buildImilePortalHeaders({
    token,
    envPrefix: 'IMILE_VENDOR_ANALYSIS',
    defaults: IMILE_DS_CLOSURE_PORTAL,
    sharedEnvPrefixes: ['IMILE_CANCEL_SCAN', 'IMILE_TRACK'],
  })
}

function makeGlobalcsHeaders(token: string, hubcode?: string): Record<string, string> {
  return buildImilePortalHeaders({
    token,
    envPrefix: 'IMILE_GLOBALCS',
    defaults: IMILE_GLOBALCS_PORTAL,
    overrides: { hubcode },
  })
}

function makeDcWaybillHeaders(token: string): Record<string, string> {
  return buildImilePortalHeaders({
    token,
    envPrefix: 'IMILE_VENDOR_WAYBILL',
    defaults: IMILE_DC_SCAN_QUERY_PORTAL,
    sharedEnvPrefixes: ['IMILE_CANCEL_SCAN', 'IMILE_TRACK'],
  })
}

function makeDsSaasTmsHeaders(token: string): Record<string, string> {
  return buildImilePortalHeaders({
    token,
    envPrefix: 'IMILE_VENDOR_LONG_TAIL',
    defaults: IMILE_DS_SAAS_TMS_PORTAL,
    sharedEnvPrefixes: ['IMILE_CANCEL_SCAN', 'IMILE_TRACK'],
  })
}

export async function fetchVendorStations(
  token: string,
  options?: { country?: string },
): Promise<VendorAnalysisSuccess<unknown[]> | VendorAnalysisError> {
  const country = resolveImileCountry(options?.country)
  // 显式 country 写入 ALS，保证后续 header 的 timezone / TIMEZONE_COUNTRY 与 countries 一致
  return runWithImileCountry(country, () => fetchVendorStationsWithCountry(token, country))
}

async function fetchVendorStationsWithCountry(
  token: string,
  country: string,
): Promise<VendorAnalysisSuccess<unknown[]> | VendorAnalysisError> {
  const normalizedToken = normalizeImileToken(token)
  const baseUrl = envFirstOr(['IMILE_VENDOR_STATION_URL'], DEFAULT_STATION_URL)
  const url = `${baseUrl}?status=ACTIVE&countries=${encodeURIComponent(country)}&ocType=DS,AGENT`
  const headers = makeStationListHeaders(normalizedToken)

  const result = await requestImileApi({ url, method: 'GET', headers, label: '责任站点列表' })
  if (!result.ok) {
    return {
      ok: false,
      status: result.status,
      message: result.message,
      rawText: result.rawText,
      businessFailure: result.businessFailure,
    }
  }

  const json = result.json as Record<string, unknown>
  const items = Array.isArray(json?.resultObject) ? (json.resultObject as unknown[]) : []
  return { ok: true, data: items }
}

export async function fetchVendors(
  token: string,
): Promise<VendorAnalysisSuccess<unknown[]> | VendorAnalysisError> {
  const normalizedToken = normalizeImileToken(token)
  const url = envFirstOr(['IMILE_VENDOR_LIST_URL'], DEFAULT_VENDOR_URL)
  const headers = makeDsLmHeaders(normalizedToken)

  const result = await requestImileApi({ url, method: 'POST', headers, body: {}, label: '供应商列表' })
  if (!result.ok) return { ok: false, status: result.status, message: result.message, rawText: result.rawText }

  const json = result.json as Record<string, unknown>
  const items = Array.isArray(json?.resultObject) ? (json.resultObject as unknown[]) : []
  return { ok: true, data: items }
}

// iMile ticketQueryByWorkOrderType 硬限制：showCount 超过 100 直接业务报错「查询条数不能超过100条」
const TICKET_PAGE_SIZE = 100

type TicketPageInput = { currentPage: number; showCount: number }

async function fetchAllTicketPages(options: {
  url: string
  headers: Record<string, string>
  label: string
  buildPageBody: (input: TicketPageInput) => Record<string, unknown>
}): Promise<VendorAnalysisSuccess<unknown[]> | VendorAnalysisError> {
  const { url, headers, label, buildPageBody } = options
  const result = await fetchPaginatedResultRows({
    label,
    pageShowCount: TICKET_PAGE_SIZE,
    buildPageBody,
    requestPage: (body) => requestImileApi({ url, method: 'POST', headers, body, label }),
  })
  if (!result.ok) return { ok: false, status: result.status, message: result.message, rawText: result.rawText }
  // 有数据却没有总条数：页数无从计算，明确报错，避免只拿到探测页的 1 条而静默漏单
  if (result.totalResult <= 0 && result.records.length > 0) {
    return { ok: false, status: 502, message: `${label}未返回总条数，无法分页` }
  }
  return { ok: true, data: result.records }
}

export type ComplaintTicketsParams = {
  startTime: string
  endTime: string
}

export async function fetchComplaintTickets(
  token: string,
  params: ComplaintTicketsParams,
): Promise<VendorAnalysisSuccess<unknown[]> | VendorAnalysisError> {
  const normalizedToken = normalizeImileToken(token)
  const url = envFirstOr(['IMILE_GLOBALCS_COMPLAINT_URL'], DEFAULT_COMPLAINT_URL)
  const headers = makeGlobalcsHeaders(normalizedToken)

  const buildPageBody = ({ currentPage, showCount }: TicketPageInput) => ({
    acceptCountry: resolveImileCountry(),
    adjudicateIsResponsible: '1',
    adjudicateReason: [],
    arbitrationOrderStatusList: [],
    categoryValueList: [],
    channelList: [],
    createUserCode: '',
    currentHandlerCode: '',
    currentPage,
    dateSearchType: 'workOrderCreateDate',
    endTime: params.endTime,
    handlerStationCode: '',
    investigationResultList: [],
    mainTypeId: '1084934573554556928',
    orderCode: '',
    orderStatusList: ['closed'],
    queryScope: 'All',
    querySource: 1,
    questionnaireStatusList: [],
    responsibleDeptCode: [],
    responsibleEmployeeCode: [],
    responsibleParty: '',
    scrollId: null,
    searchType: 'orderCode',
    searchValue: '',
    showCount,
    startTime: params.startTime,
    submitOcCodeList: [],
    submitRegionCode: '',
    submitterClientCodeList: [],
    submitterDeptId: '',
    submitterSourceList: [],
    timeoutTypeList: [],
    typeIds: [],
    workOrderType: 'complaint',
  })

  return fetchAllTicketPages({ url, headers, label: '客诉工单查询', buildPageBody })
}

export type UnprocessedTicketsParams = {
  startTime: string
  endTime: string
}

export type UnprocessedTicketsResult = {
  normalTickets: unknown[]
  complaintTickets: unknown[]
  arbitrationTickets: unknown[]
}

async function fetchTicketsByWorkOrderType(
  token: string,
  params: {
    startTime: string
    endTime: string
    workOrderType: string
    mainTypeId: string
    orderStatusList: string[]
    /** 显式指定 hubcode 请求头（决定接口返回哪个站点的工单）；不传走请求上下文 / 默认站点 */
    hubcode?: string
    /** 覆盖默认请求体字段 */
    bodyOverrides?: Record<string, unknown>
  },
): Promise<VendorAnalysisSuccess<unknown[]> | VendorAnalysisError> {
  const normalizedToken = normalizeImileToken(token)
  const url = envFirstOr(['IMILE_GLOBALCS_COMPLAINT_URL'], DEFAULT_COMPLAINT_URL)
  const headers = makeGlobalcsHeaders(normalizedToken, params.hubcode)

  const buildPageBody = ({ currentPage, showCount }: TicketPageInput) => ({
    acceptCountry: resolveImileCountry(),
    adjudicateIsResponsible: '',
    adjudicateReason: [],
    arbitrationOrderStatusList: [],
    categoryValueList: [],
    channelList: [],
    createUserCode: '',
    currentHandlerCode: '',
    currentPage,
    dateSearchType: 'workOrderCreateDate',
    endTime: params.endTime,
    handlerStationCode: '',
    investigationResultList: [],
    mainTypeId: params.mainTypeId,
    orderCode: '',
    orderStatusList: params.orderStatusList,
    queryScope: 'All',
    querySource: 1,
    questionnaireStatusList: [],
    responsibleDeptCode: [],
    responsibleEmployeeCode: [],
    responsibleParty: '',
    scrollId: null,
    searchType: 'orderCode',
    searchValue: '',
    showCount,
    startTime: params.startTime,
    submitOcCodeList: [],
    submitRegionCode: '',
    submitterClientCodeList: [],
    submitterDeptId: '',
    submitterSourceList: [],
    timeoutTypeList: [],
    typeIds: [],
    workOrderType: params.workOrderType,
    ...params.bodyOverrides,
  })

  return fetchAllTicketPages({ url, headers, label: `工单查询(${params.workOrderType})`, buildPageBody })
}

type TicketQueryScope = {
  hubcode?: string
  bodyOverrides?: Record<string, unknown>
  /** 仲裁工单子类型，不传表示不限 */
  arbitrationTypeIds?: string[]
}

export async function fetchUnprocessedTickets(
  token: string,
  params: UnprocessedTicketsParams,
  { hubcode, bodyOverrides, arbitrationTypeIds = [] }: TicketQueryScope = {},
): Promise<VendorAnalysisSuccess<UnprocessedTicketsResult> | VendorAnalysisError> {
  const common = { startTime: params.startTime, endTime: params.endTime, hubcode, bodyOverrides }
  const [normalRes, complaintRes, arbitrationRes] = await Promise.all([
    fetchTicketsByWorkOrderType(token, {
      ...common,
      workOrderType: 'normal',
      mainTypeId: '1084982732691562497',
      orderStatusList: ['pending', 'processing'],
    }),
    fetchTicketsByWorkOrderType(token, {
      ...common,
      workOrderType: 'complaint',
      mainTypeId: '1084934573554556928',
      orderStatusList: ['pending', 'processing'],
    }),
    fetchTicketsByWorkOrderType(token, {
      ...common,
      workOrderType: 'arbitration',
      mainTypeId: '1267665135288328192',
      orderStatusList: ['1', '3'],
      bodyOverrides: { ...bodyOverrides, typeIds: arbitrationTypeIds },
    }),
  ])

  if (!normalRes.ok) return normalRes
  if (!complaintRes.ok) return complaintRes
  if (!arbitrationRes.ok) return arbitrationRes

  return {
    ok: true,
    data: {
      normalTickets: normalRes.data,
      complaintTickets: complaintRes.data,
      arbitrationTickets: arbitrationRes.data,
    },
  }
}

/** 工单推送只关注这几类仲裁工单 */
const WORK_ORDER_PUSH_ARBITRATION_TYPE_IDS = [
  '1267666208967340032',
  '1296116068410101761',
  '1267665819257675777',
  '1343665846769369088',
]

/**
 * 工单推送专用：站点范围由 hubcode 请求头决定（实测请求体 handlerStationCode 留空即可），必须显式传配置的站点，
 * 否则定时任务会落到默认站点、「立刻推送」会落到页面站点选择器。
 * timezone 请求头同时影响 startTime/endTime 的解释和返回时间，固定 AUS（墨尔本），
 * 与 computeWorkOrderPushWindow、卡片截止时间的解析口径一致；不影响查询 NZL 站点的工单。
 */
export async function fetchWorkOrderPushTickets(
  token: string,
  params: UnprocessedTicketsParams & { stationCode: string },
): Promise<VendorAnalysisSuccess<UnprocessedTicketsResult> | VendorAnalysisError> {
  return runWithImileCountry('AUS', () =>
    fetchUnprocessedTickets(token, params, {
      hubcode: params.stationCode,
      bodyOverrides: {
        acceptCountry: '',
        querySource: 4,
        claimAuditResults: [],
        financeClaimProgresses: [],
        isUploadClaimResult: '',
      },
      arbitrationTypeIds: WORK_ORDER_PUSH_ARBITRATION_TYPE_IDS,
    }),
  )
}

export type WaybillParams = {
  startTime: string
  endTime: string
}

const WAYBILL_PAGE_SIZE = 1000
const WAYBILL_CONCURRENCY = 1
const WAYBILL_PAGE_DELAY_MS = 600

export async function fetchVendorWaybills(
  token: string,
  params: WaybillParams,
): Promise<VendorAnalysisSuccess<unknown[]> | VendorAnalysisError> {
  const normalizedToken = normalizeImileToken(token)
  const url = envFirstOr(['IMILE_VENDOR_WAYBILL_URL'], DEFAULT_WAYBILL_URL)
  const headers = makeDcWaybillHeaders(normalizedToken)

  const result = await fetchPaginatedResultRows({
    label: '供应商运单查询',
    pageShowCount: WAYBILL_PAGE_SIZE,
    concurrency: WAYBILL_CONCURRENCY,
    pageDelayMs: WAYBILL_PAGE_DELAY_MS,
    buildPageBody: ({ currentPage, showCount }) => ({
      actualReceiveStation: '',
      currentPage,
      dateSearchType: 'firstCountry',
      endTime: params.endTime,
      labelOrderCodes: [] as string[],
      mainWaybillNos: [] as string[],
      platformNos: [] as string[],
      referenceNos: [] as string[],
      showCount,
      startTime: params.startTime,
      waybillNos: [] as string[],
    }),
    requestPage: (body) =>
      requestImileApi({ url, method: 'POST', headers, body, label: '供应商运单查询' }),
  })

  if (!result.ok) return { ok: false, status: result.status, message: result.message }
  return { ok: true, data: result.records }
}

export type LongTailOrdersParams = {
  stationCodes: string[]
}

function sevenDaysAgo(): string {
  const d = new Date()
  d.setDate(d.getDate() - 7)
  return d.toISOString().slice(0, 10)
}

/** 11点前打标行：核心实现统一在 vendorAnalysis/before11Aggregate，这里保留类型别名 */
export type SlimPickupRow = Before11TaggedRow

/**
 * 11点前出仓运单：只出【全量原始打标行】(before11Exit 按时间打标，不做任何范围过滤)。
 * 出仓率/未出仓单号/司机出率的白名单过滤与投影全部在业务层（aggregate.ts）实现——
 * 取数层保持数据干净，与「24H派签」由 aggregateDispatch24hByVendor 在业务层统计对称。
 */
export async function fetchBefore11ExitRates(
  token: string,
  params: { stationCode: string; dateStr: string; regionCode?: string | null },
): Promise<VendorAnalysisSuccess<SlimPickupRow[]> | VendorAnalysisError> {
  const tz = resolveRegionTz(params.regionCode)
  const result = await fetchWaybillDetailsByInboundIndex({
    token,
    stationCode: params.stationCode,
    dateStr: params.dateStr,
    label: '11点前出仓率运单查询',
  })
  if (!result.ok) return { ok: false, status: result.status ?? 502, message: result.message }

  const pickupRows = tagBefore11Rows({
    rows: result.records as Array<Record<string, unknown>>,
    before11ThresholdMs: computeBefore11ThresholdMs(params.dateStr, tz),
  })

  return { ok: true, data: pickupRows }
}

export async function fetchLongTailOrders(
  token: string,
  params: LongTailOrdersParams,
): Promise<VendorAnalysisSuccess<unknown[]> | VendorAnalysisError> {
  const normalizedToken = normalizeImileToken(token)
  const url = envFirstOr(['IMILE_VENDOR_LONG_TAIL_URL'], DEFAULT_LONG_TAIL_URL)
  const headers = makeDsSaasTmsHeaders(normalizedToken)

  const body = {
    country: resolveImileCountry(),
    currentPage: 1,
    end: sevenDaysAgo(),
    fromOc: false,
    ocCenterCode: 'S210206',
    orderTypes: [],
    scanType: '500',
    scanTypeList: ['500'],
    showCount: 5000,
    start: '',
    stockReportType: 'notClosed',
    stockStationCodes: params.stationCodes,
  }

  console.log('[长尾单] 请求参数:', JSON.stringify(body, null, 2))

  const result = await requestImileApi({ url, method: 'POST', headers, body, label: '长尾单查询' })
  if (!result.ok) {
    console.log('[长尾单] 请求失败:', result.status, result.message)
    return { ok: false, status: result.status, message: result.message, rawText: result.rawText }
  }

  const json = result.json as Record<string, unknown>
  const obj = json?.resultObject as Record<string, unknown> | null | undefined
  const items = Array.isArray(obj?.results) ? (obj.results as unknown[]) : []

  console.log('[长尾单] 返回总条数:', items.length)
  if (items.length > 0) {
    console.log('[长尾单] 第一条数据:', JSON.stringify(items[0], null, 2))
  } else {
    console.log('[长尾单] 原始 resultObject:', JSON.stringify(obj, null, 2))
  }

  return { ok: true, data: items }
}
