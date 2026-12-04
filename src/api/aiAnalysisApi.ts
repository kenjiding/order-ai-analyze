import { backendFetch } from './httpClient'
import { getApiBaseUrl } from '../utils/apiBaseUrl'
import type { AiVisualization } from '../../shared/aiAnalysis/visualization'
import type { AiExportFile } from '../../shared/aiAnalysis/exportFile'

export type ChatMessage = {
  role: 'user' | 'assistant'
  content: string
  visualization?: AiVisualization
  exportFile?: AiExportFile
}

export type AgentRunTick = { at: string; label: string }

/** 与 server/src/aiAnalysis/agentRunEvents.ts 的事件形状一致。rev 缺省时按 1 处理。 */
export type AgentRunEvent = {
  seq: number
  rev?: number
  at: string
  label: string
  activityId?: string
  /** 0 到 1。没有可靠总数时不传。 */
  progress?: number
  ticks?: AgentRunTick[]
}

export type ToolRunResult =
  | { kind: 'analytics'; overall: Record<string, unknown>; items: Array<Record<string, unknown>>; caveats: string[] }
  | { kind: 'content'; content: string; caveats: string[] }

export type AgentRunArtifact =
  | {
      status: 'done'
      report: string
      results: Array<{ capabilityId: string; glossary: Record<string, string>; result: ToolRunResult }>
      visualization?: AiVisualization
      exportFile?: AiExportFile
    }
  | { status: 'clarify'; question: string }
  | { status: 'unsupported'; message: string }
  | { status: 'paused'; summary: string }

type ApiErrorBody = { error?: string }

async function readJsonOrThrow<T>(res: Response): Promise<T> {
  const body = (await res.json()) as T & ApiErrorBody
  if (!res.ok) throw new Error(body.error ?? '请求失败')
  return body
}

/** 发起一次提问：conversationId 不传表示新建一个对话，服务端自己拼接历史，不用前端再传全量消息数组 */
export async function startAgentRun(
  conversationId: string | undefined,
  message: string,
): Promise<{ conversationId: string; runId: string }> {
  const res = await backendFetch('/api/ai-analysis/query', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ conversationId, message }),
  })
  return readJsonOrThrow(res)
}

/**
 * 用 SSE 订阅一次 run：onEvent 收到新步骤，或同一条活动的进度更新（按 seq 替换）。
 * onDone 收到终态 artifactPayload，onError 收到失败原因。
 * 返回取消函数，调用方在组件卸载/开始下一轮提问时调用，提前断开连接。
 */
export function subscribeAgentRun(
  runId: string,
  handlers: {
    onEvent: (e: AgentRunEvent) => void
    onDone: (artifact: AgentRunArtifact) => void
    onError: (message: string) => void
  },
): () => void {
  const es = new EventSource(`${getApiBaseUrl()}/api/ai-analysis/runs/${runId}/events`, { withCredentials: true })
  es.addEventListener('progress', (e) => handlers.onEvent(JSON.parse((e as MessageEvent).data)))
  es.addEventListener('done', (e) => {
    handlers.onDone(JSON.parse((e as MessageEvent).data))
    es.close()
  })
  es.addEventListener('error', (e) => {
    const data = (e as MessageEvent).data
    handlers.onError(data ? (JSON.parse(data).message ?? '连接中断') : '连接中断')
    es.close()
  })
  return () => es.close()
}

/** 暂停这个会话下所有还没跑完的任务——不等回包里的最终状态，真正的"已暂停"由 SSE 流自己观察到 */
export async function pauseConversation(conversationId: string): Promise<void> {
  const res = await backendFetch(`/api/ai-analysis/conversations/${encodeURIComponent(conversationId)}/pause`, { method: 'POST' })
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as ApiErrorBody
    throw new Error(body.error ?? '暂停失败')
  }
}

export type ConversationSummary = {
  id: string
  title: string
  createdAt: string
  updatedAt: string
}

export type ConversationDetail = ConversationSummary & { messages: ChatMessage[] }

export async function listConversations(
  limit = 20,
  offset = 0,
): Promise<{ rows: ConversationSummary[]; total: number }> {
  const res = await backendFetch(`/api/ai-analysis/conversations?limit=${limit}&offset=${offset}`)
  return readJsonOrThrow(res)
}

export async function getConversation(id: string): Promise<ConversationDetail> {
  const res = await backendFetch(`/api/ai-analysis/conversations/${encodeURIComponent(id)}`)
  return readJsonOrThrow(res)
}

export async function deleteConversation(id: string): Promise<void> {
  const res = await backendFetch(`/api/ai-analysis/conversations/${encodeURIComponent(id)}`, { method: 'DELETE' })
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as ApiErrorBody
    throw new Error(body.error ?? '删除失败')
  }
}
