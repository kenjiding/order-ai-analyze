import { useEffect, useRef, useState } from 'react'
import { FloatButton, Input, Button, Popconfirm, message as antdMessage } from 'antd'
import { MessageCircle, Square, Trash2 } from 'lucide-react'
import { usePermission, PERMISSION_KEYS } from '../../hooks/usePermission'
import { AdminDrawer } from '../Drawer/AdminDrawer'
import {
  deleteConversation,
  getConversation,
  pauseConversation,
  startAgentRun,
  subscribeAgentRun,
  type AgentRunEvent,
  type ChatMessage,
} from '../../api/aiAnalysisApi'
import { MarkdownRenderer } from '../Markdown/MarkdownRenderer'

const LAST_CONVERSATION_KEY = 'ai-analysis:last-conversation-id'

function readLastConversationId(): string | undefined {
  try {
    return localStorage.getItem(LAST_CONVERSATION_KEY) ?? undefined
  } catch {
    return undefined
  }
}

function writeLastConversationId(id: string): void {
  try {
    localStorage.setItem(LAST_CONVERSATION_KEY, id)
  } catch {
    // 本地存储不可用（隐私模式等）：不影响本次会话内正常使用，只是刷新后不能自动恢复
  }
}

/**
 * 全局悬浮 AI 对话入口（右下角）：对话历史持久化在服务端（刷新页面不丢），
 * 通过 SSE 实时展示 agent 当前执行到哪一步，不是固定的几个阶段格子，而是持续滚动的事件日志。
 */
