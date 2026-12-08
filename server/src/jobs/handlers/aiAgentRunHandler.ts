import { appendMessage } from '../../aiAnalysis/conversationRepository'
import { createEventEmitter } from '../../aiAnalysis/agentRunEvents'
import { runAgentOrchestrator, type AgentRunArtifact } from '../../aiAnalysis/core/orchestrator'
import type { CollectedCapabilityResult } from '../../aiAnalysis/core/capability'
import { deriveMessageMetadata } from '../../aiAnalysis/messageMetadata'
import type { ChatMessage } from '../../aiAnalysis/types'
import type { JobHandler } from '../types'

export const AI_AGENT_RUN_JOB_TYPE = 'ai-agent.run'

export type { AgentRunArtifact }

/** orchestrator 内部的 RunBudget（8 分钟）是主力收尾路径——轮次/墙钟耗尽都会走优雅降级。
 * 这里只是它的检查点因为某次 await 真的卡死（连下一轮循环头部都到不了）而来不及触发时的最后保底，
 * 留出 2 分钟余量给收尾时再调一次 composeFinalReport 的耗时，正常情况下不会先于内部预算触发 */
const RUN_TIMEOUT_MS = 10 * 60_000

async function withRunTimeout<T>(promise: Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`AI 分析超时（超过 ${RUN_TIMEOUT_MS / 60_000} 分钟未完成）`)), RUN_TIMEOUT_MS)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (err) => {
        clearTimeout(timer)
        reject(err)
      },
    )
  })
}

type AiAgentRunPayload = {
  conversationId?: string
  messages?: ChatMessage[]
  regionCode?: string
  isSuperAdmin?: boolean
  userId?: string
  /** 上一次分析被暂停时留下的已收集数据，喂给这一轮的大脑模型自己判断要不要复用（见 aiAnalysisRouter.ts 的 /query） */
  priorCheckpoint?: { collected: CollectedCapabilityResult[] }
}

/**
 * 整条流水线（大脑模型自己决定调哪些数据能力、要不要链式组合、什么时候收尾）都在这里跑，
 * 不再有"留在 HTTP 请求里同步跑一截"的特例——这样连最快的反问也能被同一套事件流看到"正在做"的过程。
 */
export const aiAgentRunHandler: JobHandler = {
  type: AI_AGENT_RUN_JOB_TYPE,
  async run(ctx) {
    const payload = ctx.job.payload as AiAgentRunPayload
    const messages = payload.messages ?? []
    const regionCode = payload.regionCode ?? ''
    const isSuperAdmin = Boolean(payload.isSuperAdmin)
    const emit = createEventEmitter(ctx.reportProgress)

    /** 不管哪种终态，都把"这一轮最终展示给用户的文案"原子 append 回对话历史，下一轮追问才能带上它；
     * 同时把这一轮用过的能力/数据集字段作为结构化溯源一起存下来，避免下一轮追问"数据哪来的"时
     * 模型手头没有任何依据、答出跟上一轮脱节的内容 */
    const finish = async (artifact: AgentRunArtifact) => {
      if (payload.conversationId) {
        const text =
          artifact.status === 'done'
            ? artifact.report
            : artifact.status === 'clarify'
              ? artifact.question
              : artifact.status === 'paused'
                ? artifact.summary
                : artifact.message
        const collectedForMeta = artifact.status === 'done' ? artifact.results : artifact.status === 'paused' ? artifact.collected : []
        const metadata = deriveMessageMetadata(collectedForMeta, artifact.actions)
        const visualization = artifact.status === 'done' ? artifact.visualization : undefined
        const exportFile = artifact.status === 'done' ? artifact.exportFile : undefined
        await appendMessage(payload.conversationId, { role: 'assistant', content: text, metadata, visualization, exportFile })
      }
      return { artifactPayload: artifact }
    }

    await emit('正在理解你的问题…')
    const artifact = await withRunTimeout(
      runAgentOrchestrator(
        messages,
        regionCode,
        isSuperAdmin,
        payload.userId ?? '',
        emit,
        ctx.checkPauseRequested,
        payload.priorCheckpoint,
      ),
    )
    await emit(artifact.status === 'paused' ? '已暂停' : '完成')
    return finish(artifact)
  },
}
