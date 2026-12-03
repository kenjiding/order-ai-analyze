import { randomUUID } from 'node:crypto'
import { runCodeGenReducer, type CodeGenReducerResult } from '../codeGenReducer'
import { assertWithinDatasetLimit } from './datasetLimits'

/**
 * 任何能力返回的开放式数据集，登记在这里换一个 datasetId——原始 rows 永远不进模型的对话上下文，
 * 模型只看到 describeDataset() 给的小摘要，需要分析时再凭 datasetId 调 analyzeDataset。
 * 模式抄 centerWaybillQueryTool.ts 原来的 waybillRowCache：进程内 Map + TTL，不是跨进程/持久化缓存，
 * 够用即可，真要扛横向扩容再换 Redis。
 */
const DATASET_TTL_MS = 10 * 60 * 1000

type DatasetEntry = { rows: Record<string, string>[]; fieldDescriptions: Record<string, string>; cachedAt: number }
const datasets = new Map<string, DatasetEntry>()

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
  datasets.set(datasetId, { rows, fieldDescriptions: fillMissingFieldDescriptions(rows, fieldDescriptions), cachedAt: now })
  return datasetId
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

export type AnalyzeDatasetResult = { ok: true; result: unknown } | { ok: false; error: string; missingFields?: string[] }

/** 核心层唯一的"对数据集做开放式分析"入口，内部直接复用现有、不用改的 runCodeGenReducer */
export async function analyzeDataset(
  datasetId: string,
  question: string,
  emit?: (label: string) => Promise<void>,
): Promise<AnalyzeDatasetResult> {
  const entry = getDataset(datasetId)
  if (!entry) return { ok: false, error: '数据集已过期或不存在，请先重新调用对应的数据源获取数据' }
  const generated: CodeGenReducerResult = await runCodeGenReducer(question, entry.rows, entry.fieldDescriptions, emit)
  return generated.ok ? { ok: true, result: generated.result } : { ok: false, error: generated.error, missingFields: generated.missingFields }
}