export function AiAnalysisChatWidget() {
  const allowed = usePermission(PERMISSION_KEYS.menuAiAnalysis)
  const [open, setOpen] = useState(false)
  const [conversationId, setConversationId] = useState<string | undefined>(() => readLastConversationId())
  const [messages, setMessages] = useState<ChatMessage[]>([])
  const [activeRunEvents, setActiveRunEvents] = useState<AgentRunEvent[] | null>(null)
  const [input, setInput] = useState('')
  const [loading, setLoading] = useState(false)
  const listRef = useRef<HTMLDivElement>(null)
  const unsubscribeRef = useRef<(() => void) | null>(null)
  const loadedConversationRef = useRef<string | undefined>(undefined)

  useEffect(() => () => unsubscribeRef.current?.(), [])

  // 抽屉打开时，如果有历史对话 id 但还没回填过，拉一次详情——这是“刷新页面不丢失信息”的核心实现
  useEffect(() => {
    if (!open || !conversationId || loadedConversationRef.current === conversationId) return
    loadedConversationRef.current = conversationId
    getConversation(conversationId)
      .then((detail) => setMessages(detail.messages))
      .catch(() => {
        // 对话可能已被删除/不属于当前用户：清掉本地记住的 id，当成新对话处理
        setConversationId(undefined)
        try {
          localStorage.removeItem(LAST_CONVERSATION_KEY)
        } catch {
          // 忽略
        }
      })
  }, [open, conversationId])

  if (!allowed) return null

  async function handleClearConversation() {
    unsubscribeRef.current?.()
    unsubscribeRef.current = null
    const idToDelete = conversationId
    setMessages([])
    setActiveRunEvents(null)
    setLoading(false)
    setConversationId(undefined)
    loadedConversationRef.current = undefined
    try {
      localStorage.removeItem(LAST_CONVERSATION_KEY)
    } catch {
      // 忽略
    }
    if (idToDelete) {
      try {
        // 清空前先暂停还在跑的任务——不然删了会话，后台 job 还在占着 worker 槛位、继续调 iMile
        await pauseConversation(idToDelete)
      } catch (err) {
        console.warn('[ai-analysis] 清空前暂停任务失败', err)
      }
      try {
        await deleteConversation(idToDelete)
      } catch (err) {
        // 服务端删除失败不影响本地已经清空的视图（比如对话已经被删过一次），不需要再提示用户
        console.warn('[ai-analysis] 删除对话失败', err)
      }
    }
  }

  async function handlePause() {
    if (!conversationId) return
    try {
      await pauseConversation(conversationId)
    } catch (err) {
      antdMessage.error(err instanceof Error ? err.message : '暂停失败')
    }
  }

  function scrollToBottom() {
    requestAnimationFrame(() => {
      listRef.current?.scrollTo({ top: listRef.current.scrollHeight, behavior: 'smooth' })
    })
  }

  async function handleSend() {
    const content = input.trim()
    if (!content || loading) return
    setMessages((prev) => [...prev, { role: 'user', content }])
    setInput('')
    setLoading(true)
    setActiveRunEvents([])
    scrollToBottom()

    try {
      const { conversationId: resolvedId, runId } = await startAgentRun(conversationId, content)
      if (resolvedId !== conversationId) {
        setConversationId(resolvedId)
        loadedConversationRef.current = resolvedId // 这就是刚创建的那个，不用再去拉一次详情
        writeLastConversationId(resolvedId)
      }

      unsubscribeRef.current?.()
      unsubscribeRef.current = subscribeAgentRun(runId, {
        onEvent: (e) => {
          setActiveRunEvents((prev) => [...(prev ?? []), e])
          scrollToBottom()
        },
        onDone: (artifact) => {
          const text =
            artifact.status === 'done'
              ? artifact.report
              : artifact.status === 'clarify'
                ? artifact.question
                : artifact.status === 'paused'
                  ? artifact.summary
                  : artifact.message
          setMessages((prev) => [...prev, { role: 'assistant', content: text }])
          setActiveRunEvents(null)
          setLoading(false)
          scrollToBottom()
        },
        onError: (msg) => {
          setMessages((prev) => [...prev, { role: 'assistant', content: `抱歉，分析失败了：${msg}` }])
          setActiveRunEvents(null)
          setLoading(false)
          scrollToBottom()
        },
      })
    } catch (err) {
      antdMessage.error(err instanceof Error ? err.message : '请求失败')
      setMessages((prev) => [...prev, { role: 'assistant', content: '抱歉，分析失败了，请稍后再试。' }])
      setActiveRunEvents(null)
      setLoading(false)
      scrollToBottom()
    }
  }

  return (
    <>
      <FloatButton
        icon={<MessageCircle className="h-4.5 w-4.5" />}
        onClick={() => setOpen(true)}
        tooltip="AI 数据分析"
      />
      <AdminDrawer
        open={open}
        onClose={() => setOpen(false)}
        width={480}
        title="AI 数据分析"
        subtitle="用自然语言提问即可"
      >
        <div className="flex h-full flex-col">
          {(messages.length > 0 || activeRunEvents) && (
            <div className="flex justify-end pb-2">
              <Popconfirm
                title="清空这个对话？"
                description="删除后无法恢复，之后提问会开始一个新对话。"
                okText="清空"
                cancelText="取消"
                onConfirm={handleClearConversation}
              >
                <Button type="text" icon={<Trash2 className="h-4 w-4" />}>
                  清空对话
                </Button>
              </Popconfirm>
            </div>
          )}
          <div ref={listRef} className="flex-1 space-y-3 overflow-y-auto pb-3">
            {messages.length === 0 && !activeRunEvents && (
              <div className="text-sm text-slate-400">
                例如：「ADL DS 这个站点上周的 24H 派签达标率怎么样，按供应商拆一下」
              </div>
            )}
            {messages.map((m, i) =>
              m.role === 'user' ? (
                <div key={i} className="flex justify-end">
                  <div className="max-w-[85%] whitespace-pre-wrap rounded-lg bg-blue-600 px-3 py-2 text-sm text-white">
                    {m.content}
                  </div>
                </div>
              ) : (
                <div key={i} className="flex justify-start">
                  <div className="max-w-[90%] rounded-lg bg-slate-100 px-3 py-2 text-slate-800">
                    <MarkdownRenderer content={m.content} />
                  </div>
                </div>
              ),
            )}
            {activeRunEvents && (
              <div className="flex justify-start">
                <div className="max-w-[90%] space-y-1 rounded-lg bg-slate-100 px-3 py-2">
                  {activeRunEvents.length === 0 && (
                    <div className="text-xs text-slate-400">已收到，正在排队…</div>
                  )}
                  {activeRunEvents.map((e, i) => (
                    <div
                      key={e.seq}
                      className={
                        i === activeRunEvents.length - 1
                          ? 'animate-pulse text-xs text-slate-600'
                          : 'text-xs text-slate-400'
                      }
                    >
                      {e.label}
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>

          <div className="flex gap-2 border-t border-[var(--admin-line)] pt-3">
            <Input.TextArea
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onPressEnter={(e) => {
                if (!e.shiftKey) {
                  e.preventDefault()
                  handleSend()
                }
              }}
              placeholder="输入你想分析的问题，回车发送"
              autoSize={{ minRows: 1, maxRows: 4 }}
              disabled={loading}
            />
            {loading ? (
              <Button icon={<Square className="h-4 w-4" />} onClick={handlePause}>
                停止
              </Button>
            ) : (
              <Button type="primary" onClick={handleSend} disabled={!input.trim()}>
                发送
              </Button>
            )}
          </div>
        </div>
      </AdminDrawer>
    </>
  )
}
