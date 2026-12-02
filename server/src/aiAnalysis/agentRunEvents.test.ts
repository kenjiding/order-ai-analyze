import assert from 'node:assert/strict'
import test from 'node:test'
import { createEventEmitter, takeUnsentEvents, type AgentRunEvent } from './agentRunEvents'

test('每次 emit 追加一条事件，reportProgress 收到的是完整累积数组', async () => {
  const reported: Array<{ events: AgentRunEvent[] }> = []
  const emit = createEventEmitter(async (progress) => {
    reported.push(progress)
  })

  await emit('正在理解你的问题…')
  await emit('正在获取数据…')

  assert.equal(reported.length, 2)
  assert.equal(reported[0].events.length, 1)
  assert.equal(reported[1].events.length, 2) // 第二次上报是完整累积数组，不是只有新增那一条
  assert.deepEqual(
    reported[1].events.map((e) => e.seq),
    [0, 1],
  )
  assert.deepEqual(
    reported[1].events.map((e) => e.label),
    ['正在理解你的问题…', '正在获取数据…'],
  )
})

test('同一个活动的进度更新原地替换，不追加新行，明细留在 ticks 里', async () => {
  const reported: Array<{ events: AgentRunEvent[] }> = []
  const emit = createEventEmitter(async (progress) => {
    reported.push(progress)
  })

  await emit('正在理解你的问题…')
  await emit({ activityId: 'export-1', label: '正在创建导出任务…' })
  const created = reported[1].events[1]
  await emit({ activityId: 'export-1', label: '正在轮询（已导出 1000/62835）…', progress: 1000 / 62835 })
  await emit({ activityId: 'export-1', label: '正在轮询（已导出 54000/62835）…', progress: 54000 / 62835 })
  await emit('正在分析数据…')

  const events = reported.at(-1)!.events
  assert.deepEqual(
    events.map((event) => event.label),
    ['正在理解你的问题…', '正在轮询（已导出 54000/62835）…', '正在分析数据…'],
  )
  const activity = events[1]
  assert.equal(activity.seq, 1)
  assert.equal(activity.rev, 3)
  assert.equal(activity.activityId, 'export-1')
  assert.ok(Math.abs((activity.progress ?? 0) - 54000 / 62835) < 1e-12)
  assert.deepEqual(
    activity.ticks?.map((tick) => tick.label),
    ['正在创建导出任务…', '正在轮询（已导出 1000/62835）…', '正在轮询（已导出 54000/62835）…'],
  )
  // 已经交给调用方的快照不能被后面的更新改掉
  assert.equal(created.label, '正在创建导出任务…')
  assert.equal(created.ticks?.length, 1)
  assert.equal(created.rev, 1)
})

test('不同活动各占一行；文案和进度都没变时不追加明细，但仍上报心跳', async () => {
  const reported: Array<{ events: AgentRunEvent[] }> = []
  const emit = createEventEmitter(async (progress) => {
    reported.push(progress)
  })

  await emit({ activityId: 'batch-1', label: '正在轮询（已导出 0/0）…' })
  await emit({ activityId: 'batch-1', label: '正在轮询（已导出 0/0）…' })
  await emit({ activityId: 'batch-2', label: '正在创建导出任务…' })

  assert.equal(reported.length, 3)
  const events = reported[2].events
  assert.equal(events.length, 2)
  assert.equal(events[0].rev, 1)
  assert.equal(events[0].ticks?.length, 1)
  assert.deepEqual(
    events.map((event) => event.activityId),
    ['batch-1', 'batch-2'],
  )
})

test('进度超出 0..1 会被夹住，非数字进度不当成进度条', async () => {
  const reported: Array<{ events: AgentRunEvent[] }> = []
  const emit = createEventEmitter(async (progress) => {
    reported.push(progress)
  })

  await emit({ activityId: 'export-1', label: '超出', progress: 2 })
  await emit({ activityId: 'export-1', label: '无效', progress: Number.NaN })

  const events = reported[1].events
  assert.equal(events[0].progress, undefined)
  assert.equal(reported[0].events[0].progress, 1)
})

test('takeUnsentEvents 补发 rev 变了的同一条，旧 rev 和不带 rev 的历史事件不重复发', () => {
  const seen = new Map<number, number>()
  const first: AgentRunEvent = { seq: 0, rev: 1, at: 't0', label: '创建' }
  assert.deepEqual(
    takeUnsentEvents(seen, [first]).map((event) => event.label),
    ['创建'],
  )
  assert.equal(takeUnsentEvents(seen, [first]).length, 0)

  const updated: AgentRunEvent = { ...first, rev: 2, label: '轮询' }
  assert.deepEqual(
    takeUnsentEvents(seen, [updated]).map((event) => event.label),
    ['轮询'],
  )

  const legacy = { seq: 1, at: 't1', label: '旧事件' } as AgentRunEvent
  assert.equal(takeUnsentEvents(seen, [updated, legacy]).length, 1)
  assert.equal(takeUnsentEvents(seen, [updated, legacy]).length, 0)
})
