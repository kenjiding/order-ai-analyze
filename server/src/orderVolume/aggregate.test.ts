import { test } from 'node:test'
import assert from 'node:assert/strict'
import { aggregateOrderVolume } from './aggregate'

const row = (o: Record<string, string>) => ({
  clientCode: 'TEMU01',
  clientName: 'Temu',
  consigneeRouteCode: 'R1',
  consigneeZipCode: '5000',
  consigneeCity: 'Adelaide',
  consigneeProvince: 'SA',
  skuQty: '1',
  ...o,
})

test('同商家+路由码+邮编合并，运单数=行数，件数=skuQty之和', () => {
  const out = aggregateOrderVolume([row({}), row({ skuQty: '2' }), row({ consigneeZipCode: '5034', consigneeRouteCode: 'R2' })])
  assert.equal(out.length, 2)
  const a = out.find((x) => x.zipCode === '5000')!
  assert.deepEqual([a.waybillCount, a.pieceCount], [2, 3])
  assert.deepEqual([out.find((x) => x.zipCode === '5034')!.waybillCount], [1])
})

test('不同商家同邮编分开；skuQty 缺失/非法按 1 件；空输入返回空', () => {
  const out = aggregateOrderVolume([row({ skuQty: '' }), row({ clientCode: 'SHEIN01', skuQty: 'x' })])
  assert.equal(out.length, 2)
  assert.ok(out.every((x) => x.pieceCount === 1))
  assert.deepEqual(aggregateOrderVolume([]), [])
})
