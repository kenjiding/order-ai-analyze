/** 自然语言数据分析 agent 的跨工具共享类型 */
import type { AiVisualization } from '../../../shared/aiAnalysis/visualization'
import type { AiExportFile } from '../../../shared/aiAnalysis/exportFile'

/**
 * 本轮执行过的一步动作（取数/分析/合并/导出，含失败的）——跨轮上下文里"上一轮到底做了什么"的事实来源。
 * 形态刻意领域无关（工具名 + 入参 + 结果一句话 + 产出的数据集句柄）：大结果不进来，只留句柄，
 * 数据本身在数据集仓库里随时可取（可恢复压缩）；失败原样保留，避免模型下一轮重蹈覆辙。
 */
export type ActionRecord = {
  tool: string
  args: string
  failed?: boolean
  summary: string
  datasetId?: string
}

/**
 * 跟着 assistant 消息一起持久化的跨轮结构化信息：本轮的动作记录 + 本轮产出的数据集句柄。
 * 数据集"是什么、覆盖什么范围"不在这里重复存——那是数据集自己的 origin（见 datasetAnalyzer.ts），
 * 由 contextManager 渲染成 Working Set，单一事实源。
 */
export type ChatMessageMetadata = {
  actions: ActionRecord[]
  /** 本轮产出（登记）的数据集 id */
  datasetIds: string[]
  /** datasetId → 这份数据集是什么的一句话说明（导出时靠它认出"分析数据"指哪几份） */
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
