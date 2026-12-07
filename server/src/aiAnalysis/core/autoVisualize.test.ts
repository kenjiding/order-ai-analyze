import assert from 'node:assert/strict'
import test from 'node:test'
import { extractExportableRows, extractRowsLabels, pickChartableRows, tryExtractChartableRows, tryExtractSheets } from './autoVisualize'
import type { CollectedCapabilityResult } from './capability'

test('tryExtractSheets：按 codeGenReducer 规则 10 的 sheets 契约取出多张表，字段标签退回原始字段名兜底', () => {
  const result = {
    sheets: [
      { name: 'AUS| 店铺关门', rows: [{ waybillNo: 'A1' }, { waybillNo: 'A2' }], rowsLabels: { waybillNo: '运单号' } },
      { name: '没有联系上', rows: [{ waybillNo: 'B1' }] },
    ],
  }
  const sheets = tryExtractSheets(result)
  assert.equal(sheets?.length, 2)
  assert.equal(sheets?.[0].name, 'AUS| 店铺关门')
  assert.deepEqual(sheets?.[0].rows, [{ waybillNo: 'A1' }, { waybillNo: 'A2' }])
  assert.equal(sheets?.[0].fieldDescriptions.waybillNo, '运单号')
  assert.equal(sheets?.[1].fieldDescriptions.waybillNo, 'waybillNo（原始字段，没有现成的中文说明，参考样例数据判断含义）')
})

test('tryExtractSheets：没有 sheets 字段，或者某一项形状不对（缺 name/rows 不是数组）就跳过/返回 undefined，不抛异常', () => {
  assert.equal(tryExtractSheets({ rows: [{ a: 1 }, { a: 2 }] }), undefined)
  assert.equal(tryExtractSheets('纯文本结论'), undefined)
  const partiallyValid = { sheets: [{ name: '有效', rows: [{ a: 1 }] }, { rows: [{ a: 1 }] }, { name: '行不是数组', rows: 'oops' }] }
  const sheets = tryExtractSheets(partiallyValid)
  assert.equal(sheets?.length, 1)
  assert.equal(sheets?.[0].name, '有效')
})

test('tryExtractChartableRows：数组形式（一批同形状对象）直接当行数组', () => {
  const result = [
    { dimension: '2D', rate: 80.71 },
    { dimension: '3D', rate: 91.65 },
  ]
  assert.deepEqual(tryExtractChartableRows(result), result)
})

test('tryExtractChartableRows："键 -> 对象"的映射会把键展开成 key 字段', () => {
  const result = { '2D': { total: 1771, met: 1402 }, '3D': { total: 1771, met: 1592 } }
  assert.deepEqual(tryExtractChartableRows(result), [
    { key: '2D', total: 1771, met: 1402 },
    { key: '3D', total: 1771, met: 1592 },
  ])
})

test('tryExtractChartableRows："键 -> 对象"映射里 value 自己也有个叫 key 的字段时，分组标识不能被覆盖', () => {
  const result = { '2D': { key: '别的含义', total: 1771 } }
  const rows = tryExtractChartableRows(result)
  // 只有一个分组，长度不够 MIN_CHARTABLE_ROWS，先确认单独这条规则时用两组
  assert.equal(rows, undefined)

  const twoGroups = { '2D': { key: '别的含义', total: 1771 }, '3D': { total: 999 } }
  assert.deepEqual(tryExtractChartableRows(twoGroups), [
    { total: 1771, key: '2D' },
    { total: 999, key: '3D' },
  ])
})

test('tryExtractChartableRows：只有一行/标量/无法识别的形状返回 undefined，不强行可视化', () => {
  assert.equal(tryExtractChartableRows(42), undefined)
  assert.equal(tryExtractChartableRows('纯文本结论'), undefined)
  assert.equal(tryExtractChartableRows({ total: 1771 }), undefined)
  assert.equal(tryExtractChartableRows([]), undefined)
  assert.equal(tryExtractChartableRows([{ dimension: '2D', rate: 80.71 }]), undefined)
})

test('tryExtractChartableRows：顶层不是可对比记录，但外层对象的某个字段是（模型常见的"总体+明细"包一层写法），要往下一层找', () => {
  const result = {
    overall: { validCount: 7, avgRate2D: 97.6 },
    bySupplier: [
      { supplierName: 'A', validCount: 100, rate2D: 97.07 },
      { supplierName: 'B', validCount: 80, rate2D: 98.96 },
    ],
  }
  assert.deepEqual(tryExtractChartableRows(result), result.bySupplier)
})

