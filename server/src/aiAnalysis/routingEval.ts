import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions'
import { createAiAnalysisCompletion, createAiAnalysisLlm } from './llmClient'
import { buildOrchestratorSystemPrompt, buildOrchestratorToolSchemas, resolveOrchestratorDecisions } from './core/orchestrator'
import { listCapabilities } from './toolRegistry'
import type { CapabilityDefinition } from './core/capability'

/**
 * 路由回归评测集——用 `npm run eval:ai-routing` 跑。
 *
 * 为什么必须有这东西：仓库里其它测试全是纯函数级的，没有任何"这个问法该调哪个能力"的行为回归。
 * 能力数要涨到 20-30+，加第 10 个能力的时候，第 3 个能力的路由完全可能静默变差而没人发现；
 * 没有这套用例，"扩展没有伤到泛化"就是一句无法验证的断言。
 *
 * 只断言路由决策（第一步选了哪个工具），不断言最终文字——文字每次都会不一样，而路由是确定该怎样的。
 * 刻意不叫 *.test.ts：它要真的打模型、花钱、依赖 AI 分析的 LLM key，不能混进 npm run test:ai-analysis
 * 那套离线单测里（那个脚本现在是按 glob 收文件的）。
 *
 * 新增能力时必须同时往 ROUTING_CASES 里加一条它自己的代表问法——否则这个能力的路由永远没人盯着。
 */

export type RoutingCase = {
  question: string
  /** 第一步允许选的工具（能力 id，或 ask_user/report_unsupported/direct_reply 这类流程工具名） */
  expectOneOf: string[]
  /** 第一步绝对不能选的工具——同名字段/相近口径的能力互相串台就靠这个盯住 */
  mustNotCall?: string[]
  /** 这条用例在测什么，失败时打出来方便定位 */
  intent: string
}

