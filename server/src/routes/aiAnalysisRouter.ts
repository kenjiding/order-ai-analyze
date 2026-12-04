import { createReadStream } from 'node:fs'
import { and, desc, eq, inArray, sql } from 'drizzle-orm'
import { Router, type Request, type Response } from 'express'
import { requirePermission, type AuthenticatedRequest } from '../auth/middleware'
import { SUPER_ADMIN_ROLE } from '../permissions/registry'
import { getDb, schema } from '../db'
import { cancelJob, enqueueJob, getJobById, requestJobPause } from '../jobs/queue'
import { canAccessJob } from '../jobs/access'
import { AI_AGENT_RUN_JOB_TYPE } from '../jobs/handlers'
import type { AgentRunArtifact } from '../jobs/handlers/aiAgentRunHandler'
import {
  appendMessage,
  createConversation,
  deleteConversation,
  getConversationById,
  listConversations,
} from '../aiAnalysis/conversationRepository'
import type { CollectedCapabilityResult } from '../aiAnalysis/core/capability'
import { takeUnsentEvents, type AgentRunEvent } from '../aiAnalysis/agentRunEvents'
import { resolveExportTicket } from '../aiAnalysis/core/datasetExport'
import type { ChatMessage } from '../aiAnalysis/types'

/** 这个会话下所有还没跑完的 ai-agent.run job（可能不止一个，比如误触发了两次提问） */
async function findActiveRunJobIds(conversationId: string): Promise<string[]> {
  const db = getDb()
  const rows = await db
    .select({ id: schema.jobs.id })
    .from(schema.jobs)
    .where(
      and(
        eq(schema.jobs.type, AI_AGENT_RUN_JOB_TYPE),
        sql`${schema.jobs.payload} ->> 'conversationId' = ${conversationId}`,
        inArray(schema.jobs.status, ['pending', 'running']),
      ),
    )
  return rows.map((r) => r.id)
}

/** 全局 job 并发池只有 2~8，单个用户不限速地连续提问会变相占满并发池、挤占其他用户——
 * 按 createdBy（不区分会话）查这个用户是否已经有一个还没跑完的分析任务 */
async function hasActiveRunJob(userId: string): Promise<boolean> {
  const db = getDb()
  const [row] = await db
    .select({ id: schema.jobs.id })
    .from(schema.jobs)
    .where(and(eq(schema.jobs.type, AI_AGENT_RUN_JOB_TYPE), eq(schema.jobs.createdBy, userId), inArray(schema.jobs.status, ['pending', 'running'])))
    .limit(1)
  return Boolean(row)
}

/** 这个会话最近一个 ai-agent.run job 是不是被暂停收尾的——是的话把它收集到的数据带进下一轮，模型自己判断要不要用 */
async function findPriorCheckpoint(conversationId: string): Promise<{ collected: CollectedCapabilityResult[] } | undefined> {
  const db = getDb()
  const [latest] = await db
    .select({ artifactPayload: schema.jobs.artifactPayload })
    .from(schema.jobs)
    .where(and(eq(schema.jobs.type, AI_AGENT_RUN_JOB_TYPE), sql`${schema.jobs.payload} ->> 'conversationId' = ${conversationId}`))
    .orderBy(desc(schema.jobs.createdAt))
    .limit(1)
  const artifact = latest?.artifactPayload as AgentRunArtifact | undefined
  if (artifact?.status !== 'paused') return undefined
  return { collected: artifact.collected }
}

export const aiAnalysisRouter = Router()

function readJson<T>(req: Request): T {
  return (req.body ?? {}) as T
}

function requestRegionCode(req: Request): string {
  return String((req as AuthenticatedRequest).authUser?.regionCode ?? '').trim()
}

function requestIsSuperAdmin(req: Request): boolean {
  return (req as AuthenticatedRequest).authUser?.role === SUPER_ADMIN_ROLE
}

