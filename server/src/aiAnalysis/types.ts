/** 自然语言数据分析 agent 的跨工具共享类型 */
import type { AiVisualization } from '../../../shared/aiAnalysis/visualization'
import type { AiExportFile } from '../../../shared/aiAnalysis/exportFile'

/**
 * 本轮用过哪些能力/数据集，哪些字段——每条用户消息都是独立一次 orchestrator run，这份结构化溯源
 * 跟着 assistant 消息一起持久化，让下一轮追问"数据哪来的"时模型有据可查，不会凭空编一个跟上一轮
 * 脱节的答案。
 */
export type ChatMessageMetadata = {
  capabilityIds: string[]
  datasetFields: Record<string, string[]>
}

export type ChatMessage = {
  role: 'user' | 'assistant'
  content: string
  metadata?: ChatMessageMetadata
  /** 只有 assistant 消息、且这一轮调用过 visualize_dataset 才有 */
  visualization?: AiVisualization
  /** 只有 assistant 消息、且这一轮调用过 export_dataset 才有 */
  exportFile?: AiExportFile
}
