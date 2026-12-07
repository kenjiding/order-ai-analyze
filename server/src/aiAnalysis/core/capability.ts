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
 * 语义类型：跨能力识别"这两个字段/参数说的是同一种东西"的标识，例如 'station.code'、'waybill.no'。
 * 故意是开放字符串而不是封闭联合——封闭联合意味着每加一个新实体域都要回来改这个文件，
 * 就破坏了"加一个能力只加一个文件"。写错字（'stationCode' vs 'station.code'）由
 * capabilityClaims.ts 的完整性校验兜住：找不到权威来源的语义类型会直接让测试失败。
 *
 * 命名按**业务概念**，不要用能力 id（写 'dispatch.sla24h' 而不是 'dispatch24h.xxx'）：
 * 类型是概念的名字，能力只是它当前的实现者，以后换实现/拆能力，类型名不该跟着变。
 */
export type SemanticType = string

/**
 * 字段在这个能力里扮演的角色——决定它在链式调用里能不能当"真正该用的那个来源"。
 * 多个能力返回同名字段是常态（站点编码在 stationQuery 是全集、在 dispatch24h 是子集、
 * 在运单数据集里只是某条记录的属性），光靠字段名和中文含义分不出来，必须显式声明。
 */
export type FieldRole =
  /** 权威来源：这个标识的全集/真值来自这里。只有它能当 providedBy 的解析器、当入参校验的依据 */
  | 'authoritative'
  /** 结果属性：数据集里携带的属性值，可用于过滤/对齐，不是全集也不是解析源 */
  | 'attribute'
  /** 可用于跨数据集对齐的键（配合 datasetColumnRef 的 $datasetColumn 机制） */
  | 'key'

/**
 * 这里刻意**没有** 'officialMetric' / 'derived' 这对角色。它们原本表达的是"这个指标的权威口径在哪个
 * 能力里、哪个是简化口径"——那是"每个指标枚举一个能力"的思路。现在指标口径登记在
 * core/businessGlossary.ts，由模型按口径现场算，"这个数字是代码算的还是模型算的"由
 * CollectedCapabilityResult.computedBy 表达，不需要在字段角色里再来一套。
 */
export type FieldClaim = {
  /** 产出里的字段名。注意这里只描述**产出字段**——入参候选名单的边界属于 InputClaim.candidateScopeNote */
  readonly field: string
  readonly type: SemanticType
  readonly role: FieldRole
}

export type InputClaim = {
  readonly param: string
  readonly type: SemanticType
  /** 这个入参拿不到可靠值时该先调哪个能力；只能指向该语义类型的 authoritative 来源 */
  readonly providedBy?: readonly string[]
  /**
   * true 表示这个入参的值必须来自权威来源（经由数据集列），模型自己猜一个值会被拒绝。
   * 用于"传错了上游接口不报错、而是静默返回另一批数据"这类静默错误场景。
   */
  readonly mustComeFromAuthoritativeSource?: boolean
  /**
   * 这个入参有自己的候选名单、而且那份名单只是该语义类型全集的**受限子集**时，在这里写清边界。
   * 会原样进系统提示词——目的是防止模型拿这份子集反推"这个值不存在/查不了"
   * （例如派签结算只收录接入了结算配置的站点，没接入的站点照样能用别的能力查到）。
   */
  readonly candidateScopeNote?: string
}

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
  /**
   * 这个能力产出里"参与链式调用判断"的那几个字段的角色声明——不是给全部字段都写一遍。
   * 属性类字段（收件人、重量、时间戳…）不参与链路选择，不用声明，它们的含义由 availableFields 给。
   * 这里声明的是：哪个字段是某个标识的权威来源、哪个只是受限子集、哪个指标是官方口径、哪个是简化口径。
   */
  readonly claims?: readonly FieldClaim[]
  /** 入参的语义类型与解析来源：把"调这个能力前要先调那个能力"从系统提示词的 prose 变成声明 */
  readonly inputClaims?: readonly InputClaim[]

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
  /** 这份数据集"是什么"的一句话说明（取数能力的简介 / 这次分析问的问题）——跨轮溯源时模型靠它在
   *  好几份数据集里认出用户说的"分析数据"指哪几份，只靠字段名分不清（几张分析结果表的字段往往很像） */
  datasetTitle?: string
  /**
   * 这个数字是怎么来的：'fn' = 代码算的（能力自己的实现），'codegen' = 模型现场写代码在沙箱里算的
   * （代码里调用的已登记口径函数，判定本身仍是确定性实现，见 metricTerms）。
   * 报告/前端据此区分"对账口径"和"现算口径"，用户才知道哪些数字能直接拿去用。
   * 以后要接数值校验，校验结论也挂在这一层（而不是再开一套并行的标记）。
   */
  computedBy?: 'fn' | 'codegen'
  /** computedBy: 'codegen' 时，实际算出这个结果的那段代码——留档用于审阅/复现/比对 */
  generatedCode?: string
  /** 这次分析用到了口径登记表里的哪几条（结构化，不是藏在自然语言问题里）——以后做校验要靠它定位规则 */
  metricTerms?: string[]
}
