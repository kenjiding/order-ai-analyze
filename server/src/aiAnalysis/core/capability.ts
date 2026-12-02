import type { AgentRunNotice } from '../agentRunEvents'
import type { ToolRunResult } from '../toolTypes'

/**
 * 能力的取数结果：要么是已经按固定公式算好的结果（禁止被模型二次计算），
 * 要么是开放式的原始数据集，交给核心层的通用分析器（见 datasetAnalyzer.ts）处理。
 */
export type CapabilityResult =
  | { kind: 'computed'; result: ToolRunResult }
  | {
      kind: 'dataset'
      rows: Record<string, string>[]
      fieldDescriptions: Record<string, string>
      /** 跟这批数据一起必须让用户看到的提示（比如"以下运单号没查到"），不丢给模型自己决定要不要提 */
      notes?: string[]
    }
  /** 执行到一半检测到用户请求暂停，优雅收尾——不是失败，orchestrator 不应该当成报错处理 */
  | { kind: 'paused' }

export type CapabilityParamsResult = { ok: true; params: unknown } | { ok: false; error: string }

/**
 * 能力插件契约：跟旧的 ToolDefinition 的本质区别——没有 resolveParams 这个独立 LLM 调用。
 * 参数来自 orchestrator 里唯一的大脑模型一次 function-calling 给出的 tool_call 参数，
 * validateParams 只是纯函数校验（候选名单/格式），不发网络请求。
 */
export type CapabilityDefinition = {
  readonly id: string
  readonly description: string
  /** 思维链里"正在使用能力：xxx"展示用的短文案；不填就直接用 description（给模型路由看的，往往太长太细，不适合展示给用户） */
  readonly summary?: string
  readonly glossary: Record<string, string>
  /**
   * 这个能力如果会返回开放数据集（kind: 'dataset'），这里列出真实能拿到的全部字段（字段名 → 中文含义，
   * 直接来自数据源本身的列名映射，不是人工从里面挑几个写进 description）。orchestrator 做"这个问题能不能用
   * 这个能力回答"的路由判断时，必须连这份清单一起看——description 只是举几个典型问法场景，不是字段穷举，
   * 不能因为 description 那句话没提到某个词就认定这个能力不支持，否则数据源早就有的字段会被误判成不存在。
   */
  readonly availableFields?: Record<string, string>
  /**
   * true 表示 availableFields 不保证穷举——这个能力背后的上游接口本身没有固定 schema（原始类型开了
   * [key: string]: unknown 这种口子），数据里可能还有没被写进 availableFields 的字段。路由判断时不能
   * 因为 availableFields 里没列到就直接排除这个能力，还要结合 description 判断的业务领域是否相关。
   */
  readonly availableFieldsMayBeIncomplete?: boolean

  loadCandidates: (regionCode: string, isSuperAdmin: boolean) => Promise<Record<string, unknown>>
  /**
   * 按当前候选名单（站点/供应商等）生成这次调用用的 JSON Schema——候选名单映射成哪个字段的
   * enum，是每个能力自己的业务知识，核心层不做一个"通用映射 DSL"去猜，直接让能力自己写这几行。
   */
  buildParamsSchema: (candidates: Record<string, unknown>) => Record<string, unknown>
  validateParams: (rawArgs: unknown, candidates: Record<string, unknown>) => CapabilityParamsResult
  fetch: (
    params: unknown,
    regionCode: string,
    isSuperAdmin: boolean,
    userId: string,
    reportSubProgress?: (notice: AgentRunNotice) => Promise<void>,
    /** 协作式暂停标志，只有跑得久的能力（目前只有 centerWaybillQuery）需要在内部多批循环里检查 */
    checkPauseRequested?: () => Promise<boolean>,
  ) => Promise<CapabilityResult>
}

export type CapabilityProvider = {
  listCapabilities: () => Promise<CapabilityDefinition[]>
}

/** orchestrator 循环里每调用一次能力/analyzeDataset 积累下来的一条结果，收尾时一起交给报告生成 */
export type CollectedCapabilityResult = {
  capabilityId: string
  glossary: Record<string, string>
  result: ToolRunResult
  /** 这条结果对应的开放数据集 id/字段（只有 kind:'dataset' 或 analyzeDataset 产出的结果才有），
   *  用于跨轮结构化溯源，见 messageMetadata.ts */
  datasetId?: string
  fields?: string[]
}
