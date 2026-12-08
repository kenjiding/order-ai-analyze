import assert from 'node:assert/strict'
import test from 'node:test'
import {
  buildCapabilityCacheKey,
  createRunBudget,
  evaluateFieldGapVeto,
  isCacheableCapabilityResult,
  resolveOrchestratorDecisions,
  triageDecisions,
  DUPLICATE_CALL_MESSAGE,
  runDatasetsOf,
  type OrchestratorModelMessage,
  type PendingFieldGap,
  findUnexportedAnalysisDatasets,
  resolveExportDatasets,
} from './orchestrator'
import { registerDataset } from './datasetAnalyzer'

/** 这几条用例测的是"一个 tool_call 怎么解析"，取列表里的第一条即可；一轮多个 tool_call 的调度另有用例 */
const resolveOne = (message: OrchestratorModelMessage | undefined, ids: ReadonlySet<string>) => resolveOrchestratorDecisions(message, ids)[0]

test('runDatasetsOf：权威来源的依据从数据集自己的出处读，所以上一轮登记的数据集本轮照样认得出', () => {
  const fromCapability = registerDataset([{ value: 'ADL' }], {}, { provenance: { producedBy: 'stationQuery' } })
  const derived = registerDataset([{ supplier: 'S1' }], {})
  assert.deepEqual(
    runDatasetsOf([fromCapability, derived, 'expired-or-never-existed']),
    [{ datasetId: fromCapability, capabilityId: 'stationQuery' }],
    '能力产出的数据集认出来；派生数据集和已过期的 id 都不能当权威依据',
  )
})

const datasetResult = (rowCount: number) => ({
  kind: 'dataset' as const,
  rows: Array.from({ length: rowCount }, (_, i) => ({ waybillNo: String(i) })),
  fieldDescriptions: {},
})

test('isCacheableCapabilityResult：算好的聚合结果（computed）一律缓存', () => {
  assert.equal(
    isCacheableCapabilityResult({ kind: 'computed', result: { kind: 'content', content: 'x', caveats: [] } }),
    true,
  )
})

test('isCacheableCapabilityResult：小数据集缓存，大数据集不缓存（JSON 序列化会阻塞事件循环并冲掉 Redis）', () => {
  assert.equal(isCacheableCapabilityResult(datasetResult(10_000)), true)
  assert.equal(isCacheableCapabilityResult(datasetResult(10_001)), false)
})

test('isCacheableCapabilityResult：paused 不缓存（半途暂停的结果不是完整数据）', () => {
  assert.equal(isCacheableCapabilityResult({ kind: 'paused' }), false)
})

const capabilityIds = new Set(['dispatch24h', 'supplierConfig'])

test('buildCapabilityCacheKey：同 regionCode 同参数 → 同一个 key（不同用户应该共享）', () => {
  const a = buildCapabilityCacheKey('SA', false, 'dispatch24h::{}')
  const b = buildCapabilityCacheKey('SA', false, 'dispatch24h::{}')
  assert.equal(a, b)
})

test('buildCapabilityCacheKey：不同 regionCode → 不同 key，不会串台拿到别的州过滤后的结果', () => {
  const sa = buildCapabilityCacheKey('SA', false, 'dispatch24h::{}')
  const nsw = buildCapabilityCacheKey('NSW', false, 'dispatch24h::{}')
  assert.notEqual(sa, nsw)
})

test('buildCapabilityCacheKey：isSuperAdmin 单独分桶，不跟任何普通州的结果混在一起', () => {
  const superAdmin = buildCapabilityCacheKey('SA', true, 'dispatch24h::{}')
  const sa = buildCapabilityCacheKey('SA', false, 'dispatch24h::{}')
  assert.notEqual(superAdmin, sa)
  // isSuperAdmin 时传的 regionCode 不影响 key——查的是不过滤的全量，不该按传入的州分桶
  assert.equal(buildCapabilityCacheKey('SA', true, 'dispatch24h::{}'), buildCapabilityCacheKey('NSW', true, 'dispatch24h::{}'))
})

