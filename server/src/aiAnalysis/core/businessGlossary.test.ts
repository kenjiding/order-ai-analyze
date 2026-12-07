import test from 'node:test'
import assert from 'node:assert/strict'
import { BUSINESS_GLOSSARY, findMetricDefinition, renderMetricDefinition } from './businessGlossary'
import { listCapabilities } from '../toolRegistry'

/**
 * 口径登记表的护栏。
 *
 * 这几条约束对应的是"模型最容易自由发挥的四个地方"：挑错时间字段、分母算错、把空值当未达标、
 * 工作日没跳周末。口径里少写一条，模型就会自己编一个——而且编错了结果看起来完全合理。
 * 所以这里不是风格检查，是正确性闸门。
 */

test('护栏：每条已登记口径都必须写明 判定规则 / 用哪些字段 / 分母 / 空值处理 / 日期锚定字段', () => {
  for (const term of BUSINESS_GLOSSARY) {
    if (!term.definition) continue
    const { rule, fields, denominator, unknown, dateAnchorField } = term.definition
    assert.ok(rule?.trim(), `口径「${term.term}」缺 rule（判定规则）`)
    assert.ok(fields?.length, `口径「${term.term}」缺 fields——不点名用哪个字段，模型会挑错（墨尔本时间 vs 当地时间）`)
    assert.ok(denominator?.trim(), `口径「${term.term}」缺 denominator（分母）`)
    assert.ok(unknown?.trim(), `口径「${term.term}」缺 unknown（空值怎么算）——空不等于未达标`)
    assert.ok(
      dateAnchorField?.trim(),
      `口径「${term.term}」缺 dateAnchorField——不点名"今天/昨天"按哪个字段筛，模型会在不同问法里挑不同字段，` +
        '导致同一天算出不同的基础单量',
    )
  }
})

test('护栏：按当地时钟判断的口径必须用 Local 字段，不能用墨尔本原始字段', () => {
  for (const term of BUSINESS_GLOSSARY) {
    const definition = term.definition
    if (!definition?.workday) continue // 只有涉及日历/时钟点的口径才受这条约束
    // 填了 compute 的口径不走这条约束：判定由 compute 函数做（提示词要求模型直接调用它，不重写判定逻辑），
    // 模型挑错字段的风险不存在；compute 内部自己要不要用 xxxLocal 字段是实现细节，不该被这条"给模型看的提示"约束
    if (definition.compute) continue
    const fieldText = definition.fields.join(' ')
    assert.match(
      fieldText,
      /Local/,
      `口径「${term.term}」涉及工作日/时钟点判断，fields 里必须点名带 Local 的字段（当地时间），否则各州时差会算错`,
    )
  }
})

test('护栏：术语指向的能力必须真实存在，pending 的术语不能已经有能力覆盖', async () => {
  const ids = new Set((await listCapabilities()).map((c) => c.id))
  for (const term of BUSINESS_GLOSSARY) {
    for (const related of term.relatedCapabilityIds) {
      assert.ok(ids.has(related), `术语「${term.term}」指向了不存在的能力 ${related}`)
    }
    if (term.status === 'pending') {
      assert.equal(
        term.relatedCapabilityIds.filter((id) => ids.has(id)).length,
        0,
        `术语「${term.term}」标为 pending，但它指向的能力已经注册了——状态过期了，改成 ready`,
      )
    }
  }
})

test('renderMetricDefinition：五个必填项都进文本，工作日规则有才进', () => {
  const rendered = renderMetricDefinition({
    rule: '签收减派件 <= 24 小时',
    fields: ['deliveryTime', 'signDate'],
    denominator: '达标+未达标',
    unknown: '任一为空不进分母',
    dateAnchorField: 'scanDate',
  })
  assert.match(rendered, /判定规则：签收减派件 <= 24 小时/)
  assert.match(rendered, /必须使用的字段：deliveryTime、signDate/)
  assert.match(rendered, /分母：达标\+未达标/)
  assert.match(rendered, /判定不了（未知）的处理：任一为空不进分母/)
  assert.match(rendered, /筛选"属于那天"的运单必须用这个字段的日期部分：scanDate/)
  assert.doesNotMatch(rendered, /工作日规则/)
})

test('renderMetricDefinition：输出格式要求只给离线评测用，线上问法是自由的，不能被"必须返回 perRow"约束', () => {
  const definition = { rule: 'r', fields: ['f'], denominator: 'd', unknown: 'u', dateAnchorField: 'scanDate', outputShape: '返回格式必须是 {...}' }
  assert.doesNotMatch(renderMetricDefinition(definition), /返回格式/)
  assert.match(renderMetricDefinition(definition, true), /返回格式必须是/)
})

