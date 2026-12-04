import { getGlobalImileToken } from '../feishu/globalImileToken'
import { localDateInTz, resolveRegionTz } from '../imile/ausTimezone'
import { fetchInHubWaybillInventoryRows } from '../imile/inHubWaybillInventory'
import { normalizeImileToken } from '../imile/shared'
import { computeDayRange } from './core/dayRange'
import type { CapabilityDefinition, CapabilityParamsResult, CapabilityResult } from './core/capability'

export type LongTailParams = { stationCode: string; minDays: number; maxDays?: number }

const FIELD_DESCRIPTIONS: Record<string, string> = {
  inboundDate: '入库时间',
  waybillNo: '运单号',
  stockStationName: '库存网点',
  orderTypeDesc: '订单类型',
  clientName: '商家',
  clientCode: '商家编码',
  deliveryStationName: '派件网点',
  location: '库位编号',
  scheduleDate: '预约派件日期',
  stageDesc: '主阶段',
  stageDetailDesc: '子阶段',
  interceptDesc: '拦截状态',
  firstCountryDate: '目的国RDC收件时间',
  lastInventoryDate: '最后盘点扫描时间',
  deliveryCount: '派件次数',
  scheduleCount: '电联次数',
  returnProcessMethodDesc: '退件处理方式',
  lastScanStationName: '最新扫描网点',
  lastScanTypeDesc: '最新扫描类型',
  lastScanDate: '最新扫描时间',
  lastUpdUserName: '最新操作员',
  consigneeCity: '收件人城市',
  consigneeAddress: '收件人地址',
  consigneeZipCode: '收件人邮编',
}

/**
 * 纯函数，单测用：校验大脑给的参数（minDays 必填且非负，maxDays 不能小于 minDays）。
 * stationCode 是自由字符串，不在这里枚举候选名单校验——站点是否真实存在由 stationQuery 能力
 * 动态核对，这里再维护一份候选名单只会跟别的能力对不齐（见 orchestrator 系统提示词规则 9）。
 */
export function validateLongTailParams(rawArgs: unknown): CapabilityParamsResult {
  const args = (typeof rawArgs === 'object' && rawArgs !== null ? rawArgs : {}) as {
    stationCode?: unknown
    minDays?: unknown
    maxDays?: unknown
  }
  if (typeof args.stationCode !== 'string' || !args.stationCode.trim()) {
    return { ok: false, error: '缺少 stationCode，先用 stationQuery 核对出要查的站点对应的编码' }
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
    '"3到6天"就是 minDays=3、maxDays=6）。返回去重后的运单明细（入库时间/库位/订单类型/商家/派件网点/阶段/拦截状态/' +
    '退件处理方式/最新扫描信息/收件人信息等），更细粒度的明细（如体积/重量/司机/NDR状态等）仍需调用 centerWaybillQuery。',
  glossary: {
    waybillNo: '运单号',
  },
  availableFields: FIELD_DESCRIPTIONS,
  claims: [{ field: 'waybillNo', type: 'waybill.no', role: 'key' }],
  inputClaims: [
    { param: 'stationCode', type: 'station.code', providedBy: ['stationQuery'], mustComeFromAuthoritativeSource: true },
  ],

  async loadCandidates(): Promise<Record<string, unknown>> {
    return {} // 站点不枚举候选名单，见 validateLongTailParams 顶部注释
  },

  buildParamsSchema(): Record<string, unknown> {
    return {
      type: 'object',
      properties: {
        stationCode: { type: 'string', description: '站点编码，不确定就先调用 stationQuery 核对出真实存在的站点编码再传' },
        minDays: { type: 'number', description: '至少多少天未处理才算长尾单，必填，比如">=15天"就填 15' },
        maxDays: { type: 'number', description: '天数区间的上限，不传表示"大于等于 minDays 天"没有上限，比如"3到6天"就是 minDays=3、maxDays=6' },
      },
      required: ['stationCode', 'minDays'],
    }
  },

  validateParams(rawArgs): CapabilityParamsResult {
    return validateLongTailParams(rawArgs)
  },

  async fetch(params, regionCode, _isSuperAdmin, userId): Promise<CapabilityResult> {
    const typedParams = params as LongTailParams
    const token = await getGlobalImileToken(userId)
    if (!token) throw new Error('还没有配置 iMile token，请先在"系统设置"里配置好之后再试')

    const tz = resolveRegionTz(regionCode)
    const todayStr = localDateInTz(Date.now(), tz)
    const { start, end } = computeDayRange(todayStr, typedParams.minDays, typedParams.maxDays)

    const result = await fetchInHubWaybillInventoryRows(normalizeImileToken(token), { stationCode: typedParams.stationCode, start, end })
    if (!result.ok) throw new Error(`长尾单查询${result.message}`)

    if (!result.data.length) {
      return { kind: 'computed', result: { kind: 'content', content: `站点 ${typedParams.stationCode} 在这个天数区间内没有长尾单。`, caveats: [] } }
    }
    return { kind: 'dataset', rows: result.data, fieldDescriptions: FIELD_DESCRIPTIONS }
  },
}
