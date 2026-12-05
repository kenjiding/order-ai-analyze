import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isJoinError, joinDatasetsByKey, type JoinOutcome, type JoinSide } from './joinDatasets'

function side(rows: Record<string, string>[], fieldDescriptions: Record<string, string>): JoinSide {
  return { rows, fieldDescriptions }
}

test('1:1 精确匹配，合并两边字段', () => {
  const left = side([{ routeCode: 'R1', waybillNo: 'W1' }], { routeCode: '路由码', waybillNo: '运单号' })
  const right = side([{ routeCode: 'R1', supplierName: 'A供应商' }], { routeCode: '路由码', supplierName: '供应商' })
  const result = joinDatasetsByKey(left, ['routeCode'], right, ['routeCode'], 'left') as JoinOutcome
  assert.equal(isJoinError(result), false)
  assert.deepEqual(result.rows, [{ routeCode: 'R1', waybillNo: 'W1', supplierName: 'A供应商' }])
  assert.equal(result.matchedPairCount, 1)
  assert.equal(result.leftUnmatchedCount, 0)
  assert.equal(result.rightUnmatchedCount, 0)
})

test('1:N 匹配时展开成多行', () => {
  const left = side([{ supplierCode: 'S1' }], { supplierCode: '供应商编码' })
  const right = side(
    [
      { supplierCode: 'S1', waybillNo: 'W1' },
      { supplierCode: 'S1', waybillNo: 'W2' },
    ],
    { supplierCode: '供应商编码', waybillNo: '运单号' },
  )
  const result = joinDatasetsByKey(left, ['supplierCode'], right, ['supplierCode'], 'left') as JoinOutcome
  assert.equal(result.rows.length, 2)
  assert.equal(result.matchedPairCount, 2)
  assert.deepEqual(
    result.rows.map((r) => r.waybillNo),
    ['W1', 'W2'],
  )
})

test('left join 保留左边没匹配到的行，右边字段补空字符串', () => {
  const left = side(
    [
      { supplierCode: 'S1' },
      { supplierCode: 'S2' },
    ],
    { supplierCode: '供应商编码' },
  )
  const right = side([{ supplierCode: 'S1', isPushConfigured: 'true' }], { supplierCode: '供应商编码', isPushConfigured: '是否配置推送' })
  const result = joinDatasetsByKey(left, ['supplierCode'], right, ['supplierCode'], 'left') as JoinOutcome
  assert.equal(result.rows.length, 2)
  assert.equal(result.leftUnmatchedCount, 1)
  const unmatched = result.rows.find((r) => r.supplierCode === 'S2')
  assert.equal(unmatched?.isPushConfigured, '')
})

test('inner join 丢弃左边没匹配到的行', () => {
  const left = side([{ supplierCode: 'S1' }, { supplierCode: 'S2' }], { supplierCode: '供应商编码' })
  const right = side([{ supplierCode: 'S1', isPushConfigured: 'true' }], { supplierCode: '供应商编码', isPushConfigured: '是否配置推送' })
  const result = joinDatasetsByKey(left, ['supplierCode'], right, ['supplierCode'], 'inner') as JoinOutcome
  assert.equal(result.rows.length, 1)
  assert.equal(result.leftUnmatchedCount, 1)
})

test('key 字段值为空不参与匹配', () => {
  const left = side([{ supplierCode: '' }], { supplierCode: '供应商编码' })
  const right = side([{ supplierCode: '', isPushConfigured: 'true' }], { supplierCode: '供应商编码', isPushConfigured: '是否配置推送' })
  const result = joinDatasetsByKey(left, ['supplierCode'], right, ['supplierCode'], 'left') as JoinOutcome
  assert.equal(result.matchedPairCount, 0)
  assert.equal(result.leftUnmatchedCount, 1)
  assert.equal(result.rightUnmatchedCount, 1)
})

