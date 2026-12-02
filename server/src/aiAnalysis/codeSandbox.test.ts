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
  assert.deepEqual(run, { ok: true, result: 2, unknownFieldAccesses: [] })
})

test('runGeneratedReducer: 引用数据集里不存在的字段，不抛异常但记录到 unknownFieldAccesses', () => {
  const rows = [{ waybillNo: 'WB001' }]
  const code = 'function analyze(rows) { return rows.filter(r => r.ndrStatus === "1").length; }'
  const run = runGeneratedReducer(code, rows, 1000)
  assert.deepEqual(run, { ok: true, result: 0, unknownFieldAccesses: ['ndrStatus'] })
})

test('runGeneratedReducer: 用 in 判断字段是否存在不算未知字段访问（合法的防御性写法）', () => {
  const rows = [{ waybillNo: 'WB001' }]
  const code = 'function analyze(rows) { return rows.filter(r => "ndrStatus" in r).length; }'
  const run = runGeneratedReducer(code, rows, 1000)
  assert.deepEqual(run, { ok: true, result: 0, unknownFieldAccesses: [] })
})

test('runGeneratedReducer: 访问数组方法/已有字段/继承方法不会被误判为未知字段', () => {
  const rows = [{ waybillNo: 'WB001' }]
  const code = 'function analyze(rows) { return rows.map(r => r.waybillNo + r.toString().length); }'
  const run = runGeneratedReducer(code, rows, 1000)
  assert.equal(run.ok, true)
  assert.deepEqual((run as { unknownFieldAccesses: string[] }).unknownFieldAccesses, [])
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
  assert.deepEqual(run, { ok: true, result: 'undefined', unknownFieldAccesses: [] })
})

test('runGeneratedReducer: 代码过长直接拒绝，不进 vm 编译', () => {
  const hugeCode = `function analyze(rows) { return "${'x'.repeat(20_001)}"; }`
  const run = runGeneratedReducer(hugeCode, [], 1000)
  assert.equal(run.ok, false)
  assert.match((run as { ok: false; error: string }).error, /过长/)
})
