/**
 * 到件扫描（入站）记录的取数 + 缓存编排——从 centerWaybillQueryTool.ts 里独立出来，因为这段逻辑现在有
 * 两个消费者：centerWaybillQueryTool（按时间范围查运单详情时，先靠它拿 waybillNo + 补 scanDate/operator）
 * 和 inboundScanQueryTool（直接把入站扫描记录自己当数据集回答问题，不需要再多打一轮运单详情导出）。
 * 两边共用同一套"查缓存 → 缺的天数导出 → 读回缓存"流程，以及同一条 7 天上限/权限识别判定，
 * 不是各自抄一份——一个上游接口的取数细节只在一个地方维护。
 */
import { getGlobalImileToken } from '../../feishu/globalImileToken'
import {
  enumerateDates,
  fetchAndStoreInboundScanDays,
  inboundCacheToday,
  loadInboundScanCacheDays,
  loadInboundScanExportRecords,
  missingInboundScanDates,
} from '../../imile/inboundScanCache'
import { POLL_ABORTED_STATUS, type ExportStepNotice } from '../../imile/ipepExportJob'
import { isLikelyImilePermissionDenied, normalizeImileToken } from '../../imile/shared'
import type { AgentRunNotice } from '../agentRunEvents'
import type { CapabilityParamsResult } from './capability'

/** 按时间范围查入站数据，单次最多支持的天数——iMile 到件扫描导出按天跑，范围太长会把一次查询拖得
 * 很久、也会让单次返回的运单量失控，必须在喂给上游之前先挡住，不能等查完才在别的闸口被拒 */
export const MAX_INBOUND_QUERY_DAYS = 7

/** 两个能力的 validateParams 共用同一条 7 天上限判定，错误文案只在一处维护 */
export function validateInboundDateRangeSpan(startDate: string, endDate: string): CapabilityParamsResult {
  const spanDays = enumerateDates(startDate, endDate).length
  if (spanDays > MAX_INBOUND_QUERY_DAYS) {
    return {
      ok: false,
      error:
        `按时间范围查入站数据一次最多支持 ${MAX_INBOUND_QUERY_DAYS} 天，当前请求跨度 ${spanDays} 天——数据量太大，` +
        '请提醒用户由于数据量巨大一次最多只能分析一周的数据，缩小到 7 天以内，或分成多段按周分别查询后再汇总',
    }
  }
  return { ok: true, params: undefined }
}

export type ResolvedInboundScan =
  | { ok: true; records: Record<string, string>[] }
  | { ok: false; paused: true }
  /** 命中说明当前 token 大概率没有这个站点的数据权限——不是"当天没有入站"，调用方应该直接把这句话
   * 当成最终答案告知用户，不能继续往下算成"查到 0 条" */
  | { ok: false; permissionDenied: string }

/** 没有具体运单号、只给了站点+时间范围：按站点+日期读到件扫描缓存，缺的天（含当天）再导出并写入，
 * 返回这个区间内的全部原始入站扫描记录（含 operator/scanStation/clientCode 等，不裁剪字段）。 */
export async function resolveInboundScanRecords(
  params: { startDate: string; endDate: string; stationCode: string },
  userId: string,
  reportSubProgress?: (notice: AgentRunNotice) => Promise<void>,
  /** 协作式暂停标志：这一步本身是个可能耗时很久的导出轮询，必须能被暂停，不能让用户点了暂停还是只能
   * 干等到轮询超时 */
  checkPauseRequested?: () => Promise<boolean>,
): Promise<ResolvedInboundScan> {
  if (await checkPauseRequested?.()) return { ok: false, paused: true }

  const token = await getGlobalImileToken(userId)
  if (!token) throw new Error('还没有配置 iMile token，请先在"系统设置"里配置好之后再试')

  const dates = enumerateDates(params.startDate, params.endDate)
  const cached = await loadInboundScanCacheDays(params.stationCode, dates)
  const missing = missingInboundScanDates({ dates, cached, today: inboundCacheToday() })
  if (missing.length === 0) {
    await reportSubProgress?.(`命中到件缓存，直接复用 ${params.startDate} ~ ${params.endDate} 的扫描记录`)
  } else {
    await reportSubProgress?.(`正在按时间范围（${missing[0]} ~ ${missing[missing.length - 1]}）查到件扫描记录…`)
    const stored = await fetchAndStoreInboundScanDays({
      imileToken: normalizeImileToken(token),
      stationCode: params.stationCode,
      startDate: missing[0]!,
      endDate: missing[missing.length - 1]!,
      writeDates: missing,
      onStep: reportSubProgress as ((notice: ExportStepNotice) => void | Promise<void>) | undefined,
      shouldAbort: checkPauseRequested,
    })
    if (!stored.ok) {
      if (stored.status === POLL_ABORTED_STATUS) return { ok: false, paused: true }
      if (isLikelyImilePermissionDenied(stored)) {
        return {
          ok: false,
          permissionDenied: `当前账号的 iMile token 没有「${params.stationCode}」这个站点的入站数据权限（接口返回未授权），不是这个站点当天没有包裹，请确认 token 配置或换一个有权限的站点`,
        }
      }
      throw new Error(`到件扫描查询${stored.message}`)
    }
  }

  const records = await loadInboundScanExportRecords(params.stationCode, dates)
  if (!records) throw new Error('到件缓存写入后仍缺日期')
  return { ok: true, records }
}
