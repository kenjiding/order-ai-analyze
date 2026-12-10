/**
 * 拉某站点一段下单日期的「中心运单查询」导出（dc.imile.com，dateSearchType=waybill，不带运单号）。
 * 复用 ds 版的列定义/导出编排，只换门户头与 ipep 域名。
 */
import {
  BIZ_TYPE,
  CENTER_WAYBILL_QUERY_COLUMN_MAP,
  JOB_NAME,
  MODULE_ID,
  TITLES_XML,
  buildQueryContent,
} from '../imile/centerWaybillQuery'
import { fetchImileExportRows, type ImileExportJobPage } from '../imile/ipepExportJob'
import { IMILE_DC_SCAN_QUERY_PORTAL } from '../imile/portal'
import { envFirstOr, runWithImileCountry, runWithImileHubcode } from '../imile/shared'

/**
 * resourceCode/path 沿用 dc 门户默认，未经抓包确认「中心运单查询」在 dc 的真实值：
 * 鉴权失败时用 IMILE_ORDER_VOLUME_EXPORT_RESOURCE_CODE / _PATH 勘误（见 portal.ts 的 env 约定）。
 */
const PAGE: ImileExportJobPage = {
  envPrefix: 'IMILE_ORDER_VOLUME_EXPORT',
  defaults: IMILE_DC_SCAN_QUERY_PORTAL,
  ipepOrigin: 'https://dc.imile.com',
}

/** 单次导出行数上限。按日期区间导出没有「单号批次」的天然边界，给大值避免被默认 9999 静默截断 */
const SHOW_COUNT = Number(envFirstOr(['ORDER_VOLUME_EXPORT_SHOW_COUNT'], '200000')) || 200000

export async function fetchOrderVolumeRows(input: {
  token: string
  stationCode: string
  regionCode: string
  startDate: string
  endDate: string
}): Promise<{ ok: true; rows: Record<string, string>[] } | { ok: false; message: string }> {
  const country = input.regionCode === 'NZ' ? 'NZL' : 'AUS'
  // cron/worker 没有 HTTP 上下文，hubcode 与国家必须显式带上，否则退回默认站点和 AUS
  const result = await runWithImileCountry(country, () =>
    runWithImileHubcode(input.stationCode, () =>
      fetchImileExportRows(
        input.token,
        PAGE,
        {
          jobType: 1,
          bizType: BIZ_TYPE,
          jobName: JOB_NAME,
          titles: TITLES_XML,
          queryContent: buildQueryContent({
            waybillNos: [],
            startTime: `${input.startDate} 00:00:00`,
            endTime: `${input.endDate} 23:59:59`,
            showCount: SHOW_COUNT,
          }),
          moduleId: MODULE_ID,
        },
        CENTER_WAYBILL_QUERY_COLUMN_MAP,
        // 整周导出时 iMile 长时间停在 0/0，默认「80 秒无进展」会误判超时；放宽到整个 10 分钟上限
        { maxStalledAttempts: 120 },
      ),
    ),
  )
  if (!result.ok) return { ok: false, message: `下单量导出失败：${result.message}` }
  if (result.rows.length >= SHOW_COUNT) return { ok: false, message: `下单量导出达到 ${SHOW_COUNT} 行上限，结果可能被截断` }
  return { ok: true, rows: result.rows }
}
