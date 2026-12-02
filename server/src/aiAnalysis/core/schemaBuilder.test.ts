import assert from 'node:assert/strict'
import test from 'node:test'
import type { ChatCompletionTool } from 'openai/resources/chat/completions'
import { buildCapabilityTool } from './schemaBuilder'
import type { CapabilityDefinition } from './capability'

function fakeCapability(buildParamsSchema: () => Record<string, unknown>): CapabilityDefinition {
  return {
    id: 'fakeCapability',
    description: 'fake',
    glossary: {},
    loadCandidates: async () => ({}),
    buildParamsSchema,
    validateParams: () => ({ ok: true, params: {} }),
    fetch: async () => ({ kind: 'computed', result: { kind: 'content', content: '', caveats: [] } }),
  }
}

/** buildCapabilityTool 永远产出 type:'function' 的工具，这里只是为了在测试里拿到窄化后的 .function */
function functionOf(tool: ChatCompletionTool) {
  if (!('function' in tool)) throw new Error('expected a function tool')
  return tool.function
}

test('buildCapabilityTool：数组型参数被追加 $datasetColumn 引用的 oneOf 分支', () => {
  const capability = fakeCapability(() => ({
    type: 'object',
    properties: {
      waybillNos: { type: 'array', items: { type: 'string' } },
      stationCode: { type: 'string' },
    },
  }))
  const tool = buildCapabilityTool(capability, {})
  const params = functionOf(tool).parameters as { properties: Record<string, Record<string, unknown>> }
  assert.deepEqual(Object.keys(params.properties.waybillNos), ['oneOf'])
  const oneOf = params.properties.waybillNos.oneOf as Record<string, unknown>[]
  assert.deepEqual(oneOf[0], { type: 'array', items: { type: 'string' } })
  assert.ok((oneOf[1].properties as Record<string, unknown>).$datasetColumn)
})

test('buildCapabilityTool：非数组属性原样不变', () => {
  const capability = fakeCapability(() => ({ type: 'object', properties: { stationCode: { type: 'string' } } }))
  const tool = buildCapabilityTool(capability, {})
  const params = functionOf(tool).parameters as { properties: Record<string, Record<string, unknown>> }
  assert.deepEqual(params.properties.stationCode, { type: 'string' })
})

test('buildCapabilityTool：schema 没有 properties 时原样返回，不抛异常', () => {
  const capability = fakeCapability(() => ({ type: 'object', properties: {} }))
  const tool = buildCapabilityTool(capability, {})
  assert.deepEqual(functionOf(tool).parameters, { type: 'object', properties: {} })
})