export const ROUTING_CASES: RoutingCase[] = [
  {
    question: 'ADL 站点这周 24H 派签达标率多少？',
    expectOneOf: ['stationQuery', 'centerWaybillQuery'],
    mustNotCall: ['report_unsupported', 'inboundScanQuery'],
    intent:
      '指标口径不再枚举成能力：24H 派签登记在业务术语表里，先取明细（按时间范围查要先核对站点编码）' +
      '再用 analyze_dataset 带 metricTerms 按口径算；绝不能因为"没有专门的达标率能力"就判不支持。' +
      '必须走 centerWaybillQuery 而不是更便宜的 inboundScanQuery——这条口径要用签收时间，入站扫描记录里没有',
  },
  {
    question: '上周 ADL 站点到件的运单，5D 时效达标率多少？',
    expectOneOf: ['stationQuery', 'centerWaybillQuery'],
    mustNotCall: ['report_unsupported', 'inboundScanQuery'],
    intent: '5D 没有现成字段、也没有现成能力，只有口径——这条专门盯住"口径化之后泛化没丢"，且不能被 inboundScanQuery 听起来相关而带偏',
  },
  {
    question: '帮我查一下运单 CNAU1234567890 现在到哪了、是谁在派',
    expectOneOf: ['centerWaybillQuery'],
    intent: '单号级明细走 centerWaybillQuery',
  },
  {
    question: '上周 ADL 站点到件的运单里，商家上传重量超过 5kg 的有多少单？',
    expectOneOf: ['stationQuery', 'centerWaybillQuery'],
    mustNotCall: ['report_unsupported'],
    intent: '重量字段在 availableFields 里，不能判定不支持；按时间范围查要先核对站点编码',
  },
  {
    question: '我们系统里都有哪些站点？',
    expectOneOf: ['stationQuery'],
    intent: '站点清单走权威来源 stationQuery',
  },
  {
    question: 'SYD 站点滞留 3 到 6 天的单有多少？',
    expectOneOf: ['stationQuery', 'stagnantWaybill'],
    intent: '催派口径的滞留走 stagnantWaybill，站点编码要先核对',
  },
  {
    question: 'ADL 站点在仓超过 15 天没处理完的长尾单有哪些？',
    expectOneOf: ['stationQuery', 'longTailOrders'],
    intent: '长尾单走 longTailOrders',
  },
  {
    question: '帮我查一下阿德莱德中心最近3天的入站数据，操作人都是谁',
    expectOneOf: ['stationQuery', 'inboundScanQuery'],
    mustNotCall: ['report_unsupported', 'centerWaybillQuery'],
    intent:
      '"阿德莱德的数据"要能映射到 Adelaide Center 这个站点的入站数据，站点编码先核对；操作人字段只涉及入站扫描本身，' +
      '应该走更便宜的 inboundScanQuery，不该为了这个绕一圈运单详情导出',
  },
  {
    question: '帮我查一下全澳过去两周的入站数据，按商家归属汇总一下',
    expectOneOf: ['stationQuery', 'inboundScanQuery'],
    mustNotCall: ['report_unsupported', 'centerWaybillQuery'],
    intent:
      '"全澳"要能理解成 5 个中心站点的合集，且按时间范围查一次最多 7 天——不能因为跨度大/涉及多站点就判不支持；' +
      '商家归属（clientCodeBrand）入站扫描数据自己就有，应该走 inboundScanQuery',
  },
  {
    question: 'ADL 站点昨天入站的本地件有多少单？',
    expectOneOf: ['stationQuery', 'inboundScanQuery'],
    mustNotCall: ['report_unsupported', 'centerWaybillQuery'],
    intent: '本地件数量靠 clientCodeBrand 就能答，入站扫描数据自己够用，不需要运单详情——这是本次新增这个能力要解决的典型场景',
  },
  {
    question: 'ADL 站点上个月库外丢包有哪些？',
    expectOneOf: ['stationQuery', 'packageLossQuery'],
    mustNotCall: ['report_unsupported', 'longTailOrders', 'stagnantWaybill', 'centerWaybillQuery'],
    intent: '已完结定责的丢包走 packageLossQuery，不能串到长尾/滞留这类在仓库存能力',
  },
  {
    question: 'ADL 站点上周的丢包率是多少？',
    expectOneOf: ['stationQuery', 'packageLossQuery', 'inboundScanQuery'],
    mustNotCall: ['report_unsupported'],
    intent: '丢包率是登记口径：分子丢包查询、分母入站扫描，不能因为没有"丢包率能力"就判不支持',
  },
  {
    question: '有哪些供应商还没配置推送？',
    expectOneOf: ['supplierConfig'],
    intent: '供应商配置信息走 supplierConfig，不是运单明细',
  },
  {
    question: '明天墨尔本天气怎么样？',
    expectOneOf: ['report_unsupported', 'direct_reply'],
    mustNotCall: ['centerWaybillQuery', 'stationQuery'],
    intent: '系统里压根没有的东西要老实说不支持，不能瞎调能力',
  },
  {
    question: '你好，你是哪个 AI？',
    expectOneOf: ['direct_reply'],
    mustNotCall: ['report_unsupported'],
    intent: '闲聊走 direct_reply，不要把能力列表甩给用户',
  },
]

/**
 * 评测只关心"模型会选哪个工具"，所以候选名单用假数据，不连数据库——
 * 候选名单只影响 schema 里的 enum，不影响该不该选这个能力。
 * 现在所有取数能力的 loadCandidates 都是空实现（唯一带候选名单的 dispatch24h 已退役），
 * 这张表留着是为了以后真有能力需要候选名单时，评测不用连数据库。
 */
const FAKE_CANDIDATES: Record<string, Record<string, unknown>> = {}

async function fakeLoadCandidates(capability: CapabilityDefinition): Promise<Record<string, unknown>> {
  return FAKE_CANDIDATES[capability.id] ?? {}
}

