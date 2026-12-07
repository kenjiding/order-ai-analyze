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
  /** datasetId → 这份数据集是什么的一句话说明。好几份数据集字段相近时（几张分析结果表），模型靠它认出
   *  用户下一轮说的"把分析数据导出"指哪几份；老消息没有这个字段，读取方要容忍缺失 */
  datasetTitles?: Record<string, string>
  /** 这一轮回答里"分析产出的结果数据集"（区别于原始明细）。用户说"导出分析数据/刚才的结果"时，系统默认指的就是
   *  最近一轮回答的这几份——这是系统自己记着的事实，不用模型从一堆 UUID 里猜 */
  analysisDatasetIds?: string[]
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
