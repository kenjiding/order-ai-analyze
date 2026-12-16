import {
  envFirstOr,
  isRecord,
  normalizeImileToken,
  readDefaultImileHubcode,
} from './shared'
import { requestImileApi } from './client'
import { buildImilePortalHeaders, IMILE_DS_ABNORMAL_EXPORT_PORTAL, IMILE_DS_CLOSURE_PORTAL } from './portal'
import { readResultListRows, readResultObject } from './resultObject'
import { fetchImileExportColumnValues, fetchImileExportRows, type ExportJobPollOptions } from './ipepExportJob'

export type ClosureVendorOption = {
  key: string
  value: string
  label: string | null
}

export type ClosureDriverVendorResult = {
  driverId: string
  vendorCode: string
  vendorName: string
}

/** 司机查询命中的单条记录；按名字查询时可能命中多条，需由调用方决定取哪条。 */
export type ClosureDriverVendorMatch = {
  driverId: string
  driverName: string
  vendorCode: string
  vendorName: string
}

type ClosureApiError = {
  ok: false
  status: number
  message: string
  rawText?: string
}

const DEFAULT_CLOSE_SEARCH_REASON = 'aus_Packet_loss_in_the_station'
/** 异常完结清单异步导出对应的 bizType/moduleId（抓包自「Abnormal List」导出按钮） */
const CLOSE_EXPORT_BIZ_TYPE = 18183
const CLOSE_EXPORT_MODULE_ID = 10022
const CLOSE_EXPORT_JOB_NAME = 'Abnormal List'
const CLOSE_EXPORT_WAYBILL_COLUMN = '运单号'

function makeClosureHeaders(token: string): Record<string, string> {
  return buildImilePortalHeaders({
    token,
    envPrefix: 'IMILE_CLOSURE',
    defaults: IMILE_DS_CLOSURE_PORTAL,
    sharedEnvPrefixes: ['IMILE_TRACK'],
  })
}

export function buildCloseExportQueryContent(input: {
  start: string
  end: string
  exceptionCloseReason: string
}): string {
  return JSON.stringify({
    selectAll: false,
    waybillNos: [],
    start: input.start,
    end: input.end,
    dateSearchType: 'end',
    exceptionCloseReason: input.exceptionCloseReason,
    auditStatus: 'finish',
    orderCode: '',
  })
}

/**
 * 查「异常完结」里原因为 exceptionCloseReason（默认库内丢包）且时间范围内的运单号。
 * 直连 saastms/v1/biz/exception/close/search 会被 iMile 风控限流（见 2026-11 排查记录），
 * 改走 ipep 异步导出任务（建任务 → 轮询 → 换链接下载 xlsx）绕开限流。
 */
export async function queryClosedPacketLossWaybills(input: {
  imileToken: string
  start: string
  end: string
  exceptionCloseReason?: string
}): Promise<{ ok: true; waybillNos: string[] } | ClosureApiError> {
  const token = normalizeImileToken(input.imileToken)
  const start = String(input.start ?? '').trim()
  const end = String(input.end ?? '').trim()
  if (!start || !end) {
    return { ok: false, status: 400, message: '异常闭环查询缺少 start 或 end' }
  }
  const exceptionCloseReason = String(
    input.exceptionCloseReason ?? DEFAULT_CLOSE_SEARCH_REASON,
  ).trim()
  if (!exceptionCloseReason) {
    return { ok: false, status: 400, message: '异常闭环查询缺少 exceptionCloseReason' }
  }

  const result = await fetchImileExportColumnValues(
    token,
    { envPrefix: 'IMILE_CLOSURE_EXPORT', defaults: IMILE_DS_ABNORMAL_EXPORT_PORTAL },
    {
      jobType: 1,
      bizType: CLOSE_EXPORT_BIZ_TYPE,
      jobName: CLOSE_EXPORT_JOB_NAME,
      queryContent: buildCloseExportQueryContent({ start, end, exceptionCloseReason }),
      moduleId: CLOSE_EXPORT_MODULE_ID,
    },
    CLOSE_EXPORT_WAYBILL_COLUMN,
  )
  if (!result.ok) {
    return { ok: false, status: result.status, message: `异常闭环搜索${result.message}`, rawText: result.rawText }
  }

  return { ok: true, waybillNos: [...new Set(result.values)] }
}

