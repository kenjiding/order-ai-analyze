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
