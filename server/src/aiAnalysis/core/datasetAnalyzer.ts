import { randomUUID } from 'node:crypto'
import { runCodeGenReducer, type CodeGenReducerResult } from '../codeGenReducer'
import { renderMetricDefinition, type MetricDefinition } from './businessGlossary'
import { assertWithinDatasetLimit } from './datasetLimits'
import { createShortTermCache } from './shortTermCache'

/**
 * 任何能力返回的开放式数据集，登记在这里换一个 datasetId——原始 rows 永远不进模型的对话上下文，
 * 模型只看到 describeDataset() 给的小摘要，需要分析时再凭 datasetId 调 analyzeDataset。
 *
 * 进程内 Map 是主存储（同一个 run 内的读写都走它，全程同步、零网络）；小数据集额外写一份到 Redis，
 * 这样用户下一轮追问引用上一轮的 datasetId、或者 job 恢复 checkpoint 时落到了别的 worker，
 * 也还能拿到数据——生产是多核 cluster，只靠进程内 Map 的话追问必然"刚查过的又要重查"。
 *
 * 为什么只共享小数据集：orchestrator.ts 的 MAX_CACHEABLE_DATASET_ROWS 那段注释有实测结论——
 * 10 万行 JSON.stringify 要阻塞事件循环约 240ms、产生 90MB 字符串，还会一条就吃掉 Redis maxmemory
 * 的大半触发 allkeys-lru 把别的缓存全冲掉。大数据集继续只放进程内，跨 run 拿不到时
 * analyzeDataset 会返回"数据集已过期或不存在，请先重新调用对应的数据源获取数据"，模型能据此自纠。
 */
const DATASET_TTL_MS = 10 * 60 * 1000
const MAX_SHAREABLE_DATASET_ROWS = 10_000

/** 一张独立成表的清单——对应 codeGenReducer.ts 系统提示规则 10 的 sheets 契约，导出时一张表一个 sheet */
export type DatasetSheet = { name: string; rows: Record<string, string>[]; fieldDescriptions: Record<string, string> }

type DatasetEntry = {
  rows: Record<string, string>[]
  fieldDescriptions: Record<string, string>
  cachedAt: number
  /** 只有模型按 sheets 契约产出多表结果时才有：rows/fieldDescriptions 是这些表摊平后的兜底视图
   * （给 analyze_dataset/$datasetColumn 这类"按单一扁平表工作"的通用机制继续用），sheets 才是
   * 真正的分表结构，只有 datasetExport.ts 关心它、按表渲染成多个 xlsx sheet。 */
  sheets?: DatasetSheet[]
}
const datasets = new Map<string, DatasetEntry>()
const sharedDatasets = createShortTermCache<DatasetEntry>({ namespace: 'dataset', ttlMs: DATASET_TTL_MS })

function pruneExpired(now: number): void {
  for (const [id, entry] of datasets) {
    if (now - entry.cachedAt > DATASET_TTL_MS) datasets.delete(id)
  }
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

export function registerDataset(rows: Record<string, string>[], fieldDescriptions: Record<string, string>, now = Date.now()): string {
  assertWithinDatasetLimit(rows.length)
  pruneExpired(now)
  const datasetId = randomUUID()
  const entry: DatasetEntry = { rows, fieldDescriptions: fillMissingFieldDescriptions(rows, fieldDescriptions), cachedAt: now }
  datasets.set(datasetId, entry)
  // 不 await：本 run 的读取都走进程内 Map，Redis 这一份只给"下一轮/别的 worker"用；
  // shortTermCache.set 内部已经捕获并记日志，不会把异常漏出来
  if (rows.length <= MAX_SHAREABLE_DATASET_ROWS) void sharedDatasets.set(datasetId, entry)
  return datasetId
}

/**
 * 模型按 sheets 契约产出多表结果时登记用——跟 registerDataset 是同一套存储，只是多存一份 sheets
 * 结构。rows/fieldDescriptions 摊平存全部表，保证这批数据照常受行数上限约束、照常能被
 * analyze_dataset/$datasetColumn 当成一个普通数据集使用；只有 datasetExport.ts 会额外读 sheets
 * 按表渲染成多个 xlsx sheet。
 */
export function registerMultiSheetDataset(sheets: DatasetSheet[], now = Date.now()): string {
  const rows = sheets.flatMap((sheet) => sheet.rows)
  assertWithinDatasetLimit(rows.length)
  pruneExpired(now)
  const datasetId = randomUUID()
  const fieldDescriptions = fillMissingFieldDescriptions(rows, Object.assign({}, ...sheets.map((sheet) => sheet.fieldDescriptions)))
  const entry: DatasetEntry = { rows, fieldDescriptions, sheets, cachedAt: now }
  datasets.set(datasetId, entry)
  if (rows.length <= MAX_SHAREABLE_DATASET_ROWS) void sharedDatasets.set(datasetId, entry)
  return datasetId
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
    // cachedAt 按补水时间算：Redis 侧 getex 本身就是读到即续命的滑动 TTL，两边语义保持一致
    datasets.set(datasetId, { ...entry, cachedAt: now })
  }
  return found.size
}

export type DatasetDescription = {
  datasetId: string
  rowCount: number
  fieldDescriptions: Record<string, string>
  sampleRows: Record<string, string>[]
}

