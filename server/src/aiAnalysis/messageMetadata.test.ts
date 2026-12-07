import assert from 'node:assert/strict'
import test from 'node:test'
import type { CollectedCapabilityResult } from './core/capability'
import { deriveMessageMetadata } from './messageMetadata'

test('deriveMessageMetadata：没有任何结果时返回 undefined', () => {
  assert.equal(deriveMessageMetadata([]), undefined)
})

test('deriveMessageMetadata：汇总出去重的 capabilityIds 和各数据集的字段', () => {
  const metadata = deriveMessageMetadata([
    { capabilityId: 'longTailOrders', glossary: {}, result: { kind: 'content', content: '', caveats: [] }, datasetId: 'd1', fields: ['waybillNo'] },
    { capabilityId: 'analyzeDataset', glossary: {}, result: { kind: 'content', content: '', caveats: [] }, datasetId: 'd1', fields: ['waybillNo'] },
    { capabilityId: 'centerWaybillQuery', glossary: {}, result: { kind: 'content', content: '', caveats: [] }, datasetId: 'd2', fields: ['waybillNo', 'ndrStatus'] },
  ])
  assert.deepEqual(metadata?.capabilityIds.sort(), ['analyzeDataset', 'centerWaybillQuery', 'longTailOrders'])
  assert.deepEqual(metadata?.datasetFields, { d1: ['waybillNo'], d2: ['waybillNo', 'ndrStatus'] })
})

test('deriveMessageMetadata：computed 类结果没有 datasetId，不计入 datasetFields', () => {
  const metadata = deriveMessageMetadata([{ capabilityId: 'dispatch24h', glossary: {}, result: { kind: 'content', content: '', caveats: [] } }])
  assert.deepEqual(metadata, { capabilityIds: ['dispatch24h'], datasetFields: {} })
})

test('deriveMessageMetadata：带上每份数据集的标题，跨轮时模型靠它在好几份字段相近的分析结果里认出该导出哪几份', () => {
  const metadata = deriveMessageMetadata([
    { capabilityId: 'centerWaybillQuery', glossary: {}, result: { kind: 'content', content: '', caveats: [] }, datasetId: 'd1', datasetTitle: '原始明细：运单明细', fields: ['waybillNo'] },
    { capabilityId: 'analyzeDataset', glossary: {}, result: { kind: 'content', content: '', caveats: [] }, datasetId: 'd2', datasetTitle: '分析结果：供应商综合评分', fields: ['vendor'] },
    { capabilityId: 'longTailOrders', glossary: {}, result: { kind: 'content', content: '', caveats: [] }, datasetId: 'd3', fields: [] },
  ])
  assert.deepEqual(metadata?.datasetTitles, { d1: '原始明细：运单明细', d2: '分析结果：供应商综合评分' }, '没有标题的数据集不进 datasetTitles')
})

test('deriveMessageMetadata：分析产出的数据集单独记成 analysisDatasetIds，原始明细/合并结果不算', () => {
  const entry = (capabilityId: string, datasetId: string, computedBy: 'fn' | 'codegen'): CollectedCapabilityResult => ({
    capabilityId,
    glossary: {},
    result: { kind: 'content', content: '', caveats: [] },
    datasetId,
    computedBy,
  })
  const metadata = deriveMessageMetadata([entry('centerWaybillQuery', 'raw', 'fn'), entry('analyzeDataset', 'a1', 'codegen'), entry('analyzeDataset', 'a2', 'codegen')])
  assert.deepEqual(metadata?.analysisDatasetIds, ['a1', 'a2'])
  assert.equal(deriveMessageMetadata([entry('centerWaybillQuery', 'raw', 'fn')])?.analysisDatasetIds, undefined)
})