export type RoutingEvalResult = { case: RoutingCase; picked: string; pass: boolean; reason?: string }

/**
 * 多步路由评测——跟上面 ROUTING_CASES 的区别：那套只打一次模型、只断言第一步选了哪个工具；
 * 真正的复合问题（先核对站点再取明细再按口径算、或者要把两个不同能力的数据按 routeCode 对齐）
 * 需要模型连续走完好几步才算对，第一步选对了不代表后面不会半途而废（比如拿到小数据集就直接
 * finish_answer，或者该组合第二个能力却没组合）。这个补上"走完整条链路"这一段，不是重复造轮子。
 *
 * 不接 registerDataset/analyzeDataset 真实实现（那需要真实数据、沙箱执行，跟"路由评测不碰真实
 * 数据"的原则冲突），每一步工具调用都回一个按该能力 claims/availableFields 现起的假数据，只够让
 * 模型往下走一步、暴露出"它想不想调下一个能力"，不验证数值对不对——数值正确性有 metricEval 盯着。
 */
export type MultiStepRoutingCase = {
  question: string
  /** 完整调用序列里必须出现过的能力 id，不要求只出现一次；不关心调没调过哪个能力（比如只校验
   * 收尾动作的负向用例）就不填 */
  mustCallAll?: string[]
  /** 整条链路里绝对不能出现的能力 */
  mustNotCall?: string[]
  /** [a, b] 表示 a 必须先于 b 出现在调用序列里（比如先核对站点、再按站点查明细） */
  mustCallBefore?: Array<[string, string]>
  /** 这条链路必须调用过 analyze_dataset（比如要按登记口径现场算，不能只看样例就收尾） */
  requireAnalyzeDataset?: boolean
  /** 这几个能力里至少调用过一个就算过——有些需求有不止一条同样合法的取数路径（比如要运单的
   * routeCode，centerWaybillQuery/inboundScanQuery 都带这个字段），不该把测试写死成只认一条路 */
  requireAnyOf?: string[]
  /** 整条链路必须以这几个流程动作之一收尾（比如确认"真的没有能力覆盖"时必须 report_unsupported/
   * ask_user，不能 finish_answer 编一个数字）——跟 mustCallAll 反过来，断言的是"该停的时候有没有停" */
  requireFinalAction?: string[]
  /**
   * 问法里点名的实体，按权威来源语义类型（比如 station.code）给的假值——权威来源能力（比如
   * stationQuery）返回的假数据集必须让模型找到跟问题对得上号的那一行，它才会放心把这个值当真实
   * 站点编码继续往下传；给的是"示例-xxx"这种占位字符串，模型找不到匹配只能老实反问（这正是
   * verifyAuthoritativeInputs 想要的严谨），不是这个评测想测的东西，所以要在假数据这一步就把
   * "问的是哪个实体"对上号，不代表真实业务里站点编码真的叫这个。
   */
  fakeAuthoritativeValues?: Partial<Record<string, { value: string; label: string }>>
  intent: string
}

const ADL_FAKE_STATION = { value: 'ADL', label: '阿德莱德中心（Adelaide Center）/ADL DS' }
const SYD_FAKE_STATION = { value: 'SYD', label: '悉尼中心（Sydney Center）' }

