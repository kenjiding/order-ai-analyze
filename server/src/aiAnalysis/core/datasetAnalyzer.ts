import { randomUUID } from 'node:crypto'
import { runCodeGenReducer, type CodeGenReducerResult } from '../codeGenReducer'
import { renderMetricDefinition, type MetricDefinition } from './businessGlossary'
import { assertWithinDatasetLimit } from './datasetLimits'
import { DATASET_CACHE_IDLE_TTL_MS, DATASET_CACHE_MAX_AGE_MS, readDatasetFromDisk, writeDatasetToDisk } from './datasetDiskStore'
import { createShortTermCache } from './shortTermCache'

/**
 * 任何能力返回的开放式数据集，登记在这里换一个 datasetId——原始 rows 永远不进模型的对话上下文，
 * 模型只看到 describeDataset() 给的小摘要，需要分析时再凭 datasetId 调 analyzeDataset。
 *
 * 进程内 Map 是主存储（同一个 run 内的读写都走它，全程同步、零网络）；小数据集额外写一份到 Redis，
 * 这样用户下一轮追问引用上一轮的 datasetId、或者 job 恢复 checkpoint 时落到了别的 worker，
 * 也还能拿到数据——生产是多核 cluster，只靠进程内 Map 的话追问必然"刚查过的又要重查"。
 *
 * 为什么 Redis 只共享小数据集：大数据集一条就吃掉 Redis maxmemory 的大半触发 allkeys-lru 冲掉别的缓存，
 * 实测 20 万行 × 80 列的 JSON 字符串已超过 V8 单字符串上限（直接抛错）。大数据集（> MAX_SHAREABLE_DATASET_ROWS）
 * 改为流式落盘（datasetDiskStore.ts，gzip NDJSON）：写盘成功后这份数据在堆里只按"空闲 TTL"留存
 * （DISK_BACKED_IDLE_TTL_MS，每次读取续命），不再像以前那样固定占满 10 分钟；过了空闲期被清出堆，
 * 之后追问由 hydrateDatasets / analyzeDataset 从磁盘补水。写盘还没成功（或失败）的大数据集仍按 10 分钟
 * 固定 TTL 留在堆里，不会因为落盘问题丢数据。盘上也没有时 analyzeDataset 返回"数据集已过期或不存在，
 * 请先重新调用对应的数据源获取数据"，模型能据此自纠。
 */
const DATASET_TTL_MS = 10 * 60 * 1000
const MAX_SHAREABLE_DATASET_ROWS = 10_000
/** 已落盘的大数据集在堆里的空闲留存时间：一次 run 内各步骤（LLM 调用/codegen）之间的间隔远小于它，
 * 每次读取都会续命；run 结束后无人再读，3 分钟后清出堆，把大对象还给 GC */
const DISK_BACKED_IDLE_TTL_MS = 3 * 60 * 1000

/** 数据集的出处：产出它的能力 id */
export type DatasetProvenance = { producedBy: string }

/** 登记数据集时随附的元信息。provenance 是"权威来源"语义（只有能力直出的数据集才有）；
 * origin 是纯描述性的"这份数据是怎么来的"（工具+入参 / 分析问题+输入集），给上下文里的数据集句柄用，
 * 不参与任何校验——模型靠它认出每份数据覆盖什么范围，不用从散文里反推。 */
export type DatasetMeta = { provenance?: DatasetProvenance; origin?: string }

/** 一张独立成表的清单——对应 codeGenReducer.ts 系统提示规则 10 的 sheets 契约，导出时一张表一个 sheet */
export type DatasetSheet = { name: string; rows: Record<string, string>[]; fieldDescriptions: Record<string, string> }

