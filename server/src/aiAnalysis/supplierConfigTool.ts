import { isSupplierPushConfigured, isSupplierWebhookConfigured, listSupplierPushConfigs, supplierDisplayName } from '../supplierPushConfigs'
import type { FleetSupplierPushConfig } from '../db/schema'
import type { CapabilityDefinition } from './core/capability'

/**
 * 供应商配置列表就是当前账号可见的全表（dispatch24hTool.loadCandidates 的供应商候选同款取数方式），
 * 条目本身不多，不需要像运单查询那样让模型先抽参数再筛，直接全量交给报告 LLM 转述即可。
 * webhookUrl/signingSecret/chatId/mentionOpenIds 是推送凭证，不对外暴露，只给是否已配置的布尔值。
 */
function toSupplierConfigSummary(config: FleetSupplierPushConfig): Record<string, unknown> {
  return {
    supplierName: supplierDisplayName(config),
    vendorCode: config.vendorCode || null,
    vendorName: config.vendorName || null,
    stationCode: config.stationCode || null,
    routeCode: config.routeCode || null,
    routeCodeWhitelist: config.routeCodeWhitelist || null,
    regionCode: config.regionCode,
    hasWebhook: isSupplierWebhookConfigured(config.webhookUrl),
    hasFeishuGroup: Boolean(config.chatId?.trim()),
    isPushConfigured: isSupplierPushConfigured(config),
    pushDescription: config.pushDescription || null,
  }
}

/** 纯函数，单测用：把全量配置列表变成报告用的小结果 */
export function summarizeSupplierConfigs(configs: FleetSupplierPushConfig[]) {
  if (!configs.length) {
    return { kind: 'content' as const, content: '当前账号权限范围内没有配置任何供应商。', caveats: [] }
  }
  const items = configs.map(toSupplierConfigSummary)
  const overall = { total: items.length, configuredCount: items.filter((i) => i.isPushConfigured).length }
  return { kind: 'analytics' as const, overall, items, caveats: [] }
}

export const supplierConfigCapability: CapabilityDefinition = {
  id: 'supplierConfig',
  description:
    '查询供应商（承运商）的推送配置信息：供应商名称/昵称、所属站点编码、路由码、归属州，' +
    '以及是否已配置 Webhook 或飞书群推送。例如"有哪些供应商""XX供应商配置了哪个站点""哪些供应商还没配置推送"。' +
    '不涉及具体运单/派签统计数据，那属于其他能力的范围。',
  glossary: {
    supplierName: '供应商展示名称，优先用配置的昵称，没有昵称则用供应商原名',
    stationCode: '该供应商固定归属的站点编码，可能为空（不代表该供应商没有业务，只是没设置固定站点）',
    hasWebhook: '是否已配置 Webhook 推送地址',
    hasFeishuGroup: '是否已配置飞书自建应用机器人群（chatId）',
    isPushConfigured: 'Webhook 或飞书群任一已配置即为 true，代表这个供应商具备被推送的前提条件',
  },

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
    // 超管传 undefined 才能拿到全量供应商，传 regionCode 字符串会被当成按该州过滤（同 dispatch24hTool.loadCandidates）
    const configs = await listSupplierPushConfigs(isSuperAdmin ? undefined : regionCode)
    return { kind: 'computed', result: summarizeSupplierConfigs(configs) }
  },
}
