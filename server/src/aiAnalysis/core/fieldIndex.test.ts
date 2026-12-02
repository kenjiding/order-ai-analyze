import assert from 'node:assert/strict'
import test from 'node:test'
import { buildFieldIndex, findCapabilitiesForField } from './fieldIndex'
import type { CapabilityDefinition } from './capability'

function fakeCapability(id: string, availableFields: Record<string, string>, availableFieldsMayBeIncomplete?: boolean): CapabilityDefinition {
  return {
    id,
    description: `fake capability ${id}`,
    glossary: {},
    availableFields,
    availableFieldsMayBeIncomplete,
    loadCandidates: async () => ({}),
    buildParamsSchema: () => ({}),
    validateParams: () => ({ ok: true, params: {} }),
    fetch: async () => ({ kind: 'computed', result: { kind: 'content', content: '', caveats: [] } }),
  }
}

test('buildFieldIndex：同名字段跨能力正确合并，不认识具体字段名/工具名', () => {
  const capabilities = [
    fakeCapability('alpha', { foo: 'alpha 里的 foo 含义', bar: 'alpha 里的 bar 含义' }),
    fakeCapability('beta', { foo: 'beta 里的 foo 含义（跟 alpha 不是一回事）' }),
  ]
  const index = buildFieldIndex(capabilities)

  const fooEntries = findCapabilitiesForField(index, 'foo')
  assert.equal(fooEntries.length, 2)
  assert.deepEqual(
    fooEntries.map((e) => e.capabilityId).sort(),
    ['alpha', 'beta'],
  )
  assert.equal(fooEntries.find((e) => e.capabilityId === 'alpha')?.description, 'alpha 里的 foo 含义')
  assert.equal(fooEntries.find((e) => e.capabilityId === 'beta')?.description, 'beta 里的 foo 含义（跟 alpha 不是一回事）')

  const barEntries = findCapabilitiesForField(index, 'bar')
  assert.equal(barEntries.length, 1)
  assert.equal(barEntries[0].capabilityId, 'alpha')
})

test('buildFieldIndex：availableFieldsMayBeIncomplete 反映在 certain 字段上', () => {
  const capabilities = [
    fakeCapability('certain-one', { foo: 'x' }),
    fakeCapability('uncertain-one', { foo: 'y' }, true),
  ]
  const index = buildFieldIndex(capabilities)
  const entries = findCapabilitiesForField(index, 'foo')
  assert.equal(entries.find((e) => e.capabilityId === 'certain-one')?.certain, true)
  assert.equal(entries.find((e) => e.capabilityId === 'uncertain-one')?.certain, false)
})

test('findCapabilitiesForField：没有任何能力声明过的字段返回空数组', () => {
  const index = buildFieldIndex([fakeCapability('alpha', { foo: 'x' })])
  assert.deepEqual(findCapabilitiesForField(index, 'notExist'), [])
})