test('模型没调用任何工具（纯文本回复）→ clarify', () => {
  const message: OrchestratorModelMessage = { content: '请问你想查哪个站点？' }
  const result = resolveOne(message, capabilityIds)
  assert.deepEqual(result, { action: 'clarify', question: '请问你想查哪个站点？' })
})

test('调用已注册能力 → call_capability，带上原始参数', () => {
  const message: OrchestratorModelMessage = {
    tool_calls: [{ id: 'c1', type: 'function', function: { name: 'dispatch24h', arguments: JSON.stringify({ startDate: '2024-06-01' }) } }],
  }
  const result = resolveOne(message, capabilityIds)
  assert.deepEqual(result, { action: 'call_capability', toolCallId: 'c1', capabilityId: 'dispatch24h', rawArgs: { startDate: '2024-06-01' } })
})

test('调用未注册的工具名 → 防御性 clarify，不当成能力调用', () => {
  const message: OrchestratorModelMessage = {
    tool_calls: [{ id: 'c1', type: 'function', function: { name: 'not_a_real_tool', arguments: '{}' } }],
  }
  const result = resolveOne(message, capabilityIds)
  assert.equal(result.action, 'clarify')
})

test('调用 analyze_dataset → analyze_dataset，带上 datasetIds/question', () => {
  const message: OrchestratorModelMessage = {
    tool_calls: [
      {
        id: 'c1',
        type: 'function',
        function: { name: 'analyze_dataset', arguments: JSON.stringify({ datasetIds: ['d1'], question: '按供应商分组统计' }) },
      },
    ],
  }
  const result = resolveOne(message, capabilityIds)
  assert.deepEqual(result, { action: 'analyze_dataset', toolCallId: 'c1', datasetIds: ['d1'], question: '按供应商分组统计', metricTerms: [] })
})

test('调用 analyze_dataset 传多份数据集 → 原样按顺序带下去（顺序就是生成代码里 d1、d2… 的顺序）', () => {
  const message: OrchestratorModelMessage = {
    tool_calls: [
      {
        id: 'c1',
        type: 'function',
        function: { name: 'analyze_dataset', arguments: JSON.stringify({ datasetIds: ['w1', 'w2', '', 'w3'], question: '两周整体达标率' }) },
      },
    ],
  }
  const result = resolveOne(message, capabilityIds)
  assert.deepEqual(result.action === 'analyze_dataset' && result.datasetIds, ['w1', 'w2', 'w3'], '空串要丢掉，顺序不能动')
})

test('调用 analyze_dataset 手滑给了标量 datasetIds → 当成只传了一份，不要静默变成空数组', () => {
  const message: OrchestratorModelMessage = {
    tool_calls: [
      { id: 'c1', type: 'function', function: { name: 'analyze_dataset', arguments: JSON.stringify({ datasetIds: ' d1 ', question: 'q' }) } },
    ],
  }
  const result = resolveOne(message, capabilityIds)
  assert.deepEqual(result.action === 'analyze_dataset' && result.datasetIds, ['d1'])
})

test('调用 analyze_dataset 带多条 metricTerms → 结构化带出用到了哪几条口径（去空白、去重、保序）', () => {
  const message: OrchestratorModelMessage = {
    tool_calls: [
      {
        id: 'c1',
        type: 'function',
        function: {
          name: 'analyze_dataset',
          arguments: JSON.stringify({ datasetIds: ['d1'], question: '综合评分', metricTerms: [' 24H派签 ', '11点出仓', '24H派签', '   ', 7] }),
        },
      },
    ],
  }
  const result = resolveOne(message, capabilityIds)
  assert.deepEqual(result, { action: 'analyze_dataset', toolCallId: 'c1', datasetIds: ['d1'], question: '综合评分', metricTerms: ['24H派签', '11点出仓'] })
})

test('调用 analyze_dataset 手滑给了单个字符串 metricTerms → 当成只填了一条，空白串当没填', () => {
  const call = (metricTerms: unknown): OrchestratorModelMessage => ({
    tool_calls: [{ id: 'c1', type: 'function', function: { name: 'analyze_dataset', arguments: JSON.stringify({ datasetIds: ['d1'], question: 'q', metricTerms }) } }],
  })
  const single = resolveOne(call(' 24H派签 '), capabilityIds)
  assert.deepEqual(single.action === 'analyze_dataset' && single.metricTerms, ['24H派签'])
  const blank = resolveOne(call('   '), capabilityIds)
  assert.deepEqual(blank.action === 'analyze_dataset' && blank.metricTerms, [])
})

