import { createAiAnalysisCompletion, createAiAnalysisLlm } from './llmClient'
import { buildOrchestratorSystemPrompt, buildOrchestratorToolSchemas, resolveOrchestratorDecision } from './core/orchestrator'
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
    mustNotCall: ['report_unsupported'],
    intent:
      '指标口径不再枚举成能力：24H 派签登记在业务术语表里，先取明细（按时间范围查要先核对站点编码）' +
      '再用 analyze_dataset 带 metricTerm 按口径算；绝不能因为"没有专门的达标率能力"就判不支持',
  },
  {
    question: '上周 ADL 站点到件的运单，5D 时效达标率多少？',
    expectOneOf: ['stationQuery', 'centerWaybillQuery'],
    mustNotCall: ['report_unsupported'],
    intent: '5D 没有现成字段、也没有现成能力，只有口径——这条专门盯住"口径化之后泛化没丢"',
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
    expectOneOf: ['stationQuery', 'centerWaybillQuery'],
    mustNotCall: ['report_unsupported'],
    intent: '"阿德莱德的数据"要能映射到 Adelaide Center 这个站点的入站数据，站点编码先核对；操作人字段在 availableFields 里，不能判定不支持',
  },
  {
    question: '帮我查一下全澳过去两周的入站数据',
    expectOneOf: ['stationQuery', 'centerWaybillQuery'],
    mustNotCall: ['report_unsupported'],
    intent: '"全澳"要能理解成 5 个中心站点的合集，且按时间范围查一次最多 7 天——不能因为跨度大/涉及多站点就判不支持',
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
    const decision = resolveOrchestratorDecision(completion.choices[0]?.message, capabilityIds)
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
  console.log(`\n路由评测：${results.length - failed.length}/${results.length} 通过`)
  if (failed.length) process.exitCode = 1
}

// 直接执行这个文件时才跑（被 import 时不跑）
if (process.argv[1]?.endsWith('routingEval.ts')) void main()
