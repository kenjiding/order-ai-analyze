import type { CollectedCapabilityResult } from './core/capability'
import type { ChatMessageMetadata } from './types'

/** 纯函数：从本轮收集到的能力结果汇总出跨轮溯源信息，跟着 assistant 消息一起持久化 */
export function deriveMessageMetadata(results: CollectedCapabilityResult[]): ChatMessageMetadata | undefined {
  if (!results.length) return undefined
  const datasetFields: Record<string, string[]> = {}
  const datasetTitles: Record<string, string> = {}
  for (const result of results) {
    if (!result.datasetId) continue
    datasetFields[result.datasetId] = result.fields ?? []
    if (result.datasetTitle) datasetTitles[result.datasetId] = result.datasetTitle
  }
  const analysisDatasetIds = [...new Set(results.filter((r) => r.computedBy === 'codegen' && r.datasetId).map((r) => r.datasetId as string))]
  return {
    capabilityIds: [...new Set(results.map((r) => r.capabilityId))],
    datasetFields,
    ...(Object.keys(datasetTitles).length ? { datasetTitles } : {}),
    ...(analysisDatasetIds.length ? { analysisDatasetIds } : {}),
  }
}
