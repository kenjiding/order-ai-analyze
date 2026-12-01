import type { ChatMessage } from './types'

/**
 * 喂给 LLM 的上下文在这里统一出口。现在直接全量返回——单轮问答的历史量级离任何上下文窗口都很远，
 * 真正出现长对话/大数据量触发 token 预算超限时，在这里接入"估算 token 数→超阈值对旧消息做摘要压缩"
 * 的策略（参考 manus 项目 ContextSummarizer 的思路：旧 2/3 摘要、留最近 1/3 原文），
 * 不要在 core/orchestrator.ts 等调用点分别加裁剪逻辑——这是唯一出口。
 */
export function buildLlmContext(messages: ChatMessage[]): ChatMessage[] {
  return messages
}
