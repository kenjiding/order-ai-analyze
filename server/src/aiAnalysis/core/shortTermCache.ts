/**
 * AI 分析 agent 专用的短期缓存工厂——同一用户短时间内重复问到同一份数据（不管是某个能力调用的整体结果，
 * 还是某个底层接口内部更细粒度的某一条记录，以后可能还有导出文件引用之类的新种类），都应该直接复用，
 * 不用再打一遍下游接口。
 *
 * 不同"缓存种类"各自调 createShortTermCache() 建一个独立的桶（各自的 TTL、各自的过期策略、各自的
 * Map），天然互不冲突，不用手动拼字符串前缀区分命名空间，也不用在这个文件里为每种新缓存加一段专属代码——
 * orchestrator.ts（整条能力调用结果的粗粒度兜底缓存）、centerWaybillQueryTool.ts（按运单号的细粒度缓存、
 * 按时间范围查到件扫描记录的缓存）都是各自建一个桶，value 类型是 unknown 的泛型 T，以后要缓存导出文件的
 * 路径/元信息一样是建一个新桶，不需要改这个工厂本身。
 *
 * 故意只做进程内 Map：这是"让同一次聊天少打几次下游接口"的体验优化，不是正确性依赖，
 * 多进程/重启后各自为政完全可以接受，真要扛横向扩容再换 Redis。
 * 只用于 aiAnalysis 内部——定时任务/结算等需要每次拿到最新数据的调用方不应该接入这套缓存。
 */

const DEFAULT_TTL_MS = 30 * 60 * 1000

export type ShortTermCacheOptions = {
  /** 这个桶的过期时长，默认 30 分钟 */
  ttlMs?: number
  /**
   * true（默认）：每次命中都把这条记录的"存活截止时间"往后推——只要还在被用就不会过期，直到连续
   * ttlMs 这么久没人碰它才真正失效。这是为了扛住"一条能力调用本身就要跑好几分钟甚至十几分钟"
   * 的场景（比如大批量导出轮询）：早期写入的中间结果不该因为固定的"从写入那一刻起算"而在链路
   * 还没走完时就先过期掉。
   * false：固定从写入那一刻起算，到点就过期，不管中间有没有被读到——只有"这份快照只在 N 分钟内
   * 有效，哪怕一直被读也不该续命"这种场景才该选这个（目前没有这样的调用方，先留着这个开关）。
   */
  slidingTtl?: boolean
}

export type ShortTermCache<T> = {
  get(key: string, now?: number): T | undefined
  set(key: string, value: T, now?: number): void
  /** 命中直接返回缓存值；没命中才真的调用 fetchFn，拿到结果后顺手缓存好 */
  getOrFetch(key: string, fetchFn: () => Promise<T>, now?: number): Promise<T>
}

/** 建一个独立的短期缓存桶。T 是这个桶存的值的类型——不同种类的缓存各建各的桶，互不影响。 */
export function createShortTermCache<T>(options: ShortTermCacheOptions = {}): ShortTermCache<T> {
  const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS
  const slidingTtl = options.slidingTtl ?? true
  const store = new Map<string, { value: T; cachedAt: number }>()

  function get(key: string, now = Date.now()): T | undefined {
    const hit = store.get(key)
    if (!hit) return undefined
    if (now - hit.cachedAt > ttlMs) {
      store.delete(key)
      return undefined
    }
    if (slidingTtl) hit.cachedAt = now
    return hit.value
  }

  function set(key: string, value: T, now = Date.now()): void {
    store.set(key, { value, cachedAt: now })
  }

  async function getOrFetch(key: string, fetchFn: () => Promise<T>, now = Date.now()): Promise<T> {
    const hit = get(key, now)
    if (hit !== undefined) return hit
    const value = await fetchFn()
    set(key, value, now)
    return value
  }

  return { get, set, getOrFetch }
}