test('findMetricDefinition：认词类术语没有口径，指标类有', () => {
  assert.equal(findMetricDefinition('滞留'), undefined, '滞留是认词类术语，不该有可执行口径')
  assert.equal(findMetricDefinition(undefined), undefined)
  assert.equal(findMetricDefinition('压根不存在的词'), undefined)
  assert.ok(findMetricDefinition('24H派签'), '24H派签是指标类术语，必须有可执行口径')
  assert.ok(findMetricDefinition(' 11点出仓 '), '术语名前后空白要能容错——模型填参数时常带空格')
})

/**
 * compute 逃生舱的护栏：24H派签/2D/3D/4D/11点出仓这几条有公式的口径不该再丢给模型现场写代码算，
 * ND 则必须继续走模型（没有固定窗口小时数），防止以后有人"顺手"把 compute 加全或者删掉。
 */
test('护栏：有固定公式的口径必须填 compute，不能再让模型现场写代码算', () => {
  for (const term of ['24H派签', '2D', '3D', '4D', '11点出仓', '本地件次日签收']) {
    assert.ok(typeof findMetricDefinition(term)?.compute === 'function', `口径「${term}」应该填 compute，不该还在走模型现场写代码`)
  }
  assert.equal(findMetricDefinition('ND（5D及以上）')?.compute, undefined, 'ND 的窗口小时数由用户问法决定，compute 拿不到这个参数，应该继续走模型')
})

test('24H派签 compute：跟生产 isDispatch24hMet 同一套口径——没签收直接算未达标（不看窗口过没过），周五到件延到下周一才是固定截止', () => {
  const compute = findMetricDefinition('24H派签')!.compute!
  const tz = 'Australia/Adelaide'
  const result = compute([
    // 周一到件（2024-06-24）→ 次日周二能派送 → 滚动 24h
    { waybillNo: 'A', scanDate: '2024-06-24 08:00:00', deliveryTime: '2024-06-25 08:00:00', signDate: '2024-06-25 20:00:00', dispatchStationTz: tz }, // 12h，达标
    { waybillNo: 'B', scanDate: '2024-06-24 08:00:00', deliveryTime: '2024-06-25 08:00:00', signDate: '2024-06-27 09:00:00', dispatchStationTz: tz }, // 超窗口，未达标
    { waybillNo: 'C', scanDate: '2024-06-24 08:00:00', deliveryTime: '2024-06-25 08:00:00', signDate: '', dispatchStationTz: tz }, // 从未签收 → 直接未达标，不管窗口是不是还没到期
    { waybillNo: 'D', scanDate: '', deliveryTime: '', signDate: '', dispatchStationTz: tz }, // 连到件日都没有 → 定不了窗口规则，判定不了
    { waybillNo: 'E', scanDate: '2024-06-24 08:00:00', deliveryTime: '2024-06-25 08:00:00', signDate: '', dispatchStationTz: '' }, // 没有站点时区 → 判定不了
    // 本次派送问题件上报时间在窗口截止前，等同已签收
    { waybillNo: 'F', scanDate: '2024-06-24 08:00:00', deliveryTime: '2024-06-25 08:00:00', signDate: '', lastProblemDate: '2024-06-25 10:00:00', dispatchStationTz: tz },
    // 周五到件（2024-06-21）→ 次日周六不能派送 → 固定延到下周一 23:59:59；周一 09:00 签收，原始"派件+24h"早超了但官方口径达标
    { waybillNo: 'G', scanDate: '2024-06-21 08:00:00', deliveryTime: '2024-06-22 08:00:00', signDate: '2024-06-24 09:00:00', dispatchStationTz: tz },
  ]) as { perRow: Record<string, string> }
  assert.deepEqual(result.perRow, { A: 'Y', B: 'N', C: 'N', D: '', E: '', F: 'Y', G: 'Y' })
})

test('2D/3D/4D compute：起点是 scanDate（入站时间）不是 deliveryTime，窗口随 N 变；还没签收按截止时间是否已过区分判定不了/未达标', () => {
  const windows: [string, number][] = [['2D', 48], ['3D', 72], ['4D', 96]]
  for (const [term, hours] of windows) {
    const compute = findMetricDefinition(term)!.compute!
    const result = compute([
      { waybillNo: 'A', scanDate: '2026-01-01 00:00:00', signDate: `2026-01-0${1 + hours / 24} 00:00:00`, deliveryTime: '2099-01-01 00:00:00' },
      { waybillNo: 'B', scanDate: '2026-01-01 00:00:00', signDate: '', deliveryTime: '2026-01-01 00:00:01' },
      { waybillNo: 'C', scanDate: '2099-01-01 00:00:00', signDate: '', deliveryTime: '' },
    ]) as { perRow: Record<string, string> }
    assert.equal(result.perRow.A, 'Y', `${term}：刚好等于窗口小时数应该算达标`)
    assert.equal(result.perRow.B, 'N', `${term}：signDate 为空 + 窗口截止时间（scanDate+${hours}h）早就过了 → 真未达标，deliveryTime 不该被拿来算`)
    assert.equal(result.perRow.C, '', `${term}：scanDate 在未来，窗口还没到期 → 还在等，判定不了`)
  }
})

