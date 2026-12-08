import type { ChatCompletionMessageParam, ChatCompletionTool } from 'openai/resources/chat/completions'
import { createAiAnalysisCompletion, createAiAnalysisLlm } from '../llmClient'
import { buildLlmContext, renderRecentTurns } from '../contextManager'
import { summarizeConversation } from '../contextSummarizer'
import { composeFinalReport } from '../reportGenerator'
import { listCapabilities } from '../toolRegistry'
import type { ActionRecord, ChatMessage } from '../types'
import { BUSINESS_GLOSSARY, findGlossaryTerm } from './businessGlossary'
import { buildRecentWeekdayTable } from './dayRange'
import { localDateInTz, resolveRegionTz, weekdayInTz } from '../../imile/ausTimezone'
import {
  collectAuthoritativeColumns,
  renderAuthorityTable,
  verifyAuthoritativeInputs,
  type RunDataset,
} from './capabilityClaims'
import {
  analyzeDataset,
  describeDataset,
  fillMissingFieldDescriptions,
  getDatasetColumn,
  getDatasetFieldDescriptions,
  getDatasetProvenance,
  getDatasetRows,
  hydrateDatasets,
  registerDataset,
  registerMultiSheetDataset,
} from './datasetAnalyzer'
import { exportDatasetToFile } from './datasetExport'
import { DatasetTooLargeError } from './datasetLimits'
import { extractExportableRows, generateVisualization, pickChartableRows, toStringRows, tryExtractSheets } from './autoVisualize'
import type { AiVisualization } from '../../../../shared/aiAnalysis/visualization'
import type { AiExportFile } from '../../../../shared/aiAnalysis/exportFile'
import { resolveDatasetColumnRefs } from './datasetColumnRef'
import { isJoinError, joinDatasetsByKey, type JoinType } from './joinDatasets'
import { buildFieldIndex, findCapabilitiesForField } from './fieldIndex'
import { acquireLargeDatasetSlot, isLargeDatasetCapability, releaseLargeDatasetSlot } from './largeDatasetLimiter'
import { buildCapabilityTool } from './schemaBuilder'
import { createShortTermCache } from './shortTermCache'
import { UNTRUSTED_DATA_RULE, sanitizeBusinessRow, wrapUntrustedData } from './trustBoundary'
import type { AgentRunNotice } from '../agentRunEvents'
import type { CapabilityDefinition, CapabilityResult, CollectedCapabilityResult } from './capability'

/** 能力调用结果的粗粒度兜底缓存：参数完全一样才命中——跟某个能力自己内部更细粒度的缓存（比如
 * centerWaybillQuery 按单个运单号缓存，能处理参数有重叠但不完全一样的情况）不是一回事，两者互补。
 * 按 regionCode（+isSuperAdmin）分桶，不按 userId——见 buildCapabilityCacheKey。 */
const capabilityResultCache = createShortTermCache<CapabilityResult>({ namespace: 'capabilityResult' })

/** supplierConfig/dispatch24h 这类能力的 regionCode/isSuperAdmin 会真实影响返回内容（按州过滤还是
 * 查全量），这两个参数不在 validated.params 里，必须显式编进 cacheKey，否则不同州的用户会串台拿到
 * 对方按州过滤后的缓存结果——不能简单按 regionCode 一个维度，isSuperAdmin 查的是不过滤的全量，
 * 必须单独分桶，不能跟任何一个普通州的结果混在一起。 */
export function buildCapabilityCacheKey(regionCode: string, isSuperAdmin: boolean, callSignature: string): string {
  return `${isSuperAdmin ? 'super' : regionCode}::${callSignature}`
}

/** kind:'dataset' 的结果里带的是全量 rows，大数据集不能进这层缓存：实测 10 万行 JSON.stringify
 * 要阻塞事件循环约 240ms、产生 90MB 字符串，按 MAX_DATASET_ROWS=50 万推算是约 1.2 秒全阻塞
 * （同进程其它并发 job 的进度上报一起冻住）+ 几百 MB 瞬时堆峰值，还会一条就吃掉 Redis maxmemory
 * 的大半、触发 allkeys-lru 把其它有用的缓存全冲掉——跟"把存量挪出 Node 堆"的目的正好相反。
 * 一万行以内（约 9MB/23ms）很便宜，继续缓存，站点列表/小批量长尾单这类照常受益。
 * 大数据集不缓存也不会导致重复打下游接口：单次 run 内的重复调用本来就被 calledSignatures 挡掉，
 * 跨 run 的重复拉取由 centerWaybillQueryTool 按单号的细粒度缓存兜底。 */
const MAX_CACHEABLE_DATASET_ROWS = 10_000

export function isCacheableCapabilityResult(result: CapabilityResult): boolean {
  if (result.kind === 'paused') return false
  if (result.kind === 'computed') return true
  return result.rows.length <= MAX_CACHEABLE_DATASET_ROWS
}

/**
 * 步数上限：真正稀缺的资源是 token（见 maxTotalTokens），步数只是防死循环的粗兜底，所以给得宽松。
 * 以前这里是 6，且是唯一的硬上限——能力越多、合法的组合链越深（先核对站点、再取数、再分析），
 * 6 步会在拿到答案前就把预算用光，表现出来就是"这个问题答不了"，是直接的能力损失而不是省钱。
 */
const MAX_ITERATIONS = 12

/** 这次 run 的资源预算：token、步数、墙钟是耗尽同一份预算的三种方式，耗尽后走同一套降级收尾逻辑
 * （见循环尾部），不是互相独立的机制——外层 aiAgentRunHandler.ts 的超时只是最后保底 */
export type RunBudget = { deadlineAt: number; maxIterations: number; maxTokensPerCall: number; maxTotalTokens: number }
export function createRunBudget(): RunBudget {
  // maxTokensPerCall 故意给得宽松：call_capability 的 arguments 里可能是用户一次粘贴的几百个运单号
  // （centerWaybillQuery/longTailTool 都没有对列表长度设上限），这个硬顶只用来堵"理论上无限"的缺口，
  // 不能顶到真实业务场景会用到的长度——8192 接近主流模型的默认输出上限，留足够余量。
  // maxTotalTokens 是整个 run 累计的 prompt+completion：每一轮都会把整个对话重发一遍，所以这个数
  // 随轮次是超线性增长的，它才是"链路太深/上下文太胖"真正会先撞到的那道墙。
  return { deadlineAt: Date.now() + 8 * 60_000, maxIterations: MAX_ITERATIONS, maxTokensPerCall: 8192, maxTotalTokens: 400_000 }
}

/** 各段提示词的体量埋点：能力数涨上去之后"要不要继续压目录"看这个数据决定，不靠猜 */
function logPromptSizeTelemetry(
  capabilities: CapabilityDefinition[],
  systemPrompt: string,
  toolSchemas: ChatCompletionTool[],
): void {
  const bytes = (s: string) => Buffer.byteLength(s, 'utf8')
  const catalog = JSON.stringify(
    capabilities.map((c) => ({ id: c.id, description: c.description, availableFields: c.availableFields })),
  )
  console.log(
    '[aiAnalysis.promptSize]',
    JSON.stringify({
      capabilityCount: capabilities.length,
      systemPromptBytes: bytes(systemPrompt),
      catalogBytes: bytes(catalog),
      authorityTableBytes: bytes(renderAuthorityTable(capabilities)),
      glossaryBytes: bytes(JSON.stringify(BUSINESS_GLOSSARY)),
      toolSchemasBytes: bytes(JSON.stringify(toolSchemas)),
    }),
  )
}

type OrchestratorOutcome =
  | { status: 'done'; report: string; results: CollectedCapabilityResult[]; visualization?: AiVisualization; exportFile?: AiExportFile }
  | { status: 'clarify'; question: string }
  | { status: 'unsupported'; message: string }
  /** 用户主动点了暂停：跟 done 一样是正常收尾（job 仍然是 succeeded），collected 带出去给下一轮继续用 */
  | { status: 'paused'; summary: string; collected: CollectedCapabilityResult[] }

/** 不管哪种终态都带着本轮的动作记录出去：跨轮上下文要靠它知道"上一轮到底做了什么"（见 types.ts 的 ActionRecord） */
export type AgentRunArtifact = OrchestratorOutcome & { actions: ActionRecord[] }

const ANALYZE_DATASET_FN = 'analyze_dataset'
const JOIN_DATASETS_FN = 'join_datasets'
const EXPORT_DATASET_FN = 'export_dataset'
const FINISH_ANSWER_FN = 'finish_answer'
const ASK_USER_FN = 'ask_user'
const REPORT_UNSUPPORTED_FN = 'report_unsupported'
const DIRECT_REPLY_FN = 'direct_reply'

const ANALYZE_DATASET_TOOL: ChatCompletionTool = {
  type: 'function',
  function: {
    name: ANALYZE_DATASET_FN,
    description:
      '对之前拿到的一份或多份开放式数据集（datasetId）用自然语言提问，由代码生成器在全量数据上算出结果。' +
      '只有当前问题没有现成能力能直接给出答案时才用这个，不要用它重新推导已经有能力直接计算好的指标。' +
      '**一个问题涉及好几个指标/好几个维度时（比如"哪个供应商综合最好"要同时看出仓率、派签率、问题件数、再按权重合成一个分），' +
      '一次调用把它们全部算完**：把所有要用的口径一次性填进 metricTerms，question 里写清楚最终要的整张结果表——' +
      '代码生成器会在同一份代码里按维度分组、逐组调用各口径的判定函数、合成综合分。不要一个指标调一次、再自己把结果拼起来。' +
      '**同一类明细因为上游接口的限制分几次才拉全（按站点一个个查、按时间一周一周查）时，把这几个 datasetId ' +
      '一次性都传进来**，生成的代码会把它们拼成全量算一个整体指标——不要分别调用几次再把几个数字相加（比率那样加是错的），' +
      '也不存在什么"合并数据集"的工具。注意：这是"同构数据纵向拼接"；两份结构不同的数据要按共同字段横向对齐，用 join_datasets。',
    parameters: {
      type: 'object',
      properties: {
        datasetIds: {
          type: 'array',
          items: { type: 'string' },
          description:
            '要一起分析的数据集 id（之前某次能力调用或 analyze_dataset 分析结果里给的 datasetId）。' +
            '只分析一份就传一个；同一类明细分几批拉回来的就全部传进来，按你希望代码里 d1、d2… 的顺序排。',
        },
        question: { type: 'string', description: '要在这批数据上回答的具体问题' },
        metricTerms: {
          type: 'array',
          items: { type: 'string' },
          description:
            '这次分析要用到业务术语对照表里哪些已登记口径（hasDefinition 为 true 的术语名，比如各种达标率），' +
            '涉及几条就全填上。系统会把口径原文交给写分析代码的那一步，有现成判定函数的口径直接作为函数给代码调用——' +
            '按登记的口径判定，不要你自己复述或发明判定规则。表里没有对应口径的指标（比如用户自己定义的）不用填，' +
            '在 question 里写清楚怎么算；完全开放式的问法整个字段不填。',
        },
      },
      required: ['datasetIds', 'question'],
    },
  },
}