aiAnalysisRouter.post('/query', requirePermission('menu:ai-analysis'), async (req: Request, res: Response) => {
  const { conversationId, message } = readJson<{ conversationId?: string; message?: string }>(req)
  const trimmed = message?.trim()
  if (!trimmed) return res.status(400).json({ error: '缺少 message' })

  const userId = (req as AuthenticatedRequest).authUser?.id
  if (!userId) return res.status(401).json({ error: '未登录' })

  if (await hasActiveRunJob(userId)) return res.status(429).json({ error: '上一个问题还在处理中，请等它完成后再提问' })

  const regionCode = requestRegionCode(req)
  const isSuperAdmin = requestIsSuperAdmin(req)
  const userMessage: ChatMessage = { role: 'user', content: trimmed }

  try {
    let conversationMessages: ChatMessage[]
    let resolvedConversationId: string

    if (conversationId) {
      const existing = await getConversationById(conversationId, userId)
      if (!existing) return res.status(404).json({ error: '对话不存在' })
      await appendMessage(conversationId, userMessage)
      conversationMessages = [...(existing.messages as ChatMessage[]), userMessage]
      resolvedConversationId = conversationId
    } else {
      const created = await createConversation(userId, userMessage)
      conversationMessages = created.messages as ChatMessage[]
      resolvedConversationId = created.id
    }

    // 上一轮如果是被用户暂停收尾的，把它收集到的数据带进这一轮——大脑模型自己判断这次问题跟那批数据
    // 是不是一回事，相关就直接用/补全，不相关就当成全新问题重新规划，不在这里做关键词匹配
    const priorCheckpoint = await findPriorCheckpoint(resolvedConversationId)

    const job = await enqueueJob({
      type: AI_AGENT_RUN_JOB_TYPE,
      regionCode: isSuperAdmin ? null : regionCode,
      payload: { conversationId: resolvedConversationId, messages: conversationMessages, regionCode, isSuperAdmin, userId, priorCheckpoint },
      createdBy: userId,
      maxAttempts: 1, // 失败了交给用户决定要不要重新问，不自动重试整条流水线（会重复调用 LLM）
    })
    return res.json({ conversationId: resolvedConversationId, runId: job.id })
  } catch (err) {
    console.error('[ai-analysis] query 失败:', err)
    return res.status(502).json({ error: `AI 分析失败: ${err instanceof Error ? err.message : String(err)}` })
  }
})

/**
 * 暂停这个会话下所有还没跑完的任务：pending 的直接取消，running 的打个协作式暂停标志，
 * 由 worker 自己在安全检查点优雅收尾（见 orchestrator.ts 的 checkPauseRequested）。
 * 不承诺"已经暂停"——真正的终态由前端已有的 SSE 流观察 jobs.status 变化拿到。
 */
aiAnalysisRouter.post(
  '/conversations/:id/pause',
  requirePermission('menu:ai-analysis'),
  async (req: Request, res: Response) => {
    const userId = (req as AuthenticatedRequest).authUser?.id
    if (!userId) return res.status(401).json({ error: '未登录' })

    const conversationId = String(req.params.id)
    const conversation = await getConversationById(conversationId, userId)
    if (!conversation) return res.status(404).json({ error: '对话不存在' })

    const jobIds = await findActiveRunJobIds(conversationId)
    for (const jobId of jobIds) {
      // 先按 running 打暂停标；没打上（这期间已经不是 running 了，比如还没被 worker 认领）再按 pending 直接取消——
      // 两个更新各自都用 WHERE status=... 保护，不会跟 worker 认领/完成的那次更新冲突
      const paused = await requestJobPause(jobId)
      if (!paused) await cancelJob(jobId)
    }
    return res.json({ ok: true })
  },
)

/**
 * 下载 export_dataset 生成的文件。exportId 本身不保密——真正的权限校验是比对小票里记的 regionCode
 * 跟当前请求者是不是同一个范围（超管放行），不能只靠 URL 猜不到就算安全，否则链接一旦出现在
 * 聊天记录里，谁拿到链接都能绕开按州隔离数据这套权限体系下载。
 */
