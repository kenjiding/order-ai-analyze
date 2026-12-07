import type { ChatMessage } from './types'

/** 最近保留多少条消息喂给模型——大致对应 12 轮用户/助手问答往返 */
const MAX_CONTEXT_MESSAGES = 24

/** 把跨轮结构化溯源（metadata）折进 content 文本末尾，让模型在对话历史里自己能看到"上一轮用了哪些
 * 能力/数据集有哪些字段"——追问"数据哪来的"时有据可查，不会答出跟上一轮脱节的内容 */
function formatMessageForLlm(message: ChatMessage): ChatMessage {
  if (!message.metadata) return { role: message.role, content: message.content }
  const { capabilityIds, datasetFields, datasetTitles, analysisDatasetIds } = message.metadata
  const analysisIds = new Set(analysisDatasetIds)
  const datasetTrace = Object.entries(datasetFields)
    .map(([datasetId, fields]) => {
      const title = datasetTitles?.[datasetId]
      const label = [analysisIds.has(datasetId) ? '分析结果' : '', title ?? ''].filter(Boolean).join('：')
      return `数据集${datasetId}${label ? `（${label}）` : ''} 字段=[${fields.join('、') || '无'}]`
    })
    .join('；')
  const trace = `[溯源：本轮调用的能力=${capabilityIds.join('、') || '无'}${datasetTrace ? `；${datasetTrace}` : ''}]`
  return { role: message.role, content: `${message.content}\n\n${trace}` }
}

/**
 * 喂给 LLM 的上下文在这里统一出口。
 * ponytail: 按消息条数砍的滑动窗口，不做摘要压缩；真的常态触发裁剪，再按下面这段思路接 summarizer——
 * 真正出现长对话/大数据量触发 token 预算超限时，在这里接入"估算 token 数→超阈值对旧消息做摘要压缩"
 * 的策略（参考 manus 项目 ContextSummarizer 的思路：旧 2/3 摘要、留最近 1/3 原文），
 * 不要在 core/orchestrator.ts 等调用点分别加裁剪逻辑——这是唯一出口。
 */
export function buildLlmContext(messages: ChatMessage[]): ChatMessage[] {
  return messages.slice(-MAX_CONTEXT_MESSAGES).map(formatMessageForLlm)
}
