import assert from 'node:assert/strict'
import test from 'node:test'
import { interpretReducerRun } from './codeGenReducer'

test('interpretReducerRun: 正常结果原样透传', () => {
  const result = interpretReducerRun({ ok: true, result: 42, unknownFieldAccesses: [] })
  assert.deepEqual(result, { ok: true, result: 42 })
})

test('interpretReducerRun: 引用了不存在字段时判定为缺字段，不当成普通报错', () => {
  const result = interpretReducerRun({ ok: true, result: 0, unknownFieldAccesses: ['ndrStatus'] })
  assert.equal(result.ok, false)
  assert.deepEqual((result as { missingFields?: string[] }).missingFields, ['ndrStatus'])
})

test('interpretReducerRun: 代码本身报错时按普通报错处理，不带 missingFields', () => {
  const result = interpretReducerRun({ ok: false, error: 'boom' })
  assert.deepEqual(result, { ok: false, error: 'boom' })
})
