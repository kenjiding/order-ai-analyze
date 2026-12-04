import { getGlobalImileToken } from '../feishu/globalImileToken'
import { fetchVendorStations } from '../imile/vendorAnalysis'
import { normalizeImileToken } from '../imile/shared'
import type { CapabilityDefinition } from './core/capability'

/**
 * 跟 header 顶部全局站点选择器（useGlobalStationBootstrap.ts → fetchVendorStations）同一个接口：
 * 按国家查 iMile 全量责任站点，不按 region 过滤——这里只是站点编码/名称的参考查询，不涉及具体
 * 业务数据，跟其他能力按 region 隔离的候选名单（dispatch24hTool.loadStationCandidates）不是一回事。
 * ponytail: 先只查 AUS，AI agent 其他能力目前也没有 NZL 口径，真要支持再加国家参数。
 *
 * 这个接口返回的原始条目类型是 unknown[]——仓库里现在没有任何代码读过 label/value 以外的字段，
 * 没法确认 iMile 是不是只返回这两个字段（有没有归属州/地址之类的信息）。按
 * availableFieldsMayBeIncomplete 同款口径处理：原样保留每条记录的全部原始字段（不只挑 label/value），
 * 注册成开放数据集交给 analyze_dataset，真有额外字段也不会被提前丢掉。
 */
const FIELD_DESCRIPTIONS: Record<string, string> = {
  value: '站点编码',
  label: '站点名称',
}

export function toStationRows(items: unknown[]): Record<string, string>[] {
  return (items as Array<Record<string, unknown>>)
    .filter((item) => typeof item?.value === 'string' && item.value.trim())
    .map((item) => Object.fromEntries(Object.entries(item).map(([k, v]) => [k, v == null ? '' : String(v)])))
}

export const stationQueryCapability: CapabilityDefinition = {
  id: 'stationQuery',
  description:
    '查询系统里有哪些责任站点（站点编码、站点名称，可能还带其他字段），例如"有哪些站点""XX编码是哪个站点""YY站点编码是什么"。' +
    '只是站点基础信息的参考查询，不涉及具体运单/派签统计数据，那属于其他能力的范围。返回的是原始数据集，拿到结果后用 ' +
    'analyze_dataset 对这批数据做具体提问。',
  glossary: {
    value: '站点编码',
    label: '站点名称',
  },
  availableFields: FIELD_DESCRIPTIONS,
  // 上游接口返回类型是 unknown[]，没有代码验证过除 label/value 外还有没有别的字段——按不保证穷举处理
  availableFieldsMayBeIncomplete: true,
  claims: [
    {
      // 查的是当前账号 token 下的全量责任站点，是站点编码这个标识的唯一权威来源：
      // 其他能力里出现的站点编码要么是受限子集（dispatch24h），要么只是运单记录上的属性
      field: 'value',
      type: 'station.code',
      role: 'authoritative',
    },
  ],

  async loadCandidates(): Promise<Record<string, unknown>> {
    return {}
  },

  buildParamsSchema(): Record<string, unknown> {
    return { type: 'object', properties: {} }
  },

  validateParams() {
    return { ok: true, params: {} }
  },

  async fetch(_params, _regionCode, _isSuperAdmin, userId) {
    const token = await getGlobalImileToken(userId)
    if (!token) throw new Error('还没有配置 iMile token，请先在"系统设置"里配置好之后再试')
    const result = await fetchVendorStations(normalizeImileToken(token), { country: 'AUS' })
    if (!result.ok) throw new Error(`站点列表查询${result.message}`)
    const rows = toStationRows(result.data)
    return { kind: 'dataset', rows, fieldDescriptions: FIELD_DESCRIPTIONS }
  },
}
