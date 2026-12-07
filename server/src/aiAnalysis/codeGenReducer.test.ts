import assert from 'node:assert/strict'
import test from 'node:test'
import { buildSystemPrompt, interpretReducerRun } from './codeGenReducer'

test('interpretReducerRun: 正常结果原样透传，并把算出它的那段代码一起带出来', () => {
  const result = interpretReducerRun({ ok: true, result: 42, unknownFieldAccesses: [] }, 'function analyze(datasets){return 42}')
  assert.deepEqual(result, { ok: true, result: 42, code: 'function analyze(datasets){return 42}' })
})

test('interpretReducerRun: 引用了不存在字段时判定为缺字段，报错里点明是哪份数据集缺', () => {
  const result = interpretReducerRun({ ok: true, result: 0, unknownFieldAccesses: [{ dataset: 'd2', field: 'ndrStatus' }] })
  assert.equal(result.ok, false)
  assert.match((result as { error: string }).error, /d2\.ndrStatus/)
  assert.deepEqual(
    (result as { missingFields?: string[] }).missingFields,
    ['ndrStatus'],
    'missingFields 要的是裸字段名——它拿去反查能力目录（fieldIndex），带上数据集名就查不到了',
  )
})

test('interpretReducerRun: 同一个字段在多份数据集都缺，反查目录只需要去重后的字段名', () => {
  const result = interpretReducerRun({
    ok: true,
    result: 0,
    unknownFieldAccesses: [
      { dataset: 'd1', field: 'weight' },
      { dataset: 'd2', field: 'weight' },
    ],
  })
  assert.deepEqual((result as { missingFields?: string[] }).missingFields, ['weight'])
})

test('interpretReducerRun: 代码本身报错时按普通报错处理，不带 missingFields', () => {
  const result = interpretReducerRun({ ok: false, error: 'boom' })
  assert.deepEqual(result, { ok: false, error: 'boom' })
})

test('buildSystemPrompt：有现成判定函数的口径，提示词里必须写明怎么调用；没有函数的口径要明说自己实现', () => {
  const prompt = buildSystemPrompt(
    { d1: { rows: [{ waybillNo: 'A' }], fieldDescriptions: { waybillNo: '运单号' } } },
    [
      { term: '24H派签', definition: '判定规则：R1', compute: () => ({}) },
      { term: 'ND（5D及以上）', definition: '判定规则：R2' },
    ],
  )
  assert.match(prompt, /【口径「24H派签」】\n判定规则：R1/)
  assert.match(prompt, /metrics\["24H派签"\]\(行数组\)/, '模型不知道沙箱里有这个函数就只能自己重写口径——这条是整个机制的入口')
  assert.match(prompt, /【口径「ND（5D及以上）」】\n判定规则：R2\n这条口径没有现成函数/)
  assert.doesNotMatch(prompt, /metrics\["ND/, '没填 compute 的口径不能让模型以为有函数可调，调了会直接报错')
  assert.match(prompt, /必须在这一个 analyze 函数里全部算完/, '多指标/多维度一次算完的契约在提示词里')
})

test('buildSystemPrompt：没有口径时不出现口径段落（开放式问法）', () => {
  const prompt = buildSystemPrompt({ d1: { rows: [], fieldDescriptions: {} } })
  assert.doesNotMatch(prompt, /已登记的业务口径/)
})
