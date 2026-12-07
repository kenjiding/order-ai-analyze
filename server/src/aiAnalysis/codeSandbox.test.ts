import assert from 'node:assert/strict'
import util from 'node:util'
import test from 'node:test'
import { findMetricDefinition } from './core/businessGlossary'
import { runGeneratedReducer } from './codeSandbox'

test('runGeneratedReducer: 正常代码跑出聚合结果', () => {
  const rows = [
    { waybillNo: 'WB001', courierVendor: 'V1' },
    { waybillNo: 'WB002', courierVendor: 'V2' },
    { waybillNo: 'WB003', courierVendor: 'V1' },
  ]
  const code = 'function analyze(datasets) { return datasets.d1.filter(r => r.courierVendor === "V1").length; }'
  const run = runGeneratedReducer(code, { d1: rows }, 1000)
  assert.deepEqual(run, { ok: true, result: 2, unknownFieldAccesses: [] })
})

test('runGeneratedReducer: 多份数据集一起算——纵向合并由生成的代码自己写，不需要专门的合并工具', () => {
  const code = 'function analyze(datasets) { const all = [...datasets.d1, ...datasets.d2]; return { total: all.length, met: all.filter(r => r.verdict === "Y").length }; }'
  const run = runGeneratedReducer(
    code,
    { d1: [{ verdict: 'Y' }, { verdict: 'N' }], d2: [{ verdict: 'Y' }, { verdict: 'Y' }] },
    1000,
  )
  assert.equal(run.ok, true)
  // 逐字段断言而不是 deepEqual 整个对象：返回值是在 vm 的另一个 realm 里 new 出来的，
  // 原型跟本 realm 的 Object.prototype 不是同一个，assert.deepEqual（strict）会因为原型不同而失败。
  // 生产路径上这个结果马上会被 JSON.stringify，跨 realm 没有影响
  const result = (run as { result: { total: number; met: number } }).result
  assert.equal(result.total, 4, '整体指标必须在拼起来的全量上算，不是两份各算一次再相加')
  assert.equal(result.met, 3)
  assert.deepEqual((run as { unknownFieldAccesses: unknown[] }).unknownFieldAccesses, [])
})

test('runGeneratedReducer: 引用不存在的字段时，记下是哪一份数据集缺这个字段', () => {
  const code = 'function analyze(datasets) { return datasets.d2.filter(r => r.ndrStatus === "1").length; }'
  const run = runGeneratedReducer(code, { d1: [{ waybillNo: 'WB001' }], d2: [{ waybillNo: 'WB002' }] }, 1000)
  assert.deepEqual(run, { ok: true, result: 0, unknownFieldAccesses: [{ dataset: 'd2', field: 'ndrStatus' }] })
})

test('runGeneratedReducer: 同名字段在不同数据集各记一条，去重按"数据集+字段"而不是只看字段名', () => {
  const code = 'function analyze(datasets) { return [...datasets.d1, ...datasets.d2].map(r => r.missing).length; }'
  const run = runGeneratedReducer(code, { d1: [{ a: '1' }, { a: '2' }], d2: [{ a: '3' }] }, 1000)
  assert.deepEqual((run as { unknownFieldAccesses: unknown[] }).unknownFieldAccesses, [
    { dataset: 'd1', field: 'missing' },
    { dataset: 'd2', field: 'missing' },
  ])
})

test('runGeneratedReducer: 用 in 判断字段是否存在不算未知字段访问（合法的防御性写法）', () => {
  const code = 'function analyze(datasets) { return datasets.d1.filter(r => "ndrStatus" in r).length; }'
  const run = runGeneratedReducer(code, { d1: [{ waybillNo: 'WB001' }] }, 1000)
  assert.deepEqual(run, { ok: true, result: 0, unknownFieldAccesses: [] })
})

test('runGeneratedReducer: 访问数组方法/已有字段/继承方法不会被误判为未知字段', () => {
  const code = 'function analyze(datasets) { return datasets.d1.map(r => r.waybillNo + r.toString().length); }'
  const run = runGeneratedReducer(code, { d1: [{ waybillNo: 'WB001' }] }, 1000)
  assert.equal(run.ok, true)
  assert.deepEqual((run as { unknownFieldAccesses: unknown[] }).unknownFieldAccesses, [])
})

test('runGeneratedReducer: 代码本身抛异常时返回 error，不抛出', () => {
  const run = runGeneratedReducer('function analyze(datasets) { throw new Error("boom"); }', { d1: [] }, 1000)
  assert.equal(run.ok, false)
  assert.match((run as { ok: false; error: string }).error, /boom/)
})

test('runGeneratedReducer: 死循环被超时终止，不会一直挂着', () => {
  const run = runGeneratedReducer('function analyze(datasets) { while (true) {} }', { d1: [] }, 200)
  assert.equal(run.ok, false)
})

test('runGeneratedReducer: 沙箱里拿不到 require/process，碰到报错而不是真的访问到', () => {
  const run = runGeneratedReducer('function analyze(datasets) { return typeof require; }', { d1: [] }, 1000)
  assert.deepEqual(run, { ok: true, result: 'undefined', unknownFieldAccesses: [] })
})