const JOIN_DATASETS_TOOL: ChatCompletionTool = {
  type: 'function',
  function: {
    name: JOIN_DATASETS_FN,
    description:
      '把两个已经拿到的数据集（分别来自不同能力调用，或者 analyze_dataset 的分析结果）按某个共同字段的值精确匹配合并成一份' +
      '新数据集——比如要把供应商配置（是否配置推送）和这些供应商名下运单算出的某个指标放在一起统计时用这个。只做"值完全相等"' +
      '的精确匹配（两边各自去掉首尾空格后比较），不做模糊匹配；只有两个数据集的字段在字段说明里写明"跟XX字段是同一个东西"、' +
      '或者明显是同一种标识（同一种编码/单号）才能这样合并，不要凭字面相似就猜两个字段能对齐——猜错了合并出来的数据就是错的。' +
      '如果两边字段的取值写法本来就不统一（一边全称一边简称、大小写不一致），先用 analyze_dataset 在某一边数据集上把值改成跟' +
      '另一边一致的写法、登记成新数据集，再拿新数据集来 join。',
    parameters: {
      type: 'object',
      properties: {
        leftDatasetId: {
          type: 'string',
          description: '左边数据集的 datasetId，以它为主——joinType 为 left 时，左边没匹配到右边的行也会保留',
        },
        leftKeyFields: {
          type: 'array',
          items: { type: 'string' },
          description: '左边用来匹配的字段名，可以传多个表示联合 key；按顺序跟 rightKeyFields 一一对应',
        },
        rightDatasetId: { type: 'string', description: '右边数据集的 datasetId' },
        rightKeyFields: {
          type: 'array',
          items: { type: 'string' },
          description: '右边用来匹配的字段名，数量必须跟 leftKeyFields 一致，按位置两两对应',
        },
        joinType: {
          type: 'string',
          enum: ['left', 'inner'],
          description: '不填默认 left：保留左边全部行，右边没匹配到的字段留空；inner：只保留两边都匹配到的行。不确定就用默认的 left，避免数据被悄悄丢掉',
        },
      },
      required: ['leftDatasetId', 'leftKeyFields', 'rightDatasetId', 'rightKeyFields'],
    },
  },
}

const EXPORT_DATASET_TOOL: ChatCompletionTool = {
  type: 'function',
  function: {
    name: EXPORT_DATASET_FN,
    description:
      '用户明确要"导出/下载"某批数据（比如"导出这批运单明细""把不达标的订单号导出给我""把分析数据导出给我"）时调用，' +
      '把数据集生成一个文件，聊天里给用户一个下载链接——不要为了"导出"这个需求去念一长串订单号或者自己拼表格，' +
      '数据本来就在数据集里，直接导出成文件。**datasets 不填 = 导出最近一次回答背后的全部分析结果（系统自己记着是哪几份，每份一个 sheet）**，' +
      '用户说"导出分析数据/分析结果/刚才的数据"就是这个，不要自己去挑 id；只有用户要的不是这个（原始明细、' +
      '某一份指定的结果、更早某一轮的数据）才显式列 datasets，每份各占一个 sheet 并起一个看得懂的表名。' +
      '某个 datasetId 如果本身是 analyze_dataset 按多表（sheets）登记出来的分析结果，它的每张表自动各占一个 sheet' +
      '（分组这件事在 analyze_dataset 那一步就该做完，这里没有"按什么分 sheet"的参数）。',
    parameters: {
      type: 'object',
      properties: {
        datasets: {
          type: 'array',
          description:
            '要导出的数据集，一份或多份。datasetId 取自之前某次能力调用或 analyze_dataset 分析结果里给的 datasetId（Working Set 里每份数据集' +
            '有一句"是什么"的说明和来源，据此挑）——用户要的是分析/统计结果还是原始明细，决定填哪些，不要图省事总是填最早拿到的那个，' +
            '也不要只填最后一次分析的那一个就当成"全部分析数据"。',
          items: {
            type: 'object',
            properties: {
              datasetId: { type: 'string', description: '数据集 id' },
              sheetName: { type: 'string', description: '这份数据在文件里的表名（简短中文，比如"综合评分""24H派签明细"）；导出多份时必填，只导出一份时可不填' },
            },
            required: ['datasetId'],
          },
        },
        label: { type: 'string', description: '给这次导出起一个简短的中文说明（会出现在下载文件名里），比如"GG137不达标运单"' },
        filterField: {
          type: 'string',
          description:
            '只导出满足某个字段等于某个值的那部分行时填这个字段名（比如 metricVerdict、courierVendor）——只支持简单等值筛选，' +
            '更复杂的筛选条件先用 analyze_dataset 把符合条件的运单号集合问清楚再决定怎么导出。不筛就不填，导出整批。',
        },
        filterValue: { type: 'string', description: '配合 filterField 一起填，要筛选成的那个值' },
      },
      required: ['label'],
    },
  },
}

const FINISH_ANSWER_TOOL: ChatCompletionTool = {
  type: 'function',
  function: {
    name: FINISH_ANSWER_FN,
    description: '已经拿到足够回答用户问题的数据，调用这个结束流程并生成最终报告',
    parameters: { type: 'object', properties: {} },
  },
}

const ASK_USER_TOOL: ChatCompletionTool = {
  type: 'function',
  function: {
    name: ASK_USER_FN,
    description: '缺少关键信息（比如时间范围、具体站点/供应商）且翻遍对话历史也没法确定，需要反问用户时调用',
    parameters: {
      type: 'object',
      properties: { question: { type: 'string', description: '要反问用户的具体问题' } },
      required: ['question'],
    },
  },
}

const REPORT_UNSUPPORTED_TOOL: ChatCompletionTool = {
  type: 'function',
  function: {
    name: REPORT_UNSUPPORTED_FN,
    description: '当前问题完全不在任何已注册能力的支持范围内时调用',
    parameters: {
      type: 'object',
      properties: { reason: { type: 'string', description: '为什么这个问题不在支持范围内' } },
      required: ['reason'],
    },
  },
}

const DIRECT_REPLY_TOOL: ChatCompletionTool = {
  type: 'function',
  function: {
    name: DIRECT_REPLY_FN,
    description:
      '用户这句话跟业务数据无关（寒暄、问你是谁/哪个AI、闲聊、骂人/情绪化发泄等），不需要查任何数据，' +
      '直接友好礼貌地回复用户时调用。不要用 report_unsupported——那个是"问的是业务问题但没能力覆盖"，' +
      '会把一大段能力列表甩给用户，对这种场合不合适。对骂人/不礼貌的话，保持平和礼貌，不要说教、不要重复对方的脏话。',
    parameters: {
      type: 'object',
      properties: { reply: { type: 'string', description: '直接回给用户的话，简短、自然、友好' } },
      required: ['reply'],
    },
  },
}

const FALLBACK_QUESTION = '没有理解你的问题，能换个说法再说一次吗？'

/**
 * 每一轮交给模型的工具清单：各能力的参数 schema + 5 个固定的流程工具。
 * 导出给路由评测集复用（见 routingEval.ts）——评测必须看到跟线上完全一致的工具面，
 * 否则测出来的路由行为没有意义。
 */
export async function buildOrchestratorToolSchemas(
  capabilities: CapabilityDefinition[],
  loadCandidates: (capability: CapabilityDefinition) => Promise<Record<string, unknown>>,
): Promise<ChatCompletionTool[]> {
  return [
    ...(await Promise.all(capabilities.map(async (c) => buildCapabilityTool(c, await loadCandidates(c))))),
    ANALYZE_DATASET_TOOL,
    JOIN_DATASETS_TOOL,
    EXPORT_DATASET_TOOL,
    FINISH_ANSWER_TOOL,
    ASK_USER_TOOL,
    REPORT_UNSUPPORTED_TOOL,
    DIRECT_REPLY_TOOL,
  ]
}

/**
 * 大脑模型返回消息里跟决策相关的那一小部分形状，不依赖 SDK 的完整类型，方便单测直接构造。
 * 同 intentRouter.ts 原来的 RouterModelMessage 约定。
 */
export type OrchestratorModelMessage = {
  content?: string | null
  tool_calls?: Array<{ id: string; type: string; function?: { name: string; arguments: string } }>
}

export type OrchestratorDecision =
  | { action: 'call_capability'; toolCallId: string; capabilityId: string; rawArgs: unknown }
  | { action: 'analyze_dataset'; toolCallId: string; datasetIds: string[]; question: string; metricTerms: string[] }
  | {
      action: 'join_datasets'
      toolCallId: string
      leftDatasetId: string
      leftKeyFields: string[]
      rightDatasetId: string
      rightKeyFields: string[]
      joinType: JoinType
    }
  | {
      action: 'export_dataset'
      toolCallId: string
      datasets: Array<{ datasetId: string; sheetName?: string }>
      label: string
      filterField?: string
      filterValue?: string
    }
  | { action: 'finish_answer'; toolCallId: string }
  | { action: 'ask_user'; toolCallId: string; question: string }
  | { action: 'report_unsupported'; toolCallId: string; reason: string }
  | { action: 'direct_reply'; toolCallId: string; reply: string }
  /** 没调工具（模型用大段文字回答了），或者调了一个注册表里不存在的工具名。
   *  后者有 toolCallId——同一轮里混了别的调用时，这一个也必须回一条 tool 结果，不然下一轮请求会被 API 拒绝 */
  | { action: 'clarify'; question: string; toolCallId?: string }

/** 真正要"执行"的决策：取数/分析/合并/导出。收尾动作（finish_answer 这些）不在内，它们就是这一轮的结论本身 */
export type ExecutableDecision = Extract<
  OrchestratorDecision,
  { action: 'analyze_dataset' | 'join_datasets' | 'export_dataset' | 'call_capability' }
>

/** 收尾动作跟取数调用混在同一轮时回给模型的拒绝理由 */
const MIXED_TERMINAL_MESSAGE =
  'finish_answer/ask_user/report_unsupported/direct_reply 这几个收尾动作只能单独一轮发、一轮只发一个：' +
  '同一轮里其它调用的结果你还没看到就想收尾是抢跑，这个调用已跳过，看完这一轮的结果再决定怎么收尾。'

const UNKNOWN_TOOL_MESSAGE = '这个工具名不在已注册的工具列表里，调用已跳过；要用的工具请按列表里的名字调。'

export const DUPLICATE_CALL_MESSAGE =
  '这组调用本轮已经执行过一次，结果已经在前面的对话里，直接用那个结果回答，不要重复调用；如果需要别的数据，换一组不同的参数/问法'

/**
 * 纯函数：一轮的决策列表 → 这一轮真要并发执行的那几个 + 直接回绝的那几个。
 * 循环里"一轮多个 tool_calls 怎么调度"的规则全在这儿，所以它可单测（循环本身要真 LLM/网络，不单测）。
 */
