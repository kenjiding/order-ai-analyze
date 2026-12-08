import assert from 'node:assert/strict'
import test from 'node:test'
import type { CollectedCapabilityResult } from './core/capability'
import { deriveMessageMetadata } from './messageMetadata'
import type { ActionRecord } from './types'

const entry = (capabilityId: string, datasetId: string | undefined, computedBy: 'fn' | 'codegen', datasetTitle?: string): CollectedCapabilityResult => ({
  capabilityId,
  glossary: {},
  result: { kind: 'content', content: '', caveats: [] },
  datasetId,
  datasetTitle,
  computedBy,
})

test('deriveMessageMetadata：既没有结果也没有动作时返回 undefined', () => {
  assert.equal(deriveMessageMetadata([]), undefined)
})

test('deriveMessageMetadata：带上动作记录，数据集句柄 = 动作产出 + 结果产出，去重', () => {
  const actions: ActionRecord[] = [{ tool: 'cap', args: '{}', summary: 'ok', datasetId: 'd1' }]
  const metadata = deriveMessageMetadata([entry('cap', 'd1', 'fn'), entry('analyzeDataset', 'd2', 'codegen')], actions)
  assert.deepEqual(metadata?.actions, actions)
  assert.deepEqual(metadata?.datasetIds, ['d1', 'd2'])
})

test('deriveMessageMetadata：只有失败的动作也要留下记录（clarify/失败收尾的轮次同样需要）', () => {
  const actions: ActionRecord[] = [{ tool: 'cap', args: '{}', failed: true, summary: '参数被拒' }]
  assert.deepEqual(deriveMessageMetadata([], actions), { actions, datasetIds: [] })
})

test('deriveMessageMetadata：computed 类结果没有 datasetId，不计入句柄', () => {
  const metadata = deriveMessageMetadata([entry('dispatch24h', undefined, 'fn')])
  assert.deepEqual(metadata?.datasetIds, [])
})

test('deriveMessageMetadata：带上每份数据集的标题，没有标题的不进 datasetTitles', () => {
  const metadata = deriveMessageMetadata([entry('cap', 'd1', 'fn', '原始明细：运单明细'), entry('analyzeDataset', 'd2', 'codegen')])
  assert.deepEqual(metadata?.datasetTitles, { d1: '原始明细：运单明细' })
})

test('deriveMessageMetadata：分析产出的数据集单独记成 analysisDatasetIds，原始明细不算', () => {
  const metadata = deriveMessageMetadata([entry('centerWaybillQuery', 'raw', 'fn'), entry('analyzeDataset', 'a1', 'codegen'), entry('analyzeDataset', 'a2', 'codegen')])
  assert.deepEqual(metadata?.analysisDatasetIds, ['a1', 'a2'])
  assert.equal(deriveMessageMetadata([entry('centerWaybillQuery', 'raw', 'fn')])?.analysisDatasetIds, undefined)
})
