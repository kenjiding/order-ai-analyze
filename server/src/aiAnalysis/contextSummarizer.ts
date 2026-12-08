import { createHash } from 'node:crypto'
import { createShortTermCache } from './core/shortTermCache'
import { createAiAnalysisCompletion, createAiAnalysisLlm } from './llmClient'
import type { ChatMessage } from './types'

/**
 * 超出上下文预算时，把最旧的几轮压成一段 handoff 摘要（Codex 的 context checkpoint compaction 同款思路：
 * 写给"接手这场对话的另一个模型"看）。数据集句柄不靠这段摘要保存——Working Set 每轮从数据集仓库现读，
 * 所以这里不需要、也不要求摘要里复述数据集 id。
 *
 * 按"被压缩那段内容的哈希"缓存：同一段旧对话只摘要一次，后续每轮复用，既省 LLM 调用，也让送给模型的
 * 前缀在多轮间保持不变（追加式、对缓存友好），不会每轮换一个措辞不同的摘要。
 */
const summaryCache = createShortTermCache<string>({ namespace: 'contextSummary', ttlMs: 2 * 60 * 60 * 1000 })

const SUMMARY_SYSTEM_PROMPT =
  '你正在做一次对话检查点压缩：下面是一场"业务数据分析"对话里较早的几轮，请为接手这场对话的另一个模型写一份交接摘要。' +
  '要点：用户问过什么、各自的结论（原样保留关键数字和口径，不要改写数字）、用户提出过的约束/偏好/筛选条件、' +
  '做过但失败的尝试及原因、还没解决的问题。简洁、结构化，只写对话里已有的信息，不要编造。'

export function hashMessages(messages: ChatMessage[]): string {
  return createHash('sha256').update(JSON.stringify(messages.map((m) => [m.role, m.content]))).digest('hex')
}

export async function summarizeConversation(messages: ChatMessage[]): Promise<string> {
  const key = hashMessages(messages)
  const cached = await summaryCache.get(key)
  if (cached) return cached
  const completion = await createAiAnalysisCompletion(createAiAnalysisLlm(), {
    temperature: 0.2,
    max_tokens: 1500,
    messages: [
      { role: 'system', content: SUMMARY_SYSTEM_PROMPT },
      { role: 'user', content: messages.map((m) => `${m.role === 'user' ? '用户' : '助手'}：${m.content}`).join('\n\n') },
    ],
  })
  const summary = completion.choices[0]?.message.content?.trim()
  if (!summary) throw new Error('摘要模型没有返回内容')
  await summaryCache.set(key, summary)
  return summary
}