type DatasetEntry = {
  rows: Record<string, string>[]
  fieldDescriptions: Record<string, string>
  cachedAt: number
  /** 磁盘上已有这份数据的副本（写盘成功才置 true）：堆里的留存因此可以缩短成空闲 TTL，过期后能从盘补水 */
  diskBacked?: boolean
  /** 这份数据是怎么来的（见 DatasetMeta.origin），跟着数据集自己存、随 Redis/磁盘补水一起回来 */
  origin?: string
  /** 首次登记的时间（毫秒）。cachedAt 会随读取/补水续命，不能拿来判断数据多旧；这个不会变，
   *  Working Set 靠它让模型知道"这份数据是多久以前取的"，问"现在/最新"时才知道该不该重取 */
  createdAt: number
  /** 只有模型按 sheets 契约产出多表结果时才有：rows/fieldDescriptions 是这些表摊平后的兜底视图
   * （给 analyze_dataset/$datasetColumn 这类"按单一扁平表工作"的通用机制继续用），sheets 才是
   * 真正的分表结构，只有 datasetExport.ts 关心它、按表渲染成多个 xlsx sheet。 */
  sheets?: DatasetSheet[]
  /** 这份数据集产自哪个能力——记在数据集自己身上，而不是记在某个 run 内的旁挂数组里。
   * 这是"跨轮追问/跨 worker 还认得出权威来源列"的根据：数据集本身会被 hydrateDatasets 从 Redis
   * 补水回来，provenance 跟着一起回来，不需要在 messages.metadata、checkpoint、run 内映射表三个
   * 地方各自重建一遍同一个事实。analyze_dataset / join_datasets 产出的派生数据集没有 provenance：
   * 它们不是任何标识的权威来源（codegen 可以任意改写值、inner join 会丢行），这个字段留空。 */
  provenance?: DatasetProvenance
}
const datasets = new Map<string, DatasetEntry>()
const sharedDatasets = createShortTermCache<DatasetEntry>({ namespace: 'dataset', ttlMs: DATASET_CACHE_IDLE_TTL_MS })

function ttlOf(entry: DatasetEntry): number {
  return entry.diskBacked ? DISK_BACKED_IDLE_TTL_MS : DATASET_TTL_MS
}

function pruneExpired(now: number): void {
  for (const [id, entry] of datasets) {
    if (now - entry.cachedAt > ttlOf(entry)) datasets.delete(id)
  }
}

// 过期清理以前只在登记新数据集时才跑：worker 之后没人登记新的，过期的大数据集就一直占着堆。
// 定时扫一遍，让"空闲 3 分钟"真正把内存还给 GC；unref 保证不会因为这个定时器阻止进程退出
setInterval(() => pruneExpired(Date.now()), 60_000).unref()

/** 登记后异步共享：小数据集进 Redis，大数据集落盘。都不 await——本 run 的读取走进程内 Map，
 * 共享副本只给"下一轮/别的 worker"用；两条路径内部都自己捕获并记日志，不会把异常漏出来 */
function shareDataset(datasetId: string, entry: DatasetEntry): void {
  if (entry.rows.length <= MAX_SHAREABLE_DATASET_ROWS) {
    void sharedDatasets.set(datasetId, entry)
    return
  }
  const { rows, fieldDescriptions, sheets, provenance, origin, createdAt } = entry
  // 分表只存边界（表名/字段说明/行数），不存各表的行：sheets 里的行就是 rows 摊平前的同一批对象，
  // 整份写进元信息会让文件翻倍，还会把整份数据塞进"第一行"变成一个巨大字符串（正是落盘要避开的）；
  // 补水时按行数从 rows 切回各表，行对象仍然共享，堆里也不会因此翻倍
  const sheetBoundaries = sheets?.map((sheet) => ({ name: sheet.name, fieldDescriptions: sheet.fieldDescriptions, rowCount: sheet.rows.length }))
  writeDatasetToDisk(datasetId, { rows, meta: { fieldDescriptions, sheets: sheetBoundaries, provenance, origin, createdAt } }).then(
    () => {
      entry.diskBacked = true // 此后堆里按空闲 TTL 留存
    },
    (err) => console.error(`[datasetAnalyzer] 数据集 ${datasetId}（${rows.length} 行）落盘失败，仅保留在进程内`, err),
  )
}