test('tryExtractChartableRows：下一层有多个候选字段都像可对比记录，选行数最多的那个', () => {
  const result = {
    byRegion: [{ a: 1 }, { a: 2 }],
    bySupplier: [{ b: 1 }, { b: 2 }, { b: 3 }],
  }
  assert.deepEqual(tryExtractChartableRows(result), result.bySupplier)
})

test('tryExtractChartableRows：显式的 rows 字段（codeGenReducer 要求的约定）优先于结构猜测，即使别的字段看起来数据更多', () => {
  const result = {
    rows: [{ supplierName: 'A', rate2D: 97.07 }, { supplierName: 'B', rate2D: 98.96 }],
    // 故意放一个行数更多、但不是真正主数据的字段——如果走"猜结构选行数最多"的兜底逻辑会选错，
    // 显式 rows 字段必须直接赢，不跟它比行数
    irrelevantBigArray: [{ x: 1 }, { x: 2 }, { x: 3 }, { x: 4 }],
  }
  assert.deepEqual(tryExtractChartableRows(result), result.rows)
})

test('tryExtractChartableRows：模型没遵守 rows 约定时，兜底逻辑仍然按结构猜测生效', () => {
  const result = { bySupplier: [{ a: 1 }, { a: 2 }] }
  assert.deepEqual(tryExtractChartableRows(result), result.bySupplier)
})

test('tryExtractChartableRows：明细行自己内部的嵌套数组（比如 worstDrivers）不会抢占外层真正的主数据', () => {
  const result = {
    bySupplier: [
      { supplierName: 'A', worstDrivers: [{ name: '张三' }, { name: '李四' }, { name: '王五' }] },
      { supplierName: 'B', worstDrivers: [{ name: '赵六' }, { name: '钱七' }, { name: '孙八' }] },
    ],
  }
  // bySupplier 只有 2 行，worstDrivers 每个有 3 行——如果按"行数最多"选错了层级，会选中某一行的
  // worstDrivers 而不是外层真正要对比的 bySupplier；因为只往下找一层、不递归进数组元素内部，
  // 这里应该且只应该匹配到 bySupplier 本身。
  assert.deepEqual(tryExtractChartableRows(result), result.bySupplier)
})

test('tryExtractChartableRows：两个候选字段集合完全一样（met/unmet 各5条，都是 {waybillNo}）要合并，不能只认行数最多的那个丢掉另一半', () => {
  const result = {
    met: [{ waybillNo: 'A1' }, { waybillNo: 'A2' }, { waybillNo: 'A3' }, { waybillNo: 'A4' }, { waybillNo: 'A5' }],
    unmet: [{ waybillNo: 'B1' }, { waybillNo: 'B2' }, { waybillNo: 'B3' }, { waybillNo: 'B4' }, { waybillNo: 'B5' }],
    totalMet: 33,
    totalUnmet: 99,
  }
  const rows = tryExtractChartableRows(result)
  assert.equal(rows?.length, 10, '两组行数一样时不能只留一组——真实反馈：图表上"不达标"显示 0，是另一半数据被整个丢掉了')
  assert.deepEqual(
    rows?.map((r) => r.key),
    ['met', 'met', 'met', 'met', 'met', 'unmet', 'unmet', 'unmet', 'unmet', 'unmet'],
    '合并后每一行要打上来自 met 还是 unmet，不然图表分不清哪些是达标哪些是未达标',
  )
})

function analyticsEntry(items: Array<Record<string, unknown>>): CollectedCapabilityResult {
  return { capabilityId: 'dispatch24h', glossary: {}, result: { kind: 'analytics', overall: {}, items, caveats: [] } }
}

function contentEntry(content: string): CollectedCapabilityResult {
  return { capabilityId: 'analyzeDataset', glossary: {}, result: { kind: 'content', content, caveats: [] } }
}

test('pickChartableRows：capability 的 analytics.items 直接可用', () => {
  const collected = [analyticsEntry([{ dimension: '2D', rate: 80.71 }, { dimension: '3D', rate: 91.65 }])]
  assert.deepEqual(pickChartableRows(collected), [
    { dimension: '2D', rate: '80.71' },
    { dimension: '3D', rate: '91.65' },
  ])
})

