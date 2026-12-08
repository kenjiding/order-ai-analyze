import assert from 'node:assert/strict'
import test from 'node:test'
import { hashMessages } from './contextSummarizer'

test('hashMessages: 同一段对话哈希稳定，内容或角色变了就不同（摘要缓存据此复用/失效）', () => {
  const a = [{ role: 'user' as const, content: 'q' }, { role: 'assistant' as const, content: 'a' }]
  assert.equal(hashMessages(a), hashMessages([...a]))
  assert.notEqual(hashMessages(a), hashMessages([a[0], { role: 'assistant', content: 'a2' }]))
  assert.notEqual(hashMessages(a), hashMessages([{ role: 'assistant', content: 'q' }, a[1]]))
})