test('runGeneratedReducer: 代码过长直接拒绝，不进 vm 编译', () => {
  const hugeCode = `function analyze(datasets) { return "${'x'.repeat(20_001)}"; }`
  const run = runGeneratedReducer(hugeCode, { d1: [] }, 1000)
  assert.equal(run.ok, false)
  assert.match((run as { ok: false; error: string }).error, /过长/)
})

test('runGeneratedReducer: 口径函数注入沙箱，生成的代码在分组后的每组行上调用——多个指标、按供应商拆分、合成综合分一次算完', () => {
  const tz = 'Australia/Melbourne'
  // 周四到件（2026-01-01）→ 11 点出仓日是次日周五；24H 窗口是派件 +24h（周五次日周六不能派送，用周一到件更稳妥，见下）
  const rows = [
    // V1：两单，11 点前派件 + 次日签收
    { waybillNo: 'A1', courierVendor: 'V1', firstDsArriveDate: '2026-01-01 15:00:00', scanDate: '2026-01-05 08:00:00', deliveryTime: '2026-01-02 10:00:00', signDate: '', lastProblemDate: '', dispatchStationTz: tz },
    { waybillNo: 'A2', courierVendor: 'V1', firstDsArriveDate: '2026-01-01 15:00:00', scanDate: '2026-01-05 08:00:00', deliveryTime: '2026-01-02 10:30:00', signDate: '', lastProblemDate: '', dispatchStationTz: tz },
    // V2：一单，11 点后才派件
    { waybillNo: 'B1', courierVendor: 'V2', firstDsArriveDate: '2026-01-01 15:00:00', scanDate: '2026-01-05 08:00:00', deliveryTime: '2026-01-02 12:00:00', signDate: '', lastProblemDate: '', dispatchStationTz: tz },
  ]
  const code = `function analyze(datasets) {
    const groups = {};
    for (const r of datasets.d1) (groups[r.courierVendor] = groups[r.courierVendor] || []).push(r);
    return Object.keys(groups).map(vendor => {
      const g = groups[vendor];
      const exit11 = metrics["11点出仓"](g);
      const d24 = metrics["24H派签"](g);
      return { vendor, before11Rate: exit11.rate, dispatch24Rate: d24.rate, score: exit11.rate * 0.5 + d24.rate * 0.5 };
    });
  }`
  const metrics = {
    '11点出仓': findMetricDefinition('11点出仓')!.compute!,
    '24H派签': findMetricDefinition('24H派签')!.compute!,
  }
  const run = runGeneratedReducer(code, { d1: rows }, 5000, metrics)
  assert.equal(run.ok, true, run.ok ? '' : run.error)
  const result = (run as { result: Array<{ vendor: string; before11Rate: number; dispatch24Rate: number; score: number }> }).result
  const byVendor = Object.fromEntries(result.map((r) => [r.vendor, r]))
  assert.equal(byVendor.V1.before11Rate, 1, 'V1 两单都在出仓日 11 点前派件')
  assert.equal(byVendor.V2.before11Rate, 0, 'V2 那单 12 点才派件')
  // 签收为空 → 24H 直接未达标（跟生产告警同一判定），说明这里调用的确实是登记的 compute，不是模型自己的公式
  assert.equal(byVendor.V1.dispatch24Rate, 0)
  assert.equal(byVendor.V1.score, 0.5)
  assert.deepEqual((run as { unknownFieldAccesses: unknown[] }).unknownFieldAccesses, [], '口径函数读可选字段不能被当成"生成的代码访问了不存在的字段"')
})

test('runGeneratedReducer: 口径函数读到数据集里没有的可选字段，不算生成代码的未知字段访问（守卫只管模型写的代码）', () => {
  let seen: Record<string, string>[] = []
  const metrics = { probe: (rows: Record<string, string>[]) => ((seen = rows), rows.map((r) => r.optionalField ?? 'none')) }
  const code = 'function analyze(datasets) { return metrics["probe"](datasets.d1.filter(r => r.waybillNo === "A")); }'
  const run = runGeneratedReducer(code, { d1: [{ waybillNo: 'A' }, { waybillNo: 'B' }] }, 1000, metrics)
  assert.equal(run.ok, true)
  assert.deepEqual((run as { unknownFieldAccesses: unknown[] }).unknownFieldAccesses, [])
  assert.equal(seen.length, 1)
  assert.equal(util.types.isProxy(seen[0]), false, '交给口径函数的必须是真实行，不是守卫 Proxy')
})

test('runGeneratedReducer: 口径函数的入参不是数组 → 报错让模型自纠，不静默算出空结果', () => {
  const run = runGeneratedReducer('function analyze(datasets) { return metrics["m"](datasets.d1[0]); }', { d1: [{ a: '1' }] }, 1000, { m: () => 1 })
  assert.equal(run.ok, false)
  assert.match((run as { error: string }).error, /行数组/)
})
