import { getGlobalImileToken } from '../feishu/globalImileToken'
import { localDateInTz, resolveRegionTz } from '../imile/ausTimezone'
import { fetchInHubWaybillInventory } from '../imile/inHubWaybillInventory'
import { normalizeImileToken } from '../imile/shared'
import { computeDayRange } from './core/dayRange'
import { loadStationCandidates } from './dispatch24hTool'
import type { CapabilityDefinition, CapabilityParamsResult, CapabilityResult } from './core/capability'

type LongTailCandidates = { stations: Array<{ stationCode: string; stationName: string }> }

export type LongTailParams = { stationCode: string; minDays: number; maxDays?: number }

const FIELD_DESCRIPTIONS: Record<string, string> = {
  waybillNo: '运单号——这个接口只返回去重后的运单号列表，要看司机/商家编码等明细，再拿这些单号调 centerWaybillQuery 查详情',
}

/** 纯函数，单测用：校验大脑给的参数（站点要在候选名单里，minDays 必填且非负，maxDays 不能小于 minDays） */
export function validateLongTailParams(rawArgs: unknown, candidates: LongTailCandidates): CapabilityParamsResult {
  const args = (typeof rawArgs === 'object' && rawArgs !== null ? rawArgs : {}) as {
    stationCode?: unknown
    minDays?: unknown
    maxDays?: unknown
  }
  if (typeof args.stationCode !== 'string' || !args.stationCode.trim()) {
    return { ok: false, error: '缺少 stationCode，必须是候选名单里的站点编码' }
  }
  if (!candidates.stations.some((s) => s.stationCode === args.stationCode)) {
    return { ok: false, error: '站点不在当前账号权限范围内的候选名单里，换一个候选名单内的站点编码重试' }
  }
  if (typeof args.minDays !== 'number' || !Number.isFinite(args.minDays) || args.minDays < 0) {
    return { ok: false, error: '缺少 minDays（至少多少天未处理才算长尾单），必须是非负数字，比如 >=15 天就填 15' }
  }
  if (args.maxDays !== undefined && (typeof args.maxDays !== 'number' || !Number.isFinite(args.maxDays) || args.maxDays < args.minDays)) {
    return { ok: false, error: 'maxDays 如果填了必须是不小于 minDays 的数字（比如 3~6 天就是 minDays=3、maxDays=6）' }
  }
  return {
    ok: true,
    params: { stationCode: args.stationCode, minDays: args.minDays, maxDays: args.maxDays } satisfies LongTailParams,
  }
}

export const longTailCapability: CapabilityDefinition = {
  id: 'longTailOrders',
  description:
    '查询某站点在仓超过一定天数还没处理完的长尾单（按入库日期算天数），按天数区间查（比如">=15天"就是 minDays=15 不传 maxDays，' +
    '"3到6天"就是 minDays=3、maxDays=6）。返回的只是去重后的运单号列表，要看司机/商家编码等明细，' +
    '拿到运单号后再调 centerWaybillQuery 查详情。',
  glossary: {
    waybillNo: '运单号',
  },
  availableFields: FIELD_DESCRIPTIONS,

  async loadCandidates(regionCode, isSuperAdmin): Promise<Record<string, unknown>> {
    const stations = await loadStationCandidates(regionCode, isSuperAdmin)
    return { stations } satisfies LongTailCandidates
  },

  buildParamsSchema(candidates): Record<string, unknown> {
    const typed = candidates as LongTailCandidates
    return {
      type: 'object',
      properties: {
        stationCode: {
          type: 'string',
          enum: typed.stations.map((s) => s.stationCode),
          description: `候选站点：${JSON.stringify(typed.stations)}`,
        },
        minDays: { type: 'number', description: '至少多少天未处理才算长尾单，必填，比如">=15天"就填 15' },
        maxDays: { type: 'number', description: '天数区间的上限，不传表示"大于等于 minDays 天"没有上限，比如"3到6天"就是 minDays=3、maxDays=6' },
      },
      required: ['stationCode', 'minDays'],
    }
  },

  validateParams(rawArgs, candidates): CapabilityParamsResult {
    return validateLongTailParams(rawArgs, candidates as LongTailCandidates)
  },

  async fetch(params, regionCode, _isSuperAdmin, userId): Promise<CapabilityResult> {
    const typedParams = params as LongTailParams
    const token = await getGlobalImileToken(userId)
    if (!token) throw new Error('还没有配置 iMile token，请先在"系统设置"里配置好之后再试')

    const tz = resolveRegionTz(regionCode)
    const todayStr = localDateInTz(Date.now(), tz)
    const { start, end } = computeDayRange(todayStr, typedParams.minDays, typedParams.maxDays)

    const result = await fetchInHubWaybillInventory(normalizeImileToken(token), { stationCode: typedParams.stationCode, start, end })
    if (!result.ok) throw new Error(`长尾单查询${result.message}`)

    if (!result.data.length) {
      return { kind: 'computed', result: { kind: 'content', content: `站点 ${typedParams.stationCode} 在这个天数区间内没有长尾单。`, caveats: [] } }
    }
    const rows = result.data.map((waybillNo) => ({ waybillNo }))
    return { kind: 'dataset', rows, fieldDescriptions: FIELD_DESCRIPTIONS }
  },
}