export function triageDecisions(decisions: readonly OrchestratorDecision[]): {
  executable: ExecutableDecision[]
  rejections: Array<{ toolCallId: string; error: string }>
} {
  const executable: ExecutableDecision[] = []
  const rejections: Array<{ toolCallId: string; error: string }> = []
  const seen = new Set<string>()
  for (const decision of decisions) {
    if (decision.action === 'clarify') {
      // 调了一个注册表里不存在的工具名。一轮里只有这一个决策时主循环已经按"没调工具"收尾了，
      // 跟别的调用混在一轮就只拒这一个，不影响同轮其它调用
      if (decision.toolCallId) rejections.push({ toolCallId: decision.toolCallId, error: UNKNOWN_TOOL_MESSAGE })
      continue
    }
    if (decision.action === 'finish_answer' || decision.action === 'ask_user' || decision.action === 'report_unsupported' || decision.action === 'direct_reply') {
      rejections.push({ toolCallId: decision.toolCallId, error: MIXED_TERMINAL_MESSAGE })
      continue
    }
    // 同一轮里重复发了一模一样的调用：只执行第一个。runAgentOrchestrator 里的 calledSignatures 挡不住
    // 同一批里的重复——那道闸要等参数校验完才算得出签名（call_capability 还得先过两次 await），并发的
    // 两个重复调用会同时通过检查，各自真打一次下游接口
    const sameCall = JSON.stringify({ ...decision, toolCallId: '' })
    if (seen.has(sameCall)) {
      rejections.push({ toolCallId: decision.toolCallId, error: DUPLICATE_CALL_MESSAGE })
      continue
    }
    seen.add(sameCall)
    executable.push(decision)
  }
  return { executable, rejections }
}

export type FieldGapCandidate = { field: string; capabilityId: string; description: string }
/** 上一步 analyze_dataset 发现当前数据集缺某些字段时记下的缺口——覆盖式更新，以"最近一次失败"为准，
 * 不累加历史缺口；只在模型想 finish_answer 时否决，绝不代替模型自动执行链式调用 */
export type PendingFieldGap = { missingFields: string[]; candidates: FieldGapCandidate[] }

function candidateCapabilityIds(gap: PendingFieldGap): Set<string> {
  return new Set(gap.candidates.map((c) => c.capabilityId))
}

/**
 * 数据集 id → 判断"某一列是不是权威来源"的依据。出处记在数据集自己身上（见 datasetAnalyzer 的
 * DatasetProvenance），所以这里不需要一份跟着 run 走、换 worker 或者换一轮对话就丢的映射表——
 * 正常多轮追问也能认出上一轮查到的权威列，不会再要求模型把刚查过的站点重查一遍。
 * 数据集过期了就自然不再参与校验（本来也读不到它的列了），不用额外清理。
 */
export function runDatasetsOf(datasetIds: Iterable<string>): RunDataset[] {
  return [...datasetIds].flatMap((datasetId) => {
    const producedBy = getDatasetProvenance(datasetId)?.producedBy
    return producedBy ? [{ datasetId, capabilityId: producedBy }] : []
  })
}

/**
 * 纯函数，单测用：有未解决的字段缺口时，拒绝模型直接 finish_answer——模型必须自己判断候选能力是否
 * 真的相关后去链式调用，或者老实承认回答不了（ask_user/report_unsupported），不能静默给结论。
 */
export function evaluateFieldGapVeto(
  gap: PendingFieldGap | undefined,
  decision: OrchestratorDecision,
): { veto: true; message: string } | { veto: false } {
  if (!gap || decision.action !== 'finish_answer') return { veto: false }
  const hint = gap.candidates.length
    ? `目录里以下能力声明了这些字段：${gap.candidates.map((c) => `${c.capabilityId}（字段 ${c.field}：${c.description}）`).join('；')}。` +
      '如果这些含义跟当前问题相关，判断相关的那个候选是否真的能回答这个问题，先链式调用它补数据，再用 analyze_dataset 重新分析；' +
      '如果含义不匹配（同名字段不代表同一回事）或都不相关，调用 ask_user 或 report_unsupported 说明无法在当前数据基础上回答，不能直接给出结论。'
    : '目录里没有任何已注册能力声明这些字段，必须调用 ask_user 或 report_unsupported，不能直接给出结论。'
  return { veto: true, message: `上一步分析发现数据集缺少字段 [${gap.missingFields.join('、')}]，${hint}` }
}

function safeParseArgs(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw)
    return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

/**
 * 纯函数：把大脑模型这一轮返回的消息解析成这一轮要执行的决策**列表**。
 * 不碰网络，是循环里唯一值得单测的部分——LLM 调用本身（runAgentOrchestrator）照抄仓库里
 * 其他 AI 调用点的约定，不额外做网络 mock。
 *
 * 一轮返回多个 tool_calls 是正常的、也是被鼓励的（见规则 16）：互不依赖的取数调用一轮全发出来、
 * 并发执行，才不会被 8 分钟的 deadline 卡死（单次中心运单导出就是分钟级的）。这里返回列表而不是
 * 单个决策，是因为"一轮只有一个意图"本身就是表达力缺口——以前只取第一个、其余回一句"本轮已跳过"，
 * 等于把模型的并行意图硬改成串行，而且每跳过一个就白烧一轮迭代预算。
 * 一个 tool_call 都没有时返回一条 clarify（模型用大段文字回答了、没调工具）。
 */
export function resolveOrchestratorDecisions(
  message: OrchestratorModelMessage | undefined,
  capabilityIds: ReadonlySet<string>,
): OrchestratorDecision[] {
  const toolCalls = message?.tool_calls ?? []
  if (!toolCalls.length) return [{ action: 'clarify', question: message?.content?.trim() || FALLBACK_QUESTION }]
  return toolCalls.map((toolCall) => resolveToolCallDecision(toolCall, capabilityIds))
}

type OrchestratorToolCall = NonNullable<OrchestratorModelMessage['tool_calls']>[number]

function resolveToolCallDecision(toolCall: OrchestratorToolCall, capabilityIds: ReadonlySet<string>): OrchestratorDecision {
  const fn = toolCall.type === 'function' ? toolCall.function : undefined
  if (!fn) return { action: 'clarify', question: FALLBACK_QUESTION, toolCallId: toolCall.id }
  const args = safeParseArgs(fn.arguments)

  if (fn.name === FINISH_ANSWER_FN) return { action: 'finish_answer', toolCallId: toolCall.id }
  if (fn.name === ASK_USER_FN) {
    const question = typeof args.question === 'string' && args.question.trim() ? args.question : FALLBACK_QUESTION
    return { action: 'ask_user', toolCallId: toolCall.id, question }
  }
  if (fn.name === REPORT_UNSUPPORTED_FN) {
    return { action: 'report_unsupported', toolCallId: toolCall.id, reason: typeof args.reason === 'string' ? args.reason : '' }
  }
  if (fn.name === DIRECT_REPLY_FN) {
    const reply = typeof args.reply === 'string' && args.reply.trim() ? args.reply : FALLBACK_QUESTION
    return { action: 'direct_reply', toolCallId: toolCall.id, reply }
  }
  if (fn.name === ANALYZE_DATASET_FN) {
    return {
      action: 'analyze_dataset',
      toolCallId: toolCall.id,
      // 模型偶尔会退回老写法直接给一个 datasetId 字符串，当成只传了一份处理即可——
      // 这不是兼容旧契约，是 JSON Schema 的 array 本来就挡不住模型手滑给标量
      datasetIds: Array.isArray(args.datasetIds)
        ? args.datasetIds.filter((v): v is string => typeof v === 'string' && v.trim() !== '')
        : typeof args.datasetIds === 'string' && args.datasetIds.trim()
          ? [args.datasetIds.trim()]
          : [],
      question: typeof args.question === 'string' ? args.question : '',
      // 同 datasetIds：模型手滑给了单个字符串也当成只填了一条；去重保序，同一条口径填两遍没有意义
      metricTerms: [
        ...new Set(
          (Array.isArray(args.metricTerms) ? args.metricTerms : typeof args.metricTerms === 'string' ? [args.metricTerms] : [])
            .filter((v): v is string => typeof v === 'string')
            .map((v) => v.trim())
            .filter(Boolean),
        ),
      ],
    }
  }
  if (fn.name === JOIN_DATASETS_FN) {
    const toStringArray = (v: unknown): string[] =>
      Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.trim() !== '') : []
    return {
      action: 'join_datasets',
      toolCallId: toolCall.id,
      leftDatasetId: typeof args.leftDatasetId === 'string' ? args.leftDatasetId : '',
      leftKeyFields: toStringArray(args.leftKeyFields),
      rightDatasetId: typeof args.rightDatasetId === 'string' ? args.rightDatasetId : '',
      rightKeyFields: toStringArray(args.rightKeyFields),
      joinType: args.joinType === 'inner' ? 'inner' : 'left',
    }
  }
  if (fn.name === EXPORT_DATASET_FN) {
    return {
      action: 'export_dataset',
      toolCallId: toolCall.id,
      datasets: (Array.isArray(args.datasets) ? args.datasets : []).flatMap((item): Array<{ datasetId: string; sheetName?: string }> => {
        const entry = typeof item === 'string' ? { datasetId: item } : item
        if (typeof entry !== 'object' || entry === null) return []
        const { datasetId, sheetName } = entry as Record<string, unknown>
        if (typeof datasetId !== 'string' || !datasetId.trim()) return []
        return [{ datasetId: datasetId.trim(), sheetName: typeof sheetName === 'string' && sheetName.trim() ? sheetName.trim() : undefined }]
      }),
      label: typeof args.label === 'string' && args.label.trim() ? args.label.trim() : '导出数据',
      filterField: typeof args.filterField === 'string' && args.filterField.trim() ? args.filterField.trim() : undefined,
      filterValue: typeof args.filterValue === 'string' ? args.filterValue : undefined,
    }
  }
  if (capabilityIds.has(fn.name)) {
    return { action: 'call_capability', toolCallId: toolCall.id, capabilityId: fn.name, rawArgs: args }
  }
  // 防御分支：模型调用了一个注册表里不存在的工具名
  return { action: 'clarify', question: FALLBACK_QUESTION, toolCallId: toolCall.id }
}

