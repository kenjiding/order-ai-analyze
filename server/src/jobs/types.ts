import type { Job } from '../db/schema'

export const JOB_STATUSES = ['pending', 'running', 'succeeded', 'failed', 'cancelled'] as const
export type JobStatus = (typeof JOB_STATUSES)[number]

export type JobProgress = Record<string, unknown>

export type JobHandlerResult = {
  /** 省略表示该任务的结果不落库，比如结果已由 handler 自行持久化到专属数据表 */
  artifactPayload?: unknown
}

export type JobHandlerContext = {
  job: Job
  signal: AbortSignal
  reportProgress: (progress: JobProgress) => Promise<void>
  /** 协作式暂停标志：handler 在安全的检查点自己调用，命中就应该尽快优雅收尾，不是被强制中断 */
  checkPauseRequested: () => Promise<boolean>
}

export type JobHandler = {
  readonly type: string
  run: (ctx: JobHandlerContext) => Promise<JobHandlerResult>
}

export type EnqueueJobInput = {
  type: string
  regionCode?: string | null
  payload?: Record<string, unknown>
  idempotencyKey?: string | null
  createdBy?: string | null
  maxAttempts?: number
}

export type PublicJob = {
  id: string
  type: string
  regionCode: string | null
  status: JobStatus
  idempotencyKey: string | null
  payload: Record<string, unknown>
  progress: JobProgress
  error: string | null
  hasArtifact: boolean
  artifactExpiresAt: string | null
  createdBy: string | null
  attemptCount: number
  maxAttempts: number
  lockedBy: string | null
  lockedAt: string | null
  startedAt: string | null
  finishedAt: string | null
  createdAt: string
  updatedAt: string
}

export function toPublicJob(row: Job): PublicJob {
  return {
    id: row.id,
    type: row.type,
    regionCode: row.regionCode,
    status: row.status as JobStatus,
    idempotencyKey: row.idempotencyKey,
    payload: (row.payload as Record<string, unknown>) ?? {},
    progress: (row.progress as JobProgress) ?? {},
    error: row.error,
    hasArtifact: row.artifactPayload != null,
    artifactExpiresAt: row.artifactExpiresAt?.toISOString() ?? null,
    createdBy: row.createdBy,
    attemptCount: row.attemptCount,
    maxAttempts: row.maxAttempts,
    lockedBy: row.lockedBy,
    lockedAt: row.lockedAt?.toISOString() ?? null,
    startedAt: row.startedAt?.toISOString() ?? null,
    finishedAt: row.finishedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  }
}
