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

test('getDatasetColumn：数据集不存在/过期返回 undefined', () => {
  assert.equal(getDatasetColumn('not-a-real-id', 'waybillNo'), undefined)
  const datasetId = registerDataset([{ waybillNo: 'W1' }], {}, 1_000)
  assert.equal(getDatasetColumn(datasetId, 'waybillNo', 1_000 + 10 * 60_000 + 1), undefined)
})
