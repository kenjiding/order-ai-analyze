import assert from 'node:assert/strict'
import test from 'node:test'
import { DatasetTooLargeError, MAX_DATASET_ROWS } from './datasetLimits'
import { analyzeDataset, describeDataset, getDatasetColumn, registerDataset } from './datasetAnalyzer'

test('registerDataset + describeDataset：给模型的摘要不含全量 rows，只有样例', () => {
  const rows = Array.from({ length: 50 }, (_, i) => ({ waybillNo: String(i) }))
  const now = 1_000
  const datasetId = registerDataset(rows, { waybillNo: '运单号' }, now)
  const description = describeDataset(datasetId, now + 1000)
  assert.ok(description)
  assert.equal(description?.rowCount, 50)
  assert.equal(description?.sampleRows.length, 3)
  assert.deepEqual(description?.fieldDescriptions, { waybillNo: '运单号' })
})

test('registerDataset：数据里有字段没写进 fieldDescriptions，兜底用字段名占位，不能直接消失', () => {
  const rows = [{ waybillNo: 'W1', unknownCol: 'x' }]
  const datasetId = registerDataset(rows, { waybillNo: '运单号' }, 2_000)
  const description = describeDataset(datasetId, 2_000)
  assert.equal(description?.fieldDescriptions.waybillNo, '运单号')
  assert.ok(description?.fieldDescriptions.unknownCol?.includes('unknownCol'))
})

test('describeDataset：超过 TTL 视为不存在', () => {
  const datasetId = registerDataset([{ a: '1' }], {}, 1_000)
  assert.equal(describeDataset(datasetId, 1_000 + 10 * 60_000 + 1), undefined)
})

test('analyzeDataset：datasetId 不存在时返回明确的错误，不抛异常', async () => {
  const result = await analyzeDataset('not-a-real-id', '随便问个问题')
  assert.equal(result.ok, false)
})

test('getDatasetColumn：取出指定列的全量真实值，缺失值补空字符串', () => {
  const rows: Record<string, string>[] = [{ waybillNo: 'W1' }, { waybillNo: 'W2' }, {}]
  const datasetId = registerDataset(rows, { waybillNo: '运单号' }, 3_000)
  assert.deepEqual(getDatasetColumn(datasetId, 'waybillNo', 3_000), ['W1', 'W2', ''])
})

test('registerDataset：行数超过 MAX_DATASET_ROWS 时拒绝登记，抛 DatasetTooLargeError，不做任何截断', () => {
  const rows = Array.from({ length: MAX_DATASET_ROWS + 1 }, (_, i) => ({ waybillNo: String(i) }))
  assert.throws(() => registerDataset(rows, {}), DatasetTooLargeError)
})

test('analyzeDataset：compute 型口径算完后把逐单判定回写进数据集的 metricVerdict 字段，供后续按维度拆分', async () => {
  const rows = [
    { waybillNo: 'A', courierVendor: '供应商1' },
    { waybillNo: 'B', courierVendor: '供应商2' },
  ]
  const datasetId = registerDataset(rows, { waybillNo: '运单号', courierVendor: '供应商' }) // 不传 now：要跟 analyzeDataset 内部的 Date.now() 对上，否则一秒内就被判定超 TTL
  const metricDefinition = {
    rule: 'r',
    fields: ['f'],
    denominator: 'd',
    unknown: 'u',
    compute: () => ({ met: 1, unmet: 1, unknown: 0, total: 2, rate: 0.5, perRow: { A: 'Y', B: 'N' } }),
  }
  const result = await analyzeDataset(datasetId, '按供应商拆分达标率', undefined, metricDefinition)
  assert.equal(result.ok, true)
  assert.equal(result.ok && result.computedField, 'metricVerdict')
  const description = describeDataset(datasetId)
  assert.deepEqual(
    description?.sampleRows.map((r) => r.metricVerdict),
    ['Y', 'N'],
    '这个字段必须真的挂在行上，后续开放式 analyze_dataset 才能用它按供应商分组统计，而不是只能回答整体汇总',
  )
  assert.ok(description?.fieldDescriptions.metricVerdict?.includes('判定'))
})

test('getDatasetColumn：数据集不存在/过期返回 undefined', () => {
  assert.equal(getDatasetColumn('not-a-real-id', 'waybillNo'), undefined)
  const datasetId = registerDataset([{ waybillNo: 'W1' }], {}, 1_000)
  assert.equal(getDatasetColumn(datasetId, 'waybillNo', 1_000 + 10 * 60_000 + 1), undefined)
})
