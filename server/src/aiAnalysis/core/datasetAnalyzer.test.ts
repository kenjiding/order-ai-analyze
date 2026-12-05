import assert from 'node:assert/strict'
import test from 'node:test'
import { DatasetTooLargeError, MAX_DATASET_ROWS } from './datasetLimits'
import { analyzeDataset, describeDataset, getDatasetColumn, getDatasetRows, getDatasetSheets, registerDataset, registerMultiSheetDataset } from './datasetAnalyzer'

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
  const datasetId = registerDataset([{ waybillNo: 'W1' }], { waybillNo: '运单号' }, 4_000)
  assert.equal(getDatasetSheets(datasetId, 4_000), undefined)
})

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
  assert.ok(
    result.ok && typeof result.result === 'object' && result.result !== null && !('perRow' in result.result),
    'perRow 已经回写进数据集了，不该再原样留在返回给模型的结果里——数据量大的时候这会让 token 跟着输入行数等比例爆炸',
  )
  assert.deepEqual(result.ok && result.result, { met: 1, unmet: 1, unknown: 0, total: 2, rate: 0.5 }, '去掉 perRow 之外的字段原样保留')
  const description = describeDataset(datasetId)
  assert.deepEqual(
    description?.sampleRows.map((r) => r.metricVerdict),
    ['Y', 'N'],
    '这个字段必须真的挂在行上，后续开放式 analyze_dataset 才能用它按供应商分组统计，而不是只能回答整体汇总',
  )
  assert.ok(description?.fieldDescriptions.metricVerdict?.includes('判定'))
})

// 注：codegen（没有 metricDefinition.compute）那条路径算完也会走同一个 finalizeAnalyzedResult——
// 两个分支在 analyzeDataset 里汇到同一次调用，这一点由代码结构保证，不单独补一个 mock 测试去验证
// runCodeGenReducer 的返回值：node:test 的 mock.method 改不动真 ESM 模块的具名导出（不可重新定义），
// 为了测这一条硬改生产代码的依赖注入方式不值得，上面这条 compute 路径的测试已经把
// finalizeAnalyzedResult 的实际行为（去掉 perRow、写回 metricVerdict）覆盖到了。

test('getDatasetColumn：数据集不存在/过期返回 undefined', () => {
  assert.equal(getDatasetColumn('not-a-real-id', 'waybillNo'), undefined)
  const datasetId = registerDataset([{ waybillNo: 'W1' }], {}, 1_000)
  assert.equal(getDatasetColumn(datasetId, 'waybillNo', 1_000 + 10 * 60_000 + 1), undefined)
})