test('右边同名字段改名 right_<field>，不静默覆盖左边', () => {
  const left = side([{ waybillNo: 'W1', status: '已签收' }], { waybillNo: '运单号', status: '状态' })
  const right = side([{ waybillNo: 'W1', status: '匹配中' }], { waybillNo: '运单号', status: '另一边的状态' })
  const result = joinDatasetsByKey(left, ['waybillNo'], right, ['waybillNo'], 'left') as JoinOutcome
  assert.equal(result.rows[0]?.status, '已签收')
  assert.equal(result.rows[0]?.right_status, '匹配中')
  assert.deepEqual(result.renamedRightFields, { status: 'right_status' })
  assert.equal(result.fieldDescriptions.right_status, '另一边的状态')
})

test('联合 key（多字段）按位置两两对应', () => {
  const left = side([{ supplierCode: 'S1', date: '2026-01-01' }], { supplierCode: '供应商编码', date: '日期' })
  const right = side([{ vendorCode: 'S1', day: '2026-01-01', rate: '0.9' }], { vendorCode: '供应商编码', day: '日期', rate: '达标率' })
  const result = joinDatasetsByKey(left, ['supplierCode', 'date'], right, ['vendorCode', 'day'], 'left') as JoinOutcome
  assert.equal(result.matchedPairCount, 1)
  assert.equal(result.rows[0]?.rate, '0.9')
})

test('key 字段数量不一致直接报错', () => {
  const left = side([{ a: '1' }], { a: 'a' })
  const right = side([{ b: '1', c: '2' }], { b: 'b', c: 'c' })
  const result = joinDatasetsByKey(left, ['a'], right, ['b', 'c'], 'left')
  assert.equal(isJoinError(result), true)
})

test('key 字段在数据集里不存在直接报错', () => {
  const left = side([{ a: '1' }], { a: 'a' })
  const right = side([{ b: '1' }], { b: 'b' })
  const result = joinDatasetsByKey(left, ['notExist'], right, ['b'], 'left')
  assert.equal(isJoinError(result), true)
})

test('字段冲突检测按 fieldDescriptions 判断，不因为第一行恰好缺这个字段就漏判（数据稀疏场景）', () => {
  // 左边第一行没有 status 字段（稀疏），但 fieldDescriptions 里登记了 status——第二行才真的带了 status
  const left = side(
    [
      { waybillNo: 'W1' },
      { waybillNo: 'W2', status: '已签收' },
    ],
    { waybillNo: '运单号', status: '状态' },
  )
  const right = side([{ waybillNo: 'W2', status: '匹配中' }], { waybillNo: '运单号', status: '另一边的状态' })
  const result = joinDatasetsByKey(left, ['waybillNo'], right, ['waybillNo'], 'left') as JoinOutcome
  assert.equal(isJoinError(result), false)
  const w2 = result.rows.find((r) => r.waybillNo === 'W2')
  // 必须改名合并，不能静默覆盖掉左边 W2 本来的 status: '已签收'
  assert.equal(w2?.status, '已签收')
  assert.equal(w2?.right_status, '匹配中')
})

test('改名后仍然撞上左边已有的同名字段——报错而不是静默覆盖', () => {
  const left = side([{ waybillNo: 'W1', status: 'A', right_status: 'B' }], { waybillNo: '运单号', status: '状态', right_status: '已存在的字段' })
  const right = side([{ waybillNo: 'W1', status: 'C' }], { waybillNo: '运单号', status: '另一边的状态' })
  const result = joinDatasetsByKey(left, ['waybillNo'], right, ['waybillNo'], 'left')
  assert.equal(isJoinError(result), true)
})

test('合并结果超过行数上限时提前报错，不继续在内存里展开（key 选错导致笛卡尔积爆炸的兜底）', () => {
  const left = side(
    Array.from({ length: 5 }, (_, i) => ({ groupKey: 'SAME', id: String(i) })),
    { groupKey: 'g', id: 'id' },
  )
  const right = side(
    Array.from({ length: 5 }, (_, i) => ({ groupKey: 'SAME', payload: String(i) })),
    { groupKey: 'g', payload: 'p' },
  )
  // 5x5=25 对，maxRows 设成 10 应该在第 11 行就提前截断报错
  const result = joinDatasetsByKey(left, ['groupKey'], right, ['groupKey'], 'left', 10)
  assert.equal(isJoinError(result), true)
})