/** 给模型看的小摘要——不含全量 rows */
export function describeDataset(datasetId: string, now = Date.now()): DatasetDescription | undefined {
  const entry = getDataset(datasetId, now)
  if (!entry) return undefined
  return { datasetId, rowCount: entry.rows.length, fieldDescriptions: entry.fieldDescriptions, sampleRows: entry.rows.slice(0, 3) }
}

function getDataset(datasetId: string, now = Date.now()): DatasetEntry | undefined {
  const entry = datasets.get(datasetId)
  if (!entry) return undefined
  if (now - entry.cachedAt > DATASET_TTL_MS) {
    datasets.delete(datasetId)
    return undefined
  }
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

export type AnalyzeDatasetResult =
  /** code 是实际算出这个结果的那段代码，往上带给调用方留档（见 codeGenReducer.ts 的 CodeGenReducerResult） */
  | { ok: true; result: unknown; code: string; computedField?: string }
  | { ok: false; error: string; missingFields?: string[] }

/**
 * compute 算出的 perRow（{运单号: 'Y'|'N'|''}）回写进这份数据集的每一行，让"要不要按某个维度拆分"
 * 这件事可以留给后续一次开放式 analyze_dataset（不填 metricTerm）用这个字段分组统计——判定结果已经
 * 算好了，不需要也不该让模型重新发明一遍口径，只是统计维度模型可以自己定（按供应商/站点/日期…）。
 * 没有这一步的话，口径类问法只能回答整体汇总，回答不了"各供应商分别是多少"这类问法（真实反馈：
 * 问"ADL DS 各供应商 11点出仓率"只拿到整体 98.81%，答不出按供应商拆分）。
 */
const METRIC_VERDICT_FIELD = 'metricVerdict'

function isRateResult(value: unknown): value is { perRow: Record<string, string> } {
  return typeof value === 'object' && value !== null && 'perRow' in value && typeof (value as { perRow: unknown }).perRow === 'object'
}

/**
 * 答案本该是跟输入行数无关的小结果，不能因为"答案里顺手打包了每一行的判定"就跟着数据集等比例变大——
 * 30 万行的数据集，compute/codegen 两条路径按 RATE_OUTPUT_SHAPE 的约定都会算出一个带全量 perRow 的
 * 对象，这个 perRow 回写进数据集当 metricVerdict 之后就该从"要交给模型看的答案"里去掉：模型回答
 * "整体是多少"不需要看每一单，回答"按供应商拆分"靠的是服务端沙箱再按 metricVerdict 分组算，同样不
 * 经过模型的上下文——perRow 唯一的消费者是这个函数自己（回写用）和 metricEval 的离线逐单核对（那边
 * 直接调 runCodeGenReducer，不经过这个函数，不受影响）。
 *
 * 在 compute 和模型现场写代码（codegen）两条路径算完之后统一做这一步，不是分别在两条路径里各补一次
 * ——两条路径共用同一份 RATE_OUTPUT_SHAPE 输出约定，"答案该砍掉 perRow"也该是同一条规则管，不能一条
 * 路径改了、另一条还在裸传全量。
 */
function finalizeAnalyzedResult(entry: DatasetEntry, result: unknown): { result: unknown; computedField?: string } {
  if (!isRateResult(result)) return { result }
  for (const row of entry.rows) row[METRIC_VERDICT_FIELD] = result.perRow[row.waybillNo?.trim() ?? ''] ?? ''
  entry.fieldDescriptions[METRIC_VERDICT_FIELD] =
    '刚才这次 analyze_dataset 按口径算出的逐单判定（"Y"达标/"N"未达标/""判定不了）——只对最近一次算的那条口径有效，' +
    '换一条口径会被覆盖。要按某个维度（供应商/站点/日期…）拆分这个达标率，直接拿这个字段分组统计，不要重新推导判定规则。'
  const { perRow, ...resultWithoutPerRow } = result as { perRow: Record<string, string> } & Record<string, unknown>
  return { result: resultWithoutPerRow, computedField: METRIC_VERDICT_FIELD }
}

/** 核心层唯一的"对数据集做开放式分析"入口，内部直接复用现有、不用改的 runCodeGenReducer */
export async function analyzeDataset(
  datasetId: string,
  question: string,
  emit?: (label: string) => Promise<void>,
  /** 已登记业务口径：有口径就必须按口径算，没有才是开放式问法 */
  metricDefinition?: MetricDefinition,
): Promise<AnalyzeDatasetResult> {
  const entry = getDataset(datasetId)
  if (!entry) return { ok: false, error: '数据集已过期或不存在，请先重新调用对应的数据源获取数据' }

  let rawResult: unknown
  let code = ''
  if (metricDefinition?.compute) {
    // 口径填了 compute：直接用这个确定性函数算，模型不参与，不打 LLM
    rawResult = metricDefinition.compute(entry.rows)
  } else {
    const generated: CodeGenReducerResult = await runCodeGenReducer(
      question,
      entry.rows,
      entry.fieldDescriptions,
      emit,
      metricDefinition ? renderMetricDefinition(metricDefinition) : undefined,
    )
    if (!generated.ok) return { ok: false, error: generated.error, missingFields: generated.missingFields }
    rawResult = generated.result
    code = generated.code
  }

  const { result, computedField } = finalizeAnalyzedResult(entry, rawResult)
  return { ok: true, result, code, computedField }
}
