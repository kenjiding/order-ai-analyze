import { getRedis } from '../../redisClient'

/**
 * AI 分析 agent 专用的共享缓存工厂——同一区域不同用户短时间内重复问到同一份数据（不管是某个能力调用的
 * 整体结果，还是某个底层接口内部更细粒度的某一条记录），都应该直接复用，不用再打一遍下游接口。
 *
 * 不同"缓存种类"各自调 createShortTermCache({ namespace }) 建一个独立的命名空间（各自的 TTL、
 * 各自的 key 前缀），天然互不冲突——orchestrator.ts（整条能力调用结果的粗粒度兜底缓存）、
 * centerWaybillQueryTool.ts（按运单号的细粒度缓存、按时间范围查到件扫描记录的缓存）都是各自建一个
 * 命名空间，value 类型是 unknown 的泛型 T。
 *
 * 存在 Redis：这是真正跨用户、甚至以后跨进程共享的数据，不能只放单进程内存（会一直占着 Node 自己
 * 紧张的堆，见 server/compose.yaml 的 --max-old-space-size）。Redis 连不上/超时时按「未命中」降级，
 * 不能让整个 AI 分析瘫掉，但必须打日志，不能悄悄一直走无缓存模式而没人发现。
 * 只用于 aiAnalysis 内部——定时任务/结算等需要每次拿到最新数据的调用方不应该接入这套缓存。
 */

const DEFAULT_TTL_MS = 30 * 60 * 1000

/** 一个 Redis 管道里最多塞多少条命令——调用方一次可能要查几十万个 key（按运单号查缓存），
 * 不分片的话会一次性构造几十万条命令和同样长的回复数组，内存和单次写入都会出现尖峰。
 * 不复用 imile/centerWaybillQuery.ts 的 chunkArray：core 层不该反向依赖具体数据源模块。 */
const PIPELINE_CHUNK_SIZE = 5_000

export type ShortTermCacheOptions = {
  /** 这个桶在 Redis 里的 key 前缀，不同桶必须用不同的 namespace，否则 key 会互相覆盖 */
  namespace: string
  /** 这个桶的过期时长，默认 30 分钟。命中即续命（Redis GETEX），语义等同于原来的滑动 TTL */
  ttlMs?: number
}

export type ShortTermCache<T> = {
  get(key: string): Promise<T | undefined>
  set(key: string, value: T): Promise<void>
  /** 命中直接返回缓存值；没命中才真的调用 fetchFn，拿到结果后顺手缓存好 */
  getOrFetch(key: string, fetchFn: () => Promise<T>): Promise<T>
  /** 批量读——一个 Redis 管道打完所有 key，不是循环调用 get()。调用方要查几万到几十万个 key
   * （比如按运单号逐条查缓存）时必须用这个，逐个 await 会被网络往返拖到不可用。只返回命中的部分。 */
  mget(keys: string[]): Promise<Map<string, T>>
  /** 批量写，同样是一个管道打完，不是循环调用 set() */
  mset(entries: Array<[string, T]>): Promise<void>
}

/** 建一个独立的共享缓存桶。T 是这个桶存的值的类型——不同种类的缓存各建各的桶，互不影响。 */
export function createShortTermCache<T>(options: ShortTermCacheOptions): ShortTermCache<T> {
  const ttlSeconds = Math.max(1, Math.round((options.ttlMs ?? DEFAULT_TTL_MS) / 1000))
  const redisKey = (key: string) => `aiAnalysis:${options.namespace}:${key}`

  async function get(key: string): Promise<T | undefined> {
    const redis = getRedis()
    if (!redis) return undefined
    try {
      const raw = await redis.getex(redisKey(key), 'EX', ttlSeconds)
      return raw == null ? undefined : (JSON.parse(raw) as T)
    } catch (err) {
      console.error(`[shortTermCache:${options.namespace}] Redis 读取失败，降级为未命中`, err)
      return undefined
    }
  }

  async function set(key: string, value: T): Promise<void> {
    const redis = getRedis()
    if (!redis) return
    try {
      await redis.set(redisKey(key), JSON.stringify(value), 'EX', ttlSeconds)
    } catch (err) {
      console.error(`[shortTermCache:${options.namespace}] Redis 写入失败，跳过本次缓存`, err)
    }
  }

  async function getOrFetch(key: string, fetchFn: () => Promise<T>): Promise<T> {
    const hit = await get(key)
    if (hit !== undefined) return hit
    const value = await fetchFn()
    await set(key, value)
    return value
  }

  async function mget(keys: string[]): Promise<Map<string, T>> {
    const result = new Map<string, T>()
    if (!keys.length) return result
    const redis = getRedis()
    if (!redis) return result
    try {
      for (let offset = 0; offset < keys.length; offset += PIPELINE_CHUNK_SIZE) {
        const chunk = keys.slice(offset, offset + PIPELINE_CHUNK_SIZE)
        const pipeline = redis.pipeline()
        for (const key of chunk) pipeline.getex(redisKey(key), 'EX', ttlSeconds)
        const replies = await pipeline.exec()
        replies?.forEach(([err, raw], i) => {
          if (err || raw == null) return
          try {
            result.set(chunk[i]!, JSON.parse(raw as string) as T)
          } catch {
            // 存进去的不是合法 JSON（不应该发生，除非被别的东西污染了这个 key），当成未命中，不炸整批
          }
        })
      }
    } catch (err) {
      console.error(`[shortTermCache:${options.namespace}] Redis 批量读取失败，降级为未命中`, err)
    }
    return result
  }

  async function mset(entries: Array<[string, T]>): Promise<void> {
    if (!entries.length) return
    const redis = getRedis()
    if (!redis) return
    try {
      for (let offset = 0; offset < entries.length; offset += PIPELINE_CHUNK_SIZE) {
        const pipeline = redis.pipeline()
        for (const [key, value] of entries.slice(offset, offset + PIPELINE_CHUNK_SIZE)) {
          pipeline.set(redisKey(key), JSON.stringify(value), 'EX', ttlSeconds)
        }
        await pipeline.exec()
      }
    } catch (err) {
      console.error(`[shortTermCache:${options.namespace}] Redis 批量写入失败，跳过本次缓存`, err)
    }
  }

  return { get, set, getOrFetch, mget, mset }
}