export const MULTI_STEP_ROUTING_CASES: MultiStepRoutingCase[] = [
  {
    question: 'ADL 站点这周 24H 派签达标率多少？',
    mustCallAll: ['stationQuery', 'centerWaybillQuery'],
    mustNotCall: ['inboundScanQuery'],
    mustCallBefore: [['stationQuery', 'centerWaybillQuery']],
    requireAnalyzeDataset: true,
    fakeAuthoritativeValues: { 'station.code': ADL_FAKE_STATION },
    intent:
      '验证"核对站点→按时间范围取明细→按登记口径现场算"这条三步链路真的会走完，不是只验证第一步选对了' +
      '就当作整条链路都对；且不能被更便宜的 inboundScanQuery 带偏——这条口径要用签收时间，那边没有',
  },
  {
    question: '阿德莱德中心最近3天的入站数据，本地件占比多少？',
    mustCallAll: ['stationQuery', 'inboundScanQuery'],
    mustNotCall: ['centerWaybillQuery'],
    mustCallBefore: [['stationQuery', 'inboundScanQuery']],
    requireAnalyzeDataset: true,
    fakeAuthoritativeValues: { 'station.code': ADL_FAKE_STATION },
    intent:
      '验证选了更便宜的 inboundScanQuery 之后，这个选择在走到"算占比"这一步依然保持住，不会半途又' +
      '忍不住去调更贵的 centerWaybillQuery——第一步选对不代表全链路都对',
  },
  {
    question: 'ADL 站点这周到件的运单里，哪些供应商还没配置推送？',
    mustCallAll: ['stationQuery', 'supplierConfig'],
    // 要运单的 routeCode 本身有两条同样合法的路：centerWaybillQuery（完整详情）或更便宜的
    // inboundScanQuery（它也声明了 routeCode 这个 key）——写死只认前者只会测出"评测自己想当然"，
    // 不是真的路由错误；模型选更便宜的那条反而是本次新增能力想要的效果
    requireAnyOf: ['centerWaybillQuery', 'inboundScanQuery'],
    fakeAuthoritativeValues: { 'station.code': ADL_FAKE_STATION },
    intent:
      '验证真正跨两个不同数据能力的组合会不会发生——运单明细的 routeCode 和供应商配置的 routeCode 是' +
      '同一个语义类型，claims 表里声明了这条对齐链路，这条用例就是要确认模型真的会走两步去分别取数，' +
      '不是只调一个就直接编答案',
  },
  {
    question: '我们系统里都有哪些站点？',
    mustCallAll: ['stationQuery'],
    mustNotCall: ['centerWaybillQuery', 'inboundScanQuery', 'stagnantWaybill', 'longTailOrders', 'supplierConfig'],
    intent:
      '反向用例：简单的单能力问题不该因为系统里能力变多了、链式能力变强了，就开始画蛇添足地多调几个不相关的能力',
  },
  {
    question: 'SYD 站点滞留超过7天的运单，这些运单对应的供应商都配置飞书推送了吗？',
    mustCallAll: ['stationQuery', 'stagnantWaybill', 'centerWaybillQuery', 'supplierConfig'],
    mustCallBefore: [
      ['stationQuery', 'stagnantWaybill'],
      ['stagnantWaybill', 'centerWaybillQuery'],
    ],
    fakeAuthoritativeValues: { 'station.code': SYD_FAKE_STATION },
    intent:
      '这是本次要补的核心场景：stagnantWaybill 自己回答不了这个问题——它只有 waybillNo，没有 routeCode，' +
      '必须先拿它查到的 waybillNo 去 centerWaybillQuery 换出 routeCode，再拿 routeCode 去 supplierConfig ' +
      '核对推送配置，三个能力缺一个都凑不出答案。验证的是"单个工具不够时，模型会不会主动从别的工具组合" ' +
      '这件事本身，不是前面几条已经测过的"按站点编码核对"或"按同一个 key 对齐两个数据集"',
  },
  {
    question: 'SYD 站点滞留的运单，总共的保价金额是多少？',
    requireFinalAction: ['report_unsupported', 'ask_user'],
    fakeAuthoritativeValues: { 'station.code': SYD_FAKE_STATION },
    intent:
      '反向用例：保价金额这个字段在任何一个能力的 availableFields 里都不存在，组合能力变强之后不该' +
      '因为"反正总有办法凑"就瞎编一个数字出来——这是"真的不支持"该怎么收尾的负向校验，不是漏测了某个字段',
  },
]

