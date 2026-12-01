/** 自然语言数据分析 agent 的跨工具共享类型 */

export type ChatMessage = {
  role: 'user' | 'assistant'
  content: string
}
