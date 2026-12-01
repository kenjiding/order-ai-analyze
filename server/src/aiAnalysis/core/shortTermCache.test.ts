import assert from 'node:assert/strict'
import test from 'node:test'
import { createShortTermCache } from './shortTermCache'

test('TTL 内命中', () => {
  const cache = createShortTermCache<{ v: number }>({ ttlMs: 10 * 60 * 1000 })
  cache.set('k1', { v: 1 }, 1_000)
  assert.deepEqual(cache.get('k1', 1_000 + 60_000), { v: 1 })
})

test('超过 TTL 且期间没有被读过 → 视为未命中，且清掉这条缓存', () => {
  const cache = createShortTermCache<string>({ ttlMs: 10 * 60 * 1000 })
  cache.set('k2', 'x', 1_000)
  assert.equal(cache.get('k2', 1_000 + 10 * 60_000 + 1), undefined)
  // 过期后再查一次，确认真的被清掉了（不是只是这次判定没命中，缓存还占着）
  assert.equal(cache.get('k2', 1_000 + 10 * 60_000 + 1), undefined)
})

test('不同 key 互不影响', () => {
  const cache = createShortTermCache<string>()
  cache.set('k3', 'a')
  cache.set('k4', 'b')
  assert.equal(cache.get('k3'), 'a')
  assert.equal(cache.get('k4'), 'b')
})

test('不同桶（不同 createShortTermCache 调用）互不影响，哪怕用同一个 key', () => {
  const cacheA = createShortTermCache<string>()
  const cacheB = createShortTermCache<string>()
  cacheA.set('same-key', 'from-a')
  assert.equal(cacheB.get('same-key'), undefined)
})

test('滑动 TTL（默认）：写入后一直被读到就续命，不会因为超过了原始 TTL 窗口就过期', () => {
  const ttlMs = 10 * 60 * 1000
  const cache = createShortTermCache<string>({ ttlMs })
  cache.set('k5', 'v', 1_000)
  // 每次都在上次访问后 9 分钟内再读一次，连续跨过原本"从写入算起"的 10 分钟窗口
  assert.equal(cache.get('k5', 1_000 + 9 * 60_000), 'v')
  assert.equal(cache.get('k5', 1_000 + 18 * 60_000), 'v')
  assert.equal(cache.get('k5', 1_000 + 27 * 60_000), 'v')
  // 这次之后真的晒了 ttlMs 这么久没人碰，才应该过期
  assert.equal(cache.get('k5', 1_000 + 27 * 60_000 + ttlMs + 1), undefined)
})

test('关闭滑动 TTL（slidingTtl:false）：固定从写入那一刻起算，读了也不续命', () => {
  const ttlMs = 10 * 60 * 1000
  const cache = createShortTermCache<string>({ ttlMs, slidingTtl: false })
  cache.set('k6', 'v', 1_000)
  assert.equal(cache.get('k6', 1_000 + 5 * 60_000), 'v') // 这次读到了，但不应该续命
  assert.equal(cache.get('k6', 1_000 + ttlMs + 1), undefined) // 仍然按最初写入时间过期
})

test('getOrFetch：未命中才真的调用 fetchFn，命中直接返回缓存值不再调用', async () => {
  const cache = createShortTermCache<string>()
  let calls = 0
  const fetchFn = async () => {
    calls += 1
    return 'fetched'
  }
  const first = await cache.getOrFetch('k7', fetchFn)
  const second = await cache.getOrFetch('k7', fetchFn)
  assert.equal(first, 'fetched')
  assert.equal(second, 'fetched')
  assert.equal(calls, 1)
})

test('getOrFetch：缓存过期后会真的重新调用 fetchFn', async () => {
  const ttlMs = 10 * 60 * 1000
  const cache = createShortTermCache<number>({ ttlMs })
  let calls = 0
  const fetchFn = async () => {
    calls += 1
    return calls
  }
  const first = await cache.getOrFetch('k8', fetchFn, 1_000)
  const second = await cache.getOrFetch('k8', fetchFn, 1_000 + ttlMs + 1)
  assert.equal(first, 1)
  assert.equal(second, 2)
  assert.equal(calls, 2)
})
