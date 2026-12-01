import assert from 'node:assert/strict'
import test from 'node:test'
import { sanitizeBusinessRow, sanitizeBusinessText, wrapUntrustedData } from './trustBoundary'

test('sanitizeBusinessText: 超长字段被截断并打上标记', () => {
  const long = 'a'.repeat(400)
  const out = sanitizeBusinessText(long)
  assert.ok(out.length < long.length)
  assert.match(out, /已截断/)
})

test('sanitizeBusinessText: 短字段原样返回', () => {
  assert.equal(sanitizeBusinessText('正常备注'), '正常备注')
})

test('sanitizeBusinessText: 控制字符被剔除，不动正常换行', () => {
  assert.equal(sanitizeBusinessText('a\u0007b'), 'ab')
  assert.equal(sanitizeBusinessText('line1\nline2'), 'line1\nline2')
})

test('sanitizeBusinessRow: 每个字符串字段都过一遍裁剪', () => {
  const row = { problemReason: 'x'.repeat(400), waybillNo: 'WB001' }
  const out = sanitizeBusinessRow(row)
  assert.ok(out.problemReason.length < 400)
  assert.equal(out.waybillNo, 'WB001')
})

test('wrapUntrustedData: 用显式标签包裹 JSON', () => {
  const wrapped = wrapUntrustedData({ a: 1 })
  assert.equal(wrapped, '<untrusted_business_data>{"a":1}</untrusted_business_data>')
})
