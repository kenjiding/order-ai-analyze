import assert from 'node:assert/strict'
import test from 'node:test'
import { createEventEmitter } from './agentRunEvents'

test('每次 emit 追加一条事件，reportProgress 收到的是完整累积数组', async () => {
  const reported: Array<{ events: unknown[] }> = []
  const emit = createEventEmitter(async (progress) => {
    reported.push(progress)
  })

  await emit('正在理解你的问题…')
  await emit('正在获取数据…')

  assert.equal(reported.length, 2)
  assert.equal(reported[0].events.length, 1)
  assert.equal(reported[1].events.length, 2) // 第二次上报是完整累积数组，不是只有新增那一条
  assert.deepEqual(
    (reported[1].events as Array<{ seq: number; label: string }>).map((e) => e.seq),
    [0, 1],
  )
  assert.deepEqual(
    (reported[1].events as Array<{ seq: number; label: string }>).map((e) => e.label),
    ['正在理解你的问题…', '正在获取数据…'],
  )
})