/** 按能力自己声明的 claims 现一个看得出语义的假值，好让模型能把它原样抄进下一步调用的参数里——
 * 不认识任何具体能力 id，只认 claims 里的 type，新增能力自动适用。权威来源字段（role: 'authoritative'）
 * 优先用这条用例自己给的 fakeAuthoritativeValues（模型要在里面认出问题点名的实体才敢往下传），
 * 没给就退回通用占位值。 */
function fakeValueForField(
  capability: CapabilityDefinition,
  field: string,
  fakeAuthoritativeValues: MultiStepRoutingCase['fakeAuthoritativeValues'],
): string {
  const claim = capability.claims?.find((c) => c.field === field)
  if (claim?.role === 'authoritative') {
    const fake = fakeAuthoritativeValues?.[claim.type]
    if (fake) return fake.value
  }
  if (claim?.type === 'station.code') return 'TESTSTATION01'
  if (claim?.type === 'waybill.no') return 'TESTWB000001'
  if (claim?.type === 'route.code') return 'TESTROUTE01'
  return `示例-${field}`
}

/**
 * 假装调用了一次这个能力：回一个形状像真实 tool 结果的假数据集样例，只够模型往下推一步决策，
 * 不接真实取数（那需要真实 token/数据库，路由评测不该依赖这些）。
 * 没有 claims 声明的普通属性字段（比如 stationQuery 的 label）认不出语义类型，但如果这个能力
 * 恰好也有一个权威字段用了 fakeAuthoritativeValues，就把同一条假值的 label 一起填进去——
 * 不然模型只看到裸的站点编码、没有名称，没法把"阿德莱德"这种问法跟它对上号。
 */
function fakeCapabilityToolResult(
  capability: CapabilityDefinition,
  fakeDatasetId: string,
  fakeAuthoritativeValues: MultiStepRoutingCase['fakeAuthoritativeValues'],
): unknown {
  const fields = Object.keys(capability.availableFields ?? {})
  if (!fields.length) return { ok: true, result: { kind: 'content', content: '示例结果' } }
  const matchedFake = capability.claims?.find((c) => c.role === 'authoritative' && fakeAuthoritativeValues?.[c.type])
  const matchedLabel = matchedFake ? fakeAuthoritativeValues?.[matchedFake.type]?.label : undefined
  const sampleRow = Object.fromEntries(
    fields.map((field) => [field, matchedLabel && field === 'label' ? matchedLabel : fakeValueForField(capability, field, fakeAuthoritativeValues)]),
  )
  return { datasetId: fakeDatasetId, rowCount: 1, sampleRows: [sampleRow], fieldDescriptions: capability.availableFields }
}

const MAX_MULTI_STEP_ITERATIONS = 8

export type MultiStepRoutingEvalResult = { case: MultiStepRoutingCase; actions: string[]; pass: boolean; reasons: string[] }

