import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, readdir, rename, stat, unlink, utimes } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { pipeline as pipelineCb } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createGunzip, createGzip } from 'node:zlib'

/**
 * 大数据集的跨 run / 跨 worker 缓存：落盘成 gzip 的 NDJSON，第一行是元信息（字段说明/分表/出处），
 * 后面每行一条记录。为什么不放 Redis：实测 20 万行 × 80 列的 JSON 字符串就超过 V8 单个字符串上限
 * （约 512MB，直接抛 Invalid string length），10 万行也要 270MB 字符串 + 约 540MB 堆瞬时峰值；
 * 流式逐行写盘没有这些问题，堆里不出现整份序列化结果。
 * 生产是单机 cluster（见 DEPLOY.md），本机磁盘所有 worker 天然共享。
 * 小数据集（≤ MAX_SHAREABLE_DATASET_ROWS）仍走 Redis，不经过这里。
 */
/** 两道期限，都由文件时间戳表达（不改文件格式）：mtime = 落盘时间（读取不改它），atime = 最近一次读取时间。
 * 滑动：2 小时没人读就过期——追问间隔再长也能覆盖"一上午反复问同一批数据"，又不会无限占盘；
 * 绝对：不管有没有人读，落盘满 4 小时一律过期——快照是某一时刻的数据，滑动续命会让它被越用越旧，
 * 绝对期限保证最旧的快照也不超过 4 小时。读取侧自己判断期限，不依赖定时清理（清理一天只跑一次）。 */
export const DATASET_CACHE_IDLE_TTL_MS = 2 * 60 * 60 * 1000
export const DATASET_CACHE_MAX_AGE_MS = 4 * 60 * 60 * 1000

function isExpired(info: { mtimeMs: number; atimeMs: number }, now: number): boolean {
  return now - info.mtimeMs > DATASET_CACHE_MAX_AGE_MS || now - info.atimeMs > DATASET_CACHE_IDLE_TTL_MS
}

const FILE_NAME_PATTERN = /^[0-9a-f-]{36}\.ndjson\.gz$/
const ID_PATTERN = /^[0-9a-f-]{36}$/
/** gzip level 1：实测 20 万行 × 80 列比默认级别快 2.5 倍（3.2s vs 8.0s），文件大约大三分之一（76MB vs 57MB）；
 * 写得越快，大数据集越早从"固定 10 分钟"切到"空闲 3 分钟"留存 */
/** 每攒够这么多行才交给 gzip 一次，避免每行一次 write 的开销，也不会一次攒出大字符串 */
const WRITE_CHUNK_ROWS = 2_000

export type DiskDatasetPayload = {
  rows: Record<string, string>[]
  meta: { fieldDescriptions: Record<string, string>; sheets?: unknown; provenance?: unknown; origin?: unknown; createdAt?: unknown }
}

export function getDatasetCacheDir(): string {
  const configured = String(process.env.AI_DATASET_CACHE_DIR ?? '').trim()
  return configured ? resolve(configured) : resolve(process.cwd(), 'upload-storage/ai-datasets')
}

function filePathOf(datasetId: string): string | undefined {
  // datasetId 来自 randomUUID；读取侧的 id 可能来自对话历史，格式白名单校验杜绝路径穿越
  return ID_PATTERN.test(datasetId) ? join(getDatasetCacheDir(), `${datasetId}.ndjson.gz`) : undefined
}

async function* toChunks(payload: DiskDatasetPayload): AsyncGenerator<string> {
  yield `${JSON.stringify(payload.meta)}\n`
  const { rows } = payload
  for (let i = 0; i < rows.length; i += WRITE_CHUNK_ROWS) {
    let chunk = ''
    for (let j = i; j < Math.min(i + WRITE_CHUNK_ROWS, rows.length); j++) chunk += `${JSON.stringify(rows[j])}\n`
    yield chunk
  }
}

