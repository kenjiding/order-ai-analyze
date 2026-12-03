import Redis from 'ioredis'

/**
 * AI 分析共享缓存用的 Redis 连接——未配置 REDIS_URL 时返回 null，调用方必须按「缓存未命中」
 * 降级处理，不能因为没有 Redis 就整体报错（本地开发默认不需要起 Redis）。
 */
let client: Redis | null | undefined

export function getRedis(): Redis | null {
  if (client !== undefined) return client
  const url = process.env.REDIS_URL?.trim()
  if (!url) {
    client = null
    return client
  }
  const instance = new Redis(url, { maxRetriesPerRequest: 1, lazyConnect: false })
  instance.on('error', (err) => {
    console.error('[redis] connection error', err.message)
  })
  client = instance
  return client
}