/**
 * 兜底：有些上游接口的原始返回没有固定 schema（比如 StagnantWaybillRow 带的是 [key: string]: unknown），
 * 能力文件里手写的 fieldDescriptions 只覆盖了当初想到的那几个字段，真实数据可能还带着别的列。
 * 这里按实际这批数据第一行有哪些 key 兜底补全，没写中文含义的字段用字段名本身占位，而不是让它在
 * 字段说明里直接消失——消失了模型会以为这个字段不存在，答的时候就会漏答或者误判成"数据里没有"。
 * 导出给 autoVisualize.ts 复用：同样的"字段名没有现成说明就占位"需求。
 */
export function fillMissingFieldDescriptions(rows: Record<string, string>[], fieldDescriptions: Record<string, string>): Record<string, string> {
  const sample = rows[0]
  if (!sample) return fieldDescriptions
  const merged = { ...fieldDescriptions }
  for (const key of Object.keys(sample)) {
    if (!(key in merged)) merged[key] = `${key}（原始字段，没有现成的中文说明，参考样例数据判断含义）`
  }
  return merged
}

export function registerDataset(
  rows: Record<string, string>[],
  fieldDescriptions: Record<string, string>,
  /** provenance 只有能力直接返回的数据集才有；codegen/join 产出的派生数据集不传（见 DatasetEntry.provenance） */
  meta?: DatasetMeta,
  now = Date.now(),
): string {
  assertWithinDatasetLimit(rows.length)
  pruneExpired(now)
  const datasetId = randomUUID()
  const entry: DatasetEntry = { rows, fieldDescriptions: fillMissingFieldDescriptions(rows, fieldDescriptions), cachedAt: now, createdAt: now, provenance: meta?.provenance, origin: meta?.origin }
  datasets.set(datasetId, entry)
  shareDataset(datasetId, entry)
  return datasetId
}

/**
 * 模型按 sheets 契约产出多表结果时登记用——跟 registerDataset 是同一套存储，只是多存一份 sheets
 * 结构。rows/fieldDescriptions 摊平存全部表，保证这批数据照常受行数上限约束、照常能被
 * analyze_dataset/$datasetColumn 当成一个普通数据集使用；只有 datasetExport.ts 会额外读 sheets
 * 按表渲染成多个 xlsx sheet。
 */
export function registerMultiSheetDataset(sheets: DatasetSheet[], now = Date.now(), origin?: string): string {
  const rows = sheets.flatMap((sheet) => sheet.rows)
  assertWithinDatasetLimit(rows.length)
  pruneExpired(now)
  const datasetId = randomUUID()
  const fieldDescriptions = fillMissingFieldDescriptions(rows, Object.assign({}, ...sheets.map((sheet) => sheet.fieldDescriptions)))
  const entry: DatasetEntry = { rows, fieldDescriptions, sheets, cachedAt: now, createdAt: now, origin }
  datasets.set(datasetId, entry)
  shareDataset(datasetId, entry)
  return datasetId
}

type SheetBoundary = { name: string; fieldDescriptions: Record<string, string>; rowCount: number }

function rebuildSheets(rows: Record<string, string>[], boundaries: unknown): DatasetSheet[] | undefined {
  if (!Array.isArray(boundaries)) return undefined
  let offset = 0
  return (boundaries as SheetBoundary[]).map(({ name, fieldDescriptions, rowCount }) => {
    const sheetRows = rows.slice(offset, offset + rowCount)
    offset += rowCount
    return { name, rows: sheetRows, fieldDescriptions }
  })
}

/** 同一个 worker 上同一时刻只读一份盘上的数据集：补水一份大数据集会把堆涨回 GB 级，并发读只会叠高峰值。
 * 不跟取数共用 largeDatasetLimiter 的名额——取数一占就是几十分钟，追问的补水（几秒）不该排在它们后面 */
let diskReadChain: Promise<unknown> = Promise.resolve()
function readDiskExclusive(datasetId: string): ReturnType<typeof readDatasetFromDisk> {
  const run = diskReadChain.then(() => readDatasetFromDisk(datasetId))
  diskReadChain = run.catch(() => undefined)
  return run
}

/**
 * 把别的进程/上一轮登记的数据集补水到本进程的 Map 里，让后续所有读取继续走同步路径。
 * 在 run 开始时调用一次，范围是"模型这轮可能引用到的 datasetId"：恢复的 checkpoint 里带的，
 * 以及对话历史溯源信息里出现过的（见 messageMetadata.ts / contextManager.ts）。
 */