test('调用 export_dataset 传多份数据集 → 带出每份的 datasetId 和表名，丢掉空项', () => {
  const message: OrchestratorModelMessage = {
    tool_calls: [
      {
        id: 'c1',
        type: 'function',
        function: {
          name: 'export_dataset',
          arguments: JSON.stringify({
            datasets: [{ datasetId: ' a1 ', sheetName: ' 综合评分 ' }, { datasetId: 'a2' }, { datasetId: '' }, 'a3', null],
            label: '墨尔本供应商分析',
          }),
        },
      },
    ],
  }
  const result = resolveOne(message, capabilityIds)
  assert.deepEqual(result, {
    action: 'export_dataset',
    toolCallId: 'c1',
    datasets: [{ datasetId: 'a1', sheetName: '综合评分' }, { datasetId: 'a2', sheetName: undefined }, { datasetId: 'a3', sheetName: undefined }],
    label: '墨尔本供应商分析',
    filterField: undefined,
    filterValue: undefined,
  })
})

test('调用 join_datasets → join_datasets，带上两边的 datasetId/key 字段', () => {
  const message: OrchestratorModelMessage = {
    tool_calls: [
      {
        id: 'c1',
        type: 'function',
        function: {
          name: 'join_datasets',
          arguments: JSON.stringify({
            leftDatasetId: 'd1',
            leftKeyFields: ['routeCode'],
            rightDatasetId: 'd2',
            rightKeyFields: ['consigneeRouteCode'],
          }),
        },
      },
    ],
  }
  const result = resolveOne(message, capabilityIds)
  assert.deepEqual(result, {
    action: 'join_datasets',
    toolCallId: 'c1',
    leftDatasetId: 'd1',
    leftKeyFields: ['routeCode'],
    rightDatasetId: 'd2',
    rightKeyFields: ['consigneeRouteCode'],
    joinType: 'left',
  })
})

test('调用 join_datasets 带 joinType=inner → 原样带出；非法值回退成 left', () => {
  const inner: OrchestratorModelMessage = {
    tool_calls: [
      {
        id: 'c1',
        type: 'function',
        function: {
          name: 'join_datasets',
          arguments: JSON.stringify({ leftDatasetId: 'd1', leftKeyFields: ['a'], rightDatasetId: 'd2', rightKeyFields: ['b'], joinType: 'inner' }),
        },
      },
    ],
  }
  const innerResult = resolveOne(inner, capabilityIds)
  assert.equal(innerResult.action === 'join_datasets' && innerResult.joinType, 'inner')

  const bogus: OrchestratorModelMessage = {
    tool_calls: [
      {
        id: 'c1',
        type: 'function',
        function: {
          name: 'join_datasets',
          arguments: JSON.stringify({ leftDatasetId: 'd1', leftKeyFields: ['a'], rightDatasetId: 'd2', rightKeyFields: ['b'], joinType: 'full-outer' }),
        },
      },
    ],
  }
  const bogusResult = resolveOne(bogus, capabilityIds)
  assert.equal(bogusResult.action === 'join_datasets' && bogusResult.joinType, 'left')
})

test('调用 join_datasets 的 keyFields 混入非字符串/空白项 → 过滤掉', () => {
  const message: OrchestratorModelMessage = {
    tool_calls: [
      {
        id: 'c1',
        type: 'function',
        function: {
          name: 'join_datasets',
          arguments: JSON.stringify({ leftDatasetId: 'd1', leftKeyFields: ['a', '', 42, 'b'], rightDatasetId: 'd2', rightKeyFields: ['c'] }),
        },
      },
    ],
  }
  const result = resolveOne(message, capabilityIds)
  assert.equal(result.action === 'join_datasets' && JSON.stringify(result.leftKeyFields), JSON.stringify(['a', 'b']))
})

