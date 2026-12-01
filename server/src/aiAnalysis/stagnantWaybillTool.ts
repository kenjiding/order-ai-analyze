import { localDateInTz, resolveRegionTz } from '../imile/ausTimezone'
import { loadStationCandidates } from './dispatch24hTool'
import { getGlobalImileToken } from '../feishu/globalImileToken'
import { fetchStagnantWaybills } from '../imile/stagnantWaybills'
import { normalizeImileToken } from '../imile/shared'
import { computeDayRange } from './core/dayRange'
import type { CapabilityDefinition, CapabilityParamsResult, CapabilityResult } from './core/capability'

type StagnantWaybillCandidates = { stations: Array<{ stationCode: string; stationName: string }> }

export type StagnantWaybillParams = { stationCode: string; minDays: number; maxDays?: number }

const FIELD_DESCRIPTIONS: Record<string, string> = {
  waybillNo: '运单号',
  driverName: '司机姓名',
  driverCode: '司机编码',
  driverVendorName: '司机所属承运供应商名称',
  driverVendorCode: '司机所属承运供应商编码',
  clientCode: '商家编码',
  ofdDate: '派件日期',
}

/** 纯函数，单测用：校验大脑给的参数（站点要在候选名单里，minDays 必填且非负，maxDays 不能小于 minDays） */
export function validateStagnantWaybillParams(rawArgs: unknown, candidates: StagnantWaybillCandidates): CapabilityParamsResult {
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
    return { ok: false, error: '缺少 minDays（滞留至少多少天），必须是非负数字，比如"3到6天滞留"就填 minDays=3' }
  }
  if (args.maxDays !== undefined && (typeof args.maxDays !== 'number' || !Number.isFinite(args.maxDays) || args.maxDays < args.minDays)) {
    return { ok: false, error: 'maxDays 如果填了必须是不小于 minDays 的数字（比如 3~6 天滞留就是 minDays=3、maxDays=6）' }
  }
  return {
    ok: true,
    params: { stationCode: args.stationCode, minDays: args.minDays, maxDays: args.maxDays } satisfies StagnantWaybillParams,
  }
}

export const stagnantWaybillCapability: CapabilityDefinition = {
  id: 'stagnantWaybill',
  description:
    '查询某站点在仓滞留的未妥投运单（催派口径），按滞留天数区间查（比如"3到6天滞留"就是 minDays=3、maxDays=6，' +
    '"7天以上滞留"就是 minDays=7 不传 maxDays）。不是库内丢失异常判定那一套口径。返回的是原始数据集，' +
    '拿到结果后用 analyze_dataset 按司机/商家编码等维度统计。',
  glossary: {
    ofdDate: '派件日期',
    driverVendorName: '司机所属承运供应商',
  },
  availableFields: FIELD_DESCRIPTIONS,
  // 上游 daWaybillInventory 接口原始返回没有固定 schema（StagnantWaybillRow 开了 [key: string]: unknown 的口子），
  // 这里只写了当初用到的 7 个字段，真实数据可能还带别的列——不能当成字段穷举
  availableFieldsMayBeIncomplete: true,

  async loadCandidates(regionCode, isSuperAdmin): Promise<Record<string, unknown>> {
    const stations = await loadStationCandidates(regionCode, isSuperAdmin)
    return { stations } satisfies StagnantWaybillCandidates
  },

  buildParamsSchema(candidates): Record<string, unknown> {
    const typed = candidates as StagnantWaybillCandidates
    return {
      type: 'object',
      properties: {
        stationCode: {
          type: 'string',
          enum: typed.stations.map((s) => s.stationCode),
          description: `候选站点：${JSON.stringify(typed.stations)}`,
        },
        minDays: { type: 'number', description: '滞留至少多少天，必填，比如"3到6天滞留"就填 3' },
        maxDays: { type: 'number', description: '滞留天数区间的上限，不传表示"大于等于 minDays 天"没有上限，比如"3到6天"就是 minDays=3、maxDays=6' },
      },
      required: ['stationCode', 'minDays'],
    }
  },

  validateParams(rawArgs, candidates): CapabilityParamsResult {
    return validateStagnantWaybillParams(rawArgs, candidates as StagnantWaybillCandidates)
  },

  async fetch(params, regionCode, _isSuperAdmin, userId): Promise<CapabilityResult> {
    const typedParams = params as StagnantWaybillParams
    const token = await getGlobalImileToken(userId)
    if (!token) throw new Error('还没有配置 iMile token，请先在"系统设置"里配置好之后再试')

    const tz = resolveRegionTz(regionCode)
    const todayStr = localDateInTz(Date.now(), tz)
    const { start, end } = computeDayRange(todayStr, typedParams.minDays, typedParams.maxDays)

    const result = await fetchStagnantWaybills(normalizeImileToken(token), { stationCodes: [typedParams.stationCode], start, end })
    if (!result.ok) throw new Error(`催派滞留单查询${result.message}`)

    if (!result.data.length) {
      return {
        kind: 'computed',
        result: { kind: 'content', content: `站点 ${typedParams.stationCode} 在这个滞留天数区间内没有滞留运单。`, caveats: [] },
      }
    }
    const rows = result.data.map((row) => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, v == null ? '' : String(v)])))
    return { kind: 'dataset', rows, fieldDescriptions: FIELD_DESCRIPTIONS }
  },
}
