import assert from 'node:assert/strict'
import test from 'node:test'
import { attributeLossRows } from './lossStats'
import { buildDispatchPerformanceTree } from './repository'

const unit = { supplierKey: 'V1::甲', supplierName: '甲', vendorCode: 'V1', routeCodes: new Set(['R1']) }
const target = {
  stationCode: 'S1',
  stationName: 'ADL DS',
  scopes: [{ key: unit.supplierKey, vendorCode: 'V1', routeCodes: unit.routeCodes }],
  supplierUnits: { units: new Map([[unit.supplierKey, unit]]) },
} as unknown as Parameters<typeof attributeLossRows>[0]['target']

const closure = (waybillNo: string, deliveryStationName = 'ADL DS') => ({ waybillNo, deliveryStationName })

test('丢失归属：非本站剔除、归不到供应商仍保留、只有库外记司机', () => {
  const waybillRows: Record<string, string>[] = [
    { waybillNo: 'A', consigneeRouteCode: 'R1', daCode: 'D1', daName: '张' },
    { waybillNo: 'B', consigneeRouteCode: 'R9' },
  ]
  const closureRows = [closure('A'), closure('B'), closure('C', 'MEL CSP 1')]
  const run = (lossType: 'in' | 'out') =>
    attributeLossRows({ target, closeDate: '2026-12-21', lossType, closureRows, waybillRows })

  const out = run('out')
  assert.deepEqual(
    out.map((r) => [r.waybillNo, r.supplierKey, r.courierCode]),
    [['A', 'V1::甲', 'D1'], ['B', '', '']],
  )
  assert.equal(run('in')[0].courierCode, '')
})

test('只有丢失没有到件的供应商也进树；同一单命中多个供应商时站点合计只算一次', () => {
  const loss = (supplierKey: string) => ({
    supplierKey,
    supplierName: supplierKey,
    vendorCode: '',
    routeCode: 'R1',
    courierCode: '',
    courierName: '',
    isWhitelist: false,
    waybillNo: 'A',
    lossType: 'out',
  })
  const tree = buildDispatchPerformanceTree([], false, undefined, [loss('x'), loss('y')])
  assert.equal(tree.suppliers.length, 2)
  assert.deepEqual(tree.overall.lossOutWaybillNos, ['A'])
  assert.deepEqual(tree.suppliers[0].routes[0].drivers[0].lossOutWaybillNos, ['A'])
  assert.equal(tree.overall.total, 0)
})
