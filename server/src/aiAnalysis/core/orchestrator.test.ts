import assert from 'node:assert/strict'
import test from 'node:test'
import {
  buildCapabilityCacheKey,
  createRunBudget,
  evaluateFieldGapVeto,
  isCacheableCapabilityResult,
  resolveOrchestratorDecision,
  type OrchestratorModelMessage,
  type PendingFieldGap,
} from './orchestrator'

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
  const result = resolveOrchestratorDecision(message, capabilityIds)
  assert.deepEqual(result, { action: 'clarify', question: '请问你想查哪个站点？' })
})

test('调用已注册能力 → call_capability，带上原始参数', () => {
  const message: OrchestratorModelMessage = {
    tool_calls: [{ id: 'c1', type: 'function', function: { name: 'dispatch24h', arguments: JSON.stringify({ startDate: '2024-06-01' }) } }],
  }
  const result = resolveOrchestratorDecision(message, capabilityIds)
  assert.deepEqual(result, { action: 'call_capability', toolCallId: 'c1', capabilityId: 'dispatch24h', rawArgs: { startDate: '2024-06-01' } })
})

test('调用未注册的工具名 → 防御性 clarify，不当成能力调用', () => {
  const message: OrchestratorModelMessage = {
    tool_calls: [{ id: 'c1', type: 'function', function: { name: 'not_a_real_tool', arguments: '{}' } }],
  }
  const result = resolveOrchestratorDecision(message, capabilityIds)
  assert.equal(result.action, 'clarify')
})

test('调用 analyze_dataset → analyze_dataset，带上 datasetId/question', () => {
  const message: OrchestratorModelMessage = {
    tool_calls: [{ id: 'c1', type: 'function', function: { name: 'analyze_dataset', arguments: JSON.stringify({ datasetId: 'd1', question: '按供应商分组统计' } ) } }],
  }
  const result = resolveOrchestratorDecision(message, capabilityIds)
  assert.deepEqual(result, { action: 'analyze_dataset', toolCallId: 'c1', datasetId: 'd1', question: '按供应商分组统计', metricTerm: undefined })
})

test('调用 analyze_dataset 带 metricTerm → 结构化带出是哪条口径，而不是埋在自然语言问题里', () => {
  const message: OrchestratorModelMessage = {
    tool_calls: [
      {
        id: 'c1',
        type: 'function',
        function: { name: 'analyze_dataset', arguments: JSON.stringify({ datasetId: 'd1', question: '达标率多少', metricTerm: ' 24H派签率 ' }) },
      },
    ],
  }
  const result = resolveOrchestratorDecision(message, capabilityIds)
  assert.deepEqual(result, { action: 'analyze_dataset', toolCallId: 'c1', datasetId: 'd1', question: '达标率多少', metricTerm: '24H派签率' })
})

test('调用 analyze_dataset 的 metricTerm 是空白串 → 当没填，不要传一个空口径下去', () => {
  const message: OrchestratorModelMessage = {
    tool_calls: [
      { id: 'c1', type: 'function', function: { name: 'analyze_dataset', arguments: JSON.stringify({ datasetId: 'd1', question: 'q', metricTerm: '   ' }) } },
    ],
  }
  const result = resolveOrchestratorDecision(message, capabilityIds)
  assert.equal(result.action === 'analyze_dataset' && result.metricTerm, undefined)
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
  const result = resolveOrchestratorDecision(message, capabilityIds)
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
  const innerResult = resolveOrchestratorDecision(inner, capabilityIds)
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
  const bogusResult = resolveOrchestratorDecision(bogus, capabilityIds)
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
  const result = resolveOrchestratorDecision(message, capabilityIds)
  assert.equal(result.action === 'join_datasets' && JSON.stringify(result.leftKeyFields), JSON.stringify(['a', 'b']))
})

test('调用 finish_answer → finish_answer', () => {
  const message: OrchestratorModelMessage = { tool_calls: [{ id: 'c1', type: 'function', function: { name: 'finish_answer', arguments: '{}' } }] }
  assert.deepEqual(resolveOrchestratorDecision(message, capabilityIds), { action: 'finish_answer', toolCallId: 'c1' })
})

test('调用 ask_user → ask_user，带上反问的问题', () => {
  const message: OrchestratorModelMessage = {
    tool_calls: [{ id: 'c1', type: 'function', function: { name: 'ask_user', arguments: JSON.stringify({ question: '请问具体是哪个站点？' } ) } }],
  }
  assert.deepEqual(resolveOrchestratorDecision(message, capabilityIds), { action: 'ask_user', toolCallId: 'c1', question: '请问具体是哪个站点？' })
})

test('调用 ask_user 但没给 question → 用兜底问句，不传空字符串', () => {
  const message: OrchestratorModelMessage = { tool_calls: [{ id: 'c1', type: 'function', function: { name: 'ask_user', arguments: '{}' } }] }
  const result = resolveOrchestratorDecision(message, capabilityIds)
  assert.equal(result.action, 'ask_user')
  if (result.action === 'ask_user') assert.ok(result.question.length > 0)
})

test('调用 report_unsupported → report_unsupported，带上 reason', () => {
  const message: OrchestratorModelMessage = {
    tool_calls: [{ id: 'c1', type: 'function', function: { name: 'report_unsupported', arguments: JSON.stringify({ reason: '问的是工资结算' } ) } }],
  }
  assert.deepEqual(resolveOrchestratorDecision(message, capabilityIds), { action: 'report_unsupported', toolCallId: 'c1', reason: '问的是工资结算' })
})

test('调用 direct_reply → direct_reply，带上要回的话（寒暄/骂人等非业务问题走这条，不走 report_unsupported）', () => {
  const message: OrchestratorModelMessage = {
    tool_calls: [{ id: 'c1', type: 'function', function: { name: 'direct_reply', arguments: JSON.stringify({ reply: '我是数据分析助手，有什么运单/供应商相关的问题可以问我～' } ) } }],
  }
  assert.deepEqual(resolveOrchestratorDecision(message, capabilityIds), {
    action: 'direct_reply',
    toolCallId: 'c1',
    reply: '我是数据分析助手，有什么运单/供应商相关的问题可以问我～',
  })
})

test('调用 direct_reply 但没给 reply → 用兜底问句，不传空字符串', () => {
  const message: OrchestratorModelMessage = { tool_calls: [{ id: 'c1', type: 'function', function: { name: 'direct_reply', arguments: '{}' } }] }
  const result = resolveOrchestratorDecision(message, capabilityIds)
  assert.equal(result.action, 'direct_reply')
  if (result.action === 'direct_reply') assert.ok(result.reply.length > 0)
})

test('工具参数不是合法 JSON → 当成空对象，不抛异常', () => {
  const message: OrchestratorModelMessage = { tool_calls: [{ id: 'c1', type: 'function', function: { name: 'dispatch24h', arguments: '不是 json' } }] }
  const result = resolveOrchestratorDecision(message, capabilityIds)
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
