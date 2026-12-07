import assert from 'node:assert/strict'
import test from 'node:test'
import { buildLlmContext } from './contextManager'
import type { ChatMessage } from './types'

function makeMessages(count: number): ChatMessage[] {
  return Array.from({ length: count }, (_, i) => ({ role: i % 2 === 0 ? 'user' : 'assistant', content: `msg-${i}` }))
}

test('buildLlmContext: 消息数在窗口内，原样返回', () => {
  const messages = makeMessages(10)
  assert.deepEqual(buildLlmContext(messages), messages)
})

test('buildLlmContext: 超过窗口只保留最近一段，不丢最新消息', () => {
  const messages = makeMessages(30)
  const out = buildLlmContext(messages)
  assert.equal(out.length, 24)
  assert.equal(out[out.length - 1].content, 'msg-29')
  assert.equal(out[0].content, 'msg-6')
})

test('buildLlmContext: 带 metadata 的消息会把溯源信息折进 content 文本末尾', () => {
  const messages: ChatMessage[] = [
    {
      role: 'assistant',
      content: '234条长尾单',
      metadata: { capabilityIds: ['longTailOrders'], datasetFields: { d1: ['waybillNo'] } },
    },
  ]
  const out = buildLlmContext(messages)
  assert.equal(out.length, 1)
  assert.match(out[0].content, /234条长尾单/)
  assert.match(out[0].content, /longTailOrders/)
  assert.match(out[0].content, /数据集d1 字段=\[waybillNo\]/)
  assert.ok(!('metadata' in out[0]))
})

test('buildLlmContext: 数据集有标题就写在 id 后面，老消息没有标题照常渲染', () => {
  const messages: ChatMessage[] = [
    {
      role: 'assistant',
      content: '综合评分结果',
      metadata: {
        capabilityIds: ['analyzeDataset'],
        datasetFields: { d1: ['vendor', 'score'], d2: ['waybillNo'] },
        datasetTitles: { d1: '供应商综合评分' },
        analysisDatasetIds: ['d1'],
      },
    },
  ]
  const out = buildLlmContext(messages)
  assert.match(out[0].content, /数据集d1（分析结果：供应商综合评分） 字段=\[vendor、score\]/)
  assert.match(out[0].content, /数据集d2 字段=\[waybillNo\]/)
})

test('buildLlmContext: 没有 metadata 的消息原样不变', () => {
  const messages: ChatMessage[] = [{ role: 'user', content: '普通问题' }]
  assert.deepEqual(buildLlmContext(messages), messages)
})
