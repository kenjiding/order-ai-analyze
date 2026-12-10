import { test } from 'node:test'
import assert from 'node:assert/strict'
import { aggregateOrderVolume, splitByCreateDate } from './aggregate'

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

test('多天导出按创建时间拆分；没单的日子给空数组；区间外的行报错', () => {
  const out = splitByCreateDate([row({ createDate: '2026-12-02 23:59:59' })], ['2026-12-01', '2026-12-02'])
  assert.deepEqual([out.get('2026-12-01')!.length, out.get('2026-12-02')!.length], [0, 1])
  assert.throws(() => splitByCreateDate([row({ createDate: '2026-12-03 00:00:00' })], ['2026-12-02']))
})
