import test from 'node:test'
import assert from 'node:assert/strict'
import {
  buildAuthorityIndex,
  collectAuthoritativeColumns,
  renderAuthorityTable,
  validateClaimsIntegrity,
  verifyAuthoritativeInputs,
} from './capabilityClaims'
import { ORCHESTRATOR_RULES } from './orchestrator'
import { BUSINESS_GLOSSARY } from './businessGlossary'
import { listCapabilities } from '../toolRegistry'
import type { CapabilityDefinition, FieldClaim, InputClaim } from './capability'

function fakeCapability(id: string, claims?: FieldClaim[], inputClaims?: InputClaim[]): CapabilityDefinition {
  return {
    id,
    description: `fake capability ${id}`,
    glossary: {},
    claims,
    inputClaims,
    loadCandidates: async () => ({}),
    buildParamsSchema: () => ({}),
    validateParams: () => ({ ok: true, params: {} }),
    fetch: async () => ({ kind: 'computed', result: { kind: 'content', content: '', caveats: [] } }),
  }
}

test('buildAuthorityIndex：语义类型映射到声明了 authoritative 的那个能力', () => {
  const caps = [
    fakeCapability('stationQuery', [{ field: 'value', type: 'station.code', role: 'authoritative' }]),
    fakeCapability('other', [{ field: 'dispatchStation', type: 'station.code', role: 'attribute' }]),
  ]
  assert.deepEqual(buildAuthorityIndex(caps).get('station.code'), { capabilityId: 'stationQuery', field: 'value' })
})

test('validateClaimsIntegrity：同一个语义类型出现两个权威来源要报错', () => {
  const problems = validateClaimsIntegrity([
    fakeCapability('a', [{ field: 'x', type: 'station.code', role: 'authoritative' }]),
    fakeCapability('b', [{ field: 'y', type: 'station.code', role: 'authoritative' }]),
  ])
  assert.equal(problems.length, 1)
  assert.match(problems[0]!, /多个权威来源/)
})

test('validateClaimsIntegrity：候选名单边界说明要有权威全集作参照', () => {
  const problems = validateClaimsIntegrity([
    fakeCapability('subsetOnly', undefined, [
      { param: 'stationCodes', type: 'station.code', candidateScopeNote: '只含接入了结算配置的站点' },
    ]),
  ])
  assert.equal(problems.length, 1)
  assert.match(problems[0]!, /"只是子集"要有全集才说得通/)
})

test('validateClaimsIntegrity：providedBy 只能指向该类型的权威来源', () => {
  const problems = validateClaimsIntegrity([
    fakeCapability('authoritativeOne', [{ field: 'value', type: 'station.code', role: 'authoritative' }]),
    fakeCapability('subset', undefined, [
      { param: 'codes', type: 'station.code', candidateScopeNote: '只含接入了结算配置的站点' },
    ]),
    fakeCapability('consumer', undefined, [{ param: 'stationCode', type: 'station.code', providedBy: ['subset'] }]),
  ])
  assert.equal(problems.length, 1)
  assert.match(problems[0]!, /不是这个语义类型的权威来源/)
})

test('validateClaimsIntegrity：要求必须来自权威来源、却没有任何能力提供这个类型 → 死锁要提前报错', () => {
  const problems = validateClaimsIntegrity([
    fakeCapability('consumer', undefined, [
      { param: 'stationCode', type: 'station.code', mustComeFromAuthoritativeSource: true },
    ]),
  ])
  assert.equal(problems.length, 1)
  assert.match(problems[0]!, /没有任何能力声明了 station\.code 的权威来源/)
})

test('护栏：真实注册表的 claims 必须合规（新增能力时这条会先失败）', async () => {
  const problems = validateClaimsIntegrity(await listCapabilities())
  assert.deepEqual(problems, [], `claims 不合规：\n${problems.join('\n')}`)
})

test('护栏：通用规则文本里不得出现任何能力 id——否则加一个能力又要回来改全局提示词', async () => {
  const rules = ORCHESTRATOR_RULES.join('\n')
  for (const capability of await listCapabilities()) {
    assert.ok(
      !rules.includes(capability.id),
      `规则文本里出现了能力 id "${capability.id}"：能力专属知识要写进它自己的 claims，由权威来源表自动渲染`,
    )
  }
})

test('护栏：单个能力进目录的体量有上限——长口径说明要放到数据集结果里，不要塞进目录', async () => {
  // 现状最大的是 centerWaybillQuery（82 个短标签字段，约 5KB）；阈值留约 20% 余量。
  // 把几段 150-350 字的口径说明塞回 availableFields 就会超过这个数（实测约 8KB）。
  const MAX_CATALOG_BYTES_PER_CAPABILITY = 6144
  for (const capability of await listCapabilities()) {
    const entry = JSON.stringify({
      id: capability.id,
      description: capability.description,
      availableFields: capability.availableFields,
    })
    const bytes = Buffer.byteLength(entry, 'utf8')
    assert.ok(
      bytes <= MAX_CATALOG_BYTES_PER_CAPABILITY,
      `能力 ${capability.id} 进目录的体量 ${bytes} 字节超过上限 ${MAX_CATALOG_BYTES_PER_CAPABILITY}：` +
        'availableFields 只放一行短标签，长口径说明随数据集结果返回',
    )
  }
})