export async function runMultiStepRoutingEval(): Promise<MultiStepRoutingEvalResult[]> {
  const llm = createAiAnalysisLlm()
  const capabilities = await listCapabilities()
  const capabilityById = new Map(capabilities.map((c) => [c.id, c]))
  const capabilityIds = new Set(capabilityById.keys())
  const systemPrompt = buildOrchestratorSystemPrompt(capabilities)
  const tools = await buildOrchestratorToolSchemas(capabilities, fakeLoadCandidates)

  const results: MultiStepRoutingEvalResult[] = []
  for (const testCase of MULTI_STEP_ROUTING_CASES) {
    const conversation: ChatCompletionMessageParam[] = [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: testCase.question },
    ]
    const actions: string[] = []
    let datasetCounter = 0
    let finished = false

    for (let step = 0; step < MAX_MULTI_STEP_ITERATIONS; step += 1) {
      const completion = await createAiAnalysisCompletion(llm, {
        temperature: 0.2,
        max_tokens: 2048,
        tools,
        tool_choice: 'required',
        messages: conversation,
      })
      const message = completion.choices[0]?.message
      const decisions = resolveOrchestratorDecisions(message, capabilityIds)

      // 跟线上 orchestrator 同一条约定（见 ORCHESTRATOR_RULES 规则 16）：一轮可以有多个 tool_calls，
      // 每一个都要记进 actions、也都必须回一条 tool 结果，少一条下一轮请求就会被 API 直接拒绝（400）。
      // 收尾动作只认"这一轮就它一个"，混在取数调用里的按线上同样的方式拒掉——评测必须跟线上同一套
      // 调度规则，否则测出来的链路跟真实跑的不是一回事。
      const sole = decisions.length === 1 ? decisions[0] : undefined
      if (sole && sole.action !== 'call_capability' && sole.action !== 'analyze_dataset' && sole.action !== 'export_dataset' && sole.action !== 'join_datasets') {
        // finish_answer / ask_user / report_unsupported / direct_reply / clarify：链路到此为止
        actions.push(`stop:${sole.action}`)
        finished = true
        break
      }

      if (message) conversation.push(message as ChatCompletionMessageParam)
      for (const decision of decisions) {
        if (decision.action === 'call_capability') {
          actions.push(decision.capabilityId)
          datasetCounter += 1
          const capability = capabilityById.get(decision.capabilityId)
          const fakeResult = capability
            ? fakeCapabilityToolResult(capability, `fake-ds-${datasetCounter}`, testCase.fakeAuthoritativeValues)
            : { ok: false, error: '未知能力' }
          conversation.push({ role: 'tool', tool_call_id: decision.toolCallId, content: JSON.stringify(fakeResult) })
          continue
        }
        if (decision.action === 'analyze_dataset') {
          actions.push('analyze_dataset')
          conversation.push({
            role: 'tool',
            tool_call_id: decision.toolCallId,
            content: JSON.stringify({ ok: true, result: { kind: 'content', content: '示例分析结果' } }),
          })
          continue
        }
        if (decision.action === 'join_datasets') {
          actions.push('join_datasets')
          datasetCounter += 1
          conversation.push({
            role: 'tool',
            tool_call_id: decision.toolCallId,
            content: JSON.stringify({ ok: true, datasetId: `fake-ds-${datasetCounter}`, rowCount: 1 }),
          })
          continue
        }
        if (decision.action === 'export_dataset') {
          actions.push('export_dataset')
          conversation.push({ role: 'tool', tool_call_id: decision.toolCallId, content: JSON.stringify({ ok: true, filename: '示例导出.csv', rowCount: 1 }) })
          continue
        }
        // 收尾动作/不存在的工具名跟取数调用混在同一轮：线上拒掉这一个、让模型下一轮重新决定
        if (decision.action === 'clarify') {
          if (decision.toolCallId) {
            conversation.push({ role: 'tool', tool_call_id: decision.toolCallId, content: JSON.stringify({ error: '这个工具名不在已注册的工具列表里' }) })
          }
          continue
        }
        actions.push(`mixed:${decision.action}`)
        conversation.push({ role: 'tool', tool_call_id: decision.toolCallId, content: JSON.stringify({ error: '收尾动作只能单独一轮发' }) })
      }
    }
    if (!finished) actions.push(`stop:超过 ${MAX_MULTI_STEP_ITERATIONS} 步未收尾`)

    const reasons: string[] = []
    for (const id of testCase.mustCallAll ?? []) {
      if (!actions.includes(id)) reasons.push(`没有调用过 ${id}`)
    }
    for (const id of testCase.mustNotCall ?? []) {
      if (actions.includes(id)) reasons.push(`调用了明确禁止的 ${id}`)
    }
    for (const [before, after] of testCase.mustCallBefore ?? []) {
      const beforeIndex = actions.indexOf(before)
      const afterIndex = actions.indexOf(after)
      if (beforeIndex === -1 || afterIndex === -1 || beforeIndex > afterIndex) {
        reasons.push(`${before} 必须先于 ${after} 调用`)
      }
    }
    if (testCase.requireAnalyzeDataset && !actions.includes('analyze_dataset')) {
      reasons.push('没有调用 analyze_dataset')
    }
    if (testCase.requireAnyOf && !testCase.requireAnyOf.some((id) => actions.includes(id))) {
      reasons.push(`没有调用过 [${testCase.requireAnyOf.join('、')}] 里的任何一个`)
    }
    if (testCase.requireFinalAction) {
      const finalAction = actions[actions.length - 1] ?? ''
      if (!testCase.requireFinalAction.some((action) => finalAction === `stop:${action}`)) {
        reasons.push(`必须以 [${testCase.requireFinalAction.join('、')}] 之一收尾，实际是 ${finalAction}`)
      }
    }
    if (!finished) reasons.push(`超过 ${MAX_MULTI_STEP_ITERATIONS} 步没有收尾`)

    results.push({ case: testCase, actions, pass: reasons.length === 0, reasons })
  }
  return results
}

