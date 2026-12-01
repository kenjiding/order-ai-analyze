import assert from 'node:assert/strict'
import test from 'node:test'
import { runGeneratedReducer } from './codeSandbox'

test('runGeneratedReducer: 正常代码跑出聚合结果', () => {
  const rows = [
    { waybillNo: 'WB001', courierVendor: 'V1' },
    { waybillNo: 'WB002', courierVendor: 'V2' },
    { waybillNo: 'WB003', courierVendor: 'V1' },
  ]
  const code = 'function analyze(rows) { return rows.filter(r => r.courierVendor === "V1").length; }'
  const run = runGeneratedReducer(code, rows, 1000)
  assert.deepEqual(run, { ok: true, result: 2 })
})

test('runGeneratedReducer: 代码本身抛异常时返回 error，不抛出', () => {
  const code = 'function analyze(rows) { throw new Error("boom"); }'
  const run = runGeneratedReducer(code, [], 1000)
  assert.equal(run.ok, false)
  assert.match((run as { ok: false; error: string }).error, /boom/)
})

test('runGeneratedReducer: 死循环被超时终止，不会一直挂着', () => {
  const code = 'function analyze(rows) { while (true) {} }'
  const run = runGeneratedReducer(code, [], 200)
  assert.equal(run.ok, false)
})

test('runGeneratedReducer: 沙箱里拿不到 require/process，碰到报错而不是真的访问到', () => {
  const code = 'function analyze(rows) { return typeof require; }'
  const run = runGeneratedReducer(code, [], 1000)
  assert.deepEqual(run, { ok: true, result: 'undefined' })
})

test('runGeneratedReducer: 代码过长直接拒绝，不进 vm 编译', () => {
  const hugeCode = `function analyze(rows) { return "${'x'.repeat(20_001)}"; }`
  const run = runGeneratedReducer(hugeCode, [], 1000)
  assert.equal(run.ok, false)
  assert.match((run as { ok: false; error: string }).error, /过长/)
})