/** 异常完结清单导出列（表头 → 字段名），抓包自「Abnormal List」导出的列定义 */
export const CLOSE_EXPORT_COLUMN_MAP: Record<string, string> = {
  完结时间: 'closeTime',
  运单号: 'waybillNo',
  异常完结原因: 'exceptionCloseReasonDesc',
  异常完结备注: 'exceptionRemark',
  商家编码: 'clientCode',
  派件网点名称: 'deliveryStationName',
  最新问题件时间: 'lastProblemTime',
  最新问题件原因: 'lastProblemReasonDesc',
  最新问题件备注: 'lastProblemRemark',
  最新扫描网点名称: 'lastScanStationName',
  最新扫描类型: 'lastScanTypeDesc',
  最新扫描时间: 'lastScanTime',
  操作人名称: 'operatorName',
  操作人所属网点名称: 'operatorStationName',
  区域中心: 'consigneeCountry',
  总金额: 'totalAmount',
  扣款明细: 'deductionListStr',
  审核人: 'auditUserName',
  审核结果: 'auditResult',
  审核时间: 'auditTime',
  是否暴力: 'violenceDesc',
  供应商: 'vendorName',
  责任网点: 'responsibleOcName',
  上传申报价值: 'customerDeclaredValueStr',
  币种: 'customerDeclaredCurrency',
  申诉: 'blExplainDesc',
  异常完结前最新扫描类型: 'preLastScanType',
  异常完结前最新扫描网点: 'preLastScanOcName',
  异常完结前最新扫描时间: 'preLastScanTime',
}

/** 导出接口的 titles 参数（列定义 XML），由上面的映射生成，避免两份清单对不齐 */
export function buildCloseExportTitlesXml(): string {
  const titles = Object.entries(CLOSE_EXPORT_COLUMN_MAP)
    .map(([name, title]) => `<exlTitle name="${name}" title="${title}" colspan="1" rowspan="1" group="false"></exlTitle>`)
    .join('')
  return (
    '<?xml version="1.0" encoding="utf-8"?><exl-title-list xmlns="http://schema.imile.com/exl-title-list" ' +
    'xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" ' +
    'xsi:schemaLocation="http://schema.imile.com/exl-title-list http://schema.imile.com/exl-title-list/exl-title-list.xsd">' +
    `<exlTitles>${titles}</exlTitles></exl-title-list>`
  )
}

/**
 * 同上一个查询，但返回整行明细。站点过滤走请求头 hubcode——调用方用 runWithImileHubcode 指定站点，
 * 不指定会静默落到默认站点。
 */
export async function queryClosedPacketLossRows(
  input: { imileToken: string; start: string; end: string; exceptionCloseReason: string },
  pollOptions?: ExportJobPollOptions,
): Promise<{ ok: true; rows: Record<string, string>[] } | ClosureApiError> {
  const result = await fetchImileExportRows(
    normalizeImileToken(input.imileToken),
    { envPrefix: 'IMILE_CLOSURE_EXPORT', defaults: IMILE_DS_ABNORMAL_EXPORT_PORTAL },
    {
      jobType: 1,
      bizType: CLOSE_EXPORT_BIZ_TYPE,
      jobName: CLOSE_EXPORT_JOB_NAME,
      queryContent: buildCloseExportQueryContent(input),
      moduleId: CLOSE_EXPORT_MODULE_ID,
      titles: buildCloseExportTitlesXml(),
    },
    CLOSE_EXPORT_COLUMN_MAP,
    pollOptions,
  )
  if (!result.ok) {
    return { ok: false, status: result.status, message: `异常闭环搜索${result.message}`, rawText: result.rawText }
  }
  // 表头对不上时每行会是空对象——要报错，不能当成"查到了但没有运单号"
  if (result.rows.length && !result.rows.some((row) => row.waybillNo)) {
    return { ok: false, status: 502, message: '异常闭环导出文件缺少「运单号」列' }
  }
  return { ok: true, rows: result.rows }
}

