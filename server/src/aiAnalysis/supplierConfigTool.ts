import { isSupplierPushConfigured, isSupplierWebhookConfigured, listSupplierPushConfigs, supplierDisplayName } from '../supplierPushConfigs'
import type { FleetSupplierPushConfig } from '../db/schema'
import type { CapabilityDefinition } from './core/capability'

/**
 * 供应商配置列表就是当前账号可见的全表，条目本身不多。
 *
 * 返回**开放数据集**而不是算好的汇总：这样模型可以把它跟运单明细按路由码对齐，自己按口径把运单归属到
 * 供应商（运单明细里的 consigneeRouteCode 和这里的 routeCode 是同一个语义类型，都标成了 key）。
 * 以前返回的是 analytics 汇总（total/configuredCount 已经算好），模型拿不到可对齐的原始行，
 * "按供应商维度统计"这类问法就只能靠专门写死的能力——那正是要去掉的枚举思路。
 *
 * webhookUrl/signingSecret/chatId/mentionOpenIds 是推送凭证，不对外暴露，只给是否已配置的布尔值。
 */

const FIELD_DESCRIPTIONS: Record<string, string> = {
  supplierName: '供应商展示名称，优先用配置的昵称，没有昵称则用供应商原名',
  vendorCode: '供应商编码（用户口头上常说这个）',
  vendorName: '供应商原名',
  stationCode: '该供应商固定归属的站点编码，可能为空（不代表没业务，只是没设固定站点）',
  routeCode: '路由码——跟运单明细里的 consigneeRouteCode 是同一个东西，按它可以把运单归属到供应商',
  routeCodeWhitelist: '路由码白名单，多个路由码的情况下用这个字段，可能为空',
  regionCode: '归属州',
  hasWebhook: '是否已配置 Webhook 推送地址，值是 "true"/"false" 字符串',
  hasFeishuGroup: '是否已配置飞书自建应用机器人群，值是 "true"/"false" 字符串',
  isPushConfigured: 'Webhook 或飞书群任一已配置即为 "true"，代表这个供应商具备被推送的前提条件',
  pushDescription: '推送说明备注，可能为空',
}

/** 数据集的行必须全是字符串（见 CapabilityResult 的 dataset 分支），同 stationQueryTool.toStationRows 的处理 */
function toSupplierConfigRow(config: FleetSupplierPushConfig): Record<string, string> {
  return {
    supplierName: supplierDisplayName(config),
    vendorCode: config.vendorCode ?? '',
    vendorName: config.vendorName ?? '',
    stationCode: config.stationCode ?? '',
    routeCode: config.routeCode ?? '',
    routeCodeWhitelist: config.routeCodeWhitelist ?? '',
    regionCode: config.regionCode,
    hasWebhook: String(isSupplierWebhookConfigured(config.webhookUrl)),
    hasFeishuGroup: String(Boolean(config.chatId?.trim())),
    isPushConfigured: String(isSupplierPushConfigured(config)),
    pushDescription: config.pushDescription ?? '',
  }
}

/** 纯函数，单测用：把全量配置列表变成开放数据集的行 */
export function toSupplierConfigRows(configs: FleetSupplierPushConfig[]): Record<string, string>[] {
  return configs.map(toSupplierConfigRow)
}

export const supplierConfigCapability: CapabilityDefinition = {
  id: 'supplierConfig',
  description:
    '查询供应商（承运商）的配置信息：供应商名称/昵称、供应商编码、所属站点编码、路由码及路由码白名单、归属州，' +
    '以及是否已配置 Webhook 或飞书群推送。例如"有哪些供应商""XX供应商配置了哪个站点""哪些供应商还没配置推送"。' +
    '返回的是原始数据集——除了直接回答供应商配置本身的问题，还可以用它的路由码跟 centerWaybillQuery 的运单明细' +
    '（consigneeRouteCode）对齐，把运单按供应商归属之后再统计。拿到结果后用 analyze_dataset 做具体提问。',
  glossary: {
    supplierName: '供应商展示名称，优先用配置的昵称，没有昵称则用供应商原名',
    stationCode: '该供应商固定归属的站点编码，可能为空（不代表该供应商没有业务，只是没设置固定站点）',
    routeCode: '路由码，跟运单明细的 consigneeRouteCode 对应',
    isPushConfigured: 'Webhook 或飞书群任一已配置即为 true，代表这个供应商具备被推送的前提条件',
  },
  availableFields: FIELD_DESCRIPTIONS,
  claims: [
    {
      // 路由码是运单明细和供应商配置之间唯一的对齐键，标成 key 模型才能发现这条链路
      field: 'routeCode',
      type: 'route.code',
      role: 'key',
    },
    {
      // 配置里的站点编码只是这条配置的属性，不是站点全集，不能拿来核对站点存不存在
      field: 'stationCode',
      type: 'station.code',
      role: 'attribute',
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

  async fetch(_params, regionCode, isSuperAdmin) {
    // 超管传 undefined 才能拿到全量供应商，传 regionCode 字符串会被当成按该州过滤
    const configs = await listSupplierPushConfigs(isSuperAdmin ? undefined : regionCode)
    const rows = toSupplierConfigRows(configs)
    return {
      kind: 'dataset',
      rows,
      fieldDescriptions: FIELD_DESCRIPTIONS,
      // 空结果必须显式说出来，不能让模型从"0 行"自己猜是没权限还是真没配置（失败要可见）
      notes: rows.length ? [] : ['当前账号权限范围内没有配置任何供应商'],
    }
  },
}
