/**
 * 区域大盘清货数据推送专用的 iMile 取数：大区列表 + 派件统计 + 签收统计 + 仓内/仓外库存。
 * 定时任务无 HTTP 请求上下文，hubcode 统一用 overrides.hubcode = regionCode 显式传。
 */
import { requestImileApi } from './client'
import { fetchImileExportRows, type ImileExportJobPage } from './ipepExportJob'
import { fetchPaginatedResultRows } from './paginatedQuery'
import {
  buildImilePortalHeaders,
  IMILE_DS_SAAS_TMS_PORTAL,
  IMILE_OC_OFD_DELIVERED_PORTAL,
  IMILE_OC_PENDING_DELIVERY_PORTAL,
  IMILE_OC_REGION_LIST_PORTAL,
  type ImilePortalDefaults,
} from './portal'
import { envFirstOr, normalizeImileToken, runWithImileHubcode } from './shared'

const DEFAULT_REGION_LIST_URL = 'https://oc.imile.com/lm/express/base/v1/search/auth/permission/station'
const DEFAULT_OUTBOUND_STOCK_URL = 'https://ds.imile.com/saastms/v1/report/stock/daWaybillInventory'

const PAGE_SIZE = 1000
const PAGE_DELAY_MS = 300
export type RegionOption = { value: string; label: string }

export type RegionClearancePushError = { ok: false; status: number; message: string }
export type RegionClearancePushSuccess<T> = { ok: true; data: T }

/**
 * 走请求头直连的几个接口分属 oc.imile.com / ds.imile.com 两个 host，各自的 resource-code / sys-portal /
 * path / 是否需要 userCode 都不一样（见各 DEFAULT_*_URL 旁的 IMILE_*_PORTAL 配置、以及调用处的
 * options）——host 差异收在每个接口自己的 portal defaults 里，这里统一一个入口拼 header，
 * 不要在各 fetch 函数里各写一遍 buildImilePortalHeaders。
 */
function regionClearanceHeaders(
  token: string,
  regionCode: string,
  defaults: ImilePortalDefaults,
  options: {
    /** 大区列表接口本身就是查大区，不需要按 hubcode 收窄范围 */
    withHubcode?: boolean
  } = {},
): Record<string, string> {
  const { withHubcode = true } = options
  return buildImilePortalHeaders({
    token: normalizeImileToken(token),
    envPrefix: 'IMILE_REGION_CLEARANCE_PUSH',
    defaults,
    overrides: withHubcode ? { hubcode: regionCode } : undefined,
  })
}

/** 大区列表（permission/station，ocType=AC,RG）；不需要 hubcode override，用默认值即可 */
export async function fetchImileRegions(
  token: string,
): Promise<RegionClearancePushSuccess<RegionOption[]> | RegionClearancePushError> {
  const baseUrl = envFirstOr(['IMILE_REGION_LIST_URL'], DEFAULT_REGION_LIST_URL)
  const url = `${baseUrl}?status=ACTIVE&countries=AUS&ocType=AC,RG`
  const headers = regionClearanceHeaders(token, '', IMILE_OC_REGION_LIST_PORTAL, { withHubcode: false })

  const result = await requestImileApi({ url, method: 'GET', headers, label: '大区列表' })
  if (!result.ok) return { ok: false, status: result.status, message: result.message }

  const json = result.json as Record<string, unknown>
  const items = Array.isArray(json?.resultObject) ? (json.resultObject as Record<string, unknown>[]) : []
  const options = items
    .map((item) => ({ value: String(item.value ?? '').trim(), label: String(item.label ?? '').trim() }))
    .filter((o) => o.value)
  return { ok: true, data: options }
}

export type RegionReportParams = { token: string; regionCode: string; startTime: string; endTime: string }

/**
 * 派件扫描 / 签收扫描 / 仓内库存走 oc 的 ipep 异步导出（建任务 → 轮询 → 下载 xlsx），流程复用 ipepExportJob。
 * iMile 限制同一账号同时只能跑一个导出任务（撞上报 task in progress），调用方需要串行调用。
 */
const EXPORT_PAGE = {
  envPrefix: 'IMILE_REGION_CLEARANCE_PUSH',
  defaults: IMILE_OC_OFD_DELIVERED_PORTAL,
  ipepOrigin: 'https://oc.imile.com',
}
const EXPORT_MODULE_ID = 10002

async function exportRegionRows(
  params: { token: string; regionCode: string },
  job: { bizType: number; jobName: string; queryContent: Record<string, unknown>; titles?: string },
  columnHeaderMap: Record<string, string>,
  page: ImileExportJobPage = EXPORT_PAGE,
): Promise<RegionClearancePushSuccess<unknown[]> | RegionClearancePushError> {
  const result = await runWithImileHubcode(params.regionCode, () =>
    fetchImileExportRows(
      params.token,
      page,
      { ...job, jobType: 1, moduleId: EXPORT_MODULE_ID, queryContent: JSON.stringify(job.queryContent) },
      columnHeaderMap,
      // 大区整天数据导出时进度可能长时间停在 0/0，默认「80 秒无进展」会误判超时，放宽到 10 分钟上限
      { maxStalledAttempts: 120 },
    ),
  )
  if (!result.ok) return { ok: false, status: result.status, message: result.message }
  // 表头对不上时解析结果会缺字段，聚合会悄悄算出 0，这里直接报错
  const missing = result.rows.length ? Object.values(columnHeaderMap).filter((f) => !(f in result.rows[0])) : []
  if (missing.length) return { ok: false, status: 502, message: `导出文件缺少列: ${missing.join(',')}` }
  return { ok: true, data: result.rows }
}

