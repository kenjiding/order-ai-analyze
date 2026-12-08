import assert from 'node:assert/strict'
import test from 'node:test'
import { DatasetTooLargeError, MAX_DATASET_ROWS } from './datasetLimits'
import {
  analyzeDataset,
  describeDataset,
  getDatasetColumn,
  getDatasetProvenance,
  getDatasetRows,
  getDatasetSheets,
  registerDataset,
  registerMultiSheetDataset,
} from './datasetAnalyzer'

test('registerMultiSheetDataset：登记多表结果，getDatasetSheets 取出原始分表结构，getDatasetRows 取到摊平后的兜底视图', () => {
  const sheets = [
    { name: 'AUS| 店铺关门', rows: [{ waybillNo: 'A1' }, { waybillNo: 'A2' }], fieldDescriptions: { waybillNo: '运单号' } },
    { name: '没有联系上', rows: [{ waybillNo: 'B1' }], fieldDescriptions: { waybillNo: '运单号' } },
  ]
  const datasetId = registerMultiSheetDataset(sheets, 3_000)
  assert.deepEqual(getDatasetSheets(datasetId, 3_000), sheets)
  assert.deepEqual(getDatasetRows(datasetId, 3_000), [{ waybillNo: 'A1' }, { waybillNo: 'A2' }, { waybillNo: 'B1' }])
})

test('getDatasetSheets：普通单表数据集没有 sheets，返回 undefined，导出时退回现有单文件行为', () => {
  const datasetId = registerDataset([{ waybillNo: 'W1' }], { waybillNo: '运单号' }, undefined, 4_000)
  assert.equal(getDatasetSheets(datasetId, 4_000), undefined)
})

test('registerDataset + describeDataset：给模型的摘要不含全量 rows，只有样例', () => {
  const rows = Array.from({ length: 50 }, (_, i) => ({ waybillNo: String(i) }))
  const now = 1_000
  const datasetId = registerDataset(rows, { waybillNo: '运单号' }, undefined, now)
  const description = describeDataset(datasetId, now + 1000)
  assert.ok(description)
  assert.equal(description?.rowCount, 50)
  assert.equal(description?.sampleRows.length, 3)
  assert.deepEqual(description?.fieldDescriptions, { waybillNo: '运单号' })
})

test('registerDataset：数据里有字段没写进 fieldDescriptions，兜底用字段名占位，不能直接消失', () => {
  const rows = [{ waybillNo: 'W1', unknownCol: 'x' }]
  const datasetId = registerDataset(rows, { waybillNo: '运单号' }, undefined, 2_000)
  const description = describeDataset(datasetId, 2_000)
  assert.equal(description?.fieldDescriptions.waybillNo, '运单号')
  assert.ok(description?.fieldDescriptions.unknownCol?.includes('unknownCol'))
})

test('describeDataset：超过 TTL 视为不存在', () => {
  const datasetId = registerDataset([{ a: '1' }], {}, undefined, 1_000)
  assert.equal(describeDataset(datasetId, 1_000 + 10 * 60_000 + 1), undefined)
})

test('analyzeDataset：datasetId 不存在时返回明确的错误，不抛异常', async () => {
  const result = await analyzeDataset(['not-a-real-id'], '随便问个问题')
  assert.equal(result.ok, false)
})

test('getDatasetColumn：取出指定列的全量真实值，缺失值补空字符串', () => {
  const rows: Record<string, string>[] = [{ waybillNo: 'W1' }, { waybillNo: 'W2' }, {}]
  const datasetId = registerDataset(rows, { waybillNo: '运单号' }, undefined, 3_000)
  assert.deepEqual(getDatasetColumn(datasetId, 'waybillNo', 3_000), ['W1', 'W2', ''])
})

test('registerDataset：行数超过 MAX_DATASET_ROWS 时拒绝登记，抛 DatasetTooLargeError，不做任何截断', () => {
  const rows = Array.from({ length: MAX_DATASET_ROWS + 1 }, (_, i) => ({ waybillNo: String(i) }))
  assert.throws(() => registerDataset(rows, {}), DatasetTooLargeError)
})

test('registerDataset：出处（产出它的能力）跟着数据集自己存，不是挂在某个 run 内的映射表上', () => {
  const withProvenance = registerDataset([{ value: 'ADL' }], {}, { provenance: { producedBy: 'stationQuery' } }, 5_000)
  assert.deepEqual(getDatasetProvenance(withProvenance, 5_000), { producedBy: 'stationQuery' })
  // 派生数据集（codegen/join 产出）没有出处：它不是任何标识的权威来源
  assert.equal(getDatasetProvenance(registerDataset([{ a: '1' }], {}, undefined, 5_000), 5_000), undefined)
  assert.equal(getDatasetProvenance('not-a-real-id'), undefined)
})

test('analyzeDataset：传了已过期的 datasetId 时点名是哪几个，不含糊说一句"数据集不存在"', async () => {
  const alive = registerDataset([{ waybillNo: 'A' }], {}, { provenance: { producedBy: 'x' } })
  const result = await analyzeDataset([alive, 'ghost-1', 'ghost-2'], '随便问问')
  assert.equal(result.ok, false)
  assert.match(String(!result.ok && result.error), /ghost-1、ghost-2/)
  const empty = await analyzeDataset([], '随便问问')
  assert.equal(empty.ok, false, '一个都不传是调用方的错，要报错，不能静默当成空数据算出一个 0')
})

test('getDatasetColumn：数据集不存在/过期返回 undefined', () => {
  assert.equal(getDatasetColumn('not-a-real-id', 'waybillNo'), undefined)
  const datasetId = registerDataset([{ waybillNo: 'W1' }], {}, undefined, 1_000)
  assert.equal(getDatasetColumn(datasetId, 'waybillNo', 1_000 + 10 * 60_000 + 1), undefined)
})