export async function hydrateDatasets(datasetIds: readonly string[], now = Date.now()): Promise<number> {
  const missing = [...new Set(datasetIds)].filter((id) => id && !getDataset(id, now))
  if (!missing.length) return 0
  const found = await sharedDatasets.mget(missing)
  for (const [datasetId, entry] of found) {
    // Redis 里存的是登记时的整份 entry，其 cachedAt 就是落盘/登记时间（getex 续命只续 key 的 TTL，不改值）：
    // 满绝对期限的一律当没有，跟磁盘侧同一个新鲜度上限，滑动续命不能把旧快照越用越旧
    if (now - entry.cachedAt > DATASET_CACHE_MAX_AGE_MS) {
      found.delete(datasetId)
      continue
    }
    // cachedAt 按补水时间算：Redis 侧 getex 本身就是读到即续命的滑动 TTL，两边语义保持一致
    datasets.set(datasetId, { ...entry, cachedAt: now })
  }
  // Redis 没有的再找盘上的（大数据集）。磁盘读取在本 worker 内串行（见 readDiskExclusive）
  let fromDisk = 0
  for (const datasetId of missing) {
    if (found.has(datasetId)) continue
    const payload = await readDiskExclusive(datasetId)
    if (!payload) continue
    datasets.set(datasetId, {
      rows: payload.rows,
      fieldDescriptions: payload.meta.fieldDescriptions,
      sheets: rebuildSheets(payload.rows, payload.meta.sheets),
      provenance: payload.meta.provenance as DatasetProvenance | undefined,
      origin: payload.meta.origin as string | undefined,
      createdAt: (payload.meta.createdAt as number | undefined) ?? now,
      cachedAt: now,
      diskBacked: true,
    })
    fromDisk += 1
  }
  return found.size + fromDisk
}

export type DatasetDescription = {
  datasetId: string
  rowCount: number
  /** 这份数据是怎么来的（工具+入参 / 分析问题+输入集），没记录就缺省 */
  origin?: string
  /** 首次登记的时间（毫秒） */
  createdAt: number
  fieldDescriptions: Record<string, string>
  sampleRows: Record<string, string>[]
}

/** 给模型看的小摘要——不含全量 rows */
export function describeDataset(datasetId: string, now = Date.now()): DatasetDescription | undefined {
  const entry = getDataset(datasetId, now)
  if (!entry) return undefined
  return { datasetId, rowCount: entry.rows.length, origin: entry.origin, createdAt: entry.createdAt, fieldDescriptions: entry.fieldDescriptions, sampleRows: entry.rows.slice(0, 3) }
}

function getDataset(datasetId: string, now = Date.now()): DatasetEntry | undefined {
  const entry = datasets.get(datasetId)
  if (!entry) return undefined
  if (now - entry.cachedAt > ttlOf(entry)) {
    datasets.delete(datasetId)
    return undefined
  }
  if (entry.diskBacked) entry.cachedAt = now // 空闲 TTL：读到即续命，run 内各步骤之间不会被清出堆
  return entry
}

/**
 * 给"数据集列引用"（$datasetColumn）用：取出某个数据集某一列的全量真实值，不经过模型的上下文——
 * 只narrow暴露这一列，不整个暴露内部 rows，调用方拿到的是服务端直接搬运的数据，不是模型自己抄的。
 */
export function getDatasetColumn(datasetId: string, field: string, now = Date.now()): string[] | undefined {
  const entry = getDataset(datasetId, now)
  if (!entry) return undefined
  return entry.rows.map((row) => row[field] ?? '')
}

/**
 * 给"导出数据集到文件"用（见 datasetExport.ts）：拿全量 rows 原样写文件——跟 getDatasetColumn 一样
 * 不经过模型的上下文，区别是这次要的是整批行，不是单独一列。
 */
export function getDatasetRows(datasetId: string, now = Date.now()): Record<string, string>[] | undefined {
  return getDataset(datasetId, now)?.rows
}

