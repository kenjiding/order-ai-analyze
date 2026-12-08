import type { CollectedCapabilityResult } from './core/capability'
import type { ActionRecord, ChatMessageMetadata } from './types'

/** 纯函数：从本轮的动作记录 + 收集到的能力结果汇总出跨轮结构化信息，跟着 assistant 消息一起持久化 */
export function deriveMessageMetadata(results: CollectedCapabilityResult[], actions: ActionRecord[] = []): ChatMessageMetadata | undefined {
  if (!results.length && !actions.length) return undefined
  const datasetTitles: Record<string, string> = {}
  const datasetIds = new Set<string>(actions.flatMap((a) => (a.datasetId ? [a.datasetId] : [])))
  for (const result of results) {
    if (!result.datasetId) continue
    datasetIds.add(result.datasetId)
    if (result.datasetTitle) datasetTitles[result.datasetId] = result.datasetTitle
  }
  const analysisDatasetIds = [...new Set(results.filter((r) => r.computedBy === 'codegen' && r.datasetId).map((r) => r.datasetId as string))]
  return {
    actions,
    datasetIds: [...datasetIds],
    ...(Object.keys(datasetTitles).length ? { datasetTitles } : {}),
    ...(analysisDatasetIds.length ? { analysisDatasetIds } : {}),
  }
}