function readVendorRows(payload: unknown): unknown[] {
  return readResultListRows(payload)
}

function normalizeVendorOption(raw: unknown): ClosureVendorOption | null {
  if (!isRecord(raw)) return null
  const key = String(raw.vendorCode ?? raw.code ?? raw.key ?? '').trim()
  const value = String(raw.vendorName ?? raw.name ?? raw.value ?? '').trim()
  if (!key && !value) return null
  return {
    key: key || value,
    value: value || key,
    label: null,
  }
}

export function readClosureDefaultStationCode(): string {
  return readDefaultImileHubcode()
}

export async function queryClosureVendorOptions(
  imileToken: string
): Promise<{ ok: true; vendors: ClosureVendorOption[] } | ClosureApiError> {
  const token = normalizeImileToken(imileToken)
  const url = envFirstOr(['IMILE_CLOSURE_VENDOR_URL'], 'https://ds.imile.com/hermes/vendor/getAllList')
  const res = await requestImileApi({
    url,
    method: 'GET',
    headers: makeClosureHeaders(token),
    label: '供应商列表',
    retryBusy: false,
  })

  if (!res.ok) {
    return {
      ok: false,
      status: res.status,
      message: res.message,
      rawText: res.rawText,
    }
  }

  const vendors = readVendorRows(res.json)
    .map((row) => normalizeVendorOption(row))
    .filter((row): row is ClosureVendorOption => row !== null)
  return { ok: true, vendors }
}

type DriverQueryPayload = {
  auditStatus: 'PASS'
  auditType: string
  currentPage: number
  deptCode: string
  driverCode: string
  driverName: string
  employeeTypeList: string[]
  functional: string
  isDtl: string
  multiDriverCode: string
  postCode: string
  showCount: number
  showSubOrganizationEmployee: number
  stationCode: string
  status: 'ACTIVE'
  vehicleModel: string
  vendorCode: string
}

function buildDriverQueryPayload(input: {
  driverId?: string
  driverName?: string
  stationCode: string
}): DriverQueryPayload {
  return {
    auditStatus: 'PASS',
    auditType: '',
    currentPage: 1,
    deptCode: '',
    driverCode: '',
    driverName: input.driverName ?? '',
    employeeTypeList: [],
    functional: '',
    isDtl: '',
    multiDriverCode: input.driverId ?? '',
    postCode: '',
    showCount: 20,
    showSubOrganizationEmployee: 1,
    stationCode: input.stationCode,
    status: 'ACTIVE',
    vehicleModel: '',
    vendorCode: '',
  }
}

function readDriverResultRows(payload: unknown): Record<string, unknown>[] {
  const resultObject = readResultObject(payload)
  if (!isRecord(resultObject) || !Array.isArray(resultObject.results)) return []
  return resultObject.results.filter(isRecord)
}

function normalizeDriverMatch(raw: Record<string, unknown>): ClosureDriverVendorMatch | null {
  const vendorCode = String(raw.vendorCode ?? '').trim()
  const vendorName = String(raw.vendorName ?? '').trim()
  if (!vendorCode && !vendorName) return null
  return {
    driverId: String(raw.driverCode ?? raw.driverId ?? '').trim(),
    driverName: String(raw.driverName ?? '').trim(),
    vendorCode: vendorCode || vendorName,
    vendorName: vendorName || vendorCode,
  }
}

