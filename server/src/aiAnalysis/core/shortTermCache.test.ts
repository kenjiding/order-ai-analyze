import assert from 'node:assert/strict'
import test from 'node:test'
import { createShortTermCache } from './shortTermCache'

// 测试环境不配 REDIS_URL（见 redisClient.ts），这里只验证「没有 Redis 时必须优雅降级为未命中」
// 这条正确性要求本身——真实的 TTL/跨进程共享行为交给 Redis 自己的 EXPIRE 机制，
// 不在这一层重复实现，也不是这里能单测的（需要一个真实 Redis 实例，留给手动/集成验证）。

test('没有配置 Redis 时，get 永远未命中', async () => {
  const cache = createShortTermCache<string>({ namespace: 'test-a' })
  await cache.set('k1', 'v1')
  assert.equal(await cache.get('k1'), undefined)
})

test('没有配置 Redis 时，mget 返回空 Map（不是抛错），mset 静默不做任何事', async () => {
  const cache = createShortTermCache<string>({ namespace: 'test-mget' })
  await cache.mset([
    ['a', '1'],
    ['b', '2'],
  ])
  const hits = await cache.mget(['a', 'b'])
  assert.equal(hits.size, 0)
})

test('没有配置 Redis 时，getOrFetch 每次都会真的调用 fetchFn（降级为不缓存，而不是报错或卡死）', async () => {
  const cache = createShortTermCache<string>({ namespace: 'test-b' })
  let calls = 0
  const fetchFn = async () => {
    calls += 1
    return `fetched-${calls}`
  }
  const first = await cache.getOrFetch('k2', fetchFn)
  const second = await cache.getOrFetch('k2', fetchFn)
  assert.equal(first, 'fetched-1')
  assert.equal(second, 'fetched-2')
  assert.equal(calls, 2)
})
