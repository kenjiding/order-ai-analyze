import { useEffect, useRef, useState } from 'react'
import { Input, Button, Popconfirm, Tooltip, message as antdMessage } from 'antd'
import { Check, Sparkles, Square, Trash2 } from 'lucide-react'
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
import { AiVisualizationView } from './AiVisualizationView'
import './aiAnalysisChat.css'

const LAST_CONVERSATION_KEY = 'ai-analysis:last-conversation-id'
const SAMPLE_QUESTION = 'ADL DS 这个站点上周的 24H 派签达标率怎么样，按供应商拆一下'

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

type AiAnalysisChatWidgetProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
}

/**
 * AI 对话面板：入口按钮在顶部 header（见 AiAnalysisHeaderButton），open 状态由上层控制。
 * 对话历史持久化在服务端（刷新页面不丢），通过 SSE 实时展示 agent 当前执行到哪一步，
 * 不是固定的几个阶段格子，而是持续滚动的事件日志。
 */
export function AiAnalysisChatWidget({ open, onOpenChange }: AiAnalysisChatWidgetProps) {
  const allowed = usePermission(PERMISSION_KEYS.menuAiAnalysis)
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
          const visualization = artifact.status === 'done' ? artifact.visualization : undefined
          setMessages((prev) => [...prev, { role: 'assistant', content: text, visualization }])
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
    <AdminDrawer
      open={open}
      onClose={() => onOpenChange(false)}
      width={480}
      title="AI 数据分析"
      subtitle="用自然语言提问即可"
      headerExtra={
        (messages.length > 0 || activeRunEvents) && (
          <Tooltip title="清空对话">
            <Popconfirm
              title="清空这个对话？"
              description="删除后无法恢复，之后提问会开始一个新对话。"
              okText="清空"
              cancelText="取消"
              onConfirm={handleClearConversation}
            >
              <button type="button" aria-label="清空对话" className="aic-header-clear">
                <Trash2 className="h-4 w-4" />
              </button>
            </Popconfirm>
          </Tooltip>
        )
      }
    >
      <div className="aic-panel">
        <div ref={listRef} className="aic-list">
          {messages.length === 0 && !activeRunEvents && (
            <div className="aic-welcome">
              <div className="aic-welcome__icon">
                <Sparkles className="h-4.5 w-4.5" />
              </div>
              <div className="aic-welcome__title">说说你想看的数据</div>
              <div className="aic-welcome__hint">例如</div>
              <button type="button" className="aic-suggestion" onClick={() => setInput(SAMPLE_QUESTION)}>
                {SAMPLE_QUESTION}
              </button>
            </div>
          )}
          {messages.map((m, i) =>
            m.role === 'user' ? (
              <div key={i} className="aic-row aic-row--user">
                <div className="aic-bubble aic-bubble--user">{m.content}</div>
              </div>
            ) : (
              <div key={i} className="aic-row aic-row--assistant">
                <span className="aic-avatar">
                  <Sparkles className="h-3.5 w-3.5" />
                </span>
                <div className="aic-bubble aic-bubble--assistant">
                  <MarkdownRenderer content={m.content} />
                  {m.visualization && <AiVisualizationView visualization={m.visualization} />}
                </div>
              </div>
            ),
          )}
          {activeRunEvents && (
            <div className="aic-row aic-row--assistant">
              <span className="aic-avatar">
                <Sparkles className="h-3.5 w-3.5" />
              </span>
              <div className="aic-thinking">
                <div className="aic-thinking__head">
                  <Sparkles className="aic-thinking__head-icon h-3.5 w-3.5" />
                  正在分析
                </div>
                {activeRunEvents.length === 0 ? (
                  <div className="aic-typing">
                    <span className="aic-typing__dot" />
                    <span className="aic-typing__dot" />
                    <span className="aic-typing__dot" />
                  </div>
                ) : (
                  <ol className="aic-steps">
                    {activeRunEvents.map((e, i) => (
                      <li
                        key={e.seq}
                        className={i === activeRunEvents.length - 1 ? 'aic-step aic-step--active' : 'aic-step'}
                      >
                        <span className="aic-step__dot">
                          {i === activeRunEvents.length - 1 ? null : <Check className="h-2.5 w-2.5" />}
                        </span>
                        <span className="aic-step__label">{e.label}</span>
                      </li>
                    ))}
                  </ol>
                )}
              </div>
            </div>
          )}
        </div>

        <div className="aic-composer">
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
  )
}
