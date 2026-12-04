import assert from 'node:assert/strict'
import test from 'node:test'
import { toSupplierConfigRows } from './supplierConfigTool'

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

test('toSupplierConfigRows：空列表就是空数据集（空结果由能力用 notes 显式说明，不在这里编汇总）', () => {
  assert.deepEqual(toSupplierConfigRows([]), [])
})

test('toSupplierConfigRows：昵称优先、路由码保留，不暴露任何推送凭证', () => {
  const rows = toSupplierConfigRows(configs as never)
  assert.equal(rows.length, 2)
  assert.equal(rows[0]!.supplierName, 'ADL-City')
  assert.equal(rows[1]!.supplierName, 'ADL Lu', '没有昵称时回落到供应商原名')
  assert.equal(rows[0]!.routeCode, 'R1', '路由码是跟运单明细对齐的键，必须保留')
  for (const row of rows) {
    assert.equal('webhookUrl' in row, false)
    assert.equal('signingSecret' in row, false)
    assert.equal('chatId' in row, false)
    assert.equal('mentionOpenIds' in row, false)
  }
})

test('toSupplierConfigRows：所有值都是字符串，布尔变 "true"/"false"，null 变空串', () => {
  const rows = toSupplierConfigRows(configs as never)
  for (const row of rows) {
    for (const [key, value] of Object.entries(row)) {
      assert.equal(typeof value, 'string', `${key} 必须是字符串——数据集的行只能放字符串`)
    }
  }
  assert.equal(rows[0]!.hasWebhook, 'true')
  assert.equal(rows[1]!.hasWebhook, 'false')
  assert.equal(rows[0]!.isPushConfigured, 'true')
  assert.equal(rows[1]!.isPushConfigured, 'false')
  assert.equal(rows[0]!.hasFeishuGroup, 'false', 'chatId 为 null 即未配置飞书群')
  assert.equal(rows[0]!.pushDescription, '', 'null 要变成空串，不能漏成 undefined')
})