/** 导出给路由评测集复用（见 routingEval.ts）：评测要用跟线上一模一样的提示词，不能自己拼一份 */
export function buildOrchestratorSystemPrompt(capabilities: CapabilityDefinition[], regionCode?: string): string {
  // "今天"和星期几必须同一个时区算：之前日期取 UTC、星期取服务器本地，当地凌晨到上午整张周表会错一天
  const tz = resolveRegionTz(regionCode)
  const now = Date.now()
  const todayStr = localDateInTz(now, tz)
  const weekday = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][weekdayInTz(now, tz)]
  return [
    '你是一个数据分析 agent，负责理解用户关于运单/派签/供应商等业务数据的问题，自己决定调用哪些数据能力、' +
      '要不要连续调用多个能力组合着回答，直到有足够信息给出答案。',
    `今天是 ${todayStr}（${weekday}），遇到"上周""这个月"等相对时间，自己换算成绝对日期范围。` +
      '下面这张表是本周、上周每天对应的绝对日期，直接查表取用，不要自己心算"今天星期几、所以上周四是哪天"——' +
      '跨周心算最容易在周末附近出错，错了也不会被发现。"周/星期/礼拜"后面的数字是星期几（周1=周一…周6=周六，周7=周日），' +
      '不是几号——"上周1"是上周一，不是"上周的 1 号"；只有"1号""12月1日"这种带"号/日/月"的才是几号：\n' +
      buildRecentWeekdayTable(todayStr) +
      '\n问法里如果点名的是某一天（"上周四""昨天""12月3号"这种单独一天，不是"上周"整周），查到这一天后，' +
      '对应能力的 startDate 和 endDate 要填成同一天——不要因为能力一次最多能查 7 天就顺手凑成一整周的范围，' +
      '那样会把本来只问一天的问题查成一周的数据量，答案也会变成一整周的统计而不是用户问的那一天。',
    '已注册的数据能力（availableFields 是这个能力实际能拿到的全部字段——来自真实数据源的列名，不是人工挑的几个；' +
      'description 只是举几个典型问法场景，不是字段穷举。判断某个问题这个能力能不能回答，要连 availableFields 一起看，' +
      '不能因为 description 那句话没提到某个词就认定不支持——只要 availableFields 里有相关字段，就能调这个能力拿数据，' +
      '再用 analyze_dataset 在这批数据上回答。availableFieldsMayBeIncomplete 为 true 的能力，它背后的上游接口本身没有' +
      '固定字段结构，availableFields 列的只是已知的一部分，不是穷举——这种能力如果 description 讲的业务领域跟问题相关，' +
      '即使 availableFields 里没明确列出问的那个字段，也应该先调用一次看实际样例数据里有没有，不能仅凭 availableFields' +
      '没列到就排除）：',
    JSON.stringify(
      capabilities.map((c) => ({
        id: c.id,
        description: c.description,
        availableFields: c.availableFields,
        availableFieldsMayBeIncomplete: c.availableFieldsMayBeIncomplete,
      })),
      null,
      2,
    ),
    '同一类值/同一个指标往往有多个能力都能返回，但"该用哪个"是定死的，不是看哪个方便——下面这张表就是定则，' +
      '它来自各能力自己的声明，不是举例：',
    renderAuthorityTable(capabilities),
    '系统内部业务术语与口径登记表——用户的问题里出现这些词，先按这张表认出具体含义、该查哪个能力，' +
      '不要凭自己的理解猜一个公式。hasDefinition 为 true 的术语已经登记了可执行口径：' +
      '调 analyze_dataset 时把 metricTerms 填上用到的术语名（涉及几条填几条），系统会把口径原文直接交给写分析代码的那一步，' +
      '**你不需要、也不要在 question 里自己复述那条口径的判定规则**（复述容易漏掉分母/空值/工作日这些细节）：',
    JSON.stringify(
      BUSINESS_GLOSSARY.map((t) => ({
        term: t.term,
        description: t.description,
        hasDefinition: Boolean(t.definition),
        relatedCapabilityIds: t.relatedCapabilityIds,
        status: t.status,
      })),
      null,
      2,
    ),
    '规则：',
    ...ORCHESTRATOR_RULES,
  ].join('\n\n')
}

/**
 * 通用规则——刻意不含任何具体能力 id：能力对之间的知识（谁是权威来源、哪个口径是官方的、
 * 调 A 前要先调 B）全部由各能力自己的 claims 声明，由上面那张权威来源表自动渲染出来。
 * 这样新增能力只改它自己那个文件，不用回来改全局提示词；能力对的数量是 O(n²)，
 * 一旦开始往这里写能力专属的 prose，能力数涨上去之后这段文本会膨胀、把关键规则的注意力稀释掉。
 * core/capabilityClaims.test.ts 有一条护栏测试盯着这件事。
 */
export const ORCHESTRATOR_RULES: readonly string[] = [
  '1) 每一步调用的结果都会原样保留在对话里，后面可以直接用前面某一步拿到的信息（比如站点编码）去填下一步' +
    '调用的参数，不需要每一步都反问用户——这是你和用户之间真正的多轮工具调用，不是一次性选一个工具。',
    '2) 上面那张表里标了"官方口径"的指标，必须调用它指明的那个能力拿结果，不要用 analyze_dataset 在原始数据上' +
      '重新推导——重新推导的口径可能跟官方统计不一致；标了"简化口径"的字段只能用于单号级核对，不能当作大盘数字。' +
      'analyze_dataset 只用于表里没有官方口径、确实没有现成能力覆盖的开放式问法。',
    '3) 调用能力报错或参数被拒绝时，看清楚错误信息，能自己修正（比如换一个候选名单里存在的名称、补全缺的字段）就' +
      '直接重试，不要一有报错就反问用户。',
    '4) 只有翻遍本次对话历史、确实没有足够信息判断该查什么（站点/供应商/时间范围等）时，才调用 ask_user 反问；' +
      '信息已经足够就直接继续，不要为了"确认一下我理解得对不对"而反问。',
  '5) 调用 report_unsupported 之前，必须先翻一遍每个能力的 availableFields，确认真的没有任何能力的字段能覆盖这个问题——' +
    '用户问的词（重量、体积、时效、状态…）往往就对应着某个能力 availableFields 里现成的字段，只是 description 那段话' +
    '没举到它；这种情况要调用那个能力再用 analyze_dataset 统计，不能直接 report_unsupported。确认 availableFields 里也' +
    '没有相关字段、问题又确实是想问业务数据相关的东西（比如问天气、问工资结算这类系统里压根没有的能力），才调用 ' +
    'report_unsupported；如果压根不是业务数据问题（寒暄、问你是谁/哪个AI、闲聊、骂人发泄情绪等），改用 direct_reply ' +
    '友好简短地回一句，不要把能力列表甩给用户，对不礼貌的话也要保持平和礼貌、不说教。',
    '6) 已经拿到足够回答用户问题的数据后，调用 finish_answer 结束——不要无意义地反复调用。',
    '7) 用户的追问里"这些/再/其他/刚才那批"这类指代，按对话历史里的问答和动作记录、以及 Working Set 里的数据集来源去解析。' +
      '已有的数据集范围够用就直接对它 analyze_dataset，不要重新取数；范围不够或已过期才重新取。' +
      '每次只调用回答这次问题真正需要的能力，之前聊过的话题不构成再调一遍的理由。',
    '8) 业务术语对照表里 status 标为 pending 的术语，没有能力能回答，必须调用 report_unsupported' +
      '说明"这个术语还没有接入数据源"——不能自己编一份判断规则或凑一个口径去猜，猜错了比说"不支持"更糟。',
    '9) 标识型参数（站点编码这类）不能凭猜测填，具体怎么取值按上面那张表：**参数自带候选名单的，直接在它 schema ' +
      '的候选名单里选，不要绕去权威来源**——那份名单可能只是子集，外面查到的值反而会被参数校验拒掉；**参数没有候选' +
      '名单的，先调用权威来源能力查出真实值再传**，系统会校验，猜的值会被直接拒绝（有些上游接口传错不报错，而是' +
      '静默返回另一批数据）。表里标为"只是子集"或"属性值"的来源都不能当核对依据：子集里没有不代表查不到，' +
      '属性值只是某条记录上的字段。',
    '10) ' + UNTRUSTED_DATA_RULE,
    '11) 如果要把某个已登记数据集（datasetId）里的某一列整列，当作另一个能力调用的某个数组型参数（比如要按' +
      '当前这批记录的某个标识字段去精确查另一个能力的详情，而不是另外猜一个范围参数去查，避免查出不对应的另一批数据）：' +
      '不要自己把这一列的值抄一遍写进参数——这批行从没进过你的上下文，你也看不全、抄多少都可能不准。改成把那个参数的值' +
      '写成 {"$datasetColumn": {"datasetId": "<之前的datasetId>", "field": "<数据集里的字段名>"}}，系统会在服务端' +
      '直接用那一列的真实值替换，不经过你手抄。只有确实需要"把两个数据集按某个字段对齐"时才用这个，普通参数照常直接填值。',
    '12) analyze_dataset 算出的结果如果本身是一批可比较的记录（按某个维度拆分出来的统计表），工具结果里会额外给一个' +
      '新的 datasetId，跟原始数据集是两份不同的数据——原始数据集是明细，新的是这次的分析/统计结果。export_dataset/' +
      '再次 analyze_dataset 时，按用户这次到底想要哪些（"分析后的/处理后的/统计结果"还是"明细/原始数据/全部订单"）' +
      '选对应的 datasetId，不要图省事总是用最早拿到的那个。用户说"把分析数据/分析结果导出"指的是上一次回答背后的' +
      '全部结果表（Working Set 里标了"分析结果"的那几份），export_dataset 的 datasets 要把它们都列上、每份起个表名，' +
      '不能只导出最后一次分析的那一张；只有用户明确点名某一份（"导出那个次日签收率"）才只列一份。',
    '13) 需要把多个指标/维度合并成一个数字才能回答的问题（加权综合分、A比B领先多少、按某个条件筛选后再算另一个口径…），' +
      '如果这些指标都能从同一组明细数据集算出来，必须只调用一次 analyze_dataset（把这组 datasetId 一次性都传进去、' +
      '用到的已登记口径全部填进 metricTerms），在这批明细上把' +
      '所有中间指标和最终的合并/加权计算一次性写进生成的代码里算完——已登记口径的判定函数在代码里直接调用，' +
      '"按供应商拆分"也是同一份代码里分组后逐组调用，不需要先分别算整体、再追问拆分。不能先分别调用几次 analyze_dataset 各自算出一个' +
      '独立结果，再在最终答案文本里自己把这几个数字口算合并：这样算出来的数字不受代码执行校验，容易算错，而且后面' +
      '自动配图只会挑中其中某一次调用的结果当数据源，跟你文本里口算出的数字对不上（已经在实际问答里出现过这个问题：' +
      '文本说的"综合得分"其实是最后一次调用那一个指标本身的数字）。如果这几个指标分别来自结构不同、需要按共同字段对齐的数据集，先按规则 15 用' +
      'join_datasets 把它们合并成一份数据集，再对合并结果调用一次 analyze_dataset 把加权/合并计算一次性算完；只有两边' +
      '确实找不到共同字段可以对齐时，才如实告诉用户"以下是各项分别的结果，暂不支持合成一个数字"，不能自己心算拼一个出来。',
    '14) 同一类明细因为上游接口限制分几次才拉全（一次只能查一个站点、一次最多跨几天）时，不要每一份各调一次 ' +
      'analyze_dataset 再把结果数字相加——那样算出来的比率/占比是错的。把这几个 datasetId 一次性传给同一次 ' +
      'analyze_dataset，生成的代码会把它们拼成全量算一个整体指标；要按维度拆分时同样把这一组都传进去。' +
      '这条管"同构数据纵向拼接"，下面规则 15 管"结构不同的两份数据横向按字段对齐"，两回事不要混。',
    '15) 要对比/合并两个不同能力分别拿到的数据集的字段（比如供应商配置的某个属性 + 这些供应商名下运单算出的某个指标），' +
      '且两边有共同的标识字段（字段说明里写了"跟XX字段是同一个东西"，或者看着是同一种编码/单号）时，调用 join_datasets' +
      '按这个共同字段精确合并成一份新数据集，再对合并后的新 datasetId 调用 analyze_dataset——不要自己把两份数据的内容' +
      '抄在文本里对照着算，那样既抄不全也容易对错行。join_datasets 只做"值完全相等"的精确匹配：如果两边的值写法本来就' +
      '不统一（全称/简称、大小写、多余空格），先用 analyze_dataset 在某一边的数据集上把值改成跟另一边一致的写法、登记成' +
      '新数据集，再拿新数据集去 join；返回结果里的未匹配数量要看一下，异常高大概率是 key 字段选错了。',
    '16) 这一轮如果有好几个互不依赖的调用要发（不同站点各查一次、不同时间段各查一次、几份数据各自分析一次、' +
      '查数据的同时把另一份已有数据导出），一次性在同一轮里把这几个 tool_call 全发出来，系统会并发执行、' +
      '在同一轮把全部结果一起回给你——不要一轮只发一个排着队来：取数是分钟级的，排队会把整轮的时间预算耗光。' +
      '但同一轮只能发"互不依赖"的调用：同一轮里发出去的调用看不到彼此的结果，后一个的参数要用前一个的结果时' +
      '（比如先查出站点编码再拿去取数、先 join 再分析合并结果）必须分两轮发，挤在一轮里参数校验会直接拒掉。' +
      '收尾动作（finish_answer/ask_user/report_unsupported/direct_reply）同样只能单独一轮发、一轮只发一个。',
    '17) 问"排名第几/在XX里算第几"这类问题时，不要因为字面上找不到一个现成的"排名"字段或"排名"能力就直接' +
      '说做不到——先想一下这个排名能不能拆成"把对比范围里的每一个对象都按同样的口径算一遍，再比大小"，如果能，' +
      '这跟"把两三个具体对象拿来互相对比"是同一套方法，只是对比范围更大；能拆解出"用什么把范围圈出来（比如某个' +
      '分组字段的取值集合）+ 按什么分组统计"就按这个思路做完，不要退化成只回答范围内其中一个对象自己的数据。' +
      '只有连"范围怎么圈定"都确实找不到依据（比如要求的分组维度在任何能力的字段里都不存在）时，才如实说明做不到，' +
      '不能为了省事而提前放弃。',
]