/** iMile 按 driverName 查询可能是模糊匹配，需要用输入值精确回筛，避免把同前缀的其他司机当成命中。 */
function pickExactDriverMatch(
  matches: ClosureDriverVendorMatch[],
  keyword: string
): ClosureDriverVendorMatch | null {
  const needle = keyword.trim().toLowerCase()
  if (!needle) return null
  return (
    matches.find(
      (m) => m.driverId.toLowerCase() === needle || m.driverName.toLowerCase() === needle
    ) ?? null
  )
}

export type ClosureExceptionAddInput = {
  imileToken: string
  waybillNo: string
  exceptionCloseReason: string
  exceptionHandleRemark: string
  vendorCode: string
  violence: '0' | '1'
}

export async function addClosureException(
  input: ClosureExceptionAddInput
): Promise<{ ok: true } | ClosureApiError> {
  const token = normalizeImileToken(input.imileToken)
  const url = envFirstOr(
    ['IMILE_CLOSURE_ADD_URL'],
    'https://ds.imile.com/saastms/v1/biz/exception/close/add'
  )
  const body = {
    attachmentFileList: [],
    chargebackList: [],
    exceptionCloseReason: input.exceptionCloseReason,
    exceptionHandleRemark: input.exceptionHandleRemark,
    vendorCode: input.vendorCode,
    violence: input.violence,
    waybillNo: input.waybillNo,
  }
  const res = await requestImileApi({
    url,
    method: 'POST',
    headers: makeClosureHeaders(token),
    body,
    label: '异常完结新增',
    retryBusy: false,
  })

  if (!res.ok) {
    return {
      ok: false,
      status: res.status,
      message: res.message,
      rawText: res.rawText,
    }
  }

  return { ok: true }
}

/**
 * 司机供应商查询。driverId 走 multiDriverCode，driverName 走 driverName（轨迹「分配」事件只有名字没有 ID）。
 * 返回全部候选与精确匹配项，由调用方决定在多条命中时是取值还是标注不确定。
 */
export async function queryDriverVendor(input: {
  imileToken: string
  driverId?: string
  driverName?: string
  stationCode: string
}): Promise<
  { ok: true; matches: ClosureDriverVendorMatch[]; exact: ClosureDriverVendorMatch | null } | ClosureApiError
> {
  const token = normalizeImileToken(input.imileToken)
  const url = envFirstOr(
    ['IMILE_CLOSURE_DRIVER_URL'],
    'https://ds.imile.com/lm/express/base/v1/biz/driver/page'
  )
  const body = buildDriverQueryPayload({
    driverId: input.driverId,
    driverName: input.driverName,
    stationCode: input.stationCode,
  })
  const res = await requestImileApi({
    url,
    method: 'POST',
    headers: makeClosureHeaders(token),
    body,
    label: '司机查询',
    retryBusy: false,
  })

  if (!res.ok) {
    return {
      ok: false,
      status: res.status,
      message: res.message,
      rawText: res.rawText,
    }
  }

  const matches = readDriverResultRows(res.json)
    .map(normalizeDriverMatch)
    .filter((m): m is ClosureDriverVendorMatch => m !== null)
  const keyword = String(input.driverId ?? input.driverName ?? '')
  return { ok: true, matches, exact: pickExactDriverMatch(matches, keyword) }
}

export async function queryDriverVendorByDriverId(input: {
  imileToken: string
  driverId: string
  stationCode: string
}): Promise<{ ok: true; result: ClosureDriverVendorResult | null } | ClosureApiError> {
  const res = await queryDriverVendor({
    imileToken: input.imileToken,
    driverId: input.driverId,
    stationCode: input.stationCode,
  })
  if (!res.ok) return res

  // 保持既有调用方（异常完结抽屉自动回填供应商）的行为不变：始终取第一条命中。
  const first = res.matches[0]
  if (!first) return { ok: true, result: null }
  return {
    ok: true,
    result: {
      driverId: input.driverId,
      vendorCode: first.vendorCode,
      vendorName: first.vendorName,
    },
  }
}