test('调用 finish_answer → finish_answer', () => {
  const message: OrchestratorModelMessage = { tool_calls: [{ id: 'c1', type: 'function', function: { name: 'finish_answer', arguments: '{}' } }] }
  assert.deepEqual(resolveOne(message, capabilityIds), { action: 'finish_answer', toolCallId: 'c1' })
})

test('调用 ask_user → ask_user，带上反问的问题', () => {
  const message: OrchestratorModelMessage = {
    tool_calls: [{ id: 'c1', type: 'function', function: { name: 'ask_user', arguments: JSON.stringify({ question: '请问具体是哪个站点？' } ) } }],
  }
  assert.deepEqual(resolveOne(message, capabilityIds), { action: 'ask_user', toolCallId: 'c1', question: '请问具体是哪个站点？' })
})

test('调用 ask_user 但没给 question → 用兜底问句，不传空字符串', () => {
  const message: OrchestratorModelMessage = { tool_calls: [{ id: 'c1', type: 'function', function: { name: 'ask_user', arguments: '{}' } }] }
  const result = resolveOne(message, capabilityIds)
  assert.equal(result.action, 'ask_user')
  if (result.action === 'ask_user') assert.ok(result.question.length > 0)
})

test('调用 report_unsupported → report_unsupported，带上 reason', () => {
  const message: OrchestratorModelMessage = {
    tool_calls: [{ id: 'c1', type: 'function', function: { name: 'report_unsupported', arguments: JSON.stringify({ reason: '问的是工资结算' } ) } }],
  }
  assert.deepEqual(resolveOne(message, capabilityIds), { action: 'report_unsupported', toolCallId: 'c1', reason: '问的是工资结算' })
})

test('调用 direct_reply → direct_reply，带上要回的话（寒暄/骂人等非业务问题走这条，不走 report_unsupported）', () => {
  const message: OrchestratorModelMessage = {
    tool_calls: [{ id: 'c1', type: 'function', function: { name: 'direct_reply', arguments: JSON.stringify({ reply: '我是数据分析助手，有什么运单/供应商相关的问题可以问我～' } ) } }],
  }
  assert.deepEqual(resolveOne(message, capabilityIds), {
    action: 'direct_reply',
    toolCallId: 'c1',
    reply: '我是数据分析助手，有什么运单/供应商相关的问题可以问我～',
  })
})

test('调用 direct_reply 但没给 reply → 用兜底问句，不传空字符串', () => {
  const message: OrchestratorModelMessage = { tool_calls: [{ id: 'c1', type: 'function', function: { name: 'direct_reply', arguments: '{}' } }] }
  const result = resolveOne(message, capabilityIds)
  assert.equal(result.action, 'direct_reply')
  if (result.action === 'direct_reply') assert.ok(result.reply.length > 0)
})

test('工具参数不是合法 JSON → 当成空对象，不抛异常', () => {
  const message: OrchestratorModelMessage = { tool_calls: [{ id: 'c1', type: 'function', function: { name: 'dispatch24h', arguments: '不是 json' } }] }
  const result = resolveOne(message, capabilityIds)
  assert.deepEqual(result, { action: 'call_capability', toolCallId: 'c1', capabilityId: 'dispatch24h', rawArgs: {} })
})

test('evaluateFieldGapVeto：有未解决缺口且决策是 finish_answer → 否决，带上候选能力提示', () => {
  const gap: PendingFieldGap = { missingFields: ['ndrStatus'], candidates: [{ field: 'ndrStatus', capabilityId: 'centerWaybillQuery', description: 'NDR状态' }] }
  const result = evaluateFieldGapVeto(gap, { action: 'finish_answer', toolCallId: 'c1' })
  assert.equal(result.veto, true)
  if (result.veto) {
    assert.match(result.message, /ndrStatus/)
    assert.match(result.message, /centerWaybillQuery/)
  }
})

test('evaluateFieldGapVeto：没有候选能力时也否决，提示转 ask_user/report_unsupported', () => {
  const gap: PendingFieldGap = { missingFields: ['ndrStatus'], candidates: [] }
  const result = evaluateFieldGapVeto(gap, { action: 'finish_answer', toolCallId: 'c1' })
  assert.equal(result.veto, true)
})

