import { getGlobalImileToken } from '../feishu/globalImileToken'
import { CLOSE_EXPORT_COLUMN_MAP, queryClosedPacketLossRows } from '../imile/closure'
import { enumerateDates } from '../imile/inboundScanCache'
import { POLL_ABORTED_STATUS, type ExportStepNotice } from '../imile/ipepExportJob'
import { runWithImileHubcode } from '../imile/shared'
import type { CapabilityDefinition, CapabilityParamsResult, CapabilityResult } from './core/capability'

/** 上游限制：异常完结查询时间范围不超过 1 个月（同丢包监控页） */
const MAX_LOSS_QUERY_DAYS = 31

const LOSS_REASONS = {
  in: { code: 'aus_Packet_loss_in_the_station', label: '库内丢失' },
  out: { code: 'aus_packet_loss_out_the_station', label: '库外丢失' },
} as const

export type PackageLossQueryParams = {
  stationCode: string
  lossType: keyof typeof LOSS_REASONS | 'all'
  startDate: string
  endDate: string
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/

export function validatePackageLossQueryParams(rawArgs: unknown): CapabilityParamsResult {
  const args = (typeof rawArgs === 'object' && rawArgs !== null ? rawArgs : {}) as Record<string, unknown>
  const stationCode = typeof args.stationCode === 'string' ? args.stationCode.trim() : ''
  if (!stationCode) return { ok: false, error: '缺少 stationCode，先用 stationQuery 核对出要查的站点对应的编码' }
  const lossType = args.lossType ?? 'all'
  if (lossType !== 'in' && lossType !== 'out' && lossType !== 'all') {
    return { ok: false, error: 'lossType 只能是 in（库内丢失）、out（库外丢失）或 all（两种都查）' }
  }
  const startDate = String(args.startDate ?? '').trim()
  const endDate = String(args.endDate ?? '').trim()
  if (!DATE_RE.test(startDate) || !DATE_RE.test(endDate) || endDate < startDate) {
    return { ok: false, error: '需要提供 startDate/endDate（YYYY-MM-DD，按完结时间），且结束不能早于开始' }
  }
  if (enumerateDates(startDate, endDate).length > MAX_LOSS_QUERY_DAYS) {
    return { ok: false, error: `丢包查询时间范围一次最多 ${MAX_LOSS_QUERY_DAYS} 天，请缩小范围或分段查询` }
  }
  return { ok: true, params: { stationCode, lossType, startDate, endDate } satisfies PackageLossQueryParams }
}

const FIELD_LABELS: Record<string, string> = {
  ...Object.fromEntries(Object.entries(CLOSE_EXPORT_COLUMN_MAP).map(([zh, field]) => [field, zh])),
  lossType: '丢包类型：库内丢失/库外丢失',
}

export const packageLossQueryCapability: CapabilityDefinition = {
  id: 'packageLossQuery',
  summary: '查询丢包（库内/库外丢失）明细',
  description:
    '按站点 + 完结时间范围查已完结定责的丢包运单明细：库内丢包/丢失（lossType=in）、库外丢包/丢失（lossType=out），' +
    '用户只说"丢包"没分库内库外时传 all。带派件网点、最新扫描、申报价值、审核结果等。不含尚未完结的疑似丢失件，' +
    `一次最多 ${MAX_LOSS_QUERY_DAYS} 天。`,
  glossary: {
    closeTime: '完结时间，查询的时间范围按它筛',
    lossType: '库内丢失/库外丢失',
  },
  availableFields: FIELD_LABELS,
  claims: [{ field: 'waybillNo', type: 'waybill.no', role: 'key' }],
  inputClaims: [
    // 站点走请求头 hubcode，传错不报错、静默返回另一个站点的数据
    { param: 'stationCode', type: 'station.code', providedBy: ['stationQuery'], mustComeFromAuthoritativeSource: true },
  ],

  async loadCandidates(): Promise<Record<string, unknown>> {
    return {}
  },

  buildParamsSchema(): Record<string, unknown> {
    return {
      type: 'object',
      properties: {
        stationCode: { type: 'string', description: '站点编码，必填。不确定就先调用 stationQuery 核对出真实存在的站点编码再传。' },
        lossType: { type: 'string', enum: ['in', 'out', 'all'], description: 'in=库内丢失，out=库外丢失，all=两种都查' },
        startDate: { type: 'string', description: 'YYYY-MM-DD，按完结时间' },
        endDate: { type: 'string', description: `YYYY-MM-DD，一次最多跨 ${MAX_LOSS_QUERY_DAYS} 天` },
      },
      required: ['stationCode', 'lossType', 'startDate', 'endDate'],
    }
  },

  validateParams(rawArgs): CapabilityParamsResult {
    return validatePackageLossQueryParams(rawArgs)
  },

  async fetch(params, _regionCode, _isSuperAdmin, userId, reportSubProgress, checkPauseRequested): Promise<CapabilityResult> {
    const { stationCode, lossType, startDate, endDate } = params as PackageLossQueryParams
    const token = await getGlobalImileToken(userId)
    if (!token) throw new Error('还没有配置 iMile token，请先在"系统设置"里配置好之后再试')

    const rows: Record<string, string>[] = []
    // 串行：同一账号同时建两个导出任务会撞上 iMile 的"任务进行中"限制
    for (const type of lossType === 'all' ? (['in', 'out'] as const) : [lossType]) {
      const { code, label } = LOSS_REASONS[type]
      const result = await runWithImileHubcode(stationCode, () =>
        queryClosedPacketLossRows(
          { imileToken: token, start: `${startDate} 00:00:00`, end: `${endDate} 23:59:59`, exceptionCloseReason: code },
          {
            onStep: async (notice: ExportStepNotice) => {
              await reportSubProgress?.({ ...notice, label: `${label}：${notice.label}` })
            },
            shouldAbort: checkPauseRequested,
          },
        ),
      )
      if (!result.ok) {
        if (result.status === POLL_ABORTED_STATUS) return { kind: 'paused' }
        throw new Error(`${label}查询失败：${result.message}`)
      }
      rows.push(...result.rows.map((row) => ({ ...row, lossType: label })))
    }

    if (!rows.length) {
      return {
        kind: 'computed',
        result: { kind: 'content', content: `站点 ${stationCode} 在 ${startDate} ~ ${endDate} 内没有丢包记录（丢包数为 0）。`, caveats: [] },
      }
    }
    return { kind: 'dataset', rows, fieldDescriptions: FIELD_LABELS }
  },
}