/** 派件扫描导出（按大区+日期区间） */
export function fetchOfdReportByRegion(params: RegionReportParams) {
  return exportRegionRows(
    params,
    {
      bizType: 28016,
      jobName: '派件扫描清单',
      queryContent: {
        regionCodes: params.regionCode,
        startTime: params.startTime,
        endTime: params.endTime,
        waybillNos: [],
        datasource: '',
        operatorCode: '',
        scanStationCode: '',
        dtlCode: '',
        changeDeliveryDaReason: '',
      },
    },
    { 运单号: 'waybillNo', 站点编码: 'hubCode', 司机编码: 'driverCode', 商家编码: 'clientCode' },
  )
}

/** 导出列：[表头, iMile 字段名]。页面默认列不全时用 titles 指定要哪些列，表头文字由我们定 */
type ExportColumns = [header: string, field: string][]

function buildTitlesXml(columns: ExportColumns): string {
  const items = columns
    .map(([name, field]) => `<exlTitle name="${name}" title="${field}" colspan="1" rowspan="1" group="false"/>`)
    .join('')
  return `<?xml version="1.0" encoding="utf-8"?><exl-title-list xmlns="http://schema.imile.com/exl-title-list" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:schemaLocation="http://schema.imile.com/exl-title-list http://schema.imile.com/exl-title-list/exl-title-list.xsd"><exlTitles>${items}</exlTitles></exl-title-list>`
}

/** 页面默认导出没有商家编码和司机编码，这里补上 */
const DELIVERED_COLUMNS: ExportColumns = [
  ['运单号', 'waybillNo'],
  ['站点编码', 'hubCode'],
  ['司机编码', 'driverCode'],
  ['商家编码', 'clientCode'],
]

/** 签收扫描导出（按大区+日期区间） */
export function fetchDeliveredByRegion(params: RegionReportParams) {
  return exportRegionRows(
    params,
    {
      bizType: 9999,
      jobName: 'Delivered',
      titles: buildTitlesXml(DELIVERED_COLUMNS),
      queryContent: {
        startTime: params.startTime,
        endTime: params.endTime,
        waybillNos: [],
        consigneeTaxIdNo: '',
        certificateId: '',
        regionCodes: params.regionCode,
      },
    },
    Object.fromEntries(DELIVERED_COLUMNS),
  )
}

/** 页面默认导出没有 ocCode，这里补上 */
const PENDING_DELIVERY_COLUMNS: ExportColumns = [
  ['运单号', 'waybillNo'],
  ['首次入站时间', 'inboundDate'],
  ['商家编码', 'clientCode'],
  ['库存网点编码', 'ocCode'],
]

/** 仓内库存导出（页面「仓内监控/待派件任务」的「导出全部」），按大区 hubcode 过滤 */
export function fetchPendingDeliveryInventory(params: { token: string; regionCode: string }) {
  return exportRegionRows(
    params,
    {
      bizType: 292008,
      jobName: '待派件任务-导出全部',
      titles: buildTitlesXml(PENDING_DELIVERY_COLUMNS),
      queryContent: {
        isInLocation: '',
        clientCode: '',
        orderType: '',
        queryTab: 'all',
        queryFromDs: false,
        waybillNoList: [],
      },
    },
    Object.fromEntries(PENDING_DELIVERY_COLUMNS),
    { ...EXPORT_PAGE, defaults: IMILE_OC_PENDING_DELIVERY_PORTAL },
  )
}

/** 仓外库存（daWaybillInventory，口径 allTotal，按大区 hubcode；hubcode 过滤实测有效，按全量分页拉取） */
export async function fetchOutboundStockInventory(
  params: { token: string; regionCode: string },
): Promise<RegionClearancePushSuccess<unknown[]> | RegionClearancePushError> {
  const url = envFirstOr(['IMILE_OUTBOUND_STOCK_URL'], DEFAULT_OUTBOUND_STOCK_URL)
  const headers = regionClearanceHeaders(params.token, params.regionCode, IMILE_DS_SAAS_TMS_PORTAL)

  const result = await fetchPaginatedResultRows({
    label: '仓外库存',
    pageShowCount: PAGE_SIZE,
    pageDelayMs: PAGE_DELAY_MS,
    buildPageBody: ({ currentPage, showCount }) => ({
      country: 'AUS',
      currentPage,
      end: '',
      fromOc: true,
      ocCenterCode: 'S210206',
      orderTypes: [] as string[],
      scanType: '',
      scanTypeList: ['500'],
      showCount,
      start: '',
      stockReportType: 'allTotal',
      stockStationCodes: [] as string[],
    }),
    requestPage: (body) => requestImileApi({ url, method: 'POST', headers, body, label: '仓外库存' }),
  })
  if (!result.ok) return { ok: false, status: result.status, message: result.message }
  return { ok: true, data: result.records }
}