/** 先写临时文件再 rename：读取侧永远看不到只写了一半的文件 */
export async function writeDatasetToDisk(datasetId: string, payload: DiskDatasetPayload): Promise<void> {
  const finalPath = filePathOf(datasetId)
  if (!finalPath) throw new Error(`非法 datasetId：${datasetId}`)
  await mkdir(getDatasetCacheDir(), { recursive: true })
  purgeOpportunistically()
  const tmpPath = `${finalPath}.${process.pid}.tmp`
  try {
    await pipeline(toChunks(payload), createGzip({ level: 1 }), createWriteStream(tmpPath))
    await rename(tmpPath, finalPath)
  } catch (err) {
    await unlink(tmpPath).catch(() => undefined)
    throw err
  }
}

/** 文件不存在/损坏都返回 undefined（按未命中处理），损坏时打日志，不静默 */
export async function readDatasetFromDisk(datasetId: string): Promise<DiskDatasetPayload | undefined> {
  const path = filePathOf(datasetId)
  if (!path) return undefined
  try {
    const info = await stat(path)
    if (isExpired(info, Date.now())) {
      await unlink(path).catch(() => undefined)
      return undefined
    }
    // 不能用 .pipe()：它不转发读流的错误，文件不存在会变成未捕获异常；callback 版 pipeline 会把错误传给 gunzip，
    // 下面的 for await 才能抓到
    const source = createReadStream(path)
    const gunzip = createGunzip()
    pipelineCb(source, gunzip, () => undefined)
    const lines = createInterface({ input: gunzip, crlfDelay: Infinity })
    let meta: DiskDatasetPayload['meta'] | undefined
    const rows: Record<string, string>[] = []
    try {
      for await (const line of lines) {
        if (!meta) meta = JSON.parse(line)
        else if (line) rows.push(JSON.parse(line))
      }
    } finally {
      // 某一行损坏时 JSON.parse 抛错会提前退出循环：readline 的 close 不会销毁底层流，文件句柄会一直挂着
      // 直到 GC，损坏文件被反复读到就会堆出一批泄漏的 fd，这里无论成败都显式销毁
      lines.close()
      gunzip.destroy()
      source.destroy()
    }
    if (!meta) return undefined
    // 只续 atime（滑动期限），保持 mtime（落盘时间）不变，绝对期限才不会被读取推迟
    await utimes(path, new Date(), info.mtime).catch(() => undefined)
    return { rows, meta }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') console.error(`[datasetDiskStore] 读取 ${datasetId} 失败，按未命中处理`, err)
    return undefined
  }
}

/** 定时清理一天才跑一次（见 scheduler 的保留期任务），而大数据集一份就是上百 MB：一天里没人再读的文件
 * 会一直占到第二天清晨，ECS 的磁盘还跟数据库共用。所以每次写盘时顺手清一遍，最多每 10 分钟一次 */
let lastPurgeAt = 0
function purgeOpportunistically(): void {
  const now = Date.now()
  if (now - lastPurgeAt < 10 * 60 * 1000) return
  lastPurgeAt = now
  purgeOldDatasetCacheFiles().catch((err) => console.error('[datasetDiskStore] 写盘时顺手清理失败', err))
}

/** 定时清理用（见 jobs/scheduler.ts）：只负责回收磁盘，期限的强制执行在读取侧；顺带清掉崩溃遗留的 .tmp */
export async function purgeOldDatasetCacheFiles(): Promise<number> {
  const dir = getDatasetCacheDir()
  let names: string[]
  try {
    names = await readdir(dir)
  } catch {
    return 0
  }
  const now = Date.now()
  let purged = 0
  for (const name of names) {
    if (!FILE_NAME_PATTERN.test(name) && !name.endsWith('.tmp')) continue
    const filePath = join(dir, name)
    const info = await stat(filePath).catch(() => undefined)
    if (info && isExpired(info, now)) {
      await unlink(filePath).catch(() => undefined)
      purged += 1
    }
  }
  return purged
}