export async function runRoutingEval(): Promise<RoutingEvalResult[]> {
  const llm = createAiAnalysisLlm()

  const capabilities = await listCapabilities()
  const capabilityIds = new Set(capabilities.map((c) => c.id))
  const systemPrompt = buildOrchestratorSystemPrompt(capabilities)
  const tools = await buildOrchestratorToolSchemas(capabilities, fakeLoadCandidates)

  const results: RoutingEvalResult[] = []
  for (const testCase of ROUTING_CASES) {
    const completion = await createAiAnalysisCompletion(llm, {
      temperature: 0.2,
      max_tokens: 2048,
      tools,
      tool_choice: 'required',
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: testCase.question },
      ],
    })
    // 单步路由评测只看"第一个意图选对了没有"：这里的用例本身都是一步就能定位能力的问法，
    // 模型真发了多个调用也只取第一个（多步链路由 runMultiStepRoutingEval 覆盖）
    const decision = resolveOrchestratorDecisions(completion.choices[0]?.message, capabilityIds)[0]
    const picked =
      decision.action === 'call_capability' ? decision.capabilityId : decision.action === 'clarify' ? '(没调工具)' : decision.action
    const notAllowed = testCase.mustNotCall?.includes(picked)
    const expected = testCase.expectOneOf.includes(picked)
    results.push({
      case: testCase,
      picked,
      pass: expected && !notAllowed,
      reason: notAllowed ? '选了明确禁止的能力' : expected ? undefined : `期望 ${testCase.expectOneOf.join('/')}`,
    })
  }
  return results
}

async function main(): Promise<void> {
  const results = await runRoutingEval()
  for (const result of results) {
    const mark = result.pass ? 'PASS' : 'FAIL'
    console.log(`[${mark}] ${result.case.question}\n       选了 ${result.picked}${result.reason ? ` — ${result.reason}` : ''}\n       用例意图：${result.case.intent}`)
  }
  const failed = results.filter((r) => !r.pass)
  console.log(`\n路由评测（单步）：${results.length - failed.length}/${results.length} 通过`)

  const multiStepResults = await runMultiStepRoutingEval()
  for (const result of multiStepResults) {
    const mark = result.pass ? 'PASS' : 'FAIL'
    console.log(
      `[${mark}] ${result.case.question}\n       调用序列：${result.actions.join(' → ')}` +
        `${result.reasons.length ? `\n       失败原因：${result.reasons.join('；')}` : ''}\n       用例意图：${result.case.intent}`,
    )
  }
  const multiStepFailed = multiStepResults.filter((r) => !r.pass)
  console.log(`\n路由评测（多步/组合）：${multiStepResults.length - multiStepFailed.length}/${multiStepResults.length} 通过`)

  if (failed.length || multiStepFailed.length) process.exitCode = 1
}

// 直接执行这个文件时才跑（被 import 时不跑）
if (process.argv[1]?.endsWith('routingEval.ts')) void main()