test('evaluateFieldGapVeto：没有缺口时不否决', () => {
  const result = evaluateFieldGapVeto(undefined, { action: 'finish_answer', toolCallId: 'c1' })
  assert.deepEqual(result, { veto: false })
})

test('evaluateFieldGapVeto：有缺口但决策不是 finish_answer 时不否决', () => {
  const gap: PendingFieldGap = { missingFields: ['ndrStatus'], candidates: [] }
  const result = evaluateFieldGapVeto(gap, { action: 'ask_user', toolCallId: 'c1', question: '?' })
  assert.deepEqual(result, { veto: false })
})

test('createRunBudget: 墙钟约 8 分钟，步数放宽到 12，真正的硬约束是累计 token', () => {
  const before = Date.now()
  const budget = createRunBudget()
  assert.equal(budget.maxIterations, 12)
  assert.equal(budget.maxTokensPerCall, 8192)
  assert.ok(budget.maxTotalTokens > budget.maxTokensPerCall, '累计 token 预算必须大于单次调用上限')
  assert.ok(budget.deadlineAt > before + 7 * 60_000 && budget.deadlineAt <= before + 8 * 60_000 + 1000)
})

test('一轮发了多个 tool_calls → 每个都解析成一条决策，顺序跟 tool_calls 一致', () => {
  const message: OrchestratorModelMessage = {
    tool_calls: [
      { id: 'c1', type: 'function', function: { name: 'dispatch24h', arguments: JSON.stringify({ stationCode: 'ADL' }) } },
      { id: 'c2', type: 'function', function: { name: 'dispatch24h', arguments: JSON.stringify({ stationCode: 'SYD' }) } },
      { id: 'c3', type: 'function', function: { name: 'analyze_dataset', arguments: JSON.stringify({ datasetIds: ['d1'], question: '问题' }) } },
    ],
  }
  const decisions = resolveOrchestratorDecisions(message, capabilityIds)
  assert.equal(decisions.length, 3)
  assert.deepEqual(
    decisions.map((d) => [d.action, 'toolCallId' in d ? d.toolCallId : undefined]),
    [
      ['call_capability', 'c1'],
      ['call_capability', 'c2'],
      ['analyze_dataset', 'c3'],
    ],
  )
  // 并发执行靠的就是"同一轮两个取数调用是两条独立决策"，参数不能串
  assert.deepEqual(
    decisions.filter((d) => d.action === 'call_capability').map((d) => (d.action === 'call_capability' ? d.rawArgs : undefined)),
    [{ stationCode: 'ADL' }, { stationCode: 'SYD' }],
  )
})

test('一轮里混进不存在的工具名 → 那一条 clarify 带着 toolCallId，才能回一条 tool 结果给它', () => {
  const message: OrchestratorModelMessage = {
    tool_calls: [
      { id: 'c1', type: 'function', function: { name: 'dispatch24h', arguments: '{}' } },
      { id: 'c2', type: 'function', function: { name: 'not_a_real_tool', arguments: '{}' } },
    ],
  }
  const decisions = resolveOrchestratorDecisions(message, capabilityIds)
  assert.deepEqual(decisions[1], { action: 'clarify', question: decisions[1].action === 'clarify' ? decisions[1].question : '', toolCallId: 'c2' })
})

test('一个 tool_call 都没有 → 只有一条 clarify，没有 toolCallId（没东西可回）', () => {
  const decisions = resolveOrchestratorDecisions({ content: '你想查哪个站点？' }, capabilityIds)
  assert.equal(decisions.length, 1)
  assert.equal(decisions[0].action === 'clarify' && decisions[0].toolCallId, undefined)
})

test('triageDecisions：同一轮的多个取数调用全部放行，顺序不变', () => {
  const { executable, rejections } = triageDecisions([
    { action: 'call_capability', toolCallId: 'c1', capabilityId: 'dispatch24h', rawArgs: { stationCode: 'ADL' } },
    { action: 'call_capability', toolCallId: 'c2', capabilityId: 'dispatch24h', rawArgs: { stationCode: 'SYD' } },
    { action: 'export_dataset', toolCallId: 'c3', datasets: [{ datasetId: 'd1' }], label: '导出' },
  ])
  assert.deepEqual(
    executable.map((d) => d.toolCallId),
    ['c1', 'c2', 'c3'],
  )
  assert.deepEqual(rejections, [])
})

