import test from 'node:test'
import assert from 'node:assert/strict'
import { compareMetricResult } from './compare'
import type { MetricExpectation } from './types'

/** 比对器自己必须有测试：它要是写坏了（永远返回 pass），整套数值评测就成了摆设 */
const expected: MetricExpectation = {
  met: 2,
  unmet: 1,
  unknown: 1,
  total: 3,
  rate: 0.6667,
  perRow: { A: 'Y', B: 'Y', C: 'N', D: '' },
}

test('compareMetricResult：完全一致时通过', () => {
  const result = compareMetricResult(expected, { met: 2, unmet: 1, unknown: 1, total: 3, rate: 0.6667, perRow: { A: 'Y', B: 'Y', C: 'N', D: '' } })
  assert.deepEqual(result, { pass: true })
})

test('compareMetricResult：数字用字符串给也认（模型常把数字写成字符串）', () => {
  const result = compareMetricResult(expected, { met: '2', unmet: '1', unknown: '1', total: '3', rate: '0.6667', perRow: { A: 'Y', B: 'Y', C: 'N', D: '' } })
  assert.deepEqual(result, { pass: true })
})

test('compareMetricResult：null 当成未知判定，不算错', () => {
  const result = compareMetricResult(expected, { met: 2, unmet: 1, unknown: 1, total: 3, rate: 0.6667, perRow: { A: 'Y', B: 'Y', C: 'N', D: null } })
  assert.deepEqual(result, { pass: true })
})

test('compareMetricResult：逐单判错要点出是哪一单、期望什么', () => {
  const result = compareMetricResult(expected, { met: 1, unmet: 2, unknown: 1, total: 3, rate: 0.3333, perRow: { A: 'Y', B: 'N', C: 'N', D: '' } })
  assert.equal(result.pass, false)
  if (result.pass) return
  assert.match(result.detail, /逐单判错 1 单/)
  assert.match(result.detail, /B 期望 "Y" 实际 "N"/)
})

test('compareMetricResult：把未知算进分母要被抓出来（逐单全对但聚合错）', () => {
  const result = compareMetricResult(expected, { met: 2, unmet: 1, unknown: 1, total: 4, rate: 0.5, perRow: { A: 'Y', B: 'Y', C: 'N', D: '' } })
  assert.equal(result.pass, false)
  if (result.pass) return
  assert.doesNotMatch(result.detail, /逐单判错/)
  assert.match(result.detail, /total 期望 3 实际 4/)
  assert.match(result.detail, /rate 期望 0\.6667 实际 0\.5/)
})

test('compareMetricResult：缺 perRow 直接判失败（没法定位差异）', () => {
  const result = compareMetricResult(expected, { met: 2, unmet: 1, unknown: 1, total: 3, rate: 0.6667 })
  assert.equal(result.pass, false)
  if (result.pass) return
  assert.match(result.detail, /缺少 perRow/)
})

test('compareMetricResult：返回值不是对象时给出原始内容', () => {
  const result = compareMetricResult(expected, '0.67')
  assert.equal(result.pass, false)
  if (result.pass) return
  assert.match(result.detail, /不是对象/)
})

test('compareMetricResult：perRow 里编出不存在的运单号要被抓出来', () => {
  const result = compareMetricResult(expected, { met: 2, unmet: 1, unknown: 1, total: 3, rate: 0.6667, perRow: { A: 'Y', B: 'Y', C: 'N', D: '', ZZZ: 'Y' } })
  assert.equal(result.pass, false)
  if (result.pass) return
  assert.match(result.detail, /多出不存在的运单号：ZZZ/)
})

test('compareMetricResult：rate 容差内的浮点差异不算错', () => {
  const result = compareMetricResult(expected, { met: 2, unmet: 1, unknown: 1, total: 3, rate: 0.6666666, perRow: { A: 'Y', B: 'Y', C: 'N', D: '' } })
  assert.deepEqual(result, { pass: true })
})

test('没有逐单判定的口径：逐个字段比数字', () => {
  const expected = { lost: 3, inbound: 20, rate: 0.15 }
  assert.equal(compareMetricResult(expected, { lost: 3, inbound: 20, rate: 0.15 }).pass, true)
  assert.equal(compareMetricResult(expected, { lost: 3, inbound: 21, rate: 0.142857 }).pass, false)
})
