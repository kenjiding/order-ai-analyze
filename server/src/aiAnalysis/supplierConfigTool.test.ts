import assert from 'node:assert/strict'
import test from 'node:test'
import { summarizeSupplierConfigs } from './supplierConfigTool'

test('summarize：没有配置时返回 content 提示，不是空的 analytics', () => {
  const result = summarizeSupplierConfigs([])
  assert.equal(result.kind, 'content')
})

test('summarize：按是否配置 webhook/chatId 统计 configuredCount，不暴露敏感字段', () => {
  const configs = [
    {
      id: 'c1',
      vendorCode: 'ADL01',
      vendorName: 'ADL Logistics',
      supplierNickname: 'ADL-City',
      routeCode: 'R1',
      routeCodeWhitelist: '',
      stationCode: 'ADL',
      webhookUrl: 'https://example.com/hook?token=secret',
      signingSecret: 'secret-key',
      chatId: null,
      pushDescription: null,
      pushContent: '',
      mentionOpenIds: [],
      regionCode: 'ADL',
      createdBy: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    },
    {
      id: 'c2',
      vendorCode: 'ADL02',
      vendorName: 'ADL Lu',
      supplierNickname: '',
      routeCode: 'R2',
      routeCodeWhitelist: '',
      stationCode: 'ADL',
      webhookUrl: '',
      signingSecret: null,
      chatId: null,
      pushDescription: null,
      pushContent: '',
      mentionOpenIds: [],
      regionCode: 'ADL',
      createdBy: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    },
  ]

  const result = summarizeSupplierConfigs(configs as never)
  assert.equal(result.kind, 'analytics')
  if (result.kind !== 'analytics') return
  assert.deepEqual(result.overall, { total: 2, configuredCount: 1 })
  assert.equal(result.items[0].supplierName, 'ADL-City')
  assert.equal(result.items[0].hasWebhook, true)
  assert.equal('webhookUrl' in result.items[0], false)
  assert.equal('signingSecret' in result.items[0], false)
})