aiAnalysisRouter.get('/exports/:exportId', requirePermission('menu:ai-analysis'), async (req: Request, res: Response) => {
  const ticket = await resolveExportTicket(String(req.params.exportId ?? '').trim())
  if (!ticket) return res.status(404).json({ error: '导出文件不存在或已过期，请重新问一次生成新的导出' })
  if (!requestIsSuperAdmin(req) && ticket.regionCode !== requestRegionCode(req)) {
    return res.status(403).json({ error: '没有权限下载这份导出' })
  }
  res.setHeader('Content-Type', 'text/csv; charset=utf-8')
  res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(ticket.filename)}"`)
  const stream = createReadStream(ticket.filePath)
  stream.on('error', () => res.status(404).json({ error: '导出文件已被清理，请重新问一次生成新的导出' }))
  stream.pipe(res)
})

aiAnalysisRouter.get('/conversations', requirePermission('menu:ai-analysis'), async (req: Request, res: Response) => {
  const userId = (req as AuthenticatedRequest).authUser?.id
  if (!userId) return res.status(401).json({ error: '未登录' })

  const limit = Number(req.query.limit ?? 20)
  const offset = Number(req.query.offset ?? 0)
  const { rows, total } = await listConversations(userId, limit, offset)
  return res.json({
    rows: rows.map((r) => ({ id: r.id, title: r.title, createdAt: r.createdAt, updatedAt: r.updatedAt })),
    total,
  })
})

aiAnalysisRouter.get(
  '/conversations/:id',
  requirePermission('menu:ai-analysis'),
  async (req: Request, res: Response) => {
    const userId = (req as AuthenticatedRequest).authUser?.id
    if (!userId) return res.status(401).json({ error: '未登录' })

    const conversation = await getConversationById(String(req.params.id), userId)
    if (!conversation) return res.status(404).json({ error: '对话不存在' })
    return res.json(conversation)
  },
)

aiAnalysisRouter.delete(
  '/conversations/:id',
  requirePermission('menu:ai-analysis'),
  async (req: Request, res: Response) => {
    const userId = (req as AuthenticatedRequest).authUser?.id
    if (!userId) return res.status(401).json({ error: '未登录' })

    const deleted = await deleteConversation(String(req.params.id), userId)
    if (!deleted) return res.status(404).json({ error: '对话不存在' })
    return res.json({ ok: true })
  },
)

aiAnalysisRouter.get(
  '/runs/:runId/events',
  requirePermission('menu:ai-analysis'),
  async (req: Request, res: Response) => {
    const job = await getJobById(String(req.params.runId))
    if (!job || !canAccessJob(req as AuthenticatedRequest, job)) {
      res.status(404).end()
      return
    }

    res.setHeader('Content-Type', 'text/event-stream')
    res.setHeader('Cache-Control', 'no-cache')
    res.setHeader('Connection', 'keep-alive')
    res.flushHeaders()

    const seenRev = new Map<number, number>()
    let closed = false
    req.on('close', () => {
      closed = true
    })

    const send = (event: string, data: unknown) => {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
    }

    while (!closed) {
      const current = await getJobById(String(req.params.runId))
      if (!current) {
        send('error', { message: '任务不存在' })
        break
      }

      const events = ((current.progress as { events?: AgentRunEvent[] } | null)?.events) ?? []
      // 同一条活动的进度是原地改 rev，数组长度不变，不能只按新增下标发送
      for (const e of takeUnsentEvents(seenRev, events)) send('progress', e)

      if (current.status === 'succeeded') {
        send('done', current.artifactPayload)
        break
      }
      if (current.status === 'failed' || current.status === 'cancelled') {
        send('error', { message: current.error ?? '任务失败' })
        break
      }
      await new Promise((r) => setTimeout(r, 500)) // 服务端内部轮询间隔，浏览器感知不到
    }
    res.end()
  },
)