function buildUnsupportedMessage(reason: string, capabilities: CapabilityDefinition[]): string {
  const supported = capabilities.map((c) => `「${c.description}」`).join('、')
  return `这个问题暂时不在我能处理的范围内${reason ? `（${reason}）` : ''}。目前支持：${supported}`
}

/** 暂停收尾时给用户看的人话摘要——跟 buildResumeContextNote 不是一回事：这个写进对话历史给人看，那个是只喂给模型看的说明 */
function buildPausedSummary(collected: CollectedCapabilityResult[]): string {
  if (!collected.length) return '已暂停，还没拿到任何数据，随时可以继续问。'
  return `已暂停：已经拿到 ${collected.length} 项数据（${collected.map((c) => c.capabilityId).join('、')}），随时可以继续问，已经查过的不会重新查一遍。`
}

/** priorCheckpoint 存在时，插一条只喂给模型看、不写回对话历史的说明——让它知道有数据能直接复用，但要不要用由它自己判断 */
function buildResumeContextNote(collected: CollectedCapabilityResult[]): string {
  return (
    `上一次分析执行到一半被用户暂停了，已经收集到以下数据（如果这次问题还需要同样范围的数据，直接再调用一次对应能力即可，` +
    `已经查过的部分会自动跳过、只补没查到的，不会重新查一遍；如果这次问的是不相关的问题，忽略这些数据，按新问题重新规划）：\n` +
    wrapUntrustedData(collected.map((c) => ({ capabilityId: c.capabilityId, result: c.result })))
  )
}

/** composeFinalReport 必须知道"这次到底问的是什么"才能聚焦回答，不能只给它一堆收集到的数据 */
function lastUserQuestion(messages: ChatMessage[]): string {
  return [...messages].reverse().find((m) => m.role === 'user')?.content ?? ''
}

/**
 * 收尾时自动标注数字来源：模型按口径现场写代码算出来的数字，报告里必须说清楚它是现算口径，
 * 不是运营系统的对账数字。确定性步骤，不交给模型自觉——同 autoVisualize/composeFinalReport 的处理方式。
 *
 * 以后接数值校验，校验结论也挂在这一层（同一条 caveat 里补"已校验/校验未通过"），不另开一套标记。
 */
function annotateComputedBy(collected: CollectedCapabilityResult[]): CollectedCapabilityResult[] {
  return collected.map((entry) => {
    if (entry.computedBy !== 'codegen') return entry
    const source = entry.metricTerms?.length
      ? `这个结果是按本次问题现场写代码统计的，其中${entry.metricTerms.map((t) => `「${t}」`).join('')}按业务术语表里的登记口径判定`
      : '这个结果是按本次问题现场写代码在原始明细上统计的'
    const caveats = [...entry.result.caveats, `${source}，不是运营系统报表的对账数字`]
    return {
      ...entry,
      result: entry.result.kind === 'analytics' ? { ...entry.result, caveats } : { ...entry.result, caveats },
    }
  })
}

/**
 * 纯函数：export_dataset 没指定 datasets 时，默认导出"最近一次回答背后的全部分析结果"——本轮已经分析出来的
 * 优先，本轮还没分析就取最近一条带分析结果的历史回答。"用户说的分析数据是哪几份"是系统自己记着的事实，
 * 不是每次让模型从一堆 UUID 里猜：模型猜漏一份，用户拿到的就是残缺的导出，而且哪一份漏了取决于问法，
 * 补不完。模型只在用户要的不是这个（原始明细、指定某一份、更早的数据）时才显式列 datasets。
 */
export function resolveExportDatasets(
  requested: ReadonlyArray<{ datasetId: string; sheetName?: string }>,
  runAnalysisIds: readonly string[],
  priorAnalysisIds: readonly string[],
  titles: ReadonlyMap<string, string>,
  isAlive: (datasetId: string) => boolean,
): Array<{ datasetId: string; sheetName?: string }> {
  if (requested.length) return [...requested]
  const ids = runAnalysisIds.length ? runAnalysisIds : priorAnalysisIds
  return ids.filter(isAlive).map((datasetId) => ({ datasetId, sheetName: titles.get(datasetId) }))
}

/**
 * 纯函数：显式指定了 datasets 时，这场对话里还有哪些分析结果数据集（还没过期的）没被导出。
 * 系统不替模型猜用户想要几份，但必须把"还剩哪几份"摆到它面前，不能静默导出一部分就算完成（规则 12）。
 */
export function findUnexportedAnalysisDatasets(
  analysisIds: readonly string[],
  exportedIds: readonly string[],
  titles: ReadonlyMap<string, string>,
  isAlive: (datasetId: string) => boolean,
): Array<{ datasetId: string; title: string }> {
  const exported = new Set(exportedIds)
  return [...new Set(analysisIds)]
    .filter((id) => !exported.has(id) && isAlive(id))
    .map((datasetId) => ({ datasetId, title: titles.get(datasetId) ?? '' }))
}

/** 数据集来源描述的长度上限：入参里可能带几百个运单号，句柄只需要能认出范围，不需要全文 */
const ORIGIN_MAX_CHARS = 400

/** 数据集标题进的是对话历史里每条消息的溯源行，不能把模型写的整段长问题原样塞进去 */
function truncateTitle(text: string, max = 60): string {
  const oneLine = text.replace(/\s+/g, ' ').trim()
  return oneLine.length > max ? `${oneLine.slice(0, max)}…` : oneLine
}

/** 一步执行的结果备注：循环里据此攒出这一轮的动作记录（见 types.ts 的 ActionRecord） */
type OutcomeNote = { summary: string; failed?: boolean; datasetId?: string }

const ACTION_ARGS_MAX_CHARS = 300

/** 把一个已执行的决策压成动作记录里的 tool + args：只留能认出"做了什么"的信息，大参数截断 */
export function describeActionForRecord(decision: ExecutableDecision): { tool: string; args: string } {
  const clip = (text: string) => truncateTitle(text, ACTION_ARGS_MAX_CHARS)
  switch (decision.action) {
    case 'call_capability':
      return { tool: decision.capabilityId, args: clip(JSON.stringify(decision.rawArgs ?? {})) }
    case 'analyze_dataset':
      return {
        tool: 'analyze_dataset',
        args: clip(`输入=[${decision.datasetIds.join(', ')}]${decision.metricTerms.length ? `，口径=${decision.metricTerms.join('、')}` : ''}；问题：${decision.question}`),
      }
    case 'join_datasets':
      return {
        tool: 'join_datasets',
        args: clip(`${decision.joinType}：左=${decision.leftDatasetId}[${decision.leftKeyFields.join(',')}] 右=${decision.rightDatasetId}[${decision.rightKeyFields.join(',')}]`),
      }
    case 'export_dataset':
      return { tool: 'export_dataset', args: clip(`${decision.label}；数据集=[${decision.datasets.map((d) => d.datasetId).join(', ')}]`) }
  }
}

/**
 * 对外入口：跑完 orchestrator 循环，把这一轮的动作记录一并带出去。动作记录在循环里随执行逐步攒下，
 * 不管循环从哪个出口收尾（含 clarify/unsupported），记录都不会丢——上一轮"做了什么"是下一轮的事实来源。
 */
export async function runAgentOrchestrator(
  messages: ChatMessage[],
  regionCode: string,
  isSuperAdmin: boolean,
  userId: string,
  emit: (notice: AgentRunNotice) => Promise<void>,
  checkPauseRequested: () => Promise<boolean>,
  priorCheckpoint?: { collected: CollectedCapabilityResult[] },
): Promise<AgentRunArtifact> {
  const actions: ActionRecord[] = []
  const outcome = await runOrchestratorLoop(messages, regionCode, isSuperAdmin, userId, emit, checkPauseRequested, priorCheckpoint, actions)
  return { ...outcome, actions }
}