test('护栏：业务术语表不能跟注册表漂移', async () => {
  const ids = new Set((await listCapabilities()).map((c) => c.id))
  for (const term of BUSINESS_GLOSSARY) {
    for (const related of term.relatedCapabilityIds) {
      assert.ok(ids.has(related), `术语「${term.term}」指向了不存在的能力 ${related}`)
    }
    if (term.status === 'pending') {
      // pending 的含义是"没有能力能回答，必须 report_unsupported"。能力接入后忘了改这个标记，
      // agent 会拒答它其实已经能答的问题——这是直接的能力倒退，必须机械盯住
      assert.equal(
        term.relatedCapabilityIds.filter((id) => ids.has(id)).length,
        0,
        `术语「${term.term}」标为 pending，但它指向的能力已经注册了——状态过期了，改成 ready`,
      )
    }
  }
})

test('renderAuthorityTable：标出权威来源，并把候选子集/属性的边界说清楚', () => {
  const table = renderAuthorityTable([
    fakeCapability('stationQuery', [{ field: 'value', type: 'station.code', role: 'authoritative' }]),
    fakeCapability('dispatch24h', undefined, [
      { param: 'codes', type: 'station.code', candidateScopeNote: '只含接入了结算配置的站点' },
    ]),
    fakeCapability('waybillQuery', [{ field: 'station', type: 'station.code', role: 'attribute' }]),
  ])
  assert.match(table, /全集\/真值来自 stationQuery/)
  assert.match(table, /只含接入了结算配置的站点/)
  assert.match(table, /不用先调 stationQuery/)
  assert.match(table, /不能拿它反推某个值不存在/)
  assert.match(table, /属性值/)
})

test('renderAuthorityTable：同一语义类型有多个键时，要说明这几列能互相对齐（链式归属靠这条）', () => {
  const table = renderAuthorityTable([
    fakeCapability('centerWaybillQuery', [{ field: 'consigneeRouteCode', type: 'route.code', role: 'key' }]),
    fakeCapability('supplierConfig', [{ field: 'routeCode', type: 'route.code', role: 'key' }]),
  ])
  assert.match(table, /centerWaybillQuery\.consigneeRouteCode/)
  assert.match(table, /supplierConfig\.routeCode/)
  assert.match(table, /说的是同一种东西，可以把两批数据按它对齐/)
})

test('renderAuthorityTable：只有一个键时不说"对齐"，只说能用 $datasetColumn 传整列', () => {
  const table = renderAuthorityTable([fakeCapability('a', [{ field: 'waybillNo', type: 'waybill.no', role: 'key' }])])
  assert.match(table, /a\.waybillNo/)
  assert.match(table, /\$datasetColumn/)
  assert.doesNotMatch(table, /说的是同一种东西/)
})

const stationQueryFake = fakeCapability('stationQuery', [{ field: 'value', type: 'station.code', role: 'authoritative' }])
const consumerFake = fakeCapability('consumer', undefined, [
  { param: 'stationCode', type: 'station.code', providedBy: ['stationQuery'], mustComeFromAuthoritativeSource: true },
])

test('collectAuthoritativeColumns：只收本次 run 里产自权威来源能力的那些列', () => {
  const columns = collectAuthoritativeColumns(
    [
      { datasetId: 'd1', capabilityId: 'stationQuery' },
      { datasetId: 'd2', capabilityId: 'consumer' },
    ],
    [stationQueryFake, consumerFake],
  )
  assert.deepEqual(columns, [{ datasetId: 'd1', capabilityId: 'stationQuery', field: 'value', type: 'station.code' }])
})

test('verifyAuthoritativeInputs：值在权威来源那一列里就放行', async () => {
  const columns = collectAuthoritativeColumns([{ datasetId: 'd1', capabilityId: 'stationQuery' }], [stationQueryFake])
  const result = await verifyAuthoritativeInputs(consumerFake, { stationCode: 'ADL-ken' }, columns, async () => ['ADL-ken', 'SYD01'])
  assert.deepEqual(result, { ok: true })
})

test('verifyAuthoritativeInputs：模型猜的值不在权威名单里 → 拒绝并指明该先调谁', async () => {
  const columns = collectAuthoritativeColumns([{ datasetId: 'd1', capabilityId: 'stationQuery' }], [stationQueryFake])
  const result = await verifyAuthoritativeInputs(consumerFake, { stationCode: 'SYD' }, columns, async () => ['ADL-ken', 'SYD01'])
  assert.equal(result.ok, false)
  if (result.ok) return
  assert.match(result.error, /SYD/)
  assert.match(result.error, /stationQuery/)
})

test('verifyAuthoritativeInputs：权威来源这轮还没调用过 → 拒绝并要求先调用它', async () => {
  const result = await verifyAuthoritativeInputs(consumerFake, { stationCode: 'SYD01' }, [], async () => undefined)
  assert.equal(result.ok, false)
  if (result.ok) return
  assert.match(result.error, /先调用 stationQuery/)
})

test('verifyAuthoritativeInputs：没传这个参数就不管——是否必填由能力自己的 validateParams 决定', async () => {
  const result = await verifyAuthoritativeInputs(consumerFake, { minDays: 3 }, [], async () => undefined)
  assert.deepEqual(result, { ok: true })
})

test('verifyAuthoritativeInputs：数组型参数里任一个值不在权威名单就拒绝', async () => {
  const arrayConsumer = fakeCapability('arrayConsumer', undefined, [
    { param: 'stationCodes', type: 'station.code', providedBy: ['stationQuery'], mustComeFromAuthoritativeSource: true },
  ])
  const columns = collectAuthoritativeColumns([{ datasetId: 'd1', capabilityId: 'stationQuery' }], [stationQueryFake])
  const result = await verifyAuthoritativeInputs(arrayConsumer, { stationCodes: ['ADL-ken', '瞎猜的'] }, columns, async () => ['ADL-ken'])
  assert.equal(result.ok, false)
  if (result.ok) return
  assert.match(result.error, /瞎猜的/)
})