/**
 * 给"导出数据集到文件"用（见 datasetExport.ts）：取这个数据集的字段说明，生成语意化的表头，
 * 而不是让原始字段名（codegen 现场起的字段名、或者上游接口的英文字段名）原样变成用户看到的表头。
 */
export function getDatasetFieldDescriptions(datasetId: string, now = Date.now()): Record<string, string> | undefined {
  return getDataset(datasetId, now)?.fieldDescriptions
}

/** 给"导出数据集到文件"用（见 datasetExport.ts）：这个数据集如果是按 sheets 契约登记的多表结果，
 * 取出真正的分表结构；普通单表数据集没有这个字段，返回 undefined，导出时退回现在的单文件行为。 */
export function getDatasetSheets(datasetId: string, now = Date.now()): DatasetSheet[] | undefined {
  return getDataset(datasetId, now)?.sheets
}

/** 这份数据集产自哪个能力——只要数据集还在有效期内就读得到，不区分是本轮登记的
 * 还是上一轮（甚至别的 worker）登记后被 hydrateDatasets 补水回来的。 */
export function getDatasetProvenance(datasetId: string, now = Date.now()): DatasetProvenance | undefined {
  return getDataset(datasetId, now)?.provenance
}

export type AnalyzeDatasetResult =
  /** code 是实际算出这个结果的那段代码，往上带给调用方留档（见 codeGenReducer.ts 的 CodeGenReducerResult） */
  | { ok: true; result: unknown; code: string }
  | { ok: false; error: string; missingFields?: string[] }

/** 这次分析用到的一条已登记口径：术语名 + 口径定义（有 compute 的会作为 metrics[术语名] 注入沙箱） */
export type AnalyzeMetric = { term: string; definition: MetricDefinition }

/** 核心层唯一的"对数据集做开放式分析"入口，内部直接复用现有、不用改的 runCodeGenReducer */
export async function analyzeDataset(
  /** 一份或多份数据集。多份时由生成的代码自己决定怎么放在一起算（拼接/按字段对齐/先筛后合），
   *  调用层不提供"合并""透视"这类算子——那会退回"每来一种问法就加一个算子"的枚举老路 */
  datasetIds: readonly string[],
  question: string,
  emit?: (label: string) => Promise<void>,
  /** 这次问题涉及的已登记口径（可以好几条）。有口径就必须按口径算，没有才是开放式问法。
   *  问题永远由生成的代码回答——口径函数只是代码手边的确定性工具，不是"跳过模型直接出整体数字"的捷径：
   *  捷径回答不了"按供应商拆""几个指标合成一个分"，逼着调用方一个指标拆成好几次分析 */
  metrics: readonly AnalyzeMetric[] = [],
): Promise<AnalyzeDatasetResult> {
  if (!datasetIds.length) return { ok: false, error: '至少要传一个 datasetId' }
  // 已落盘的大数据集可能已被清出堆（空闲 TTL），先尝试从盘/Redis 补水再判定缺失
  await hydrateDatasets(datasetIds)
  const entries: DatasetEntry[] = []
  const missing: string[] = []
  for (const datasetId of datasetIds) {
    const entry = getDataset(datasetId)
    if (entry) entries.push(entry)
    else missing.push(datasetId)
  }
  if (missing.length) {
    return { ok: false, error: `这些数据集已过期或不存在：${missing.join('、')}。请先重新调用对应的数据源获取数据` }
  }
  // 沙箱/提示词里的数据集名按传入顺序定成 d1、d2…：模型在代码里写 datasets.d1，报缺字段时也按这个名字回话
  const datasets = Object.fromEntries(
    entries.map((entry, i) => [
      `d${i + 1}`,
      { rows: entry.rows, fieldDescriptions: entry.fieldDescriptions, producedBy: entry.provenance?.producedBy, origin: entry.origin },
    ]),
  )

  const generated: CodeGenReducerResult = await runCodeGenReducer(
    question,
    datasets,
    emit,
    metrics.map(({ term, definition }) => ({ term, definition: renderMetricDefinition(definition), compute: definition.compute })),
  )
  if (!generated.ok) return { ok: false, error: generated.error, missingFields: generated.missingFields }
  return { ok: true, result: generated.result, code: generated.code }
}