test('triageDecisions：收尾动作跟取数调用混在同一轮 → 取数照常执行，收尾被回绝', () => {
  const { executable, rejections } = triageDecisions([
    { action: 'call_capability', toolCallId: 'c1', capabilityId: 'dispatch24h', rawArgs: {} },
    { action: 'finish_answer', toolCallId: 'c2' },
  ])
  assert.deepEqual(
    executable.map((d) => d.toolCallId),
    ['c1'],
  )
  assert.equal(rejections.length, 1)
  assert.equal(rejections[0].toolCallId, 'c2')
  // 必须给它一条 tool 结果，否则下一轮请求会因为"有 tool_call 没对应结果"被 API 拒绝
  assert.match(rejections[0].error, /收尾/)
})

test('triageDecisions：同一轮重复发了一模一样的调用 → 只执行第一个（calledSignatures 挡不住同批重复）', () => {
  const { executable, rejections } = triageDecisions([
    { action: 'analyze_dataset', toolCallId: 'c1', datasetIds: ['d1'], question: '达标率', metricTerms: [] },
    { action: 'analyze_dataset', toolCallId: 'c2', datasetIds: ['d1'], question: '达标率', metricTerms: [] },
    { action: 'analyze_dataset', toolCallId: 'c3', datasetIds: ['d1'], question: '按站点拆分', metricTerms: [] },
  ])
  assert.deepEqual(
    executable.map((d) => d.toolCallId),
    ['c1', 'c3'],
  )
  assert.deepEqual(rejections, [{ toolCallId: 'c2', error: DUPLICATE_CALL_MESSAGE }])
})

test('triageDecisions：同一轮里混进不存在的工具名 → 单独回绝它，不拖累同轮其它调用', () => {
  const { executable, rejections } = triageDecisions([
    { action: 'clarify', question: '…', toolCallId: 'c1' },
    { action: 'call_capability', toolCallId: 'c2', capabilityId: 'dispatch24h', rawArgs: {} },
  ])
  assert.deepEqual(
    executable.map((d) => d.toolCallId),
    ['c2'],
  )
  assert.equal(rejections[0].toolCallId, 'c1')
})

test('resolveExportDatasets：没指定 datasets → 默认导出最近一次回答的全部分析结果，本轮新分析的优先，过期的丢掉', () => {
  const titles = new Map([['a1', '11点出仓率'], ['a2', '24H派签率'], ['old', '上一轮']])
  const alive = (id: string) => id !== 'gone'
  assert.deepEqual(resolveExportDatasets([], ['a1', 'a2'], ['old'], titles, alive), [
    { datasetId: 'a1', sheetName: '11点出仓率' },
    { datasetId: 'a2', sheetName: '24H派签率' },
  ])
  assert.deepEqual(resolveExportDatasets([], [], ['old', 'gone'], titles, alive), [{ datasetId: 'old', sheetName: '上一轮' }], '本轮没分析就取最近一条历史回答')
  assert.deepEqual(resolveExportDatasets([], [], [], titles, alive), [], '什么分析结果都没有时交给调用方明确报错')
  const explicit = [{ datasetId: 'detail' }]
  assert.deepEqual(resolveExportDatasets(explicit, ['a1'], ['old'], titles, alive), explicit, '模型显式指定了就以它为准（原始明细/指定某一份）')
})

test('findUnexportedAnalysisDatasets：显式挑了几份时，把还活着、没被导出的分析结果列出来', () => {
  const titles = new Map([['a1', '11点出仓率'], ['a2', '24H派签率'], ['gone', '过期']])
  assert.deepEqual(findUnexportedAnalysisDatasets(['a1', 'a2', 'gone'], ['a1'], titles, (id) => id !== 'gone'), [{ datasetId: 'a2', title: '24H派签率' }])
  assert.deepEqual(findUnexportedAnalysisDatasets(['a1'], ['a1'], titles, () => true), [])
})