test('11点出仓 compute：跟生产 isBefore11Exit 同一套口径——没派件直接算未达标（不看截止时间过没过）', () => {
  const compute = findMetricDefinition('11点出仓')!.compute!
  const tz = 'Australia/Melbourne'
  const result = compute([
    // 周四到件（2026-01-01）→ 出仓日次日周五（2026-01-02）
    { waybillNo: 'A', firstDsArriveDate: '2026-01-01 15:00:00', deliveryTime: '2026-01-02 10:59:00', dispatchStationTz: tz },
    { waybillNo: 'B', firstDsArriveDate: '2026-01-01 15:00:00', deliveryTime: '2026-01-02 11:01:00', dispatchStationTz: tz },
    // 周五到件（2026-01-02）是周五/六/日 → 出仓日跳到下周一（2026-01-05）
    { waybillNo: 'C', firstDsArriveDate: '2026-01-02 09:00:00', deliveryTime: '2026-01-05 10:00:00', dispatchStationTz: tz },
    { waybillNo: 'D', firstDsArriveDate: '', deliveryTime: '2026-01-02 10:00:00', dispatchStationTz: tz },
    { waybillNo: 'E', firstDsArriveDate: '2026-01-01 15:00:00', deliveryTime: '2026-01-02 10:00:00', dispatchStationTz: '' },
    // 还没派件 → 直接未达标，不管现在是不是已经过了出仓截止时间
    { waybillNo: 'F', firstDsArriveDate: '2026-01-01 15:00:00', deliveryTime: '', dispatchStationTz: tz },
  ]) as { perRow: Record<string, string> }
  assert.deepEqual(result.perRow, { A: 'Y', B: 'N', C: 'Y', D: '', E: '', F: 'N' })
})

test('本地件次日签收 compute：按入站日历日的次日 23:59:59 判定（不是滚动 24h），只统计本地件，没签收按截止点是否已过区分', () => {
  const compute = findMetricDefinition('本地件次日签收')!.compute!
  const local = { clientCodeBrand: 'local' }
  const result = compute([
    { waybillNo: 'A', ...local, scanDate: '2025-01-06 23:00:00', signDate: '2025-01-07 22:00:00' }, // 滚动算 23h 也达标，换个更能区分的↓
    { waybillNo: 'B', ...local, scanDate: '2025-01-06 01:00:00', signDate: '2025-01-07 23:00:00' }, // 相隔 46h：滚动 24h 会判未达标，日历日次日内 → 达标
    { waybillNo: 'C', ...local, scanDate: '2025-01-06 23:00:00', signDate: '2025-01-07 23:59:59' }, // 恰好等于截止点 → 达标
    { waybillNo: 'D', ...local, scanDate: '2025-01-06 08:00:00', signDate: '2025-01-08 00:00:00' }, // 后天 0 点 → 未达标
    { waybillNo: 'E', ...local, scanDate: '2025-01-06 08:00:00', signDate: '' }, // 没签收且截止点早过 → 未达标
    { waybillNo: 'F', ...local, scanDate: '2099-01-01 08:00:00', signDate: '' }, // 没签收但截止点在未来 → 还在等，判定不了
    { waybillNo: 'G', ...local, scanDate: '', signDate: '2025-01-07 10:00:00' }, // 没有入站日 → 判定不了
    { waybillNo: 'H', clientCodeBrand: 'temu', scanDate: '2025-01-06 08:00:00', signDate: '2025-01-07 10:00:00' }, // 非本地件：不进分母，也不进 perRow
    { waybillNo: 'I', scanDate: '2025-01-06 08:00:00', signDate: '2025-01-07 10:00:00' }, // 没有品牌字段：不当本地件
  ]) as { met: number; unmet: number; unknown: number; total: number; rate: number; perRow: Record<string, string> }
  assert.deepEqual(result.perRow, { A: 'Y', B: 'Y', C: 'Y', D: 'N', E: 'N', F: '', G: '' })
  assert.deepEqual([result.met, result.unmet, result.unknown, result.total, result.rate], [3, 2, 2, 5, 0.6])
})