async function runOrchestratorLoop(
  messages: ChatMessage[],
  regionCode: string,
  isSuperAdmin: boolean,
  userId: string,
  emit: (notice: AgentRunNotice) => Promise<void>,
  checkPauseRequested: () => Promise<boolean>,
  priorCheckpoint: { collected: CollectedCapabilityResult[] } | undefined,
  actions: ActionRecord[],
): Promise<OrchestratorOutcome> {
  const capabilities = await listCapabilities()
  const capabilityById = new Map(capabilities.map((c) => [c.id, c]))
  const capabilityIds = new Set(capabilityById.keys())
  const fieldIndex = buildFieldIndex(capabilities)
  let pendingFieldGap: PendingFieldGap | undefined
  /** 本次 run 导出过的文件——覆盖式更新，以最近一次导出为准（同 pendingFieldGap 的约定），
   * 收尾时带出去让聊天消息配一个下载链接 */
  let exportFile: AiExportFile | undefined
  /** 最近一次 export_dataset 调用失败的原因——同样覆盖式更新。composeFinalReport 那一步的模型完全
   * 看不到这里的工具调用过程，没有这个信号的话，用户问了"导出"又没拿到 exportFile，它手里其他数据
   * 看起来又够回答点什么，很容易自己编一句"已经导出好了"来显得完整——这正是要堵的那个口子。 */
  let exportError: string | undefined

  /** 本轮已经调用过的「能力+参数」/「analyze_dataset 的 datasetId+问题」签名——防止模型反复重复调用同一件事，
   * 耗光 MAX_ITERATIONS 预算（见仓库规则 6）却一直没进展 */
  const calledSignatures = new Set<string>()

  // 缓存的是 Promise 而不是结果：同一轮里同一个能力换不同参数并发调两次（ADL 一次、SYD 一次）时，
  // 缓存结果的写法两边都会在"还没写回"的空档里各自打一次库
  const candidatesCache = new Map<string, Promise<Record<string, unknown>>>()
  function loadCandidatesCached(capability: CapabilityDefinition): Promise<Record<string, unknown>> {
    const hit = candidatesCache.get(capability.id)
    if (hit) return hit
    const loading = capability.loadCandidates(regionCode, isSuperAdmin)
    candidatesCache.set(capability.id, loading)
    return loading
  }

  const llm = createAiAnalysisLlm()

  const systemPrompt = buildOrchestratorSystemPrompt(capabilities, regionCode)
  const llmContext = await buildLlmContext(messages, { summarize: summarizeConversation })
  const recentTurns = renderRecentTurns(messages)
  const historyParams = llmContext.history.map((m) => ({ role: m.role, content: m.content }) as ChatCompletionMessageParam)
  // Working Set 放在最新一条用户消息之前（靠近当前问题，抗 lost-in-the-middle），前面的历史前缀保持稳定
  const workingSetParams: ChatCompletionMessageParam[] = llmContext.workingSet ? [{ role: 'system', content: llmContext.workingSet }] : []
  const conversation: ChatCompletionMessageParam[] = [
    { role: 'system', content: systemPrompt },
    ...(priorCheckpoint?.collected.length ? [{ role: 'system', content: buildResumeContextNote(priorCheckpoint.collected) } as ChatCompletionMessageParam] : []),
    ...historyParams.slice(0, -1),
    ...workingSetParams,
    ...historyParams.slice(-1),
  ]

  const collected: CollectedCapabilityResult[] = [...(priorCheckpoint?.collected ?? [])]
  /** 本次 run 登记过的数据集 → 产出它的能力，用于判断某列是不是权威来源（见 capabilityClaims.ts）。
   *  恢复上一轮 checkpoint 时也一起带上：那些数据集可能还在有效期内，能直接当核对依据 */
  /** 本次对话涉及的数据集 id：恢复的 checkpoint + 对话历史溯源里出现过的 + 本轮新登记的。
   *  这里只维护"哪些 id 属于这次对话"（按会话隔离的那一半），"每个数据集产自哪个能力"记在数据集
   *  自己身上，由 runDatasetsOf 现读——两件事分开之后，正常多轮追问不会再丢权威来源标记。 */
  const runDatasetIds = new Set<string>([
    ...(priorCheckpoint?.collected ?? []).map((c) => c.datasetId).filter((id): id is string => Boolean(id)),
    ...messages.flatMap((m) => m.metadata?.datasetIds ?? []),
  ])
  // 生产是多核 cluster：这些数据集可能是在别的 worker 上登记的，先补水到本进程，
  // 后续读取（包括读它们的 provenance）继续走同步路径
  await hydrateDatasets([...runDatasetIds])
  /** 这场对话里已知的数据集 id → 标题：上几轮的从消息溯源里带来，本轮新登记的随回写加进来 */
  const datasetTitles = new Map<string, string>(messages.flatMap((m) => Object.entries(m.metadata?.datasetTitles ?? {})))
  /** 最近一条带分析结果的历史回答，它产出的分析结果数据集——"导出分析数据"默认指这几份 */
  const priorAnalysisIds = [...messages].reverse().find((m) => m.metadata?.analysisDatasetIds?.length)?.metadata?.analysisDatasetIds ?? []
  /** 本轮新分析出来的结果数据集，按产出顺序 */
  const runAnalysisIds: string[] = []
  /**
   * 一个决策执行完的产物。执行本身可以并发（取数是网络 IO、codegen 是一次 LLM 调用），但对共享状态
   * （collected / pendingFieldGap / exportFile…）的回写必须按决策顺序串行做，所以回写收进 apply 闭包，
   * 由主循环按顺序调用——不然同一个问题跑两次，collected 的顺序会随"上游谁先返回"而变，最终报告和
   * 自动配图挑的数据源也跟着变。
   */
  type DecisionOutcome =
    | { kind: 'tool'; toolCallId: string; content: string; apply?: () => void; note: OutcomeNote }
    /** 执行途中用户请求了暂停：由主循环统一收尾，同一批里已经跑完的回写照样保留进 checkpoint */
    | { kind: 'paused' }

  /**
   * 执行一个取数/分析/导出决策，产出要回给模型的那条 tool 结果。同一轮里的多个决策由主循环并发调用
   * 这个函数（见规则 16），所以这里只做"执行 + 算出结果文本"：不往 conversation 里写，也不直接改
   * 共享状态，那两件事由主循环按决策顺序做。
   */
  async function executeDecision(decision: ExecutableDecision): Promise<DecisionOutcome> {
    const toolError = (error: string): DecisionOutcome => ({
      kind: 'tool',
      toolCallId: decision.toolCallId,
      content: JSON.stringify({ error }),
      note: { summary: error, failed: true },
    })

    if (decision.action === 'analyze_dataset') {
      // 同一组数据集换个顺序传不算新调用：排序后再拼签名；用到的口径不同算不同的调用
      const analyzeSignature =
        `analyze_dataset::${[...decision.datasetIds].sort().join('|')}::${[...decision.metricTerms].sort().join('|')}::${decision.question.trim()}`
      if (calledSignatures.has(analyzeSignature)) return toolError(DUPLICATE_CALL_MESSAGE)
      // 指定了口径但表里没有：必须明确报错让模型自纠，不能静默退化成"按问题字面意思自己发明一套算法"
      const unknownTerms = decision.metricTerms.filter((term) => !findGlossaryTerm(term)?.definition)
      if (unknownTerms.length) {
        return toolError(
          `业务术语对照表里没有这些已登记口径：${unknownTerms.map((t) => `"${t}"`).join('、')}。` +
            '要么填表里 hasDefinition 为 true 的术语名，要么不填 metricTerms 按开放式问法处理。',
        )
      }
      calledSignatures.add(analyzeSignature)
      await emit(`正在分析数据（${decision.question}）…`)
      const metrics = decision.metricTerms.map((term) => ({ term, definition: findGlossaryTerm(term)!.definition! }))
      const analyzed = await analyzeDataset(decision.datasetIds, decision.question, emit, metrics)
      // 分析结果本身如果是"一批可比较的记录"（比如按路由码/供应商拆分的统计表），单独登记成一个新数据集——
      // 跟自动配图判断"要不要画图"用的是同一条确定性检测（tryExtractChartableRows）。没有这一步的话，
      // "分析后的数据"永远没有自己的 datasetId，export_dataset 只能导出原始明细，跟用户要的不是一回事。
      const analyzedResult = analyzed.ok ? analyzed.result : undefined
      // sheets 契约优先于 rows：模型按 codeGenReducer 系统提示规则 10 显式拆成多张表时，登记成多表
      // 数据集，export_dataset 会自动按表拆出多个 sheet；没有 sheets 才退回现有的单表 rows 契约。
      const extractedSheets = tryExtractSheets(analyzedResult)
      // 不是只有"像表格"的结果才登记：每一次分析的结果都要有自己的 datasetId，否则用户后面说"导出分析数据"
      // 时，这一项指标的结果在系统里根本不存在（见 extractExportableRows）
      const exportable = extractedSheets ? undefined : extractExportableRows(analyzedResult)
      const resultRows = exportable?.rows
      // rowsLabels 是模型按 codeGenReducer 系统提示规则 9 给这批字段现起的中文短标签（只有写这段代码的
      // 模型自己知道 total/passRate 这类现场起的字段名是什么意思）——登记数据集时带上，导出成文件时才能
      // 生成看得懂的表头（见 datasetExport.ts 的 toCsv），不是事后去猜字段名拼语义。
      // origin 随数据集一起存：下一轮追问时模型凭它认出"这份分析结果是对哪些数据、算的什么"，不用从散文里反推
      const analysisOrigin = truncateTitle(
        `analyze_dataset(输入=[${decision.datasetIds.join(', ')}]${decision.metricTerms.length ? `，口径=${decision.metricTerms.join('、')}` : ''})：${decision.question}`,
        ORIGIN_MAX_CHARS,
      )
      const resultDatasetId = extractedSheets
        ? registerMultiSheetDataset(extractedSheets, undefined, analysisOrigin)
        : resultRows?.length
          ? registerDataset(
              toStringRows(resultRows),
              fillMissingFieldDescriptions(toStringRows(resultRows), exportable?.labels ?? {}),
              { origin: analysisOrigin },
            )
          : undefined
      const resultDatasetHint = resultDatasetId
        ? `这次分析的结果已登记为新数据集 datasetId=${resultDatasetId}` +
          `（跟原始数据集 datasetIds=[${decision.datasetIds.join(', ')}] 是不同的数据）。用户要导出/进一步分析的是这次的分析/统计结果，` +
          '用这个新 datasetId；要导出/分析原始明细，才用原始的那个。' +
          (extractedSheets
            ? ` 这次已经按 ${extractedSheets.length} 张表登记（${extractedSheets.map((s) => s.name).join('、')}），对这个 datasetId 调用 ` +
              'export_dataset 会自动导出成带这几个 sheet 的 xlsx，不需要再额外做什么。'
            : '')
        : undefined
      const hints = [resultDatasetHint].filter((h): h is string => Boolean(h))
      if (analyzed.ok) {
        const analyzedFields = Object.keys((resultDatasetId ? describeDataset(resultDatasetId) : undefined)?.fieldDescriptions ?? {})
        const entry: CollectedCapabilityResult = {
          capabilityId: 'analyzeDataset',
          glossary: {},
          result: { kind: 'content', content: JSON.stringify(analyzed.result), caveats: hints },
          // 只挂这次分析自己的结果数据集。以前没登记成功就退回挂第一份输入的 id，会把原始明细的标题
          // 覆盖成"分析结果"，跨轮溯源就此误导模型
          datasetId: resultDatasetId,
          datasetTitle: truncateTitle(decision.question),
          fields: analyzedFields,
          computedBy: 'codegen',
          generatedCode: analyzed.code,
          metricTerms: decision.metricTerms.length ? decision.metricTerms : undefined,
        }
        return {
          kind: 'tool',
          toolCallId: decision.toolCallId,
          content: wrapUntrustedData({ ok: true, result: analyzed.result, ...(hints.length ? { hint: hints.join(' ') } : {}) }),
          note: { summary: `分析完成${resultDatasetId ? `，结果登记为数据集 ${resultDatasetId}` : ''}`, datasetId: resultDatasetId },
          apply: () => {
            collected.push(entry)
            if (resultDatasetId) {
              runDatasetIds.add(resultDatasetId)
              runAnalysisIds.push(resultDatasetId)
              datasetTitles.set(resultDatasetId, entry.datasetTitle ?? '分析结果')
            }
            pendingFieldGap = undefined // 这次分析没缺字段，说明换了个角度能回答，之前的缺口不再构成阻碍
          },
        }
      }
      const gap: PendingFieldGap | undefined = analyzed.missingFields?.length
        ? {
            missingFields: analyzed.missingFields,
            candidates: analyzed.missingFields.flatMap((field) =>
              findCapabilitiesForField(fieldIndex, field).map((entry) => ({ field, capabilityId: entry.capabilityId, description: entry.description })),
            ),
          }
        : undefined
      return {
        kind: 'tool',
        toolCallId: decision.toolCallId,
        content: wrapUntrustedData({ ok: false, error: analyzed.error }),
        note: { summary: analyzed.error, failed: true },
        apply: gap ? () => void (pendingFieldGap = gap) : undefined, // 覆盖式更新，以最近一次失败为准
      }
    }

    if (decision.action === 'join_datasets') {
      const joinSignature =
        `join_datasets::${decision.leftDatasetId}::${decision.leftKeyFields.join(',')}::` +
        `${decision.rightDatasetId}::${decision.rightKeyFields.join(',')}::${decision.joinType}`
      if (calledSignatures.has(joinSignature)) return toolError(DUPLICATE_CALL_MESSAGE)
      calledSignatures.add(joinSignature)
      await emit('正在合并两份数据集…')
      const leftRows = getDatasetRows(decision.leftDatasetId)
      const leftFieldDescriptions = getDatasetFieldDescriptions(decision.leftDatasetId)
      const rightRows = getDatasetRows(decision.rightDatasetId)
      const rightFieldDescriptions = getDatasetFieldDescriptions(decision.rightDatasetId)
      if (!leftRows || !leftFieldDescriptions || !rightRows || !rightFieldDescriptions) {
        const missing = [
          !leftRows || !leftFieldDescriptions ? `leftDatasetId=${decision.leftDatasetId}` : undefined,
          !rightRows || !rightFieldDescriptions ? `rightDatasetId=${decision.rightDatasetId}` : undefined,
        ].filter((m): m is string => Boolean(m))
        return toolError(`数据集已过期或不存在（${missing.join('、')}），请先重新调用对应的数据源获取数据`)
      }
      const joined = joinDatasetsByKey(
        { rows: leftRows, fieldDescriptions: leftFieldDescriptions },
        decision.leftKeyFields,
        { rows: rightRows, fieldDescriptions: rightFieldDescriptions },
        decision.rightKeyFields,
        decision.joinType,
      )
      if (isJoinError(joined)) return toolError(joined.error)
      // 合并结果不带 provenance：它不再是任何标识的权威来源（inner join 会丢行、1:N 会把左边的行
      // 复制多份），行主键也不再唯一，继续拿它当"核对过的真实值"会把那道校验稀释掉
      const joinedDatasetId = registerDataset(joined.rows, joined.fieldDescriptions, {
        origin: truncateTitle(
          `join_datasets(${decision.joinType})：左=${decision.leftDatasetId}[${decision.leftKeyFields.join(',')}] 右=${decision.rightDatasetId}[${decision.rightKeyFields.join(',')}]`,
          ORIGIN_MAX_CHARS,
        ),
      })
      const renameNote = Object.keys(joined.renamedRightFields).length
        ? `右边以下字段跟左边同名，已改名避免覆盖：${Object.entries(joined.renamedRightFields)
            .map(([from, to]) => `${from}→${to}`)
            .join('、')}。`
        : ''
      // 未匹配数量必须让模型看到（规则 12 失败要可见）：匹配率低往往说明 key 字段选错了，不是真的没有对应数据
      const unmatchedNote =
        joined.leftUnmatchedCount === 0 && joined.rightUnmatchedCount === 0
          ? ''
          : `左边有 ${joined.leftUnmatchedCount} 行没匹配到右边，右边有 ${joined.rightUnmatchedCount} 行没被任何左边行匹配到——` +
            '如果这个数量看起来不正常地高，大概率是 key 字段选错了或者两边值的写法不一致，不是真的没有对应数据。'
      const entry: CollectedCapabilityResult = {
        capabilityId: 'joinDatasets',
        glossary: {},
        result: {
          kind: 'content',
          content: JSON.stringify({ matchedPairCount: joined.matchedPairCount, rowCount: joined.rows.length }),
          caveats: [renameNote, unmatchedNote].filter(Boolean),
        },
        datasetId: joinedDatasetId,
        datasetTitle: '合并数据集（join_datasets 的结果）',
        fields: Object.keys(joined.fieldDescriptions),
        computedBy: 'fn', // join 本身是确定性代码算的，不是模型写的，跟 call_capability 的取数结果同一个标注
      }
      return {
        kind: 'tool',
        toolCallId: decision.toolCallId,
        content: wrapUntrustedData({
          ok: true,
          datasetId: joinedDatasetId,
          rowCount: joined.rows.length,
          matchedPairCount: joined.matchedPairCount,
          leftUnmatchedCount: joined.leftUnmatchedCount,
          rightUnmatchedCount: joined.rightUnmatchedCount,
          hint: `合并结果已登记为新数据集 datasetId=${joinedDatasetId}，对这个 datasetId 调用 analyze_dataset 做后续统计。${renameNote}${unmatchedNote}`,
        }),
        note: { summary: `合并出 ${joined.rows.length} 行（匹配 ${joined.matchedPairCount} 对），登记为数据集 ${joinedDatasetId}`, datasetId: joinedDatasetId },
        apply: () => {
          datasetTitles.set(joinedDatasetId, entry.datasetTitle ?? '合并数据集')
          collected.push(entry)
        },
      }
    }

    if (decision.action === 'export_dataset') {
      // 跟 analyze_dataset/call_capability 同一条 calledSignatures 约定：同一组参数本轮重复调用
      // 直接挡掉，不然模型反复导出同一批数据会在磁盘上堆出一堆重复文件，还白白耗掉迭代预算
      const isAlive = (id: string) => Boolean(describeDataset(id))
      // 没显式指定 = 最近一次回答背后的全部分析结果（系统自己记着，见 resolveExportDatasets）
      const exportTargets = resolveExportDatasets(decision.datasets, runAnalysisIds, priorAnalysisIds, datasetTitles, isAlive)
      if (!exportTargets.length) {
        return toolError('没有可默认导出的分析结果（这场对话里还没有分析产出的数据集，或者已过期）。要导出原始明细或指定的数据集，请显式填 datasets。')
      }
      const exportSignature =
        `export_dataset::${exportTargets.map((d) => `${d.datasetId}@${d.sheetName ?? ''}`).join('|')}::${decision.label}::${decision.filterField ?? ''}::${decision.filterValue ?? ''}`
      if (calledSignatures.has(exportSignature)) return toolError(DUPLICATE_CALL_MESSAGE)
      calledSignatures.add(exportSignature)
      await emit(`正在生成导出文件（${decision.label}）…`)
      const exported = await exportDatasetToFile({
        datasets: exportTargets,
        regionCode,
        label: decision.label,
        filterField: decision.filterField,
        filterValue: decision.filterValue,
      })
      // 结果里只带文件名/行数/链接这几个小字段，不是文件内容本身——跟 analyze_dataset 砍掉 perRow
      // 是同一条原则：模型只需要知道"导出成了、多少行、链接是什么"，不需要也不该看到任何一行数据
      // 只有模型显式挑了数据集才需要提醒"还剩哪几份"；走默认（全部分析结果）时没有剩的
      const leftover =
        exported.ok && decision.datasets.length
          ? findUnexportedAnalysisDatasets(
              runAnalysisIds.length ? runAnalysisIds : priorAnalysisIds,
              exportTargets.map((d) => d.datasetId),
              datasetTitles,
              isAlive,
            )
          : []
      return {
        kind: 'tool',
        toolCallId: decision.toolCallId,
        content: JSON.stringify(
          exported.ok
            ? {
                ok: true,
                filename: exported.exportFile.filename,
                rowCount: exported.exportFile.rowCount,
                ...(leftover.length
                  ? {
                      notExported: leftover,
                      hint:
                        '这场对话里还有上面这些分析结果数据集没有导出。如果用户要的是"分析数据/分析结果"整体（而不是点名某一份），' +
                        '必须把相关的也补上：重新调用一次 export_dataset，datasets 填完整列表（已导出的也要再列上，新文件会替代这次的），' +
                        'label 换一个；用户明确只要某一份就不用管。',
                    }
                  : {}),
              }
            : { ok: false, error: exported.error },
        ),
        note: exported.ok
          ? { summary: `已导出 ${exported.exportFile.filename}（${exported.exportFile.rowCount} 行）` }
          : { summary: exported.error, failed: true },
        apply: () => {
          if (exported.ok) {
            exportFile = exported.exportFile
            exportError = undefined
          } else {
            exportError = exported.error
          }
        },
      }
    }

    // call_capability
    const capability = capabilityById.get(decision.capabilityId)
    if (!capability) return toolError('未知能力')
    // 模型调用了缺口候选名单里的某个能力，认定它在链式调用补数据；调用候选名单之外的能力不解除缺口——
    // 避免"随便调一个不相关的能力"被误判成已经处理了缺口
    const clearsFieldGap = Boolean(pendingFieldGap && candidateCapabilityIds(pendingFieldGap).has(decision.capabilityId))
    const resolvedArgs = resolveDatasetColumnRefs(decision.rawArgs as Record<string, unknown>)
    if (!resolvedArgs.ok) return toolError(resolvedArgs.error)
    const candidates = await loadCandidatesCached(capability)
    const validated = capability.validateParams(resolvedArgs.args, candidates)
    if (!validated.ok) return toolError(validated.error)
    // 标识型入参（站点编码这类）必须来自权威来源能力查出来的真实值，不能由模型猜——有些上游接口
    // 传错不报错、而是静默返回另一批数据，靠提示词说服挡不住，这里是代码级硬约束。
    // 同一轮并发发出来的调用看不到彼此的数据集（runDatasetIds 要等回写才更新），所以"先查站点再取数"
    // 这种有依赖的链路在同一轮里会被这道闸拒掉，模型按错误提示分两轮重发——这是预期行为，见规则 16
    const authoritativeCheck = await verifyAuthoritativeInputs(
      capability,
      validated.params,
      collectAuthoritativeColumns(runDatasetsOf(runDatasetIds), capabilities),
      async (datasetId, field) => getDatasetColumn(datasetId, field),
    )
    if (!authoritativeCheck.ok) return toolError(authoritativeCheck.error)
    const callSignature = `${capability.id}::${JSON.stringify(validated.params)}`
    if (calledSignatures.has(callSignature)) return toolError(DUPLICATE_CALL_MESSAGE)
    calledSignatures.add(callSignature)
    if (await checkPauseRequested()) return { kind: 'paused' }

    // 同一区域短时间内问到过一模一样的「能力+参数」，直接复用结果，不用重新打一遍下游接口
    const cacheKey = buildCapabilityCacheKey(regionCode, isSuperAdmin, callSignature)
    try {
      const cachedFetch = await capabilityResultCache.get(cacheKey)
      let fetched: CapabilityResult
      if (cachedFetch) {
        await emit(`命中缓存，直接复用"${capability.summary ?? capability.description}"的结果…`)
        fetched = cachedFetch
      } else {
        await emit(`正在使用能力：${capability.summary ?? capability.description}`)
        // 这5个能力都有可能把大批量原始行搬进内存，单独限流（跟 JOB_WORKER_CONCURRENCY 分开，
        // 不能让全部并发槛位都在跑大数据集），缓存命中不占用这个名额。
        // 同一轮并发发出多个取数调用时，排队也在这道闸上，不会一次性把内存打满
        const useSlot = isLargeDatasetCapability(capability.id)
        if (useSlot) await acquireLargeDatasetSlot()
        try {
          fetched = await capability.fetch(validated.params, regionCode, isSuperAdmin, userId, emit, checkPauseRequested)
        } finally {
          if (useSlot) releaseLargeDatasetSlot()
        }
        if (isCacheableCapabilityResult(fetched)) await capabilityResultCache.set(cacheKey, fetched)
      }
      if (fetched.kind === 'paused') return { kind: 'paused' }
      if (fetched.kind === 'computed') {
        const entry: CollectedCapabilityResult = { capabilityId: capability.id, glossary: capability.glossary, result: fetched.result, computedBy: 'fn' }
        return {
          kind: 'tool',
          toolCallId: decision.toolCallId,
          content: wrapUntrustedData(fetched.result),
          note: { summary: '直接得到已计算好的结果' },
          apply: () => {
            if (clearsFieldGap) pendingFieldGap = undefined
            collected.push(entry)
          },
        }
      }
      // 注意：存进 registerDataset 的必须是未裁剪的全量 rows——这批数据后面会原样喂给 vm 沙箱做真实统计
      // 计算（见 analyzeDataset/codeGenReducer），裁剪字段长度会让涉及这些字段的计算结果悄悄算错，
      // 且不会有任何 caveat 提示。裁剪只能加在"展示给模型看的样例"这一层，下面单独对 sampleRows 处理。
      const datasetId = registerDataset(fetched.rows, fetched.fieldDescriptions, {
        provenance: { producedBy: capability.id },
        origin: truncateTitle(`${capability.id}(${JSON.stringify(validated.params)})`, ORIGIN_MAX_CHARS),
      })
      const description = describeDataset(datasetId)
      // 不管模型后面有没有调用 analyze_dataset，这条数据集本身必须先留一份"摘要"进 collected——
      // 否则模型只是看了样例就直接 finish_answer（小批量查询常见：样例就是全部数据，模型会
      // 觉得"已经够了"不再调 analyze_dataset），收尾写报告时 collected 是空的，composeFinalReport
      // 会错误地回答"没有查到任何数据"，明明数据就在模型自己看到的样例里。
      const caveats = [...(fetched.notes ?? [])]
      if (description && fetched.rows.length > description.sampleRows.length) {
        caveats.push(`共 ${fetched.rows.length} 条记录，下面只是样例，完整统计请对 datasetId=${datasetId} 调用 analyze_dataset`)
      }
      const sanitizedSampleRows = (description?.sampleRows ?? []).map(sanitizeBusinessRow)
      const entry: CollectedCapabilityResult = {
        capabilityId: capability.id,
        glossary: capability.glossary,
        result: { kind: 'content', content: JSON.stringify(sanitizedSampleRows), caveats },
        datasetId,
        datasetTitle: `原始明细：${capability.summary ?? capability.description}`,
        fields: Object.keys(description?.fieldDescriptions ?? {}),
        computedBy: 'fn',
      }
      return {
        kind: 'tool',
        toolCallId: decision.toolCallId,
        content: wrapUntrustedData(description ? { ...description, sampleRows: sanitizedSampleRows } : description),
        note: { summary: `取到 ${fetched.rows.length} 行，登记为数据集 ${datasetId}`, datasetId },
        apply: () => {
          if (clearsFieldGap) pendingFieldGap = undefined
          runDatasetIds.add(datasetId)
          datasetTitles.set(datasetId, entry.datasetTitle ?? '原始明细')
          collected.push(entry)
        },
      }
    } catch (err) {
      if (!(err instanceof DatasetTooLargeError)) throw err
      // 查询太大：拒绝 + 明确提示，不做任何截断（规则12 Fail visibly）——截断会让统计结果悄悄算错
      return toolError(err.message)
    }
  }

  const budget = createRunBudget()
  let usedTokens = 0

  for (
    let iteration = 0;
    iteration < budget.maxIterations && Date.now() < budget.deadlineAt && usedTokens < budget.maxTotalTokens;
    iteration += 1
  ) {
    if (await checkPauseRequested()) return { status: 'paused', summary: buildPausedSummary(collected), collected }

    const toolSchemas = await buildOrchestratorToolSchemas(capabilities, loadCandidatesCached)
    if (iteration === 0) logPromptSizeTelemetry(capabilities, systemPrompt, toolSchemas)

    // tool_choice: 'required' 不是可选的——实测发现模型拿到足够信息后会倾向直接用大段文字回答、
    // 不调用任何 function，这种"没调工具"的回复会被当成 clarify（见 resolveOrchestratorDecision），
    // 一个本该是 status:'done' 的完整答案就被错误标成"待澄清"，results 也丢了，而且完全跳过了
    // composeFinalReport 那条"不允许自己计算数字"的硬规则。强制每轮必须调用一个工具（包括 finish_answer）
    // 从根上堵住这条路，不能只靠 prompt 里写"要调用 finish_answer"去说服模型。
    const completion = await createAiAnalysisCompletion(llm, {
      temperature: 0.2,
      max_tokens: budget.maxTokensPerCall,
      tools: toolSchemas,
      tool_choice: 'required',
      messages: conversation,
    })
    usedTokens += completion.usage?.total_tokens ?? 0
    console.log('[aiAnalysis.tokens]', JSON.stringify({ iteration, callTokens: completion.usage?.total_tokens ?? 0, usedTokens }))
    const message = completion.choices[0]?.message
    const decisions = resolveOrchestratorDecisions(message, capabilityIds)

    // 收尾动作没有"执行"这一步，它本身就是这一轮的结论，所以只在"这一轮就发了它一个"时才认——
    // 跟取数调用混在同一轮是抢跑（结果还没看到），下面统一拒掉让模型下一轮重新决定
    const soleDecision = decisions.length === 1 ? decisions[0] : undefined
    if (soleDecision?.action === 'clarify') return { status: 'clarify', question: soleDecision.question }
    if (soleDecision?.action === 'ask_user') return { status: 'clarify', question: soleDecision.question }
    if (soleDecision?.action === 'report_unsupported') return { status: 'unsupported', message: buildUnsupportedMessage(soleDecision.reason, capabilities) }
    if (soleDecision?.action === 'direct_reply') return { status: 'done', report: soleDecision.reply, results: [] }
    if (soleDecision?.action === 'finish_answer') {
      const veto = evaluateFieldGapVeto(pendingFieldGap, soleDecision)
      if (!veto.veto) {
        // 要不要配图、配什么图，不是模型在这里要决定的事——完全由 collected 的数据形状决定
        // （见 autoVisualize.ts 顶部注释），跟 composeFinalReport 一样是收尾时自动触发的确定性步骤。
        const question = lastUserQuestion(messages)
        const results = annotateComputedBy(collected)
        const chartableRows = pickChartableRows(results)
        const [report, visualization] = await Promise.all([
          composeFinalReport(results, question, false, Boolean(chartableRows), exportFile, exportError, recentTurns),
          chartableRows ? generateVisualization(chartableRows, question, emit) : Promise.resolve(undefined),
        ])
        return { status: 'done', report, results, visualization, exportFile }
      }
      if (message) conversation.push(message as ChatCompletionMessageParam)
      conversation.push({ role: 'tool', tool_call_id: soleDecision.toolCallId, content: JSON.stringify({ error: veto.message }) })
      continue
    }

    // 还要继续：把大脑这轮的 assistant 消息（含全部 tool_calls）原样放回对话。
    // 下面每个 tool_call 都必须配一条 tool 结果，否则下一轮请求会因为"有 tool_call 没对应结果"被 API 拒绝
    if (message) conversation.push(message as ChatCompletionMessageParam)

    // 已落盘的大数据集在堆里只按空闲 3 分钟留存：一次 run 可能因为别的取数跑了十几分钟，期间没人读它就被清出堆，
    // 而下面这些执行分支里有同步读取（join 取 rows、$datasetColumn、权威来源 provenance、导出）读不到会当成"不存在"。
    // 每轮执行前补一次：数据集还在堆里时只是续命（零 IO），被清出去了就从盘补水
    await hydrateDatasets([...runDatasetIds])

    const { executable, rejections } = triageDecisions(decisions)
    /** tool_call id → 回给模型的那条 tool 结果（已序列化）：先放回绝掉的，执行完再放执行结果 */
    const toolResults = new Map<string, string>(rejections.map((r) => [r.toolCallId, JSON.stringify({ error: r.error })]))

    if (executable.length > 1) await emit(`本轮并行执行 ${executable.length} 个调用…`)
    const outcomes = await Promise.all(executable.map(executeDecision))
    // 回写按决策顺序，不按谁先返回（见 DecisionOutcome 的注释）；暂停也要等这一批的回写落完再收尾，
    // 不然已经跑完的取数结果不会进 checkpoint，用户继续问时又得重查一遍
    for (const outcome of outcomes) if (outcome.kind === 'tool') outcome.apply?.()
    outcomes.forEach((outcome, i) => {
      if (outcome.kind !== 'tool') return
      // "本轮已执行过"是调度层的噪音，不是这一轮真做过/失败过的事，别留进跨轮记录误导下一轮
      if (outcome.note.summary === DUPLICATE_CALL_MESSAGE) return
      const { tool, args } = describeActionForRecord(executable[i]!)
      actions.push({ tool, args, ...outcome.note })
    })
    if (outcomes.some((outcome) => outcome.kind === 'paused')) return { status: 'paused', summary: buildPausedSummary(collected), collected }
    for (const outcome of outcomes) if (outcome.kind === 'tool') toolResults.set(outcome.toolCallId, outcome.content)
    // tool 结果按 tool_calls 的原顺序回写，跟上面谁先执行完无关
    for (const toolCall of message?.tool_calls ?? []) {
      conversation.push({
        role: 'tool',
        tool_call_id: toolCall.id,
        content: toolResults.get(toolCall.id) ?? JSON.stringify({ error: '这个调用本轮没有执行，需要的话下一轮再调' }),
      })
    }
  }

  // 硬上限：强制收尾，caveat 明确提示可能不完整（规则 6/12：失败要可见，不能静默截断）。
  // export_dataset 不往 collected 塞数据，collected 空不代表这轮什么都没做成——导出可能已经成功了
  if (!collected.length) {
    const report = exportFile
      ? `已经把这批数据导出好了（${exportFile.filename}，共 ${exportFile.rowCount} 行），可以点击下方的下载链接获取；` +
        '这个问题涉及的信息比较多，剩下的分析没能在限定的调用次数内查全，换个更具体的问法再试一次。'
      : exportError
        ? `导出失败了：${exportError}`
        : '这个问题涉及的信息比较多，没能在限定的调用次数内查全，换个更具体的问法再试一次。'
    return { status: 'done', report, results: collected, exportFile }
  }
  const question = lastUserQuestion(messages)
  const results = annotateComputedBy(collected)
  const chartableRows = pickChartableRows(results)
  const [report, visualization] = await Promise.all([
    composeFinalReport(results, question, true, Boolean(chartableRows), exportFile, exportError, recentTurns),
    chartableRows ? generateVisualization(chartableRows, question, emit) : Promise.resolve(undefined),
  ])
  return { status: 'done', report, results, visualization, exportFile }
}
