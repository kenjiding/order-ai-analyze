import { useEffect, useRef, useState } from 'react'
import { Download, Square, Trash2 } from 'lucide-react'
import { usePermission, PERMISSION_KEYS } from '../../hooks/usePermission'
import { getApiBaseUrl } from '../../utils/apiBaseUrl'
import { upsertAgentRunEvent } from './agentRunLog'
import { AgentRunTimeline } from './AgentRunTimeline'
import { AiAnalysisFloatWindow } from './AiAnalysisFloatWindow'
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

const LAST_CONVERSATION_KEY = 'ai-analysis:last-conversation-id'
const SAMPLE_QUESTION = 'ADL DS 这个站点上周的 24H 派签达标率怎么样，按供应商拆一下'

const iconButtonClass =
  'flex h-9 w-9 items-center justify-center rounded-lg border border-[var(--admin-line)] bg-white text-[var(--admin-muted)] transition-colors hover:text-[var(--admin-text)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#1f6f68]'

const textButtonClass =
  'h-9 rounded-lg px-2 text-[13px] leading-5 font-medium text-[var(--admin-text)] transition-colors hover:bg-white focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#1f6f68]'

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

const COMPOSER_MAX = 240

function fitComposer(el: HTMLTextAreaElement) {
  el.style.height = 'auto'
  el.style.height = `${Math.min(el.scrollHeight, COMPOSER_MAX)}px`
}

type AiAnalysisChatWidgetProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
}

/**
 * AI 对话浮窗：入口按钮在顶部 header（见 AiAnalysisHeaderButton），open 状态由上层控制。
 * 窗口可拖动、可改宽高，不挡住背后的页面。对话历史持久化在服务端，通过 SSE 滚动展示执行步骤。
 */