test('pickChartableRows：analyze_dataset 的 content 是 JSON 文本，解析后同样识别', () => {
  const collected = [contentEntry(JSON.stringify({ '2D': { total: 1771, met: 1402 }, '3D': { total: 1771, met: 1592 } }))]
  assert.deepEqual(pickChartableRows(collected), [
    { total: '1771', met: '1402', key: '2D' },
    { total: '1771', met: '1592', key: '3D' },
  ])
})

test('pickChartableRows：倒着扫，最近一条能画图的结果优先，不是从头找第一条', () => {
  const collected = [
    analyticsEntry([{ a: 1 }, { a: 2 }]),
    contentEntry('这是一句话结论，不是 JSON'),
    analyticsEntry([{ b: 10 }, { b: 20 }]),
  ]
  assert.deepEqual(pickChartableRows(collected), [{ b: '10' }, { b: '20' }])
})

test('pickChartableRows：全都挑不出可视化数据时返回 undefined，不强行画图', () => {
  const collected = [contentEntry('共 266 条记录，下面只是样例'), analyticsEntry([{ a: 1 }])]
  assert.equal(pickChartableRows(collected), undefined)
})

test('pickChartableRows：items 里嵌套对象/数组字段（比如 worstDrivers）转成 JSON 文本，不能变成 "[object Object]"', () => {
  const collected = [
    analyticsEntry([
      { scopeKey: 'A', worstDrivers: [{ courierName: '张三', total: 10, met: 9 }], dispatchRate24h: null },
      { scopeKey: 'B', worstDrivers: [], dispatchRate24h: 0.5 },
    ]),
  ]
  const rows = pickChartableRows(collected)
  assert.equal(rows?.[0]?.worstDrivers, JSON.stringify([{ courierName: '张三', total: 10, met: 9 }]))
  assert.ok(!rows?.[0]?.worstDrivers.includes('[object Object]'))
})

test('pickChartableRows：空 collected 返回 undefined', () => {
  assert.equal(pickChartableRows([]), undefined)
})

test('extractRowsLabels：取出模型按约定带的字段 → 中文标签映射', () => {
  const result = { rows: [{ courierVendor: 'A', total: 10 }], rowsLabels: { courierVendor: '承运商', total: '总单量' } }
  assert.deepEqual(extractRowsLabels(result), { courierVendor: '承运商', total: '总单量' })
})

test('extractRowsLabels：rowsLabels 里混了非字符串 value → 过滤掉，不把非法值当标签用', () => {
  const result = { rowsLabels: { courierVendor: '承运商', total: 10 } }
  assert.deepEqual(extractRowsLabels(result), { courierVendor: '承运商' })
})

test('extractRowsLabels：模型没按约定带 rowsLabels，或者结果压根不是对象 → 返回空对象，不抛异常', () => {
  assert.deepEqual(extractRowsLabels({ rows: [] }), {})
  assert.deepEqual(extractRowsLabels(42), {})
  assert.deepEqual(extractRowsLabels(null), {})
})

test('extractExportableRows：任何形状的分析结果都能导出——单行汇总、单个对象、一批对象、带 rows 的对象各有归宿', () => {
  // 以前只有"≥2 行可比较的表"才登记成数据集，下面这几种全是 undefined，用户说"导出分析数据"时它们不存在
  assert.deepEqual(extractExportableRows({ met: 8, unmet: 2, total: 10, rate: 0.8, rowsLabels: { met: '达标数' } }), {
    rows: [{ met: 8, unmet: 2, total: 10, rate: 0.8 }],
    labels: { met: '达标数' },
  })
  assert.deepEqual(extractExportableRows({ rows: [{ vendor: 'V1', rate: 0.9 }], rowsLabels: { vendor: '供应商' } }), {
    rows: [{ vendor: 'V1', rate: 0.9 }],
    labels: { vendor: '供应商' },
  })
  assert.deepEqual(extractExportableRows([{ a: 1 }])?.rows, [{ a: 1 }])
  assert.deepEqual(extractExportableRows({ byVendor: { V1: { rate: 1 }, V2: { rate: 0 } } })?.rows.length, 2, '像表格的照旧走原来的结构探测')
})

test('extractExportableRows：标量/空结果没有表可导出，返回 undefined 而不是编一行', () => {
  assert.equal(extractExportableRows(42), undefined)
  assert.equal(extractExportableRows('一句话结论'), undefined)
  assert.equal(extractExportableRows(null), undefined)
  assert.equal(extractExportableRows([]), undefined)
  assert.equal(extractExportableRows({ rowsLabels: { a: 'A' } }), undefined)
})
