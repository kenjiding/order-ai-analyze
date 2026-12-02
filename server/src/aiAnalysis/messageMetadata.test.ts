import assert from 'node:assert/strict'
import test from 'node:test'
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