export function AiAnalysisChatWidget({ open, onOpenChange }: AiAnalysisChatWidgetProps) {
  const allowed = usePermission(PERMISSION_KEYS.menuAiAnalysis)
  const [conversationId, setConversationId] = useState<string | undefined>(() => readLastConversationId())
  const [messages, setMessages] = useState<ChatMessage[]>([])
  const [activeRunEvents, setActiveRunEvents] = useState<AgentRunEvent[] | null>(null)
  const [input, setInput] = useState('')
  const [loading, setLoading] = useState(false)
  const [confirmClear, setConfirmClear] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const composerRef = useRef<HTMLTextAreaElement>(null)
  const unsubscribeRef = useRef<(() => void) | null>(null)
  const loadedConversationRef = useRef<string | undefined>(undefined)

  useEffect(() => () => unsubscribeRef.current?.(), [])

  useEffect(() => {
    if (!open) return
    composerRef.current?.focus()
  }, [open])

  useEffect(() => {
    const el = composerRef.current
    if (el) fitComposer(el)
  }, [input, open])

  // 窗口打开时，如果有历史对话 id 但还没回填过，拉一次详情——这是“刷新页面不丢失信息”的核心实现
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
    setConfirmClear(false)
    setNotice(null)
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
      setNotice(null)
    } catch (err) {
      setNotice(err instanceof Error ? err.message : '暂停失败')
    }
  }

  function distanceFromBottom(): number {
    const el = listRef.current
    if (!el) return 0
    return el.scrollHeight - el.scrollTop - el.clientHeight
  }

  function scrollToBottom() {
    requestAnimationFrame(() => {
      const el = listRef.current
      if (el) el.scrollTop = el.scrollHeight
    })
  }

  async function handleSend() {
    const content = input.trim()
    if (!content || loading) return
    setNotice(null)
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
        onEvent: (event) => {
          setActiveRunEvents((prev) => upsertAgentRunEvent(prev ?? [], event))
          // 导出进度每几秒替换同一行。人已经往上翻时不要被拽回去；贴在底部时继续跟着。
          if (distanceFromBottom() < 80) scrollToBottom()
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
          const exportFile = artifact.status === 'done' ? artifact.exportFile : undefined
          setMessages((prev) => [...prev, { role: 'assistant', content: text, visualization, exportFile }])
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
      setNotice(err instanceof Error ? err.message : '请求失败')
      setMessages((prev) => [...prev, { role: 'assistant', content: '抱歉，分析失败了，请稍后再试。' }])
      setActiveRunEvents(null)
      setLoading(false)
      scrollToBottom()
    }
  }

  const hasThread = messages.length > 0 || activeRunEvents

  return (
    <AiAnalysisFloatWindow
      open={open}
      onClose={() => onOpenChange(false)}
      headerExtra={
        hasThread &&
        (confirmClear ? (
          <div className="flex items-center gap-1">
            <span className="text-[12px] leading-4 text-[var(--admin-muted)]">清空后无法恢复</span>
            <button type="button" className={`${textButtonClass} text-[#9f1239] hover:bg-[#fff1f2]`} onClick={handleClearConversation}>
              清空
            </button>
            <button
              type="button"
              className={textButtonClass}
              onClick={() => setConfirmClear(false)}
            >
              取消
            </button>
          </div>
        ) : (
          <button type="button" aria-label="清空对话" className={iconButtonClass} onClick={() => setConfirmClear(true)}>
            <Trash2 className="h-4 w-4" />
          </button>
        ))
      }
    >
      <div className="flex min-h-0 flex-1 flex-col">
        <div ref={listRef} className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto overscroll-contain bg-[var(--admin-bg)] p-4">
          {messages.length === 0 && !activeRunEvents && (
            <div className="flex flex-col items-start gap-3 pt-1">
              <div className="text-[15px] leading-[22px] font-medium text-[var(--admin-text)]">问站点、供应商或达标率</div>
              <button
                type="button"
                className="w-full rounded-[10px] border border-[var(--admin-line)] bg-white px-3 py-3 text-left text-[13px] leading-5 text-[var(--admin-text)] transition-colors hover:border-[#2f8f87] hover:bg-[#e1f5f1] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#1f6f68]"
                onClick={() => setInput(SAMPLE_QUESTION)}
              >
                {SAMPLE_QUESTION}
              </button>
            </div>
          )}
          {messages.map((m, i) =>
            m.role === 'user' ? (
              <div key={i} className="flex justify-end">
                <div className="max-w-[80%] rounded-[10px] rounded-br-[4px] bg-[#1f6f68] px-3 py-2 text-[13px] leading-5 whitespace-pre-wrap text-white">
                  {m.content}
                </div>
              </div>
            ) : (
              <div key={i} className="flex">
                <div className="w-full min-w-0 overflow-x-auto rounded-[10px] rounded-tl-[4px] border border-[var(--admin-line)] bg-white px-3 py-2 text-[13px] leading-5 break-words text-[var(--admin-text)] [&_pre]:max-w-full [&_pre]:overflow-x-auto">
                  <MarkdownRenderer content={m.content} />
                  {m.visualization && <AiVisualizationView visualization={m.visualization} />}
                  {m.exportFile && (
                    <a
                      href={`${getApiBaseUrl()}${m.exportFile.url}`}
                      className="mt-2 inline-flex items-center gap-1.5 rounded-[8px] border border-[var(--admin-line)] bg-[var(--admin-bg)] px-2.5 py-1.5 text-[13px] leading-5 text-[var(--admin-text)] no-underline transition-colors hover:border-[#2f8f87] hover:bg-[#e1f5f1]"
                    >
                      <Download className="h-3.5 w-3.5" />
                      下载 {m.exportFile.filename}（{m.exportFile.rowCount} 行）
                    </a>
                  )}
                </div>
              </div>
            ),
          )}
          {activeRunEvents && (
            <div className="flex">
              <div className="w-full rounded-[10px] rounded-tl-[4px] border border-[var(--admin-line)] bg-white p-3">
                <div className="mb-2 text-[12px] leading-4 font-medium text-[#1f6f68]">正在分析</div>
                {activeRunEvents.length === 0 ? (
                  <div className="text-[12px] leading-4 text-[var(--admin-muted)]">准备中</div>
                ) : (
                  <AgentRunTimeline events={activeRunEvents} />
                )}
              </div>
            </div>
          )}
        </div>

        <div className="shrink-0 border-t border-[var(--admin-line)] bg-white px-4 pt-3 pb-4">
          {notice && <div className="mb-2 text-[12px] leading-4 text-[#9f1239]">{notice}</div>}
          <div className="flex items-end gap-2">
            <textarea
              ref={composerRef}
              value={input}
              rows={1}
              disabled={loading}
              placeholder="输入问题，回车发送"
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault()
                  handleSend()
                }
              }}
              className="max-h-60 min-h-9 min-w-0 flex-1 resize-none overflow-y-auto rounded-lg border border-[#cbd5e1] bg-white px-3 py-[7px] text-[13px] leading-5 text-[var(--admin-text)] outline-none placeholder:text-[var(--admin-muted)] focus:border-[#2f8f87] focus:shadow-[0_0_0_3px_rgba(47,143,135,0.14)] disabled:bg-[#f8fafc] disabled:text-[var(--admin-muted)]"
            />
            {loading ? (
              <button
                type="button"
                onClick={handlePause}
                className="inline-flex h-9 shrink-0 items-center gap-1.5 rounded-lg border border-[var(--admin-line)] bg-white px-3 text-[13px] leading-5 font-medium text-[var(--admin-text)] transition-colors hover:bg-[#f8fafc] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#1f6f68] active:scale-[0.98] motion-reduce:active:scale-100"
              >
                <Square className="h-4 w-4" />
                停止
              </button>
            ) : (
              <button
                type="button"
                onClick={handleSend}
                disabled={!input.trim()}
                className="h-9 shrink-0 rounded-lg bg-[#1f6f68] px-3 text-[13px] leading-5 font-medium text-white transition-colors hover:bg-[#185e58] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#1f6f68] active:scale-[0.98] disabled:cursor-not-allowed disabled:bg-[#d8e6ee] disabled:text-[var(--admin-text)] disabled:active:scale-100 motion-reduce:active:scale-100"
              >
                发送
              </button>
            )}
          </div>
        </div>
      </div>
    </AiAnalysisFloatWindow>
  )
}
