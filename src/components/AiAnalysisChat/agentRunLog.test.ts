import assert from 'node:assert/strict'
import test from 'node:test'
import { upsertAgentRunEvent } from './agentRunLog'

test('新 seq 追加，同一 seq 用更新后的内容替换，更旧的 rev 忽略', () => {
  const first = upsertAgentRunEvent([], { seq: 0, rev: 1, label: '创建' })
  const second = upsertAgentRunEvent(first, { seq: 0, rev: 2, label: '轮询 1000/62835' })
  assert.equal(second.length, 1)
  assert.equal(second[0].label, '轮询 1000/62835')

  const withNext = upsertAgentRunEvent(second, { seq: 1, rev: 1, label: '分析' })
  assert.deepEqual(
    withNext.map((event) => event.label),
    ['轮询 1000/62835', '分析'],
  )

  const stale = upsertAgentRunEvent(withNext, { seq: 0, rev: 1, label: '创建' })
  assert.equal(stale[0].label, '轮询 1000/62835')
})
