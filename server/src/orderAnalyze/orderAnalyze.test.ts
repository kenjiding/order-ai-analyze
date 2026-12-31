import assert from 'node:assert/strict'
import test from 'node:test'
import type { ScanInterceptLog } from '../imile/interceptLogs'
import { normalizeTrackEvent } from '../imile/track'
import type { TrackEvent } from '../imile/track'
import { compareRegressionCase } from './regression/compare'
import { applyFactGuardrails, classifyOrderFromFacts } from './decisionRules'
import { normalizeSubType } from './exceptionCatalog'
import { parseOrderAnalyzeResults, prepareAnalyzeCategories } from './prompt'
import {
  deriveTrackFacts,
  isSorterChuteAssignmentEvent,
  isStationLossClosureEvent,
  stripStationLossClosureEvents,
  summarizeTracks,
} from './trackFacts'
import { formatCurrentResponsibilityParty, runOrderAnalyzePipeline } from './pipeline'
import {
  classifyOperatorForWarehouse,
  findWarehouseProfileByName,
  runWithWarehouseProfileContext,
  type WarehouseConfigDto,
} from './warehouseProfiles'
import type { OrderAnalyzeResult, TrackFacts } from './types'

function track(time: string, content: string, trackType = '', trackStageTx = ''): TrackEvent {
  return { time, content, trackType, trackStageTx }
}

function daysAgo(days: number, time = '10:00:00'): string {
  const d = new Date()
  d.setHours(0, 0, 0, 0)
  d.setDate(d.getDate() - days)
  return `${d.toISOString().slice(0, 10)} ${time}`
}

function baseResult(patch: Partial<OrderAnalyzeResult> = {}): OrderAnalyzeResult {
  return {
    orderNo: 'T1',
    lossScope: '库内丢失',
    exceptionCategoryId: '',
    reason: '模型初判',
    confidence: 0.9,
    ...patch,
  }
}

test('normalizeTrackEvent 保留完整业务文本仅去掉 HTML', () => {
  const normalized = normalizeTrackEvent({
    time: '2026.05.01 21:04',
    trackType: '<span>Delivery</span>',
    trackStageTx: '<b>派送</b>',
    content:
      '【ADL DS】包裹正在派送中(派件员: ADL-JC-city-A,ID: D001,电话: +61 412 345 678)。<script>alert(1)</script>操作员【ADL-JC-city-A】',
  })

  assert.deepEqual(normalized, {
    time: '2026-05-01 21:04:00',
    trackType: 'Delivery',
    trackStageTx: '派送',
    content:
      '【ADL DS】包裹正在派送中(派件员: ADL-JC-city-A,ID: D001,电话: +61 412 345 678)。操作员【ADL-JC-city-A】',
    proofFileKeys: undefined,
  })
})

test('商家销毁终态优先纠正为暂无异常', () => {
  const facts = deriveTrackFacts([
    track('2024-01-01 10:00:00', '操作员【10001】 已盘点'),
    track('2024-01-02 10:00:00', '商家已反馈NDR处理意见[销毁]'),
  ])
  const guarded = applyFactGuardrails(baseResult(), facts)

  assert.equal(guarded.lossScope, '暂无异常')
  assert.equal(guarded.needsReview, false)
  assert.equal(guarded.appliedDecisionRuleId, 'merchant_destroy_terminal')
})

test('商家暂存未预约派送时纠正为暂无异常且子类型为暂存', () => {
  const facts = deriveTrackFacts([
    track('2024-01-01 10:00:00', '操作员【10001】 已盘点'),
    track('2024-01-02 10:00:00', '包裹确认派送结束, 将按照商家反馈意见[暂存]进行处理'),
  ])
  const guarded = applyFactGuardrails(baseResult(), facts)

  assert.equal(guarded.lossScope, '暂无异常')
  assert.equal(guarded.exceptionCategoryId, '暂存')
  assert.equal(guarded.needsReview, false)
})

test('暂存后出现预约派送会释放暂存状态', () => {
  const facts = deriveTrackFacts([
    track('2024-01-01 10:00:00', '操作员【10001】 已盘点'),
    track('2024-01-02 10:00:00', '商家已反馈NDR处理意见[暂存]'),
    track('2024-01-03 10:00:00', '已预约进行派送', 'schedule'),
  ])

  assert.equal(facts.merchantStorageActive, false)
  assert.equal(facts.merchantStorageReleasedBySchedule, true)
})

test('退返物理闭环纠正为暂无异常且子类型为已退返商家', () => {
  const facts = deriveTrackFacts([
    track('2024-01-01 10:00:00', '【ADL DS】操作员【ADL-DC-Tong】 已盘点'),
    track('2024-01-03 10:00:00', '【ADL DS】退件已退返商家。操作员【ADL OP1】'),
  ])
  const guarded = applyFactGuardrails(baseResult({ lossScope: '库内丢失' }), facts)

  assert.equal(facts.merchantReturnClosed, true)
  assert.equal(guarded.lossScope, '暂无异常')
  assert.equal(guarded.exceptionCategoryId, '已退返商家')
  assert.equal(guarded.appliedDecisionRuleId, 'merchant_return_terminal')
})

// 「退返商家」= 方向已给未闭环，「已退返商家」= 包裹已物理回到商家。
// 两者判别只看 merchantReturnClosed；真实单轨迹见 6080126833322 同批次的 Shein AUS 退返单。
test('退返方向未闭环时子类型为退返商家，出现退返闭环后改为已退返商家', () => {
  const inProgress = [
    track('2026-09-01 14:18:09', '【ADL DS】已盘点，库位编号[01]。操作员【ADL-前台】'),
    track('2026-09-01 19:52:40', '商家已反馈NDR处理意见[退返商家]。 操作人【黄昭莹】'),
    track('2026-09-02 15:44:39', '【ADL DS】已盘点，库位编号[01]。操作员【ADL-前台】'),
    track('2026-09-04 16:28:26', '【ADL DS】已装箱，集包号[2609046105101]，目的地【Shein AUS】。操作员【ADL-前台】'),
  ]
  const openFacts = deriveTrackFacts(inProgress, [], { analysisDate: '2026-09-06' })
  const open = classifyOrderFromFacts({ orderNo: 'RTC-OPEN', facts: openFacts })
  assert.equal(openFacts.merchantReturnClosed, false)
  assert.equal(openFacts.merchantReturnDirectionActive, true)
  assert.equal(open.lossScope, '暂无异常')
  assert.equal(open.exceptionCategoryId, '退返商家')

  const closedFacts = deriveTrackFacts(
    [...inProgress, track('2026-09-16 15:51:57', '【ADL DS】退件已退返商家。操作员【AI 推送账号【澳洲风控】】')],
    [],
    { analysisDate: '2026-09-16' }
  )
  const closed = classifyOrderFromFacts({ orderNo: 'RTC-CLOSED', facts: closedFacts })
  assert.equal(closedFacts.merchantReturnClosed, true)
  assert.equal(closed.lossScope, '暂无异常')
  assert.equal(closed.exceptionCategoryId, '已退返商家')
})

// A 方案：闭环即干净。超期退返一旦回到商家就不再标记超期，想查超期从轨迹时间差自己算。
test('退返耗时超过退返时效但已闭环时判已退返商家而非退返超时', () => {
  const facts = deriveTrackFacts(
    [
      track('2026-07-01 10:00:00', '【ADL DS】已盘点，库位编号[01]。操作员【ADL-前台】'),
      track('2026-07-02 10:00:00', '【ADL DS】包裹确认派送结束, 将按照商家反馈意见[暂存]进行处理。'),
      track('2026-07-05 10:00:00', '商家已反馈NDR处理意见[退返商家]。 操作人【黄昭莹】'),
      track('2026-09-16 10:00:00', '【ADL DS】退件已退返商家。操作员【ADL OP1】'),
    ],
    [],
    { analysisDate: '2026-09-16' }
  )
  const result = classifyOrderFromFacts({ orderNo: 'RTC-LATE', facts })

  assert.equal(facts.merchantReturnClosed, true)
  assert.equal(result.lossScope, '暂无异常')
  assert.equal(result.exceptionCategoryId, '已退返商家')
})

test('最新退返方向不会沿用历史退返闭环', () => {
  const facts = deriveTrackFacts([
    track('2024-01-01 10:00:00', '【ADL DS】退件已退返商家。操作员【ADL OP1】'),
    track('2024-01-02 10:00:00', '【】包裹确认派送结束, 将按照商家反馈意见[退返商家]进行处理。', '', '退件处理'),
  ])

  assert.equal(facts.merchantReturnClosed, false)
  assert.equal(facts.merchantReturnClosedTime, null)
  assert.equal(facts.merchantReturnDirectionActive, true)
  assert.equal(facts.merchantReturnRequested, true)
})

test('最新轨迹为订单异常完结时纠正为暂无异常且子类型为订单已完结', () => {
  const facts = deriveTrackFacts([
    track('2024-01-01 10:00:00', '【ADL DS】操作员【ADL-DC-Tong】 已盘点'),
    track('2024-01-03 10:00:00', '订单异常完结，原因【客户取消】。操作员【ADL OP1】'),
  ])
  const guarded = applyFactGuardrails(baseResult({ lossScope: '库外丢失', exceptionCategoryId: '快递员丢失' }), facts)

  assert.equal(facts.latestOrderExceptionClosed, true)
  assert.equal(guarded.lossScope, '暂无异常')
  assert.equal(guarded.exceptionCategoryId, '订单已完结')
  assert.equal(guarded.needsReview, false)
  assert.equal(guarded.appliedDecisionRuleId, 'latest_order_exception_closed_terminal')
  assert.equal(
    normalizeSubType({
      lossScope: guarded.lossScope,
      subType: guarded.exceptionCategoryId,
      facts,
    }),
    '订单已完结'
  )
})

test('历史轨迹出现订单异常完结但最新轨迹继续推进时不使用订单已完结子类型', () => {
  const facts = deriveTrackFacts([
    track('2024-01-01 10:00:00', '订单异常完结，原因【客户取消】。操作员【ADL OP1】'),
    track('2024-01-03 10:00:00', '【ADL DS】已盘点，库位编号[01]。操作员【ADL-DC-Tong】'),
  ])

  assert.equal(facts.latestOrderExceptionClosed, false)
  assert.equal(
    normalizeSubType({
      lossScope: '暂无异常',
      facts,
    }),
    ''
  )
})

test('站内丢包异常完结轨迹剥离后按库内事实判定，不再短路为订单已完结', () => {
  const tracks = [
    track('2026-07-01 09:00:00', '【ADL DS】已盘点，库位编号[01]。操作员【ADL-DC-Tong】', '', '派送'),
    track(
      '2026-07-02 09:00:00',
      '【ADL DS】派送任务已分配给派件员(派件员：ADL-JC-city-A,电话：+61 400000000)，待派件员领取包裹。 操作员【cornerstone】',
      '',
      '派送'
    ),
    track('2026-07-02 11:00:00', '【ADL DS】包裹已取消分配给[ADL-JC-city-A]。操作员【ADL OP1】', '', '派送'),
    track(
      '2026-07-03 09:00:00',
      '【ADL DS】派送任务已分配给派件员(派件员：ADL-JC-city-B,电话：+61 411111111)，待派件员领取包裹。 操作员【cornerstone】',
      '',
      '派送'
    ),
    track('2026-07-03 11:00:00', '【ADL DS】包裹已取消分配给[ADL-JC-city-B]。操作员【ADL OP1】', '', '派送'),
    track(
      '2026-07-29 17:34:35',
      '订单异常完结，原因【aus_Packet_loss_in_the_station】。操作员【Kuangyi Gao】',
      '',
      '异常完结'
    ),
  ]
  const withoutStripFacts = deriveTrackFacts(tracks, [], { analysisDate: '2026-08-17' })
  const withoutStripResult = classifyOrderFromFacts({ orderNo: 'T1', facts: withoutStripFacts })

  const strippedTracks = stripStationLossClosureEvents(tracks)
  const strippedFacts = deriveTrackFacts(strippedTracks, [], { analysisDate: '2026-08-17' })
  const strippedResult = classifyOrderFromFacts({ orderNo: 'T1', facts: strippedFacts })

  assert.equal(withoutStripFacts.latestOrderExceptionClosed, true)
  assert.equal(withoutStripResult.lossScope, '暂无异常')
  assert.equal(withoutStripResult.exceptionCategoryId, '订单已完结')
  assert.equal(strippedFacts.latestOrderExceptionClosed, false)
  assert.equal(strippedResult.lossScope, '库内丢失')
  assert.equal(strippedResult.exceptionCategoryId, '疑似派件员窃取')
})

test('仅站内丢包原因的异常完结会被剥离，客户取消不剥离', () => {
  const stationLossClosure = track(
    '2026-07-29 17:34:35',
    '订单异常完结，原因【aus_Packet_loss_in_the_station】。操作员【Kuangyi Gao】',
    '',
    '异常完结'
  )
  const customerCancelClosure = track(
    '2026-07-29 17:34:35',
    '订单异常完结，原因【客户取消】。操作员【Kuangyi Gao】',
    '',
    '异常完结'
  )
  assert.equal(isStationLossClosureEvent(stationLossClosure), true)
  assert.equal(isStationLossClosureEvent(customerCancelClosure), false)
  assert.equal(stripStationLossClosureEvents([stationLossClosure]).length, 0)
  assert.equal(stripStationLossClosureEvents([customerCancelClosure]).length, 1)
})

test('NDR 退返商家终态优先于当前责任段缺证据兜底', () => {
  const inventoryTime = '2026-05-05 13:44:47'
  const facts = deriveTrackFacts(
    [
      track('2026-04-26 14:07:05', '已通过[OpenApi]成功下单', '', '订单提交'),
      track('2026-05-01 18:25:06', '【Adelaide Center】已揽收, 操作员【System】。', '', '已揽件'),
      track('2026-05-01 18:25:36', '【Adelaide Center】已到达。操作员【ADL-DC-Jacky】 。', '', '转运'),
      track('2026-05-01 18:25:37', '【Adelaide Center】完成待转发件，目的地【ADL DS】。操作员【System】', '', '转运'),
      track('2026-05-01 18:25:38', '【ADL DS】已到达。操作员【System】 。', '', '派送'),
      track('2026-05-01 20:10:10', '【ADL DS】派送任务已分配给派件员(派件员：ADL-CXH-326-ALIJAFARI,电话：***)，待派件员领取包裹。 操作员【cornerstone】', '', '派送'),
      track('2026-05-01 21:04:24', '【ADL DS】包裹正在派送中(派件员: ADL-CXH-326-ALIJAFARI, ***)。操作员【ADL-CXH-326-ALIJAFARI】', 'Delivery', '派送'),
      track('2026-05-02 15:59:57', '【ADL DS】登记问题件[AUS| 无人在家，无安全环境放包裹], 操作员【ADL-CXH-326-ALIJAFARI】。【View Proof】', 'Problem', '派送'),
      track('2026-05-05 08:45:00', '【ADL DS】派件员已回到网点。操作员【ADL-前台】', '', '派送'),
      track(inventoryTime, '【ADL DS】已盘点，库位编号[01]。操作员【ADL-前台】', '', '派送'),
      track('2026-05-24 16:16:31', '【Adelaide Center】登记问题件[AUS| 商家要求退回], 操作员【IKHWAN NASIR BIN MOHAMAT TAHIR】。', 'Problem', '派送'),
      track('2026-05-24 16:16:32', '【ADL DS】已进入NDR，NDR来源[问题件触发NDR]', '', '派送'),
      track('2026-05-24 16:18:04', '商家已反馈NDR处理意见[退返商家]。 操作人【IKHWAN NASIR BIN MOHAMAT TAHIR】', '', '退件处理'),
      track('2026-05-24 16:18:05', '【】包裹确认派送结束, 将按照商家反馈意见[退返商家]进行处理。', '', '退件处理'),
      track('2026-05-24 16:19:05', '【ADL DS】退件已退返商家。操作员【ADL OP1】', '', '已退返商家'),
    ],
    [
      {
        waybillNo: '6042626269916',
        scanUserCode: '2103297501',
        scanUserName: 'ADL OP1',
        gmtIntercept: '2026-05-01 21:17:07',
        operatorType: 'unknown',
      },
    ]
  )
  const guarded = applyFactGuardrails(
    baseResult({ lossScope: '暂无异常', exceptionCategoryId: '已退返商家', reason: '已退返商家' }),
    facts
  )

  assert.equal(facts.activeWarehouseHubId, 'adelaide_ds')
  assert.equal(facts.hasRealOperatorScan, true)
  assert.equal(facts.inWarehouseStartTime, inventoryTime)
  assert.equal(facts.merchantReturnClosed, true)
  assert.equal(guarded.lossScope, '暂无异常')
  assert.equal(guarded.exceptionCategoryId, '已退返商家')
  assert.equal(guarded.appliedDecisionRuleId, undefined)
})

test('已退返商家终态不被公司仓缺证据兜底覆盖', () => {
  const facts = deriveTrackFacts([
    track('2026-05-19 14:39:30', '【ADL DS】退件已退返商家。操作员【ADL OP1】', '', '已退返商家'),
  ])
  const guarded = applyFactGuardrails(
    baseResult({
      lossScope: '暂无异常',
      exceptionCategoryId: '已退返商家',
      reason: '包裹已退返商家闭环',
      confidence: 0.65,
    }),
    facts
  )

  assert.equal(facts.activeResponsibilityOwner, 'company_warehouse')
  assert.equal(facts.hasRealOperatorScan, false)
  assert.equal(facts.merchantReturnClosed, true)
  assert.equal(guarded.lossScope, '暂无异常')
  assert.equal(guarded.exceptionCategoryId, '已退返商家')
  assert.equal(guarded.appliedDecisionRuleId, undefined)
})

test('退返商家已正确闭环时不被后续退件装箱和缺证据兜底覆盖', () => {
  const facts = deriveTrackFacts(
    [
      track('2026-05-12 21:32:39', '【ADL DS】包裹正在派送中(派件员: ARYAN VIJAYKUMAR PATEL, ***)。操作员【ARYAN VIJAYKUMAR PATEL】', 'Delivery', '派送'),
      track('2026-05-14 08:49:08', '【ADL DS】登记问题件[AUS| 商业、办公室地址，无安全环境放包裹], 操作员【ARYAN VIJAYKUMAR PATEL】。【View Proof】', 'Problem', '派送'),
      track('2026-05-14 08:52:07', '【ADL DS】派件员已回到网点。操作员【ADL-前台】', '', '派送'),
      track('2026-05-14 13:44:08', '已预约【2026-05-18】进行派送。操作员【ADL OP1】', 'Schedule', '派送'),
      track('2026-05-14 13:53:04', '【ADL DS】已盘点，库位编号[01]。操作员【ADL-前台】', '', '派送'),
      track('2026-05-14 19:43:13', '【ADL DS】包裹正在派送中(派件员: ADL-JC-027-DAVID BHARATBHAI PATEL, ***)。操作员【ADL-JC-027-DAVID BHARATBHAI PATEL】', 'Delivery', '派送'),
      track('2026-05-15 20:15:36', '【ADL DS】登记问题件[AUS| 店铺关门], 操作员【ADL-JC-027-DAVID BHARATBHAI PATEL】。【View Proof】', 'Problem', '派送'),
      track('2026-05-16 09:26:51', '【ADL DS】已进入NDR，NDR来源[超NDR派件次数/供应商退件到件]', '', '派送'),
      track('2026-05-16 09:26:51', '【ADL DS】派件员已回到网点。操作员【ADL-前台】', '', '派送'),
      track('2026-05-17 13:40:01', '【ADL DS】已盘点，库位编号[01]。操作员【ADL-前台】', '', '派送'),
      track('2026-05-18 08:01:04', '【】包裹确认派送结束, 将按照商家反馈意见[退返商家]进行处理。', '', '退件处理'),
      track('2026-05-19 11:27:35', '【ADL DS】已盘点，库位编号[01]。操作员【ADL-前台】', '', '退件处理'),
      track('2026-05-19 14:32:31', '【ADL DS】已装箱，集包号[2605192882801]，目的地【TEMU-EI_LM_AUS】。操作员【ADL-前台】', '', '退件处理'),
      track('2026-05-19 14:39:30', '【ADL DS】退件已退返商家。操作员【ADL OP1】', '', '已退返商家'),
    ],
    [
      {
        waybillNo: '6050426015438',
        scanUserCode: '2103297501',
        scanUserName: 'ADL OP1',
        gmtIntercept: '2026-05-09 10:15:09',
        operatorType: 'unknown',
      },
    ]
  )
  const guarded = applyFactGuardrails(
    baseResult({
      lossScope: '暂无异常',
      exceptionCategoryId: '已退返商家',
      reason: '商家已反馈退返商家意见，包裹已退返商家闭环',
      confidence: 0.65,
    }),
    facts
  )

  assert.equal(facts.merchantReturnClosed, true)
  assert.equal(facts.activeSegmentStatus, 'in_warehouse')
  assert.equal(guarded.lossScope, '暂无异常')
  assert.equal(guarded.exceptionCategoryId, '已退返商家')
  assert.equal(guarded.appliedDecisionRuleId, undefined)
})

test('暂存后出现退件意见时释放暂存，但不当作退返闭环', () => {
  const facts = deriveTrackFacts([
    track('2024-01-01 10:00:00', '操作员【10001】 已盘点'),
    track('2024-01-02 10:00:00', '商家已反馈NDR处理意见[暂存]'),
    track('2024-01-03 10:00:00', '商家已反馈退件处理意见[退回商家]'),
  ])
  const guarded = applyFactGuardrails(
    baseResult({ lossScope: '暂无异常', exceptionCategoryId: '暂存' }),
    facts
  )

  assert.equal(facts.merchantStorageActive, false)
  assert.equal(facts.merchantStorageSupersededByBusinessProgress, true)
  assert.equal(facts.merchantReturnClosed, false)
  assert.equal(guarded.lossScope, '暂无异常')
  assert.equal(guarded.exceptionCategoryId, '')
  assert.equal(guarded.appliedDecisionRuleId, 'merchant_storage_superseded_by_progress')
})

test('暂存释放后库内最终责任已超时，原始库内判断不应被事实校验反转', () => {
  const interceptTime = daysAgo(19, '07:40:19')
  const facts = deriveTrackFacts(
    [
      track(daysAgo(25, '13:53:57'), '【Canberra Station】已盘点，库位编号[CBR2-1]。操作员【CBR Warehouse3】'),
      track(daysAgo(22, '08:03:20'), '【Canberra Station】包裹确认派送结束, 将按照商家反馈意见[暂存]进行处理。'),
      track(daysAgo(21, '16:18:10'), '【Canberra Station】已装箱，集包号[2605064728701]，目的地【Sydney Center】。操作员【CBR Warehouse3】'),
      track(daysAgo(20, '13:26:41'), '【Sydney Center】已收到退件包裹。操作员【SYD-Force Assign-1】'),
      track(daysAgo(20, '15:50:55'), '商家已反馈退件处理意见[RTC]，操作员【刘欣】', '', '退件处理'),
    ],
    [
      {
        waybillNo: '6040726375227',
        scanUserCode: '2104556001',
        scanUserName: 'CBR Warehouse3',
        gmtIntercept: interceptTime,
        operatorType: 'scanner',
      },
    ]
  )
  const guarded = applyFactGuardrails(
    baseResult({ lossScope: '库内丢失', exceptionCategoryId: '扫描员丢失', reason: '模型初判库内超时' }),
    facts
  )

  assert.equal(facts.merchantStorageSupersededByBusinessProgress, true)
  assert.equal(facts.merchantReturnRequested, true)
  assert.equal(facts.activeWarehouseName, 'Sydney Center')
  assert.equal(facts.finalResponsibilityOwner, 'in_warehouse')
  assert.equal(facts.finalResponsibilityDaysDiff >= facts.activeWarehouseLossTimeoutDays, true)
  assert.equal(guarded.lossScope, '库内丢失')
  assert.equal(guarded.exceptionCategoryId, '扫描员丢失')
  assert.equal(guarded.appliedDecisionRuleId, undefined)
})

test('暂存释放后库内最终责任已超时，AI 暂无异常误判应被强事实纠正', () => {
  const interceptTime = daysAgo(19, '07:40:19')
  const facts = deriveTrackFacts(
    [
      track(daysAgo(25, '13:53:57'), '【Canberra Station】已盘点，库位编号[CBR2-1]。操作员【CBR Warehouse3】'),
      track(daysAgo(22, '08:03:20'), '【Canberra Station】包裹确认派送结束, 将按照商家反馈意见[暂存]进行处理。'),
      track(daysAgo(21, '16:18:10'), '【Canberra Station】已装箱，集包号[2605064728701]，目的地【Sydney Center】。操作员【CBR Warehouse3】'),
      track(daysAgo(20, '13:26:41'), '【Sydney Center】已收到退件包裹。操作员【SYD-Force Assign-1】'),
      track(daysAgo(20, '15:50:55'), '商家已反馈退件处理意见[RTC]，操作员【刘欣】', '', '退件处理'),
    ],
    [
      {
        waybillNo: '6040726375227',
        scanUserCode: '2104556001',
        scanUserName: 'CBR Warehouse3',
        gmtIntercept: interceptTime,
        operatorType: 'scanner',
      },
    ]
  )
  const guarded = applyFactGuardrails(
    baseResult({ lossScope: '暂无异常', exceptionCategoryId: '暂存', reason: '模型误按暂存终态' }),
    facts
  )

  assert.equal(facts.merchantStorageSupersededByBusinessProgress, true)
  assert.equal(facts.finalResponsibilityOwner, 'in_warehouse')
  assert.equal(facts.finalResponsibilityDaysDiff >= facts.activeWarehouseLossTimeoutDays, true)
  assert.equal(guarded.lossScope, '库内丢失')
  assert.equal(guarded.exceptionCategoryId, '扫描员丢失')
  assert.notEqual(guarded.appliedDecisionRuleId, 'merchant_storage_superseded_by_progress')
})

test('商家退返方向未闭环且未超时，使用退返商家子类型', () => {
  const inventoryTime = daysAgo(1, '10:00:00')
  const returnRequestTime = daysAgo(1, '16:18:05')
  const facts = deriveTrackFacts([
    track(inventoryTime, '【ADL DS】已盘点，库位编号[01]。操作员【ADL-前台】', '', '派送'),
    track(daysAgo(1, '16:18:04'), '商家已反馈NDR处理意见[退返商家]。 操作人【IKHWAN NASIR BIN MOHAMAT TAHIR】', '', '退件处理'),
    track(returnRequestTime, '【】包裹确认派送结束, 将按照商家反馈意见[退返商家]进行处理。', '', '退件处理'),
  ])
  const guarded = applyFactGuardrails(
    baseResult({ lossScope: '暂无异常', exceptionCategoryId: '退返商家', reason: '退返商家' }),
    facts
  )

  assert.equal(facts.merchantReturnRequested, true)
  assert.equal(facts.merchantReturnDirectionActive, true)
  assert.equal(facts.merchantReturnClosed, false)
  assert.equal(facts.inWarehouseStartTime, inventoryTime)
  assert.equal(guarded.lossScope, '暂无异常')
  assert.equal(guarded.exceptionCategoryId, '退返商家')
  assert.equal(guarded.appliedDecisionRuleId, undefined)
})

test('退返商家方向后仅有库内推进未闭环，暂无异常时保持退返商家子类型', () => {
  const facts = deriveTrackFacts(
    [
      track('2026-06-03 16:15:48', '【SYDN】已盘点，库位编号[SYDN-7-1]。操作员【NSYD W3】', '', '派送'),
      track('2026-06-04 16:09:08', '【SYDN】已盘点，库位编号[SYDN-7-1]。操作员【NSYD W2】', '', '派送'),
      track('2026-06-05 16:45:20', '【SYDN】已盘点，库位编号[SYDN-7-1]。操作员【NSYD W3】', '', '派送'),
      track('2026-06-09 08:05:02', '【SYDN】包裹确认派送结束, 将按照商家反馈意见[退返商家]进行处理。', '', '退件处理'),
      track('2026-06-09 16:40:51', '【SYDN】已盘点，库位编号[SYDN-7-1]。操作员【NSYD W2】', '', '退件处理'),
      track('2026-06-09 17:01:38', '【SYDN】已下架。操作员【NSYD W2】', '', '退件处理'),
    ],
    [],
    { analysisDate: '2026-06-10' }
  )
  const guarded = classifyOrderFromFacts({ orderNo: 'T1', facts })

  assert.equal(facts.merchantReturnRequested, true)
  assert.equal(facts.merchantReturnDirectionActive, true)
  assert.equal(facts.merchantReturnClosed, false)
  assert.equal(facts.activeWarehouseHubId, 'SYDN')
  assert.equal(facts.finalResponsibilityOwner, 'in_warehouse')
  assert.equal(guarded.lossScope, '暂无异常')
  assert.equal(guarded.exceptionCategoryId, '退返商家')
})

test('退返商家方向后最新处理方向改为 Transfer 时，不沿用退返商家子类型', () => {
  const facts = deriveTrackFacts([
    track(daysAgo(1, '10:00:00'), '【ADL DS】已盘点，库位编号[01]。操作员【ADL-前台】', '', '派送'),
    track(daysAgo(1, '11:00:00'), '【ADL DS】包裹确认派送结束, 将按照商家反馈意见[退返商家]进行处理。', '', '退件处理'),
    track(daysAgo(1, '12:00:00'), '商家已反馈退件处理意见[Transfer]，操作员【Yanwen_AUS】', '', '退件处理'),
  ])
  const guarded = applyFactGuardrails(
    baseResult({ lossScope: '暂无异常', exceptionCategoryId: '退返商家', reason: '退返商家' }),
    facts
  )

  assert.equal(facts.merchantReturnRequested, true)
  assert.equal(facts.merchantReturnDirectionActive, false)
  assert.equal(guarded.lossScope, '暂无异常')
  assert.equal(guarded.exceptionCategoryId, '')
  assert.equal(guarded.appliedDecisionRuleId, 'merchant_return_in_progress_not_terminal')
})

test('退返商家方向后最新处理方向改为 Abandon 时，以 Abandon 子类型为准', () => {
  const facts = deriveTrackFacts([
    track(daysAgo(1, '10:00:00'), '【ADL DS】已盘点，库位编号[01]。操作员【ADL-前台】', '', '派送'),
    track(daysAgo(1, '11:00:00'), '【ADL DS】包裹确认派送结束, 将按照商家反馈意见[退返商家]进行处理。', '', '退件处理'),
    track(daysAgo(1, '12:00:00'), '商家已反馈退件处理意见[Abandon]', '', '退件处理'),
  ])
  const guarded = applyFactGuardrails(
    baseResult({ lossScope: '暂无异常', exceptionCategoryId: '退返商家', reason: '退返商家' }),
    facts
  )

  assert.equal(facts.merchantReturnRequested, false)
  assert.equal(facts.merchantReturnDirectionActive, false)
  assert.equal(facts.merchantAbandonActive, true)
  assert.equal(guarded.lossScope, '暂无异常')
  assert.equal(guarded.exceptionCategoryId, 'Abandon销毁')
  assert.equal(guarded.appliedDecisionRuleId, 'merchant_abandon_terminal')
})

test('商家退返方向不是库内真实责任点，不能覆盖 sorter 设备扫描起算', () => {
  const realScanTime = '2026-05-01 09:00:25'
  const facts = deriveTrackFacts([
    track(realScanTime, '【Sydney Center】已到达，包裹重量为【0kg】。操作员【sorter】 ,设备编码[AUS_S210312_01]', '', '派送'),
    track('2026-05-08 06:32:15', '【Sydney Center】派送任务已分配给派件员(派件员：BPE-1063-Yong Pei WONG,电话：***)，待派件员领取包裹。 操作员【cornerstone】', '', '派送'),
    track('2026-05-08 08:05:16', '【Sydney Center】包裹已取消分配给[BPE-1063-Yong Pei WONG]。操作员【SYD OPS2】', '', '派送'),
    track('2026-05-14 16:33:11', '【Sydney Center】登记问题件[派送失败，需退回。], 操作员【Frank Wang Xige】。', 'Problem', '派送'),
    track('2026-05-14 16:33:12', '【Sydney Center】已进入NDR，NDR来源[问题件触发NDR]', '', '派送'),
    track('2026-05-16 08:01:06', '【】包裹确认派送结束, 将按照商家反馈意见[退返商家]进行处理。', '', '退件处理'),
  ])

  assert.equal(facts.merchantReturnRequested, true)
  assert.equal(facts.inWarehouseStartTime, realScanTime)
  assert.equal(facts.finalResponsibilityOwner, 'in_warehouse')
  assert.equal(facts.finalResponsibilityStartTime, realScanTime)
  assert.equal(facts.inWarehouseBasis?.includes('商家退返'), false)
})

test('商家退返方向未闭环不阻断库内超时判定', () => {
  const responsibilityTime = '2026-05-06 13:46:54'
  const facts = deriveTrackFacts(
    [
      track('2026-05-05 19:22:56', '【Sydney Center】派送任务已分配给派件员(派件员：PARB,电话：***)，待派件员领取包裹。 操作员【cornerstone】', '', '派送'),
      track('2026-05-05 20:34:16', '【Sydney Center】包裹已取消分配给[PARB]。操作员【SYD OPS2】', '', '派送'),
      track('2026-05-06 13:43:19', '【Sydney Center】已盘点，库位编号[S-5-1]。操作员【SYD Warehouse21】', '', '派送'),
      track(responsibilityTime, '【Sydney Center】已下架。操作员【SYD Warehouse21】', '', '派送'),
      track('2026-05-07 08:11:37', '【Sydney Center】派送任务已分配给派件员(派件员：PARB,电话：***)，待派件员领取包裹。 操作员【cornerstone】', '', '派送'),
      track('2026-05-07 08:57:17', '【Sydney Center】包裹已取消分配给[PARB]。操作员【SYD OPS2】', '', '派送'),
      track('2026-05-08 07:52:56', '【Sydney Center】派送任务已分配给派件员(派件员：PARB,电话：***)，待派件员领取包裹。 操作员【cornerstone】', '', '派送'),
      track('2026-05-08 08:30:20', '【Sydney Center】包裹已取消分配给[PARB]。操作员【SYD OPS2】', '', '派送'),
      track('2026-05-09 09:05:27', '【Sydney Center】派送任务已分配给派件员(派件员：PARB,电话：***)，待派件员领取包裹。 操作员【cornerstone】', '', '派送'),
      track('2026-05-09 09:45:23', '【Sydney Center】包裹已取消分配给[PARB]。操作员【SYD OPS2】', '', '派送'),
      track('2026-05-11 19:47:48', '【Sydney Center】派送任务已分配给派件员(派件员：PARB,电话：***)，待派件员领取包裹。 操作员【cornerstone】', '', '派送'),
      track('2026-05-11 20:31:33', '【Sydney Center】包裹已取消分配给[PARB]。操作员【SYD OPS2】', '', '派送'),
      track('2026-05-13 08:02:29', '【Sydney Center】派送任务已分配给派件员(派件员：PARB,电话：***)，待派件员领取包裹。 操作员【cornerstone】', '', '派送'),
      track('2026-05-13 08:42:37', '【Sydney Center】包裹已取消分配给[PARB]。操作员【SYD OPS2】', '', '派送'),
      track('2026-05-13 19:31:36', '【Sydney Center】派送任务已分配给派件员(派件员：PARB,电话：***)，待派件员领取包裹。 操作员【cornerstone】', '', '派送'),
      track('2026-05-13 19:32:26', '【Sydney Center】包裹已取消分配给[PARB]。操作员【SYD OPS2】', '', '派送'),
      track('2026-05-14 16:31:29', '【Sydney Center】登记问题件[派送失败，需退回。], 操作员【Frank Wang Xige】。', 'Problem', '派送'),
      track('2026-05-14 16:31:31', '【Sydney Center】已进入NDR，NDR来源[问题件触发NDR]', '', '派送'),
      track('2026-05-16 08:01:08', '【】包裹确认派送结束, 将按照商家反馈意见[退返商家]进行处理。', '', '退件处理'),
    ],
    [],
    { analysisDate: '2026-06-10' }
  )
  const guarded = classifyOrderFromFacts({ orderNo: '6042526946050', facts })

  assert.equal(facts.activeWarehouseName, 'Sydney Center')
  assert.equal(facts.merchantReturnRequested, true)
  assert.equal(facts.merchantReturnClosed, false)
  assert.equal(facts.finalResponsibilityOwner, 'in_warehouse')
  assert.equal(facts.finalResponsibilityStartTime, responsibilityTime)
  assert.equal(guarded.lossScope, '库内丢失')
  assert.equal(guarded.exceptionCategoryId, '疑似派件员窃取')
  assert.equal(guarded.needsReview, false)
})

test('商家退返方向后最新盘点重置仓内起算', () => {
  const inventoryTime = daysAgo(0, '15:01:57')
  const facts = deriveTrackFacts([
    track(daysAgo(20), '【ADL DS】已盘点，库位编号[01]。操作员【ADL-前台】', '', '派送'),
    track(daysAgo(1, '16:18:04'), '商家已反馈NDR处理意见[退返商家]。 操作人【IKHWAN NASIR BIN MOHAMAT TAHIR】', '', '退件处理'),
    track(daysAgo(1, '16:18:05'), '【】包裹确认派送结束, 将按照商家反馈意见[退返商家]进行处理。', '', '退件处理'),
    track(inventoryTime, '【ADL DS】已盘点，库位编号[01]。操作员【ADL-前台】', '', '退件处理'),
  ])
  const guarded = applyFactGuardrails(
    baseResult({ lossScope: '暂无异常', exceptionCategoryId: '退返商家', reason: '退返商家' }),
    facts
  )

  assert.equal(facts.merchantReturnRequested, true)
  assert.equal(facts.merchantReturnDirectionActive, true)
  assert.equal(facts.inWarehouseStartTime, inventoryTime)
  assert.equal(facts.inWarehouseDaysDiff < facts.activeWarehouseLossTimeoutDays, true)
  assert.equal(guarded.lossScope, '暂无异常')
  assert.equal(guarded.exceptionCategoryId, '退返商家')
  assert.equal(guarded.appliedDecisionRuleId, undefined)
})

test('退返方向后装箱集包转运是起始仓库内操作，责任仍留在起始仓未超时不判丢失', () => {
  const packageTime = daysAgo(5, '14:32:31')
  const facts = deriveTrackFacts([
    track(daysAgo(20), '【ADL DS】已盘点，库位编号[01]。操作员【ADL-前台】', '', '派送'),
    track(daysAgo(6, '08:01:04'), '【】包裹确认派送结束, 将按照商家反馈意见[退返商家]进行处理。', '', '退件处理'),
    track(packageTime, '【ADL DS】已装箱，集包号[2605192882801]，目的地【TEMU-EI_LM_AUS】。操作员【ADL-前台】', '', '退件处理'),
  ])
  const guarded = applyFactGuardrails(
    baseResult({ lossScope: '库内丢失', exceptionCategoryId: '扫描员丢失', reason: '模型误判库内超时' }),
    facts
  )

  assert.equal(facts.merchantReturnRequested, true)
  assert.equal(facts.merchantReturnClosed, false)
  // 装箱集包不切换责任段，责任仍在起始仓 ADL DS，且装箱本身作为最新库内真实操作点
  assert.equal(facts.activeResponsibilityOwner, 'company_warehouse')
  assert.equal(facts.activeWarehouseHubId, 'adelaide_ds')
  assert.equal(facts.activeSegmentStatus, 'in_warehouse')
  assert.equal(facts.inWarehouseStartTime, packageTime)
  assert.equal(facts.finalResponsibilityOwner, 'in_warehouse')
  assert.equal(guarded.lossScope, '暂无异常')
  assert.equal(guarded.exceptionCategoryId, '退返商家')
  assert.equal(guarded.appliedDecisionRuleId, 'in_warehouse_loss_threshold_not_met')
  assert.equal(normalizeSubType({ lossScope: '暂无异常', facts }), '退返商家')
})

test('退件处理意见 Transfer 后目的仓收到退件，应切回目的仓并按库内超时纠正', () => {
  const facts = deriveTrackFacts([
    track(daysAgo(90), '【ADL DS】已盘点，库位编号[01]。操作员【ADL-前台】', '', '派送'),
    track(daysAgo(80), '商家已反馈退件处理意见[Transfer]，操作员【Yanwen_AUS】', '', '退件处理'),
    track(daysAgo(61, '14:27:02'), '【Adelaide Center】已收到退件包裹。操作员【ADL-DC-Tong】', '', '退件处理'),
    track(daysAgo(61, '14:27:03'), '【Adelaide Center】完成待转发件，目的地【ADL DS】。操作员【System】', '', '退件处理'),
    track(daysAgo(61, '14:27:04'), '【ADL DS】已收到退件包裹。操作员【System】', '', '退件处理'),
  ])
  const guarded = applyFactGuardrails(
    baseResult({ lossScope: '暂无异常', exceptionCategoryId: '退返商家', reason: '退返商家' }),
    facts
  )

  assert.equal(facts.merchantReturnClosed, false)
  assert.equal(facts.activeResponsibilityOwner, 'company_warehouse')
  assert.equal(facts.activeSegmentStatus, 'in_warehouse')
  assert.equal(facts.activeWarehouseHubId, 'adelaide_ds')
  assert.equal(facts.hasRealOperatorScan, true)
  assert.equal(guarded.lossScope, '库内丢失')
  assert.equal(guarded.exceptionCategoryId, '扫描员丢失')
  assert.equal(guarded.appliedDecisionRuleId, 'active_in_warehouse_overdue_is_in_warehouse_loss')
})

test('装箱集包转运目的仓未到仓时责任仍留在起始仓且未超时不判丢失', () => {
  const boxedTime = daysAgo(1)
  const facts = deriveTrackFacts([
    track(daysAgo(2), '【ADL DS】操作员【ADL-DC-Tong】 已盘点'),
    track(boxedTime, '【ADL DS】已装箱，目的地【Melbourne Center】。操作员【ADL-FrontDesk】'),
    track(daysAgo(0), '包裹正在处理中'),
  ])
  const guarded = applyFactGuardrails(baseResult(), facts)

  // 目的仓 Melbourne Center 尚无任何真实操作，责任仍归起始仓 ADL DS
  assert.equal(facts.activeResponsibilityOwner, 'company_warehouse')
  assert.equal(facts.activeWarehouseHubId, 'adelaide_ds')
  assert.equal(facts.activeSegmentStatus, 'in_warehouse')
  assert.equal(facts.inWarehouseStartTime, boxedTime)
  assert.equal(facts.finalResponsibilityOwner, 'in_warehouse')
  assert.equal(guarded.lossScope, '暂无异常')
  assert.equal(guarded.appliedDecisionRuleId, 'in_warehouse_loss_threshold_not_met')
})

test('Melbourne 已转交 Australia Post 未超时时不沿用 ADL 库内起算', () => {
  const facts = deriveTrackFacts([
    track(daysAgo(25), '已通过[OpenApi]成功下单'),
    track(daysAgo(15, '20:17:15'), '【ADL DS】已揽收, 操作员【System】。'),
    track(daysAgo(15, '20:17:45'), '【ADL DS】已装箱，集包号[2605085545201]，目的地【Melbourne Center】。操作员【ADL-前台】'),
    track(daysAgo(8), '包裹正在处理中。'),
    track(daysAgo(1, '23:03:34'), '【Melbourne Center】已到达。操作员【MEL_RDC_Scanner_11】 。'),
    track(daysAgo(1, '23:04:05'), '【Melbourne Center】包裹已转交至【Australia Post】进行承运。操作员【Mel_FrontDesk_1】'),
  ])
  const guarded = applyFactGuardrails(baseResult(), facts)

  assert.equal(facts.activeResponsibilityOwner, 'external_carrier')
  assert.equal(facts.activeExternalCarrierName, 'Australia Post')
  assert.equal(facts.inWarehouseStartTime, null)
  assert.equal(guarded.lossScope, '暂无异常')
  assert.equal(guarded.appliedDecisionRuleId, 'external_carrier_handoff_not_overdue')
})

test('标准转仓按装箱目的地和目的仓到达切换责任段', () => {
  const facts = deriveTrackFacts([
    track('2026-04-27 14:31:35', '【ADL DS】已到达。操作员【ADL OP1】 。', '', '转运'),
    track('2026-04-27 17:31:30', '【ADL DS】已装箱，集包号[2604271169201]，目的地【Melbourne Center】。操作员【ADL-前台】', '', '转运'),
    track('2026-05-03 11:25:20', '包裹正在处理中。', '', '转运'),
    track('2026-05-05 12:50:28', '【Melbourne Center】已到达。操作员【MEL_RDC_Scanner_15】 。', '', '派送'),
    track('2026-05-05 14:36:29', '【Melbourne Center】包裹已转交至【Australia Post】进行承运。操作员【Mel_FrontDesk_1】', '', '派送'),
  ])

  // 装箱集包不再生成 transit 责任真空段；起始仓 ADL DS 一直保持责任，直到目的仓 Melbourne Center 出现「已到达」真实操作才切换
  assert.deepEqual(
    facts.responsibilitySegments.map((segment) => [segment.owner, segment.status, segment.hubName, segment.carrierName]),
    [
      ['company_warehouse', 'in_warehouse', 'ADL DS', null],
      ['company_warehouse', 'in_warehouse', 'Melbourne Center', null],
      ['external_carrier', 'external_carrier', null, 'Australia Post'],
    ]
  )
  assert.equal(facts.activeResponsibilityOwner, 'external_carrier')
  assert.equal(facts.activeExternalCarrierName, 'Australia Post')
})

test('装箱集包后仅阻断日志在目的仓出现真实扫描时，责任切换到目的仓并按其库内时效判断', () => {
  // 回归订单 6042426089756：轨迹停在【ADL DS】已装箱集包目的地【Melbourne Center】，无后续到达轨迹；
  // 但阻断日志显示 Melbourne Center 真实扫描员 MEL_RDC_Scanner_10 已扫描，证明已到目的仓。
  const boxedTime = daysAgo(40, '20:15:37')
  const interceptTime = daysAgo(20, '16:59:11')
  const interceptLogs: ScanInterceptLog[] = [
    {
      waybillNo: '6042426089756',
      scanUserCode: '2104765201',
      scanUserName: 'MEL_RDC_Scanner_10',
      scanOcName: 'Melbourne Center',
      gmtIntercept: interceptTime,
      operatorType: 'scanner',
    },
  ]
  const facts = deriveTrackFacts(
    [
      track(daysAgo(45), '【ADL DS】已盘点，库位编号[01]。操作员【ADL-前台】', '', '派送'),
      track(daysAgo(43, '08:01:23'), '【ADL DS】包裹确认派送结束, 将按照商家反馈意见[退返商家]进行处理。', '', '退件处理'),
      track(boxedTime, '【ADL DS】已装箱，集包号[2605085545201]，目的地【Melbourne Center】。操作员【ADL-前台】', '', '退件处理'),
    ],
    interceptLogs
  )
  const guarded = applyFactGuardrails(
    baseResult({ lossScope: '暂无异常', exceptionCategoryId: '退返商家', reason: '退返集包责任转移' }),
    facts
  )

  assert.equal(facts.activeResponsibilityOwner, 'company_warehouse')
  assert.equal(facts.activeWarehouseHubId, 'melbourne_center')
  assert.equal(facts.activeSegmentStatus, 'in_warehouse')
  assert.equal(facts.hasRealOperatorScan, true)
  assert.equal(facts.inWarehouseStartTime, interceptTime)
  assert.equal(facts.finalResponsibilityOwner, 'in_warehouse')
  assert.equal(facts.finalResponsibilitySource, 'intercept')
  assert.equal(facts.finalResponsibilityDaysDiff >= facts.activeWarehouseLossTimeoutDays, true)
  assert.equal(guarded.lossScope, '库内丢失')
  assert.equal(guarded.exceptionCategoryId, '扫描员丢失')
})

test('跨仓转运后目的仓出现回仓/盘点/归班等责任锚点时必须切回仓库责任段', () => {
  const facts = deriveTrackFacts([
    track('2026-05-01 10:00:00', '【ADL DS】已盘点，库位编号[01]。操作员【ADL-前台】', '', '派送'),
    track('2026-05-01 10:10:00', '【ADL DS】已装箱，集包号[2605010000001]，目的地【Melbourne Center】。操作员【ADL-前台】', '', '转运'),
    track('2026-05-03 09:00:00', '【Melbourne Center】已归班。操作员【MEL_RDC_Scanner_04】', '', '派送'),
  ])

  assert.equal(facts.activeResponsibilityOwner, 'company_warehouse')
  assert.equal(facts.activeSegmentStatus, 'in_warehouse')
  assert.equal(facts.activeWarehouseHubId, 'melbourne_center')
  assert.equal(facts.finalResponsibilityOwner, 'in_warehouse')
  assert.equal(facts.finalResponsibilityStartTime, '2026-05-03 09:00:00')
})

test('同目的地重复转运事件不应反复切回起始仓', () => {
  const facts = deriveTrackFacts([
    track('2026-05-04 08:34:27', '【Sydney Center】已揽收, 操作员【System】。', '', '转运'),
    track('2026-05-04 14:03:18', '【Sydney Center】已装箱，集包号[2604211588701]，目的地【SYDE】。操作员【SYD Warehouse6】', '', '转运'),
    track('2026-05-04 19:07:30', '【Sydney Center】完成待转发件，目的地【SYDE】。操作员【SYD Warehouse6】', '', '转运'),
    track('2026-05-04 19:30:01', '【SYDE】包号[2604211588701]已到达。操作员【SYDE OPS1】 。', '', '转运'),
  ])

  // 装箱/完成待转发件都只是起始仓操作，责任留在 Sydney Center；直到【SYDE】已到达才切换到 SYDE
  assert.deepEqual(
    facts.responsibilitySegments.map((segment) => [segment.owner, segment.status, segment.hubName]),
    [
      ['company_warehouse', 'in_warehouse', 'Sydney Center'],
      ['company_warehouse', 'in_warehouse', 'SYDE'],
    ]
  )
})

test('SYDE 仓库配置生效后不再标记为未知仓库', () => {
  const facts = deriveTrackFacts([
    track('2026-05-04 19:30:01', '【SYDE】包号[2604211588701]已到达。操作员【SYDE OPS1】 。', '', '转运'),
    track('2026-05-20 09:16:53', '【SYDE】派件员已回到网点。操作员【SYDE OPS1】', '', '派送'),
  ])

  assert.equal(facts.activeWarehouseHubId, 'SYDE')
  assert.equal(facts.activeWarehouseKnown, true)
  assert.equal(facts.unknownWarehouseInActiveSegment, false)
})

test('已配置仓库最终责任未超时应纠正需人工判断', () => {
  const facts = deriveTrackFacts(
    [
      track('2026-05-04 08:34:27', '【Sydney Center】已揽收, 操作员【System】。', '', '转运'),
      track('2026-05-04 08:34:57', '【Sydney Center】已到达，包裹重量为【0kg】。操作员【sorter】,设备编码[AUS_S210312_01]', '', '转运'),
      track('2026-05-04 14:03:18', '【Sydney Center】已装箱，集包号[2604211588701]，目的地【SYDE】。操作员【SYD Warehouse6】', '', '转运'),
      track('2026-05-04 19:07:30', '【Sydney Center】完成待转发件，目的地【SYDE】。操作员【SYD Warehouse6】', '', '转运'),
      track('2026-05-04 19:30:01', '【SYDE】包号[2604211588701]已到达。操作员【SYDE OPS1】 。', '', '转运'),
      track('2026-05-07 07:33:10', '【SYDE】派送任务已分配给派件员(派件员：PUS-567-Kunjin Wu,电话：+61 ***)，待派件员领取包裹。 操作员【SYDE OPS1】', '', '派送'),
      track('2026-05-07 07:33:11', '【SYDE】包裹正在派送中(派件员: PUS-567-Kunjin Wu, +61 ***)。操作员【SYDE OPS1】', 'delivery', '派送'),
      track('2026-05-20 09:16:53', '【SYDE】派件员已回到网点。操作员【SYDE OPS1】', '', '派送'),
    ],
    [],
    // 固定分析基准时间，避免用真实系统时间跑测试时随「今天」推进而越过仓库丢失阈值窗口导致断言漂移失败
    { analysisDate: '2026-05-21' }
  )
  const guarded = applyFactGuardrails(
    baseResult({ lossScope: '需人工判断', reason: '模型保守判定', confidence: 0.95 }),
    facts
  )

  assert.equal(facts.activeWarehouseKnown, true)
  assert.equal(facts.finalResponsibilityOwner, 'in_warehouse')
  assert.equal(facts.finalResponsibilityDaysDiff >= 0 && facts.finalResponsibilityDaysDiff < facts.activeWarehouseLossTimeoutDays, true)
  assert.equal(guarded.lossScope, '暂无异常')
  assert.equal(guarded.needsReview, false)
  assert.equal(guarded.appliedDecisionRuleId, 'known_warehouse_not_overdue_clears_manual_review')
})

test('Australia Post 后续操作不切回公司仓且断更达到配置阈值判定 3PL 丢件', () => {
  const facts = deriveTrackFacts([
    track(daysAgo(40), '已通过[OpenApi]成功下单'),
    track(daysAgo(37), '【Adelaide Center】已揽收, 操作员【System】。'),
    track(daysAgo(37, '11:47:46'), '【Adelaide Center】已到达。操作员【ADL-DC-PanPan】 。'),
    track(daysAgo(36), '【ADL DS】已装箱，集包号[2604271169201]，目的地【Melbourne Center】。操作员【ADL-前台】'),
    track(daysAgo(29), '【Melbourne Center】已到达。操作员【MEL_RDC_Scanner_15】 。'),
    track(daysAgo(29, '14:36:29'), '【Melbourne Center】包裹已转交至【Australia Post】进行承运。操作员【Mel_FrontDesk_1】'),
    track(daysAgo(24), '【Melbourne Center】已到达。操作员【AU POST Australia Post】 。'),
    track(daysAgo(20), '【Melbourne Center】登记问题件[自提]AWAITING COLLECTION AT AUSTRALIA POST, 操作员【Australia Post】。', 'problem'),
    track(daysAgo(16), '包裹正在处理中。'),
  ])
  const guarded = applyFactGuardrails(baseResult({ lossScope: '暂无异常', confidence: 0.8 }), facts)

  assert.equal(facts.activeResponsibilityOwner, 'external_carrier')
  assert.equal(facts.activeExternalCarrierName, 'Australia Post')
  assert.equal(facts.activeSegmentStatus, 'external_carrier')
  assert.equal(guarded.lossScope, '3PL丢件')
  assert.equal(guarded.exceptionCategoryId, '')
  assert.equal(guarded.needsReview, false)
  assert.equal(guarded.appliedDecisionRuleId, 'external_carrier_stale_is_3pl_loss')
})

test('JD 3PL 转交后外部承运派送中断更达到配置阈值判定 3PL 丢件', () => {
  const handoffTime = daysAgo(43, '16:01:44')
  const latestTime = daysAgo(16, '09:38:15')
  const facts = deriveTrackFacts([
    normalizeTrackEvent({
      time: handoffTime.replaceAll('-', '.'),
      content: '【Sydney Center】包裹已转交至【JD.COM AUSTRALIA PTY LTD】进行承运。操作员【SYD OPS4】',
    }),
    normalizeTrackEvent({
      time: daysAgo(40, '20:38:12').replaceAll('-', '.'),
      content: '【Sydney Center】已到达。操作员【JD AUS JD.COM AUSTRALIA PTY LTD】 。',
    }),
    normalizeTrackEvent({
      time: latestTime,
      trackType: 'delivery',
      trackStageTx: '派送',
      content: '【Coffs Harbour Station】包裹正在派送中(派件员: , )。操作员【JD AUS JD.COM AUSTRALIA PTY LTD】',
    }),
  ])
  const guarded = applyFactGuardrails(
    baseResult({ lossScope: '需人工判断', reason: '模型保守判定', confidence: 0.8 }),
    facts
  )

  assert.equal(facts.activeResponsibilityOwner, 'external_carrier')
  assert.equal(facts.activeExternalCarrierName, 'JD.COM AUSTRALIA PTY LTD')
  assert.equal(facts.externalCarrierTransferTime, handoffTime)
  assert.equal(facts.lastEventTime, latestTime)
  assert.equal(guarded.lossScope, '3PL丢件')
  assert.equal(guarded.appliedDecisionRuleId, 'external_carrier_stale_is_3pl_loss')
})

test('非外部承运责任段不得接受模型误报的 3PL 丢件', () => {
  const facts = deriveTrackFacts([
    track(daysAgo(8), '【ADL DS】包号[2603191734601]已到达。操作员【ADL-DC-Tong】 。'),
    track(daysAgo(7), '【ADL DS】派送任务已分配给派件员(派件员：ADL-JC-city-A,电话：***)，待派件员领取包裹。 操作员【cornerstone】'),
  ])
  const guarded = applyFactGuardrails(
    baseResult({ lossScope: '3PL丢件', reason: '模型误报 3PL', confidence: 0.9 }),
    facts
  )

  assert.equal(facts.activeResponsibilityOwner, 'company_warehouse')
  assert.equal(guarded.lossScope, '需人工判断')
  assert.equal(guarded.appliedDecisionRuleId, 'non_external_carrier_cannot_be_3pl_loss')
})

test('分配取消循环未达仓库超时阈值时禁止判库内丢失（真实案例 3781059314407）', () => {
  // 完整轨迹：到仓后 5 轮「分配→取消」全程无出库，但最后责任点（盘点）距今仅 5 天，
  // 远未达到仓库丢失超时阈值。循环信号只能决定子类型，绝不能独立构成丢失判定。
  const facts = deriveTrackFacts(
    [
      track('2026-07-22 12:15:11', '【ADL DS】已到达。操作员【System】 。'),
      track('2026-07-23 10:27:58', '【ADL DS】派送任务已分配给派件员(派件员：ADL-CXH-369-sunning,电话：***)，待派件员领取包裹。 操作员【cornerstone】'),
      track('2026-07-23 10:44:30', '【ADL DS】包裹已取消分配给[ADL-CXH-369-sunning]。操作员【ADL OP1】'),
      track('2026-07-28 09:14:25', '【ADL DS】派送任务已分配给派件员(派件员：ADL-JC-city-A,电话：***)，待派件员领取包裹。 操作员【cornerstone】'),
      track('2026-07-28 11:08:37', '【ADL DS】包裹已取消分配给[ADL-JC-city-A]。操作员【ADL OP1】'),
      track('2026-07-31 15:08:33', '【ADL DS】已盘点，库位编号[01]。操作员【ADL-前台】'),
      track('2026-08-01 08:55:17', '【ADL DS】派送任务已分配给派件员(派件员：ADL-JC-city-A,电话：***)，待派件员领取包裹。 操作员【cornerstone】'),
      track('2026-08-01 10:20:58', '【ADL DS】包裹已取消分配给[ADL-JC-city-A]。操作员【ADL OP1】'),
      track('2026-08-04 09:01:38', '【ADL DS】派送任务已分配给派件员(派件员：ADL-JC-city-A,电话：***)，待派件员领取包裹。 操作员【cornerstone】'),
      track('2026-08-04 10:29:56', '【ADL DS】包裹已取消分配给[ADL-JC-city-A]。操作员【ADL OP1】'),
      track('2026-08-04 15:19:50', '【ADL DS】已盘点，库位编号[01]。操作员【ADL-前台】'),
      track('2026-08-05 14:20:45', '【ADL DS】已盘点，库位编号[01]。操作员【ADL-前台】'),
      track('2026-08-05 19:05:44', '【ADL DS】派送任务已分配给派件员(派件员：ADL-JC-city-A,电话：***)，待派件员领取包裹。 操作员【cornerstone】'),
      track('2026-08-05 20:09:38', '【ADL DS】包裹已取消分配给[ADL-JC-city-A]。操作员【ADL OP1】'),
    ],
    [],
    { analysisDate: '2026-08-10' }
  )
  const guarded = classifyOrderFromFacts({ orderNo: '3781059314407', facts })

  assert.equal(facts.finalResponsibilityOwner, 'in_warehouse')
  assert.equal(facts.finalResponsibilityStartTime, '2026-08-05 14:20:45')
  assert.equal(facts.finalResponsibilityDaysDiff, 5)
  assert.ok(facts.finalResponsibilityDaysDiff < facts.activeWarehouseLossTimeoutDays)
  assert.equal(guarded.lossScope, '暂无异常')
  assert.notEqual(guarded.exceptionCategoryId, '疑似派件员窃取')
})

test('ADL 当前责任段真实扫描加分配取消循环仍判库内事实成立', () => {
  // ADL DS 使用默认 15 天阈值：责任点须超阈值，循环信号才用于区分子类型
  const facts = deriveTrackFacts([
    track(daysAgo(20), '【ADL DS】包号[2603191734601]已到达。操作员【ADL-DC-Tong】 。'),
    track(daysAgo(19), '【ADL DS】派送任务已分配给派件员(派件员：ADL-JC-city-A,电话：***)，待派件员领取包裹。 操作员【cornerstone】'),
    track(daysAgo(19, '11:00:00'), '【ADL DS】包裹已取消分配给[ADL-JC-city-A]。操作员【ADL OP1】'),
    track(daysAgo(18), '【ADL DS】派送任务已分配给派件员(派件员：ADL-JC-city-B,电话：***)，待派件员领取包裹。 操作员【cornerstone】'),
    track(daysAgo(18, '11:00:00'), '【ADL DS】包裹已取消分配给[ADL-JC-city-B]。操作员【ADL OP1】'),
  ])

  assert.equal(facts.activeWarehouseHubId, 'adelaide_ds')
  assert.equal(facts.hasRealOperatorScan, true)
  assert.equal(facts.assignCancelLoopWithoutDispatch, true)
  assert.ok(facts.finalResponsibilityDaysDiff >= facts.activeWarehouseLossTimeoutDays)
  assert.equal(normalizeSubType({ lossScope: '库内丢失', facts }), '疑似派件员窃取')
})

test('同城上游仓真实扫描可作为 DS 内部转发入库依据', () => {
  const inboundScanTime = daysAgo(20, '12:21:44')
  const facts = deriveTrackFacts([
    track(daysAgo(20, '12:21:14'), '【Adelaide Center】已揽收, 操作员【System】。'),
    track(inboundScanTime, '【Adelaide Center】已到达。操作员【ADL-DC-Tong】 。'),
    track(daysAgo(20, '12:21:45'), '【Adelaide Center】完成待转发件，目的地【ADL DS】。操作员【System】'),
    track(daysAgo(20, '12:21:46'), '【ADL DS】已到达。操作员【System】 。'),
    track(daysAgo(19, '09:14:11'), '【ADL DS】派送任务已分配给派件员(派件员：ADL-JC-city-A,电话：***)，待派件员领取包裹。 操作员【cornerstone】'),
    track(daysAgo(19, '09:53:27'), '【ADL DS】包裹已取消分配给[ADL-JC-city-A]。操作员【ADL OP1】'),
    track(daysAgo(18, '09:05:41'), '【ADL DS】派送任务已分配给派件员(派件员：ADL-JC-city-A,电话：***)，待派件员领取包裹。 操作员【cornerstone】'),
    track(daysAgo(18, '09:31:42'), '【ADL DS】包裹已取消分配给[ADL-JC-city-A]。操作员【ADL OP1】'),
  ])

  assert.equal(facts.activeWarehouseHubId, 'adelaide_ds')
  assert.equal(facts.hasRealOperatorScan, true)
  assert.equal(facts.inWarehouseStartTime, inboundScanTime)
  assert.equal(facts.inWarehouseBasis, `当前责任段上游同城仓真实操作员扫描（内部转发入库依据）（${inboundScanTime}）`)
  assert.equal(facts.assignCancelLoopWithoutDispatch, true)
  assert.equal(normalizeSubType({ lossScope: '库内丢失', facts }), '疑似派件员窃取')
})

// System「已揽收」把责任段切回 Center 后，Center 的真实扫描与当前段之间隔着纯系统的 DS 段（真实案例 3781061838577）
const bounceBackTracks = (dsMiddle: ReturnType<typeof track>[]) => [
  track(daysAgo(40, '13:30:36'), '【Adelaide Center】已到达。操作员【ADL-DC-Shruti】 。'),
  track(daysAgo(40, '13:30:37'), '【Adelaide Center】完成待转发件，目的地【ADL DS】。操作员【System】'),
  track(daysAgo(40, '13:30:38'), '【ADL DS】已到达。操作员【System】 。'),
  ...dsMiddle,
  track(daysAgo(40, '13:30:51'), '【Adelaide Center】已揽收, 操作员【System】。'),
  track(daysAgo(39), '【ADL DS】派送任务已分配给派件员(派件员：A,电话：***)。 操作员【cornerstone】'),
  track(daysAgo(39, '11:00:00'), '【ADL DS】包裹已取消分配给[A]。操作员【ADL OP1】'),
  track(daysAgo(36), '【ADL DS】派送任务已分配给派件员(派件员：B,电话：***)。 操作员【cornerstone】'),
  track(daysAgo(36, '11:00:00'), '【ADL DS】包裹已取消分配给[B]。操作员【ADL OP1】'),
]

test('同城责任段来回切换时仍能回溯到上游真实扫描，不得判虚假转运', () => {
  const facts = deriveTrackFacts(bounceBackTracks([]))
  assert.equal(facts.hasRealOperatorScan, true)
  assert.equal(facts.inWarehouseStartTime, daysAgo(40, '13:30:36'))
  assert.notEqual(classifyOrderFromFacts({ orderNo: '3781061838577', facts }).lossScope, '虚假转运')
})

test('回溯不得越过出库复用更早的扫描', () => {
  const facts = deriveTrackFacts(
    bounceBackTracks([
      track(daysAgo(40, '13:30:40'), '【ADL DS】包裹正在派送中(派件员: A,ID: D001,电话: ***)', 'delivery'),
    ])
  )
  assert.equal(facts.hasRealOperatorScan, false)
})

test('隔段回溯到的扫描之后出过库，不得复用', () => {
  const [scan, ...rest] = bounceBackTracks([])
  const facts = deriveTrackFacts([
    scan,
    track(daysAgo(40, '13:30:36'), '【Adelaide Center】包裹正在派送中(派件员: A,ID: D001,电话: ***)', 'delivery'),
    ...rest,
  ])
  assert.equal(facts.hasRealOperatorScan, false)
})

// 签收后撤销（真实案例 6112526173028）：带【已撤消】的签收，以及轨迹状态为「已签收」的费用撤销行，都不得算完结
const signedThen = (after: ReturnType<typeof track>[]) => [
  track(daysAgo(40), '【ADL DS】已到达。操作员【ADL-DC-Tong】 。'),
  track(daysAgo(39), '【ADL DS】签收成功，操作员【D1】【已撤消】【View Proof】', '', '派送'),
  track(daysAgo(20, '12:23:44'), '【】已撤销费用收银确认，撤销原因:【司机操作错误】。操作员【A】', '', '已签收'),
  ...after,
]

test('撤销签收后此前的签收全部失效，回到正常超时判定', () => {
  const tracks = signedThen([
    track(daysAgo(20, '12:24:07'), '撤销签收。操作员【A】', '', '派送'),
    track(daysAgo(20, '12:38:22'), '【ADL DS】已盘点，库位编号[01]。操作员【ADL-前台】'),
  ])
  const facts = deriveTrackFacts(tracks)
  assert.equal(facts.hasDeliveryCompletion, false)
  assert.equal(classifyOrderFromFacts({ orderNo: '6112526173028', facts }).lossScope, '库内丢失')
  assert.match(summarizeTracks(tracks), /【View Proof】 \| （已撤销，无效）/)
})

test('撤销后重新签收仍算完结', () => {
  const facts = deriveTrackFacts(
    signedThen([
      track(daysAgo(20, '12:24:07'), '撤销签收。操作员【A】', '', '派送'),
      track(daysAgo(19), '【ADL DS】签收成功，操作员【D1】', '', '派送'),
    ])
  )
  assert.equal(facts.deliveryCompletionTime, daysAgo(19))
})

test('撤销标记只作用于签收事件，问题件不加注「已撤销」', () => {
  const summary = summarizeTracks([track(daysAgo(1), '【ADL DS】登记问题件[其他], 操作员【D1】【已撤消】')])
  assert.doesNotMatch(summary, /已撤销，无效/)
})

test('问题件备注里手打「撤销签收」不算撤销动作', () => {
  const facts = deriveTrackFacts([
    track(daysAgo(3), '【ADL DS】签收成功，操作员【D1】', '', '派送'),
    track(daysAgo(2), '【ADL DS】登记问题件[其他]撤销签收, 操作员【D1】。'),
  ])
  assert.equal(facts.hasDeliveryCompletion, true)
})

test('当前责任段真实出库超阈值且未回仓满足库外事实', () => {
  const facts = deriveTrackFacts([
    track(daysAgo(17), '【ADL DS】包号[2603191734601]已到达。操作员【ADL-DC-Tong】 。'),
    track(daysAgo(16), '【ADL DS】包裹正在派送中(派件员: ADL-JC-city-A,ID: D001,电话: ***)', 'delivery'),
  ])

  assert.equal(facts.activeWarehouseHubId, 'adelaide_ds')
  assert.equal(facts.hasRealOperatorScan, true)
  assert.equal(facts.lastDispatchHasReturn, false)
  assert.ok(facts.outWarehouseDaysDiff >= facts.activeWarehouseLossTimeoutDays)
  assert.equal(normalizeSubType({ lossScope: '库外丢失', facts }), '快递员丢失')
})

test('派件员二次出库扫描不作为仓内真实扫描，且超阈值未回仓强制归库外', () => {
  const dispatchTime = daysAgo(16, '09:53:51')
  const facts = deriveTrackFacts([
    track(daysAgo(17, '13:39:32'), '【ADL DS】已到达。操作员【System】 。'),
    track(
      dispatchTime,
      '【ADL DS】包裹正在派送中(派件员: ADL-city-003-VENKATA SRAVI TEJA SETTY, ***)。操作员【ADL-city-003-VENKATA SRAVI TEJA SETTY】',
      'delivery',
      '派送'
    ),
    track(daysAgo(2, '11:18:01'), '包裹正在处理中。'),
  ])
  const guarded = applyFactGuardrails(baseResult({ lossScope: '库内丢失' }), facts)

  assert.equal(facts.hasRealOperatorScan, false)
  assert.equal(facts.lastDispatchedOutTime, dispatchTime)
  assert.equal(facts.lastDispatchHasReturn, false)
  assert.equal(guarded.lossScope, '库外丢失')
  assert.equal(guarded.exceptionCategoryId, '快递员丢失')
  assert.equal(guarded.appliedDecisionRuleId, 'active_dispatch_out_overdue_is_out_warehouse_loss')
})

test('仓库自定义超时阈值会阻止未达阈值的库外丢失', () => {
  const baseFacts = deriveTrackFacts([
    track(daysAgo(9), '【ADL DS】包号[2603191734601]已到达。操作员【ADL-DC-Tong】 。'),
    track(daysAgo(8), '【ADL DS】包裹正在派送中(派件员: ADL-JC-city-A,ID: D001,电话: ***)', 'delivery'),
  ])
  const facts: TrackFacts = { ...baseFacts, activeWarehouseLossTimeoutDays: 10 }
  const guarded = applyFactGuardrails(baseResult({ lossScope: '库外丢失' }), facts)

  assert.equal(facts.outWarehouseDaysDiff < facts.activeWarehouseLossTimeoutDays, true)
  assert.equal(guarded.lossScope, '暂无异常')
  assert.equal(guarded.appliedDecisionRuleId, 'out_warehouse_loss_threshold_not_met')
})

test('签收成功终态优先于库外超时归责', () => {
  const facts = deriveTrackFacts([
    track(daysAgo(9, '13:39:32'), '【ADL DS】已到达。操作员【System】 。'),
    track(daysAgo(8, '09:53:51'), '【ADL DS】包裹正在派送中(派件员: ADL-city-003-VENKATA SRAVI TEJA SETTY, ***)。操作员【ADL-city-003-VENKATA SRAVI TEJA SETTY】', 'delivery', '派送'),
    track(daysAgo(7, '11:54:44'), '【ADL DS】签收成功，操作员【ADL-KAS-Parth Jagdishchandra】【View Proof】', '', '已签收'),
  ])
  const guarded = applyFactGuardrails(baseResult({ lossScope: '库外丢失', reason: '模型误判库外超时' }), facts)

  assert.equal(facts.hasDeliveryCompletion, true)
  assert.equal(facts.deliveryCompletionTime, daysAgo(7, '11:54:44'))
  assert.equal(guarded.lossScope, '暂无异常')
  assert.equal(guarded.appliedDecisionRuleId, 'delivery_completion_terminal')
})

test('仅 trackStageTx 命中已签收时仍识别为正常完结', () => {
  const facts = deriveTrackFacts([
    track(daysAgo(9, '13:39:32'), '【ADL DS】已到达。操作员【System】 。'),
    track(daysAgo(8, '09:53:51'), '【ADL DS】包裹正在派送中。操作员【ADL-city-003】', 'delivery', '派送'),
    track(daysAgo(7, '11:54:44'), '【ADL DS】轨迹状态更新。操作员【ADL OP1】', '', '已签收'),
  ])

  assert.equal(facts.hasDeliveryCompletion, true)
  assert.equal(facts.deliveryCompletionTime, daysAgo(7, '11:54:44'))
})

test('已签收终态下阻断日志责任点不应反转为库外丢失', () => {
  const completionTime = daysAgo(16, '13:08:53')
  const interceptLogs: ScanInterceptLog[] = [
    {
      waybillNo: '3781057901749',
      scanUserCode: 'D21029181701',
      scanUserName: 'ADL-DPAC-Sai Kumar',
      gmtIntercept: completionTime,
      operatorType: 'courier',
    },
  ]
  const facts = deriveTrackFacts(
    [
      track(daysAgo(17, '13:45:18'), '【ADL DS】已到达。操作员【System】 。'),
      track(daysAgo(16, '09:44:17'), '【ADL DS】包裹正在派送中(派件员: ADL-DPAC-Sai Kumar, ***)。操作员【ADL-DPAC-Sai Kumar】', 'delivery', '派送中'),
      track(completionTime, '【ADL DS】签收成功，操作员【ADL-DPAC-Sai Kumar】【View Proof】', '', '已签收'),
    ],
    interceptLogs
  )

  const guarded = applyFactGuardrails(
    baseResult({
      lossScope: '暂无异常',
      exceptionCategoryId: '',
      reason: '已签收/妥投（正常完结）',
      confidence: 0.99,
    }),
    facts
  )

  assert.equal(facts.hasDeliveryCompletion, true)
  assert.equal(facts.finalResponsibilityOwner, 'out_warehouse')
  assert.equal(facts.finalResponsibilityDaysDiff >= 0, true)
  assert.equal(guarded.lossScope, '暂无异常')
  // 空子类型会被对齐为「已签收」，但不得反转为库外丢失
  assert.equal(guarded.exceptionCategoryId, '已签收')
  assert.equal(guarded.appliedDecisionRuleId, 'delivery_completion_terminal')

  const idempotent = applyFactGuardrails(
    baseResult({
      lossScope: '暂无异常',
      exceptionCategoryId: '已签收',
      reason: '已签收/妥投（正常完结）',
      confidence: 0.99,
    }),
    facts
  )
  assert.equal(idempotent.lossScope, '暂无异常')
  assert.equal(idempotent.exceptionCategoryId, '已签收')
  assert.equal(idempotent.appliedDecisionRuleId, undefined)
})

test('同城上游仓扫描后出库时，库内起算不得被派件员账号污染', () => {
  const inboundScanTime = daysAgo(17, '13:39:30')
  const dispatchTime = daysAgo(16, '09:53:51')
  const facts = deriveTrackFacts([
    track(daysAgo(17, '13:39:00'), '【Adelaide Center】已揽收, 操作员【System】。'),
    track(inboundScanTime, '【Adelaide Center】已到达。操作员【ADL-DC-Lily】 。'),
    track(daysAgo(17, '13:39:31'), '【Adelaide Center】完成待转发件，目的地【ADL DS】。操作员【System】'),
    track(daysAgo(17, '13:39:32'), '【ADL DS】已到达。操作员【System】 。'),
    track(
      dispatchTime,
      '【ADL DS】包裹正在派送中(派件员: ADL-city-003-VENKATA SRAVI TEJA SETTY, ***)。操作员【ADL-city-003-VENKATA SRAVI TEJA SETTY】',
      'delivery',
      '派送'
    ),
    track(daysAgo(2, '11:18:01'), '包裹正在处理中。'),
  ])

  assert.equal(facts.hasRealOperatorScan, true)
  assert.equal(facts.inWarehouseStartTime, inboundScanTime)
  assert.equal(facts.lastDispatchedOutTime, dispatchTime)
  assert.equal(facts.inWarehouseStartSupersededByDispatch, true)
  assert.equal(normalizeSubType({ lossScope: '库外丢失', facts }), '快递员丢失')
})

test('出库后回站盘点会把当前库内起算重置到回仓节点', () => {
  const returnTime = daysAgo(2)
  const facts = deriveTrackFacts([
    track(daysAgo(10), '【ADL DS】包号[2603191734601]已到达。操作员【ADL-DC-Tong】 。'),
    track(daysAgo(9), '【ADL DS】包裹正在派送中(派件员: ADL-JC-city-A,ID: D001,电话: ***)', 'delivery'),
    track(returnTime, '【ADL DS】已回到网点。操作员【ADL-DC-Tong】 。'),
  ])

  assert.equal(facts.lastDispatchHasReturn, true)
  assert.equal(facts.inWarehouseStartTime, returnTime)
  assert.equal(facts.inWarehouseStartSupersededByDispatch, false)
})

test('Melbourne 转运到 Adelaide 后按 Adelaide 仓库配置识别扫描员', () => {
  const arrivalTime = daysAgo(1)
  const facts = deriveTrackFacts([
    track(daysAgo(3), '【Melbourne Center】已装箱，目的地【Adelaide Center】。操作员【Mel_FrontDesk_1】'),
    track(arrivalTime, '【Adelaide Center】包号[2603191734601]已到达。操作员【ADL-DC-Tong】 。'),
  ])

  assert.equal(facts.activeWarehouseHubId, 'adelaide_center')
  assert.equal(facts.activeWarehouseCityId, 'ADL')
  assert.equal(facts.hasRealOperatorScan, true)
  assert.equal(facts.inWarehouseStartTime, arrivalTime)
})

test('未知当前仓库配置时依赖扫描员的结论进入人工判断', () => {
  const facts = deriveTrackFacts([
    track(daysAgo(8), '【Darwin Center】包号[2603191734601]已到达。操作员【DRW_Scanner_1】 。'),
  ])
  const guarded = applyFactGuardrails(baseResult(), facts)

  assert.equal(facts.unknownWarehouseInActiveSegment, true)
  assert.equal(guarded.lossScope, '需人工判断')
  assert.equal(guarded.appliedDecisionRuleId, 'unknown_active_warehouse_needs_review')
})

test('仓库名与轨迹【】文案一致时匹配配置', () => {
  const config: WarehouseConfigDto = {
    global: {
      defaultLossTimeoutDays: 15,
      externalCarrierLossTimeoutDays: 15,
    merchantReturnTimeoutDays: 3,
      commonSystemOperators: ['System'],
      commonNonRealOperators: ['MEL-CSP1'],
      commonNonRealOperatorPatterns: [],
    },
    profiles: [
      {
        cityId: 'MEL',
        hubId: 'mel_csp_1',
        name: 'MEL CSP 1',
        nonRealOperators: ['MEL-CSP1'],
      },
    ],
  }

  runWithWarehouseProfileContext(config, () => {
    const profile = findWarehouseProfileByName('MEL CSP 1')
    const facts = deriveTrackFacts([
      track(daysAgo(3), '【MEL CSP 1】包号[2603191734601]已到达。操作员【MEL Scanner】 。'),
    ])

    assert.equal(profile?.hubId, 'mel_csp_1')
    assert.equal(facts.unknownWarehouseInActiveSegment, false)
    assert.equal(facts.activeWarehouseName, 'MEL CSP 1')
    assert.equal(classifyOperatorForWarehouse('MEL-CSP1', profile), 'non_real')
  })
})

test('分配-取消循环只看库内起算之后是否出库', () => {
  const noDispatchFacts = deriveTrackFacts([
    track('2024-01-01 10:00:00', '【ADL DS】操作员【ADL-DC-Tong】 已盘点'),
    track('2024-01-02 10:00:00', '【ADL DS】派送任务已分配给派件员 D001'),
    track('2024-01-02 11:00:00', '【ADL DS】取消分配'),
    track('2024-01-03 10:00:00', '【ADL DS】派送任务已分配给派件员 D001'),
    track('2024-01-03 11:00:00', '【ADL DS】取消分配'),
  ])
  // 出库已在回站+盘点处闭环，库内责任重新起算；此后的循环期间一次都没出过库 → 仍算循环
  const afterReturnFacts = deriveTrackFacts([
    track('2024-01-01 10:00:00', '【ADL DS】操作员【ADL-DC-Tong】 已盘点'),
    track('2024-01-02 10:00:00', '【ADL DS】包裹正在派送中', 'delivery'),
    track('2024-01-03 10:00:00', '【ADL DS】已回到网点'),
    track('2024-01-03 12:00:00', '【ADL DS】操作员【ADL-DC-Tong】 已盘点'),
    track('2024-01-04 10:00:00', '【ADL DS】派送任务已分配给派件员 D001'),
    track('2024-01-04 11:00:00', '【ADL DS】取消分配'),
    track('2024-01-05 10:00:00', '【ADL DS】派送任务已分配给派件员 D001'),
    track('2024-01-05 11:00:00', '【ADL DS】取消分配'),
  ])
  // 循环之后又真正出库，包裹已在库外 → 不算「库内起算后无出库」
  const dispatchAfterLoopFacts = deriveTrackFacts([
    track('2024-01-01 10:00:00', '【ADL DS】操作员【ADL-DC-Tong】 已盘点'),
    track('2024-01-02 10:00:00', '【ADL DS】派送任务已分配给派件员 D001'),
    track('2024-01-02 11:00:00', '【ADL DS】取消分配'),
    track('2024-01-03 10:00:00', '【ADL DS】派送任务已分配给派件员 D001'),
    track('2024-01-03 11:00:00', '【ADL DS】取消分配'),
    track('2024-01-04 10:00:00', '【ADL DS】包裹正在派送中', 'delivery'),
  ])
  // 只有 1 组分配-取消：未达到连续循环阈值（≥2），但已构成子类型分流用的配对信号（≥1）
  const singlePairFacts = deriveTrackFacts([
    track('2024-01-01 10:00:00', '【ADL DS】操作员【ADL-DC-Tong】 已盘点'),
    track('2024-01-02 10:00:00', '【ADL DS】包裹正在派送中', 'delivery'),
    track('2024-01-03 10:00:00', '【ADL DS】已回到网点'),
    track('2024-01-03 12:00:00', '【ADL DS】操作员【ADL-DC-Tong】 已盘点'),
    track('2024-01-04 10:00:00', '【ADL DS】派送任务已分配给派件员 D001'),
    track('2024-01-04 11:00:00', '【ADL DS】取消分配'),
  ])

  assert.equal(noDispatchFacts.assignCancelLoopWithoutDispatch, true)
  assert.equal(afterReturnFacts.assignCancelLoopWithoutDispatch, true)
  assert.equal(dispatchAfterLoopFacts.assignCancelLoopWithoutDispatch, false)
  assert.equal(singlePairFacts.assignCancelLoopWithoutDispatch, false)

  // 子类型分流口径：1 组配对即为是；出库后已转移库外责任的仍为否
  assert.equal(noDispatchFacts.assignCancelPairWithoutDispatch, true)
  assert.equal(afterReturnFacts.assignCancelPairWithoutDispatch, true)
  assert.equal(dispatchAfterLoopFacts.assignCancelPairWithoutDispatch, false)
  assert.equal(singlePairFacts.assignCancelPairWithoutDispatch, true)
})

test('出库回仓后的分配-取消循环超时判为疑似派件员窃取（3781059456380）', () => {
  const tracks = [
    track(daysAgo(18), '【ADL DS】已到达。操作员【System】 。'),
    track(daysAgo(18, '20:00:36'), '【ADL DS】派送任务已分配给派件员(派件员：D064,电话：+61 433975868)，待派件员领取包裹。 操作员【cornerstone】'),
    track(daysAgo(17), '【ADL DS】包裹正在派送中(派件员: D064,ID: D21021656901,电话: +61 433975868)。操作员【D064】', 'Delivery', '派送'),
    track(daysAgo(16, '09:37:42'), '【ADL DS】登记问题件[AUS| 店铺关门], 操作员【D064】。', 'Problem', '派送'),
    track(daysAgo(16, '11:05:39'), '【ADL DS】派件员已回到网点。操作员【ADL-前台】'),
    track(daysAgo(16, '15:01:58'), '【ADL DS】已盘点，库位编号[01]。操作员【ADL-前台】'),
    track(daysAgo(15), '【ADL DS】派送任务已分配给派件员(派件员：D064,电话：+61 433975868)，待派件员领取包裹。 操作员【cornerstone】'),
    track(daysAgo(15, '21:35:33'), '【ADL DS】包裹已取消分配给[D064]。操作员【ADARSH AA】'),
    track(daysAgo(11), '【ADL DS】派送任务已分配给派件员(派件员：MAN A,电话：+61 452332323)，待派件员领取包裹。 操作员【cornerstone】'),
    track(daysAgo(10), '【ADL DS】包裹已取消分配给[MAN A]。操作员【ADARSH AA】'),
    track(daysAgo(9), '【ADL DS】派送任务已分配给派件员(派件员：MAN A,电话：+61 452332323)，待派件员领取包裹。 操作员【cornerstone】'),
    track(daysAgo(7), '【ADL DS】包裹已取消分配给[MAN A]。操作员【ADARSH AA】'),
    track(daysAgo(0), '【ADL DS】派送任务已分配给派件员(派件员：ARYAN P,电话：+61 453690800)，待派件员领取包裹。 操作员【cornerstone】'),
  ]
  const facts = deriveTrackFacts(tracks)
  const result = classifyOrderFromFacts({ orderNo: '3781059456380', facts })

  assert.equal(facts.finalResponsibilityOwner, 'in_warehouse')
  assert.equal(facts.lastDispatchHasReturn, true)
  assert.equal(facts.assignCancelLoopWithoutDispatch, true)
  assert.equal(result.lossScope, '库内丢失')
  assert.equal(result.exceptionCategoryId, '疑似派件员窃取')
})

test('无真实操作员扫描时禁止库内丢失', () => {
  const facts = deriveTrackFacts([
    track('2024-01-01 10:00:00', '【ADL DS】操作员【ADL-DC-Unload】 已盘点'),
    track('2024-01-02 10:00:00', '【ADL DS】派送任务已分配给派件员 D001'),
    track('2024-01-02 11:00:00', '【ADL DS】取消分配'),
    track('2024-01-03 10:00:00', '【ADL DS】派送任务已分配给派件员 D001'),
    track('2024-01-03 11:00:00', '【ADL DS】取消分配'),
  ])
  const guarded = applyFactGuardrails(baseResult(), facts)

  assert.equal(guarded.lossScope, '虚假转运')
  assert.equal(guarded.appliedDecisionRuleId, 'no_real_operator_cannot_be_in_warehouse_loss')
})

test('问题件登记操作人不作为仓内真实扫描记录', () => {
  const facts = deriveTrackFacts([
    track(daysAgo(20), '【Sydney Center】登记问题件[派送失败，需退回。], 操作员【Frank Wang Xige】。', 'Problem', '派送'),
  ])
  const guarded = classifyOrderFromFacts({ orderNo: 'T1', facts })

  assert.equal(facts.activeWarehouseName, 'Sydney Center')
  assert.equal(facts.hasRealOperatorScan, false)
  assert.equal(facts.finalResponsibilityOwner, null)
  assert.equal(guarded.lossScope, '需人工判断')
})

test('sorter 携带设备编码时视为仓内真实扫描记录', () => {
  const scanTime = daysAgo(16)
  const facts = deriveTrackFacts([
    track(scanTime, '【Sydney Center】已到达，包裹重量为【0kg】。操作员【sorter】 ,设备编码[AUS_S210312_01]'),
  ])
  const guarded = applyFactGuardrails(baseResult({ lossScope: '暂无异常' }), facts)

  assert.equal(facts.activeWarehouseHubId, 'sydney_placeholder')
  assert.equal(facts.hasRealOperatorScan, true)
  assert.equal(facts.inWarehouseStartTime, scanTime)
  assert.equal(guarded.lossScope, '库内丢失')
  assert.equal(guarded.exceptionCategoryId, '扫描员丢失')
  assert.equal(guarded.appliedDecisionRuleId, 'active_in_warehouse_overdue_is_in_warehouse_loss')
})

test('sorter 未携带设备编码时不视为仓内真实扫描记录', () => {
  const facts = deriveTrackFacts([
    track(daysAgo(8), '【Sydney Center】已到达，包裹重量为【0kg】。操作员【sorter】'),
  ])
  const guarded = applyFactGuardrails(baseResult({ lossScope: '库内丢失' }), facts)

  assert.equal(facts.activeWarehouseHubId, 'sydney_placeholder')
  assert.equal(facts.hasRealOperatorScan, false)
  assert.equal(facts.inWarehouseStartTime, null)
  assert.equal(guarded.lossScope, '需人工判断')
  assert.equal(guarded.appliedDecisionRuleId, 'company_warehouse_missing_basis_needs_review')
})

test('isSorterChuteAssignmentEvent 只在同时出现 sorter 操作人与格口号时命中', () => {
  assert.equal(
    isSorterChuteAssignmentEvent('【Sydney Center】实际格口号为【82】，操作人【sorter】'),
    true
  )
  assert.equal(
    isSorterChuteAssignmentEvent('【Sydney Center】实际格口号为【82】，操作员【sorter】'),
    true
  )
  assert.equal(isSorterChuteAssignmentEvent('【Sydney Center】操作人【sorter】处理中'), false)
  assert.equal(
    isSorterChuteAssignmentEvent('【Sydney Center】实际格口号为【82】，操作人【Frank Wang】'),
    false
  )
})

test('sorter 携带实际格口号时视为仓内真实扫描记录', () => {
  const scanTime = daysAgo(16)
  const facts = deriveTrackFacts([
    track(scanTime, '【Sydney Center】实际格口号为【82】，操作人【sorter】', '', '派送'),
  ])
  const guarded = applyFactGuardrails(baseResult({ lossScope: '暂无异常' }), facts)

  assert.equal(facts.activeWarehouseHubId, 'sydney_placeholder')
  assert.equal(facts.hasRealOperatorScan, true)
  assert.equal(facts.inWarehouseStartTime, scanTime)
  assert.equal(guarded.lossScope, '库内丢失')
  assert.equal(guarded.exceptionCategoryId, '扫描员丢失')
  assert.equal(guarded.appliedDecisionRuleId, 'active_in_warehouse_overdue_is_in_warehouse_loss')
})

test('sorter 未携带格口号/设备编码证据时不视为仓内真实扫描记录', () => {
  const facts = deriveTrackFacts([
    track(daysAgo(8), '【Sydney Center】操作人【sorter】处理中', '', '派送'),
  ])
  const guarded = applyFactGuardrails(baseResult({ lossScope: '库内丢失' }), facts)

  assert.equal(facts.hasRealOperatorScan, false)
  assert.equal(facts.inWarehouseStartTime, null)
  assert.equal(guarded.lossScope, '需人工判断')
})

test('Sydney Center 分拣后转入 SYDN，按 SYDN 到达节点重置库内起算', () => {
  const sydnArrivalTime = daysAgo(8, '20:13:38')
  const facts = deriveTrackFacts([
    track(daysAgo(16, '23:57:58'), '已通过[OpenApi]成功下单', '', '订单提交'),
    track(daysAgo(8, '18:12:27'), '【Sydney Center】已揽收, 操作员【System】。', '', '已揽件'),
    track(daysAgo(8, '18:12:57'), '【Sydney Center】已到达，包裹重量为【0kg】。操作员【sorter】 ,设备编码[AUS_S210312_01]', '', '转运'),
    track(daysAgo(8, '19:15:21'), '【Sydney Center】已装箱，集包号[2605052095001]，目的地【SYDN】。操作员【SYD Warehouse21】', '', '转运'),
    track(daysAgo(8, '19:16:19'), '【Sydney Center】完成待转发件，目的地【SYDN】。操作员【SYD Warehouse5】', '', '转运'),
    track(daysAgo(8, '19:16:20'), '【Sydney Center】包裹已发往【SYDN】 ,包号 [2605052095001], 车辆任务编号【SYDCB202605070022】。操作员【SYD Warehouse5】', '', '转运'),
    track(daysAgo(8, '19:35:53'), '【Sydney Center】车辆[17LG]已出发。已封签【20260507003】， 车辆任务编号【SYDCB202605070022】操作员【SYD Warehouse5】', '', '转运'),
    track(sydnArrivalTime, '【SYDN】包号[2605052095001]已到达。操作员【NSYD W3】。', '', '派送'),
    track(daysAgo(7, '21:22:15'), '【SYDN】派送任务已分配给派件员(派件员：BPE-SN-1023-Tai Tuan NGUYEN,电话：***)，待派件员领取包裹。 操作员【cornerstone】', '', '派送'),
    track(daysAgo(7, '22:48:06'), '【SYDN】包裹已取消分配给[BPE-SN-1023-Tai Tuan NGUYEN]。操作员【SYDN OPS2】', '', '派送'),
    track(daysAgo(4, '22:08:26'), '【SYDN】派送任务已分配给派件员(派件员：MCU - 015 kwang -Puangkaew (SYDN),电话：***)，待派件员领取包裹。 操作员【cornerstone】', '', '派送'),
    track(daysAgo(3, '09:30:20'), '【SYDN】包裹已取消分配给[MCU - 015 kwang -Puangkaew (SYDN)]。操作员【SYDN OPS2】', '', '派送'),
  ])
  const guarded = applyFactGuardrails(baseResult({ lossScope: '暂无异常' }), facts)

  assert.equal(facts.activeWarehouseHubId, 'SYDN')
  assert.equal(facts.activeWarehouseCityId, 'SYD')
  assert.equal(facts.hasRealOperatorScan, true)
  assert.equal(facts.inWarehouseStartTime, sydnArrivalTime)
  assert.equal(facts.inWarehouseBasis, `正常轨迹悉尼分拣/内部转仓真实扫描责任点（${sydnArrivalTime}）`)
  assert.equal(facts.assignCancelLoopWithoutDispatch, true)
  assert.equal(guarded.lossScope, '库内丢失')
  assert.equal(guarded.exceptionCategoryId, '疑似派件员窃取')
  assert.equal(formatCurrentResponsibilityParty(facts), 'SYDN')
})

test('当前责任方根据责任段事实派生', () => {
  const inWarehouseFacts = deriveTrackFacts([
    track(daysAgo(8), '【ADL DS】操作员【ADL-DC-Tong】 已盘点'),
  ])
  const outWarehouseFacts = deriveTrackFacts([
    track(daysAgo(9), '【ADL DS】操作员【ADL-DC-Tong】 已盘点'),
    track(daysAgo(8), '【ADL DS】包裹正在派送中(派件员: ADL-JC-city-A,ID: D001,电话: ***)', 'delivery'),
  ])
  const externalFacts = deriveTrackFacts([
    track(daysAgo(2), '【Melbourne Center】已到达。操作员【MEL_RDC_Scanner_15】 。'),
    track(daysAgo(1), '【Melbourne Center】包裹已转交至【Australia Post】进行承运。操作员【Mel_FrontDesk_1】'),
  ])
  const transitFacts = deriveTrackFacts([
    track(daysAgo(2), '【ADL DS】操作员【ADL-DC-Tong】 已盘点'),
    track(daysAgo(1), '【ADL DS】已装箱，目的地【Melbourne Center】。操作员【ADL-FrontDesk】'),
  ])
  const returnFacts = deriveTrackFacts([
    track(daysAgo(2), '【】包裹确认派送结束, 将按照商家反馈意见[退返商家]进行处理。', '', '退件处理'),
    track(daysAgo(1), '【ADL DS】已装箱，集包号[2605192882801]，目的地【TEMU-EI_LM_AUS】。操作员【ADL-前台】', '', '退件处理'),
  ])

  assert.equal(formatCurrentResponsibilityParty(inWarehouseFacts), 'ADL DS')
  assert.equal(formatCurrentResponsibilityParty(outWarehouseFacts), 'ADL DS')
  assert.equal(formatCurrentResponsibilityParty(externalFacts), 'Australia Post')
  // 装箱集包转运目的仓未到仓，责任仍在起始仓 ADL DS
  assert.equal(formatCurrentResponsibilityParty(transitFacts), 'ADL DS')
  assert.equal(formatCurrentResponsibilityParty(returnFacts), 'ADL DS')
})

test('历史退返转移不应屏蔽后续新责任段的当前责任方', () => {
  const facts = deriveTrackFacts([
    track('2026-04-20 08:01:12', '【SYD CSP 7】包裹确认派送结束, 将按照商家反馈意见[退返商家]进行处理。', '', '退件处理'),
    track('2026-04-20 13:19:34', '【SYD CSP 7】已装箱，集包号[260420948701]，目的地【Sydney Center】。操作员【JCL 001】', '', '退件处理'),
    track('2026-04-25 07:37:41', '【Mel South East】已到达。操作员【MEL_RDC_Scanner_01】', '', '转运'),
    track('2026-04-30 16:05:54', '【Melbourne Center】已到达。操作员【MEL_RDC_Scanner_11】', '', '转运'),
    track('2026-05-18 14:58:46', '【Melbourne Center】已盘点，库位编号[MEL_RDC_012]。操作员【MEL_RDC_Scanner_08】', '', '派送'),
  ])

  // 退返方向后装箱到 Sydney Center 不是终态，后续目的仓陆续到达，责任最终落在 Melbourne Center
  assert.equal(facts.activeWarehouseName, 'Melbourne Center')
  assert.equal(formatCurrentResponsibilityParty(facts), 'Melbourne Center')
})

test('历史暂存不应屏蔽后续新责任段的当前责任方', () => {
  const facts = deriveTrackFacts([
    track('2026-04-24 08:02:10', '包裹确认派送结束, 将按照商家反馈意见[暂存]进行处理。', '', '退件处理'),
    track('2026-04-28 14:06:15', '【Sydney Center】已到达。操作员【SYD Warehouse21】', '', '转运'),
    track('2026-05-25 12:21:34', '【Sydney Center】已盘点，库位编号[T1]。操作员【SYD Warehouse21】', '', '退件处理'),
  ])

  assert.equal(facts.merchantStorageActive, true)
  assert.equal(facts.activeWarehouseName, 'Sydney Center')
  assert.equal(formatCurrentResponsibilityParty(facts), 'Sydney Center')
})

test('SYD CSP 7 使用 JCL warehouse 数字账号可识别为真实扫描员', () => {
  const profile = findWarehouseProfileByName('SYD CSP 7')
  const classification = classifyOperatorForWarehouse('JCL warehouse12', profile)

  assert.equal(profile?.hubId, 'syd_csp_7')
  assert.equal(classification, 'real')
})

test('Canberra Station 使用 CBR Warehouse 数字账号可识别为真实扫描员', () => {
  const profile = findWarehouseProfileByName('Canberra Station')
  const classification = classifyOperatorForWarehouse('CBR Warehouse3', profile)
  const facts = deriveTrackFacts([
    track(daysAgo(1), '【Canberra Station】已盘点，库位编号[CBR2-1]。操作员【CBR Warehouse3】'),
  ])

  assert.equal(profile?.hubId, 'canberra_station')
  assert.equal(classification, 'real')
  assert.equal(facts.activeWarehouseCityId, 'CBR')
  assert.equal(facts.activeWarehouseHubId, 'canberra_station')
  assert.equal(facts.hasRealOperatorScan, true)
})

test('已知仓库使用排除法识别真实操作员', () => {
  const profile = findWarehouseProfileByName('ADL DS')

  assert.equal(classifyOperatorForWarehouse('System', profile), 'system')
  assert.equal(classifyOperatorForWarehouse('cornerstone', profile), 'system')
  assert.equal(classifyOperatorForWarehouse('ADL OP1', profile), 'system')
  assert.equal(classifyOperatorForWarehouse('ADL-DC-Unload', profile), 'non_real')
  assert.equal(classifyOperatorForWarehouse('ADL-new-scanner-without-profile-rule', profile), 'real')
  assert.equal(classifyOperatorForWarehouse('DRW-new-scanner', null), 'unknown')
  assert.equal(classifyOperatorForWarehouse('SYD OPS2', findWarehouseProfileByName('Sydney Center')), 'non_real')
})

test('SYD Warehouse 数字账号可作为 Sydney Center 内部转仓起算候选', () => {
  const transferTime = daysAgo(8, '19:35:53')
  const facts = deriveTrackFacts([
    track(daysAgo(8, '18:12:57'), '【Sydney Center】已到达，包裹重量为【0kg】。操作员【sorter】 ,设备编码[AUS_S210312_01]'),
    track(daysAgo(8, '19:16:20'), '【Sydney Center】包裹已发往【SYDN】 ,包号 [2605052095001], 车辆任务编号【SYDCB202605070022】。操作员【SYD Warehouse5】'),
    track(transferTime, '【Sydney Center】车辆[17LG]已出发。已封签【20260507003】， 车辆任务编号【SYDCB202605070022】操作员【SYD Warehouse21】'),
  ])

  assert.equal(facts.activeWarehouseHubId, 'sydney_placeholder')
  assert.equal(facts.hasRealOperatorScan, true)
  assert.equal(facts.inWarehouseStartTime, transferTime)
  assert.equal(facts.inWarehouseBasis, `正常轨迹悉尼分拣/内部转仓真实扫描责任点（${transferTime}）`)
})

test('轨迹展示只在最后一条显示 trackStageTx', () => {
  const context = summarizeTracks([
    track('2026-05-14 16:22:28', '【SYDN】已盘点，库位编号[SYDN-7-2]。操作员【NSYD W3】', '', '派送'),
    track('2026-05-25 09:07:40', '【SYDN】包裹已取消分配给[SYD-BB-039-Tejaswi KOIRALA]。操作员【SYDN OPS2】', '', '派送'),
  ])

  assert.equal(context.includes('2026-05-14 16:22:28 | 派送 |'), false)
  assert.equal(context.includes('2026-05-25 09:07:40 | 派送 |'), true)
})

test('SYDN OPS 取消分配不作为真实扫描且不重置库内起算', () => {
  const arrivalTime = daysAgo(8, '20:13:38')
  const facts = deriveTrackFacts([
    track(arrivalTime, '【SYDN】包号[2605052095001]已到达。操作员【NSYD W3】。', '', '派送'),
    track(daysAgo(7, '21:22:15'), '【SYDN】派送任务已分配给派件员(派件员：BPE-SN-1023-Tai Tuan NGUYEN,电话：***)，待派件员领取包裹。 操作员【cornerstone】', '', '派送'),
    track(daysAgo(7, '22:48:06'), '【SYDN】包裹已取消分配给[BPE-SN-1023-Tai Tuan NGUYEN]。操作员【SYDN OPS2】', '', '派送'),
  ])

  assert.equal(facts.activeWarehouseHubId, 'SYDN')
  assert.equal(facts.hasRealOperatorScan, true)
  assert.equal(facts.inWarehouseStartTime, arrivalTime)
  assert.notEqual(facts.inWarehouseStartTime, daysAgo(7, '22:48:06'))
})

test('SYDN 使用 7 天仓库阈值判断库外超时', () => {
  const facts = deriveTrackFacts(
    [
      track('2026-05-11 20:28:03', '【SYDN】包号[2605072419701]已到达。操作员【NSYD W3】 。', '', '派送'),
      track('2026-05-11 21:46:46', '【SYDN】包裹正在派送中(派件员: SYD-BB-039-Tejaswi KOIRALA, ***)。操作员【SYD-BB-039-Tejaswi KOIRALA】', 'Delivery', '派送'),
    ],
    [],
    { analysisDate: '2026-05-23T00:00:00.000Z' }
  )
  const guarded = applyFactGuardrails(baseResult({ lossScope: '暂无异常' }), facts)

  assert.equal(facts.activeWarehouseHubId, 'SYDN')
  assert.equal(facts.activeWarehouseLossTimeoutDays, 7)
  assert.equal(facts.finalResponsibilityOwner, 'out_warehouse')
  assert.equal(facts.finalResponsibilityDaysDiff >= facts.activeWarehouseLossTimeoutDays, true)
  assert.equal(guarded.lossScope, '库外丢失')
  assert.equal(guarded.exceptionCategoryId, '快递员丢失')
})

test('最近一次出库后已回仓时按最终责任点转为库内丢失', () => {
  const facts = deriveTrackFacts([
    track('2024-01-01 10:00:00', '【ADL DS】操作员【ADL-DC-Tong】 已盘点'),
    track('2024-01-02 10:00:00', '【ADL DS】包裹正在派送中', 'delivery'),
    track('2024-01-03 10:00:00', '【ADL DS】已回到网点'),
  ])
  const guarded = applyFactGuardrails(baseResult({ lossScope: '库外丢失' }), facts)

  assert.equal(facts.finalResponsibilityOwner, 'in_warehouse')
  assert.equal(guarded.lossScope, '库内丢失')
  assert.equal(guarded.appliedDecisionRuleId, 'intercept_updates_responsibility_start')
})

test('阻断日志只在库内和库外之间做交叉改判', () => {
  const interceptLogs: ScanInterceptLog[] = [
    {
      waybillNo: 'T1',
      scanUserCode: '10001',
      scanUserName: 'ADL Scanner',
      gmtIntercept: '2024-01-04 10:00:00',
      operatorType: 'scanner',
    },
  ]
  const facts = deriveTrackFacts(
    [
      track('2024-01-01 10:00:00', '【ADL DS】操作员【ADL-DC-Tong】 已盘点'),
      track('2024-01-02 10:00:00', '【ADL DS】包裹正在派送中', 'delivery'),
    ],
    interceptLogs
  )
  const guarded = applyFactGuardrails(baseResult({ lossScope: '库外丢失' }), facts)

  assert.equal(guarded.lossScope, '库内丢失')
  assert.equal(guarded.appliedDecisionRuleId, 'intercept_updates_responsibility_start')
})

test('阻断日志派送员晚于库内起算时以阻断时间作为库外起算重新判断阈值', () => {
  const interceptLogs: ScanInterceptLog[] = [
    {
      waybillNo: 'T1',
      scanUserCode: 'D001',
      scanUserName: 'ADL Courier',
      gmtIntercept: daysAgo(16),
      operatorType: 'courier',
    },
  ]
  const facts = deriveTrackFacts(
    [track(daysAgo(20), '【ADL DS】操作员【ADL-DC-Tong】 已盘点')],
    interceptLogs
  )
  const guarded = applyFactGuardrails(baseResult({ lossScope: '库内丢失' }), facts)

  assert.equal(facts.interceptAdjustedResponsibilityOwner, 'out_warehouse')
  assert.equal(facts.interceptAdjustedResponsibilityDaysDiff >= facts.activeWarehouseLossTimeoutDays, true)
  assert.equal(guarded.lossScope, '库外丢失')
  assert.equal(guarded.exceptionCategoryId, '快递员丢失')
  assert.equal(guarded.appliedDecisionRuleId, 'intercept_updates_responsibility_start')
  assert.equal(normalizeSubType({ lossScope: '库外丢失', facts }), '快递员丢失')
})

test('阻断日志派送员责任点晚于回仓时不被回仓记录否决', () => {
  const interceptTime = daysAgo(16, '12:00:00')
  const interceptLogs: ScanInterceptLog[] = [
    {
      waybillNo: 'T1',
      scanUserCode: 'D001',
      scanUserName: 'ADL Courier',
      gmtIntercept: interceptTime,
      operatorType: 'courier',
    },
  ]
  const facts = deriveTrackFacts(
    [
      track(daysAgo(22, '09:00:00'), '【ADL DS】操作员【ADL-DC-Tong】 已盘点'),
      track(daysAgo(21, '09:00:00'), '【ADL DS】包裹正在派送中', 'delivery'),
      track(daysAgo(20, '09:00:00'), '【ADL DS】已回到网点'),
      track(daysAgo(16, '10:00:00'), '【ADL DS】已下架。操作员【ADL-DC-Tong】'),
    ],
    interceptLogs
  )
  const guarded = applyFactGuardrails(baseResult({ lossScope: '暂无异常' }), facts)

  assert.equal(facts.lastDispatchHasReturn, true)
  assert.equal(facts.finalResponsibilityOwner, 'out_warehouse')
  assert.equal(facts.finalResponsibilityStartTime, interceptTime)
  assert.equal(guarded.lossScope, '库外丢失')
  assert.equal(guarded.exceptionCategoryId, '快递员丢失')
  assert.equal(guarded.appliedDecisionRuleId, 'intercept_updates_responsibility_start')
})

test('阻断日志更新最终起算后未满 7 天时不判库内或库外丢失', () => {
  const interceptLogs: ScanInterceptLog[] = [
    {
      waybillNo: 'T1',
      scanUserCode: 'D001',
      scanUserName: 'ADL Courier',
      gmtIntercept: daysAgo(3),
      operatorType: 'courier',
    },
  ]
  const facts = deriveTrackFacts(
    [track(daysAgo(12), '【ADL DS】操作员【ADL-DC-Tong】 已盘点')],
    interceptLogs
  )
  const guarded = applyFactGuardrails(baseResult({ lossScope: '库内丢失' }), facts)

  assert.equal(facts.interceptAdjustedResponsibilityOwner, 'out_warehouse')
  assert.equal(facts.interceptAdjustedResponsibilityDaysDiff < 7, true)
  assert.equal(guarded.lossScope, '暂无异常')
  assert.equal(guarded.appliedDecisionRuleId, 'intercept_updates_responsibility_start')
})

test('子类型归一只接受当前异常类型目录内的值或强事实推断', () => {
  const storageFacts = deriveTrackFacts([
    track('2024-01-01 10:00:00', '操作员【10001】 已盘点'),
    track('2024-01-02 10:00:00', '商家已反馈NDR处理意见[暂存]'),
  ])

  assert.equal(normalizeSubType({ lossScope: '暂无异常', subType: '快递员丢失' }), '')
  assert.equal(normalizeSubType({ lossScope: '暂无异常', facts: storageFacts }), '暂存')
  assert.equal(normalizeSubType({ lossScope: '暂无异常', facts: deriveTrackFacts([
    track('2024-01-01 10:00:00', '【ADL DS】退件已退返商家。操作员【ADL OP1】'),
  ]) }), '已退返商家')
})

test('回归比对：异常类型与子类型均一致时通过', () => {
  const result = compareRegressionCase(
    { lossScope: '库内丢失', exceptionCategoryId: '扫描员丢失', reason: '超7天' },
    { lossScope: '库内丢失', exceptionCategoryId: '扫描员丢失' }
  )
  assert.equal(result.pass, true)
  assert.deepEqual(result.mismatches, [])
})

test('回归比对：异常类型不一致时失败', () => {
  const result = compareRegressionCase(
    { lossScope: '库内丢失', exceptionCategoryId: '', reason: '' },
    { lossScope: '暂无异常', exceptionCategoryId: '' }
  )
  assert.equal(result.pass, false)
  assert.deepEqual(result.mismatches, ['lossScope'])
})

test('回归比对：子类型不一致时失败', () => {
  const result = compareRegressionCase(
    { lossScope: '暂无异常', exceptionCategoryId: '暂存', reason: '' },
    { lossScope: '暂无异常', exceptionCategoryId: '退返商家' }
  )
  assert.equal(result.pass, false)
  assert.deepEqual(result.mismatches, ['exceptionCategoryId'])
})

test('模型漏返订单时按输入订单补齐需人工判断结果', () => {
  const results = parseOrderAnalyzeResults('{"results":[]}', [
    {
      orderNo: 'T1',
      tracks: [],
    },
  ])

  assert.equal(results.length, 1)
  assert.equal(results[0]?.orderNo, 'T1')
  assert.equal(results[0]?.lossScope, '需人工判断')
  assert.equal(results[0]?.confidence, 0)
  assert.equal(results[0]?.needsReview, true)
})

test('分析提示不向模型暴露仓库正则画像，操作员判断只读服务端预计算字段', () => {
  const { systemPromptBase, userPrompt } = prepareAnalyzeCategories({
    targets: [
      {
        orderNo: 'T1',
        tracks: [track(daysAgo(1), '【ADL DS】操作员【ADL-DC-Unload】 已盘点')],
      },
    ],
  })

  const fullPrompt = `${systemPromptBase}\n${userPrompt}`

  assert.equal(fullPrompt.includes('真实扫描员规则='), false)
  assert.equal(fullPrompt.includes('/^ADL-'), false)
  assert.match(fullPrompt, /模型禁止自行解析账号名前缀/)
  assert.match(fullPrompt, /真实操作员扫描记录: 否/)
})

test('3PL 退件返回公司仓后责任段应切回公司仓库，不再视为外部承运', () => {
  const returnTime = '2026-04-09 16:45:52'
  const facts = deriveTrackFacts([
    track('2026-04-09 15:26:21', '【Sydney Center】包号[2604011987301]已到达。操作员【SYD Warehouse9】'),
    track('2026-04-09 16:45:35', '【Sydney Center】包裹已转交至【JD.COM AUSTRALIA PTY LTD】进行承运。操作员【SYD OPS2】'),
    track(returnTime, '【Sydney Center】已收到【JD.COM AUSTRALIA PTY LTD】退回包裹。操作员【SYD Warehouse9】'),
    track('2026-04-09 16:45:53', '【Sydney Center】已进入NDR，NDR来源[供应商退件到件]'),
  ])

  assert.equal(facts.activeResponsibilityOwner, 'company_warehouse')
  assert.equal(facts.activeWarehouseName, 'Sydney Center')
  assert.equal(facts.hasRealOperatorScan, true)
  assert.equal(facts.inWarehouseStartTime, returnTime)
})

test('3PL 自身载运事件（操作员为承运商）不应切回公司仓', () => {
  const facts = deriveTrackFacts([
    track('2026-04-09 16:45:35', '【Sydney Center】包裹已转交至【JD.COM AUSTRALIA PTY LTD】进行承运。操作员【SYD OPS2】'),
    track('2026-04-17 22:38:11', '【Sydney Center】已到达。操作员【JD AUS JD.COM AUSTRALIA PTY LTD】'),
    track('2026-04-20 12:38:11', '【Sydney Center】包裹正在派送中(派件员: ,ID: ,电话: )。操作员【JD AUS JD.COM AUSTRALIA PTY LTD】', 'delivery'),
  ])

  assert.equal(facts.activeResponsibilityOwner, 'external_carrier')
  assert.equal(facts.activeExternalCarrierName, 'JD.COM AUSTRALIA PTY LTD')
})

test('3PL 退返仓库后商家给出 RTC 退件方向，责任段正确切回公司仓', () => {
  const returnTime = '2026-04-09 16:45:52'
  const facts = deriveTrackFacts(
    [
      track('2026-04-04 12:56:28', '【Brisbane Center】已揽收, 操作员【System】。'),
      track('2026-04-04 12:56:58', '【Brisbane Center】已到达。操作员【BNE Warehouse5】'),
      track('2026-04-04 13:16:39', '【Brisbane Center】已装箱，集包号[2604011987301]，目的地【Sydney Center】。操作员【BNEN Warehouse2】'),
      track('2026-04-09 15:23:59', '【Sydney Center】包号[2604011987301]已到达。操作员【SYD OPS2】'),
      track('2026-04-09 15:26:21', '【Sydney Center】包号[2604011987301]已到达。操作员【SYD Warehouse9】'),
      track('2026-04-09 16:45:35', '【Sydney Center】包裹已转交至【JD.COM AUSTRALIA PTY LTD】进行承运。操作员【SYD OPS2】'),
      track(returnTime, '【Sydney Center】已收到【JD.COM AUSTRALIA PTY LTD】退回包裹。操作员【SYD Warehouse9】'),
      track('2026-04-09 16:45:53', '【Sydney Center】已进入NDR，NDR来源[供应商退件到件]'),
      track('2026-04-24 08:03:51', '【Sydney Center】包裹确认派送结束, 将按照商家反馈意见[暂存]进行处理。'),
      track('2026-05-07 15:46:10', '商家已反馈退件处理意见[RTC]，操作员【刘欣】'),
    ],
    [],
    { analysisDate: '2026-06-14' }
  )

  assert.equal(facts.activeResponsibilityOwner, 'company_warehouse')
  assert.equal(facts.activeWarehouseName, 'Sydney Center')
  assert.equal(facts.hasRealOperatorScan, true)
  assert.equal(facts.inWarehouseStartTime, returnTime)
  assert.equal(facts.merchantReturnRequested, true)
  assert.equal(facts.merchantStorageSupersededByBusinessProgress, true)
})

test('SYDE 到仓真实扫描（OPS 共享账号）应成为最新责任点，不应停留在上游装箱转运节点', () => {
  const arrivalTime = '2026-06-17 19:47:25'
  const facts = deriveTrackFacts([
    track('2026-06-17 11:47:16', '【Sydney Center】已揽收, 操作员【System】。', '', '已揽件'),
    track('2026-06-17 11:47:46', '【Sydney Center】已到达，包裹重量为【0kg】。操作员【sorter】 ,设备编码[AUS_S210312_01]', '', '转运'),
    track('2026-06-17 11:48:02', '【Sydney Center】实际格口号为【38】，操作人【sorter】', '', '转运'),
    track('2026-06-17 14:16:17', '【Sydney Center】已装箱，集包号[2605292356501]，目的地【SYDE】。操作员【SYD Warehouse6】', '', '转运'),
    track('2026-06-17 19:00:17', '【Sydney Center】完成待转发件，目的地【SYDE】。操作员【SYD Warehouse12】', '', '转运'),
    track(arrivalTime, '【SYDE】包号[2605292356501]已到达。操作员【SYDE OPS1】 。', '', '派送'),
    track(
      '2026-06-22 20:58:15',
      '【SYDE】派送任务已分配给派件员(派件员：017-PUS-Song Guang Zhang,电话：+61 403483343)，待派件员领取包裹。 操作员【cornerstone】',
      '',
      '派送'
    ),
    track('2026-06-22 22:06:26', '【SYDE】包裹已取消分配给[017-PUS-Song Guang Zhang]。操作员【SYDE OPS1】', '', '派送'),
    track('2026-06-28 11:28:22', '包裹正在处理中。', '', '派送'),
    track('2026-06-30 17:37:31', '【Sydney Center】登记问题件[派送失败，需退回。], 操作员【Frank Wang Xige】。', '', '派送问题件'),
    track('2026-06-30 17:37:33', '【SYDE】已进入NDR，NDR来源[问题件触发NDR]', '', '派送'),
    track('2026-07-02 08:01:19', '【SYDE】包裹确认派送结束, 将按照商家反馈意见[退返商家]进行处理。', '', '退件处理'),
  ])

  assert.equal(facts.activeWarehouseHubId, 'SYDE')
  assert.equal(facts.finalResponsibilityOwner, 'in_warehouse')
  assert.equal(facts.finalResponsibilityStartTime, arrivalTime)
  assert.equal(facts.hasRealOperatorScan, true)
})

test('共享工位账号（XX OPSn）到仓扫描视为真实责任点，但 System/sorter 未携带证据时不视为真实扫描', () => {
  const arrivalTime = daysAgo(10)
  const sharedWorkstationFacts = deriveTrackFacts([
    track(arrivalTime, '【SYDE】包号[123]已到达。操作员【SYDE OPS3】 。', '', '派送'),
  ])
  assert.equal(sharedWorkstationFacts.hasRealOperatorScan, true)
  assert.equal(sharedWorkstationFacts.finalResponsibilityOwner, 'in_warehouse')
  assert.equal(sharedWorkstationFacts.finalResponsibilityStartTime, arrivalTime)

  const systemFacts = deriveTrackFacts([
    track(daysAgo(10), '【SYDE】包号[123]已到达。操作员【System】 。', '', '派送'),
  ])
  assert.equal(systemFacts.hasRealOperatorScan, false)
  assert.equal(systemFacts.finalResponsibilityOwner, null)

  const sorterWithoutEvidenceFacts = deriveTrackFacts([
    track(daysAgo(10), '【SYDE】包号[123]已到达。操作员【sorter】 。', '', '派送'),
  ])
  assert.equal(sorterWithoutEvidenceFacts.hasRealOperatorScan, false)
  assert.equal(sorterWithoutEvidenceFacts.finalResponsibilityOwner, null)
})

test('疑似派件员窃取取库内实物确认后的首个分配-取消派件员（真实案例 6072226537863）', () => {
  // 07-27 上游同城仓真实扫描后连续 6 组分配-取消、全程无出库，涉及 Parth/VIVEK/gurpeet 三名派件员，
  // 首个嫌疑人应为 07-28 首次被分配的 Parth。
  const facts = deriveTrackFacts(
    [
      track('2026-07-22 17:37:16', '已通过[OpenApi]成功下单', '', '订单提交'),
      track('2026-07-27 13:20:30', '【Adelaide Center】已揽收, 操作员【System】。', '', '已揽件'),
      track('2026-07-27 13:21:00', '【Adelaide Center】已到达。操作员【ADL-DC-Hunter】 。', '', '转运'),
      track('2026-07-27 13:21:01', '【Adelaide Center】完成待转发件，目的地【ADL DS】。操作员【System】', '', '转运'),
      track('2026-07-27 13:21:02', '【ADL DS】已到达。操作员【System】 。', '', '派送'),
      track('2026-07-28 10:15:03', '【ADL DS】派送任务已分配给派件员(派件员：ADL-KAS-Parth Jagdishchandra,电话：+61 400213096)，待派件员领取包裹。 操作员【cornerstone】', '', '派送'),
      track('2026-07-28 18:48:21', '【ADL DS】包裹已取消分配给[ADL-KAS-Parth Jagdishchandra]。操作员【The Trustee】', '', '派送'),
      track('2026-07-29 19:32:54', '【ADL DS】派送任务已分配给派件员(派件员：ADL-KAS-Parth Jagdishchandra,电话：+61 400213096)，待派件员领取包裹。 操作员【cornerstone】', '', '派送'),
      track('2026-07-30 09:01:22', '【ADL DS】包裹已取消分配给[ADL-KAS-Parth Jagdishchandra]。操作员【The Trustee】', '', '派送'),
      track('2026-07-31 07:32:35', '【ADL DS】派送任务已分配给派件员(派件员：ADL-KAS-VIVEK KUMAR,电话：+61 432920025)，待派件员领取包裹。 操作员【cornerstone】', '', '派送'),
      track('2026-07-31 19:55:55', '【ADL DS】包裹已取消分配给[ADL-KAS-VIVEK KUMAR]。操作员【The Trustee】', '', '派送'),
      track('2026-08-04 09:30:24', '【ADL DS】派送任务已分配给派件员(派件员：ADL-KAS-gurpeet,电话：+61 450998963)，待派件员领取包裹。 操作员【cornerstone】', '', '派送'),
      track('2026-08-04 18:56:44', '【ADL DS】包裹已取消分配给[ADL-KAS-gurpeet]。操作员【The Trustee】', '', '派送'),
      track('2026-08-06 08:52:44', '【ADL DS】派送任务已分配给派件员(派件员：ADL-KAS-Parth Jagdishchandra,电话：+61 400213096)，待派件员领取包裹。 操作员【cornerstone】', '', '派送'),
      track('2026-08-06 22:19:13', '【ADL DS】包裹已取消分配给[ADL-KAS-Parth Jagdishchandra]。操作员【The Trustee】', '', '派送'),
      track('2026-08-07 20:34:22', '【ADL DS】派送任务已分配给派件员(派件员：ADL-KAS-gurpeet,电话：+61 450998963)，待派件员领取包裹。 操作员【cornerstone】', '', '派送'),
      track('2026-08-10 20:14:36', '【ADL DS】包裹已取消分配给[ADL-KAS-gurpeet]。操作员【The Trustee】', '', '派送'),
    ],
    [],
    { analysisDate: '2026-08-11' }
  )
  const result = classifyOrderFromFacts({ orderNo: '6072226537863', facts })

  assert.equal(result.lossScope, '库内丢失')
  assert.equal(result.exceptionCategoryId, '疑似派件员窃取')
  assert.deepEqual(facts.firstAssignCancelDriver, {
    driverName: 'ADL-KAS-Parth Jagdishchandra',
    driverId: '',
    assignTime: '2026-07-28 10:15:03',
    cancelTime: '2026-07-28 18:48:21',
    cancelDriverName: 'ADL-KAS-Parth Jagdishchandra',
  })
})

test('首个嫌疑派件员只取最后一次盘点之后的分配，此前被盘点洗清的司机不算（3781059314407）', () => {
  // 与「分配取消循环未达仓库超时阈值」用例同一轨迹：08-05 14:20 仍盘点到包裹，
  // 说明 07-23 被取消分配的 sunning 与包裹丢失无关，首个嫌疑人应是盘点之后的 city-A。
  const facts = deriveTrackFacts(
    [
      track('2026-07-22 12:15:11', '【ADL DS】已到达。操作员【System】 。'),
      track('2026-07-23 10:27:58', '【ADL DS】派送任务已分配给派件员(派件员：ADL-CXH-369-sunning,电话：***)，待派件员领取包裹。 操作员【cornerstone】'),
      track('2026-07-23 10:44:30', '【ADL DS】包裹已取消分配给[ADL-CXH-369-sunning]。操作员【ADL OP1】'),
      track('2026-07-28 09:14:25', '【ADL DS】派送任务已分配给派件员(派件员：ADL-JC-city-A,电话：***)，待派件员领取包裹。 操作员【cornerstone】'),
      track('2026-07-28 11:08:37', '【ADL DS】包裹已取消分配给[ADL-JC-city-A]。操作员【ADL OP1】'),
      track('2026-07-31 15:08:33', '【ADL DS】已盘点，库位编号[01]。操作员【ADL-前台】'),
      track('2026-08-01 08:55:17', '【ADL DS】派送任务已分配给派件员(派件员：ADL-JC-city-A,电话：***)，待派件员领取包裹。 操作员【cornerstone】'),
      track('2026-08-01 10:20:58', '【ADL DS】包裹已取消分配给[ADL-JC-city-A]。操作员【ADL OP1】'),
      track('2026-08-04 09:01:38', '【ADL DS】派送任务已分配给派件员(派件员：ADL-JC-city-A,电话：***)，待派件员领取包裹。 操作员【cornerstone】'),
      track('2026-08-04 10:29:56', '【ADL DS】包裹已取消分配给[ADL-JC-city-A]。操作员【ADL OP1】'),
      track('2026-08-04 15:19:50', '【ADL DS】已盘点，库位编号[01]。操作员【ADL-前台】'),
      track('2026-08-05 14:20:45', '【ADL DS】已盘点，库位编号[01]。操作员【ADL-前台】'),
      track('2026-08-05 19:05:44', '【ADL DS】派送任务已分配给派件员(派件员：ADL-JC-city-A,电话：***)，待派件员领取包裹。 操作员【cornerstone】'),
      track('2026-08-05 20:09:38', '【ADL DS】包裹已取消分配给[ADL-JC-city-A]。操作员【ADL OP1】'),
    ],
    [],
    { analysisDate: '2026-08-10' }
  )

  assert.equal(facts.inWarehouseStartTime, '2026-08-05 14:20:45')
  assert.equal(facts.firstAssignCancelDriver?.driverName, 'ADL-JC-city-A')
  assert.equal(facts.firstAssignCancelDriver?.assignTime, '2026-08-05 19:05:44')
})

test('库内实物确认后只有分配没有取消时不推断嫌疑派件员', () => {
  const facts = deriveTrackFacts([
    track(daysAgo(20), '【ADL DS】包号[2603191734601]已到达。操作员【ADL-DC-Tong】 。'),
    track(daysAgo(19), '【ADL DS】派送任务已分配给派件员(派件员：ADL-JC-city-A,电话：***)，待派件员领取包裹。 操作员【cornerstone】'),
  ])

  assert.equal(facts.firstAssignCancelDriver, null)
})

test('出库打断后不把出库前的派件员当作嫌疑人（3781059456380）', () => {
  const facts = deriveTrackFacts([
    track(daysAgo(18), '【ADL DS】已到达。操作员【System】 。'),
    track(daysAgo(18, '20:00:36'), '【ADL DS】派送任务已分配给派件员(派件员：D064,电话：***)，待派件员领取包裹。 操作员【cornerstone】'),
    track(daysAgo(17), '【ADL DS】包裹正在派送中(派件员: D064,ID: D21021656901,电话: ***)。操作员【D064】', 'Delivery', '派送'),
    track(daysAgo(16, '09:37:42'), '【ADL DS】登记问题件[AUS| 店铺关门], 操作员【D064】。', 'Problem', '派送'),
    track(daysAgo(16, '11:05:39'), '【ADL DS】派件员已回到网点。操作员【ADL-前台】'),
    track(daysAgo(16, '15:01:58'), '【ADL DS】已盘点，库位编号[01]。操作员【ADL-前台】'),
    track(daysAgo(15), '【ADL DS】派送任务已分配给派件员(派件员：MAN A,电话：***)，待派件员领取包裹。 操作员【cornerstone】'),
    track(daysAgo(14), '【ADL DS】包裹已取消分配给[MAN A]。操作员【ADARSH AA】'),
    track(daysAgo(11), '【ADL DS】派送任务已分配给派件员(派件员：ARYAN P,电话：***)，待派件员领取包裹。 操作员【cornerstone】'),
    track(daysAgo(10), '【ADL DS】包裹已取消分配给[ARYAN P]。操作员【ADARSH AA】'),
  ])

  // 回仓/盘点之后的第一个分配是 MAN A，出库前挂在 D064 名下的那次分配不参与
  assert.equal(facts.assignCancelLoopWithoutDispatch, true)
  assert.equal(facts.firstAssignCancelDriver?.driverName, 'MAN A')
})

test('库内超时下仅 1 组分配-取消也判疑似派件员窃取', () => {
  const facts = deriveTrackFacts([
    track(daysAgo(22), '【ADL DS】已到达。操作员【System】 。'),
    track(daysAgo(20), '【ADL DS】已盘点，库位编号[01]。操作员【ADL-前台】'),
    track(daysAgo(19), '【ADL DS】派送任务已分配给派件员(派件员：D064,电话：+61 433975868)，待派件员领取包裹。 操作员【cornerstone】'),
    track(daysAgo(18), '【ADL DS】包裹已取消分配给[D064]。操作员【ADARSH AA】'),
  ])
  const result = classifyOrderFromFacts({ orderNo: 'SINGLE-PAIR-THEFT', facts })

  assert.equal(facts.hasRealOperatorScan, true)
  assert.equal(facts.finalResponsibilityOwner, 'in_warehouse')
  // 只有 1 组：连续循环口径为否，配对口径为是
  assert.equal(facts.assignCancelLoopWithoutDispatch, false)
  assert.equal(facts.assignCancelPairWithoutDispatch, true)
  assert.equal(result.lossScope, '库内丢失')
  assert.equal(result.exceptionCategoryId, '疑似派件员窃取')
})

test('子类型阈值放宽到 1 组不得波及虚假转运判定（仍要求连续 2 组）', () => {
  const assign = (day: number) =>
    track(daysAgo(day), '【ADL DS】派送任务已分配给派件员(派件员：D064,电话：+61 433975868)，待派件员领取包裹。 操作员【cornerstone】')
  const cancel = (day: number) => track(daysAgo(day), '【ADL DS】包裹已取消分配给[D064]。操作员【ADARSH AA】')

  // 无真实扫描 + 无出库 + 仅 1 组配对 → 证据不足，不得升格为虚假转运
  const singlePair = deriveTrackFacts([
    track(daysAgo(20), '【ADL DS】已到达。操作员【System】 。'),
    assign(19),
    cancel(18),
  ])
  assert.equal(singlePair.hasRealOperatorScan, false)
  assert.equal(singlePair.assignCancelPairWithoutDispatch, true)
  assert.equal(singlePair.assignCancelLoopWithoutDispatch, false)
  assert.equal(classifyOrderFromFacts({ orderNo: 'FAKE-1', facts: singlePair }).lossScope, '需人工判断')

  // 同样条件下连续 2 组仍判虚假转运，原口径不变
  const twoPairs = deriveTrackFacts([
    track(daysAgo(20), '【ADL DS】已到达。操作员【System】 。'),
    assign(19),
    cancel(18),
    assign(17),
    cancel(16),
  ])
  assert.equal(twoPairs.assignCancelLoopWithoutDispatch, true)
  assert.equal(classifyOrderFromFacts({ orderNo: 'FAKE-2', facts: twoPairs }).lossScope, '虚假转运')
})

test('盘点/归班洗清嫌疑：配对发生在最后一次库内实物确认之前不判窃取', () => {
  const 盘点 = (d: number, hm = '10:00:00') => track(daysAgo(d, hm), '【ADL DS】已盘点，库位编号[01]。操作员【ADL-前台】')
  const 归班 = (d: number, hm = '10:00:00') => track(daysAgo(d, hm), '【ADL DS】派件员已回到网点。操作员【ADL-前台】')
  const 分配 = (d: number, hm = '10:00:00') =>
    track(daysAgo(d, hm), '【ADL DS】派送任务已分配给派件员(派件员：D064,电话：+61 433975868)，待派件员领取包裹。 操作员【cornerstone】')
  const 取消 = (d: number, hm = '10:00:00') => track(daysAgo(d, hm), '【ADL DS】包裹已取消分配给[D064]。操作员【ADARSH AA】')

  // 连续 2 组配对，但此后归班+盘点已重新实物确认包裹在仓，之后再无任何动作
  const beforeAnchorTwoPairs = deriveTrackFacts([
    盘点(30), 分配(28), 取消(27), 分配(26), 取消(25), 归班(20), 盘点(20, '15:00:00'),
  ])
  // 单组配对，同样被其后的归班+盘点洗清
  const beforeAnchorOnePair = deriveTrackFacts([
    盘点(30), 分配(28), 取消(27), 归班(20), 盘点(20, '15:00:00'),
  ])
  // 对照组：配对发生在最后一次实物确认之后，此后无人再碰、也未出仓
  const afterAnchor = deriveTrackFacts([盘点(25), 分配(20), 取消(19)])

  // 历史最大连续段仍是 2 组（Loop 口径不受影响），但子类型分流只认锚点之后的配对
  assert.equal(beforeAnchorTwoPairs.assignCancelLoopWithoutDispatch, true)
  assert.equal(beforeAnchorTwoPairs.assignCancelPairWithoutDispatch, false)
  assert.equal(beforeAnchorOnePair.assignCancelPairWithoutDispatch, false)
  assert.equal(afterAnchor.assignCancelPairWithoutDispatch, true)

  const r1 = classifyOrderFromFacts({ orderNo: 'ANCHOR-2PAIR', facts: beforeAnchorTwoPairs })
  const r2 = classifyOrderFromFacts({ orderNo: 'ANCHOR-1PAIR', facts: beforeAnchorOnePair })
  const r3 = classifyOrderFromFacts({ orderNo: 'ANCHOR-AFTER', facts: afterAnchor })
  assert.equal(r1.lossScope, '库内丢失')
  assert.equal(r1.exceptionCategoryId, '扫描员丢失')
  assert.equal(r2.lossScope, '库内丢失')
  assert.equal(r2.exceptionCategoryId, '扫描员丢失')
  assert.equal(r3.lossScope, '库内丢失')
  assert.equal(r3.exceptionCategoryId, '疑似派件员窃取')

  // 不变量：判定命中窃取 ⇔ 嫌疑窗口内存在派件员，绝不允许"判了窃取却指不出人"
  for (const facts of [beforeAnchorTwoPairs, beforeAnchorOnePair, afterAnchor]) {
    assert.equal(facts.assignCancelPairWithoutDispatch, facts.firstAssignCancelDriver !== null)
  }
})

test('签收成功判定为暂无异常/已签收（6081326923907）', () => {
  const facts = deriveTrackFacts(
    [
      track('2026-08-13 06:12:59', '已通过[OpenApi]成功下单', '', '订单提交'),
      track('2026-08-18 15:19:30', '【Adelaide Center】已揽收, 操作员【System】。', '', '已揽件'),
      track('2026-08-18 15:20:00', '【Adelaide Center】已到达。操作员【ADL-DC-PanPan】 。', '', '转运'),
      track('2026-08-18 15:20:01', '【Adelaide Center】完成待转发件，目的地【ADL DS】。操作员【System】', '', '转运'),
      track('2026-08-18 15:20:02', '【ADL DS】已到达。操作员【System】 。', '', '派送'),
      track('2026-08-19 08:00:50', '【ADL DS】派送任务已分配给派件员(派件员：ADL-DPAC-Sai Kumar,电话：+61 432218435)，待派件员领取包裹。 操作员【cornerstone】', 'delivery', '派送'),
      track('2026-08-19 10:34:47', '【ADL DS】包裹已取消分配给[ADL-DPAC-Sai Kumar]。操作员【JMDSA Logistics 】', 'delivery', '派送'),
      track('2026-08-19 13:18:28', '【ADL DS】已盘点，库位编号[01]。操作员【ADL-前台】', 'delivery', '派送'),
      track('2026-08-19 19:52:55', '【ADL DS】包裹正在派送中(派件员: ADL-DPC-19-Deepak,ID: D21022344201,电话: +61 475932880)。操作员【ADL-DPC-19-Deepak】', 'delivery', '派送'),
      track('2026-08-20 13:47:15', '【ADL DS】签收成功，操作员【ADL-DPC-19-Deepak】【View Proof】', '', '已签收'),
    ],
    [],
    { analysisDate: '2026-08-21' }
  )

  assert.equal(facts.hasDeliveryCompletion, true)
  assert.equal(facts.deliveryCompletionSupersedesMerchantDirection, true)

  const result = classifyOrderFromFacts({ orderNo: '6081326923907', facts })
  assert.equal(result.lossScope, '暂无异常')
  assert.equal(result.exceptionCategoryId, '已签收')
  assert.equal(result.needsReview, false)
})

test('商家 Abandon 后仍签收成功时以签收为准判已签收', () => {
  const facts = deriveTrackFacts(
    [
      track('2026-08-18 15:19:30', '【Adelaide Center】已揽收, 操作员【System】。', '', '已揽件'),
      track('2026-08-19 08:00:50', '商家已反馈NDR处理意见[Abandon]。 操作人【Merchant】', '', '退件处理'),
      track('2026-08-19 19:52:55', '【ADL DS】包裹正在派送中(派件员: ADL-DPC-19-Deepak,ID: D21022344201,电话: +61 475932880)。操作员【ADL-DPC-19-Deepak】', 'delivery', '派送'),
      track('2026-08-20 13:47:15', '【ADL DS】签收成功，操作员【ADL-DPC-19-Deepak】', '', '已签收'),
    ],
    [],
    { analysisDate: '2026-08-21' }
  )

  assert.equal(facts.merchantAbandonActive, true)
  assert.equal(facts.deliveryCompletionSupersedesMerchantDirection, true)

  const result = classifyOrderFromFacts({ orderNo: 'ABANDON-THEN-SIGNED', facts })
  assert.equal(result.lossScope, '暂无异常')
  assert.equal(result.exceptionCategoryId, '已签收')
})

test('签收早于商家 Abandon 指令时仍以最新商家方向为准', () => {
  const facts = deriveTrackFacts(
    [
      track('2026-08-18 15:19:30', '【Adelaide Center】已揽收, 操作员【System】。', '', '已揽件'),
      track('2026-08-19 10:00:00', '【ADL DS】签收成功，操作员【ADL-DPC-19-Deepak】', '', '已签收'),
      track('2026-08-20 09:00:00', '商家已反馈NDR处理意见[Abandon]。 操作人【Merchant】', '', '退件处理'),
      track('2026-08-20 18:00:00', '【ADL DS】退件已销毁。操作员【ADL OP1】', '', '退件处理'),
    ],
    [],
    { analysisDate: '2026-08-21' }
  )

  assert.equal(facts.hasDeliveryCompletion, true)
  assert.equal(facts.deliveryCompletionSupersedesMerchantDirection, false)

  const result = classifyOrderFromFacts({ orderNo: 'SIGNED-THEN-ABANDON', facts })
  assert.equal(result.lossScope, '暂无异常')
  assert.equal(result.exceptionCategoryId, 'Abandon销毁')
})

test('normalizeSubType 能从事实反推已签收子类型', () => {
  const facts = deriveTrackFacts(
    [
      track('2026-08-19 19:52:55', '【ADL DS】包裹正在派送中(派件员: ADL-DPC-19-Deepak,ID: D1,电话: +61 475932880)。操作员【ADL-DPC-19-Deepak】', 'delivery', '派送'),
      track('2026-08-20 13:47:15', '【ADL DS】签收成功，操作员【ADL-DPC-19-Deepak】', '', '已签收'),
    ],
    [],
    { analysisDate: '2026-08-21' }
  )

  assert.equal(normalizeSubType({ lossScope: '暂无异常', subType: '', facts }), '已签收')
  assert.equal(normalizeSubType({ lossScope: '暂无异常', subType: '签收成功', facts }), '已签收')
})

test('已签收与商家处理方向的时序优先级矩阵', () => {
  const sign = (time: string) => track(time, '【ADL DS】签收成功，操作员【ADL-DPC-19-Deepak】', '', '已签收')
  const pickup = track('2026-08-10 15:19:30', '【Adelaide Center】已揽收, 操作员【System】。', '', '已揽件')
  const dispatch = (time: string) =>
    track(time, '【ADL DS】包裹正在派送中(派件员: ADL-A,ID: D1,电话: +61 400000000)。操作员【ADL-A】', 'delivery', '派送')

  const cases: Array<{ name: string; tracks: TrackEvent[]; scope: string; subType: string }> = [
    {
      name: '订单异常完结晚于签收时以完结为准',
      tracks: [pickup, sign('2026-08-15 10:00:00'), track('2026-08-16 10:00:00', '【ADL DS】订单异常完结，原因【客户已自提】。操作员【ADL OP1】')],
      scope: '暂无异常',
      subType: '订单已完结',
    },
    {
      name: '退返方向后仍签收成功判已签收',
      tracks: [pickup, track('2026-08-14 10:00:00', '商家已反馈NDR处理意见[退返商家]。 操作人【M】', '', '退件处理'), sign('2026-08-15 10:00:00')],
      scope: '暂无异常',
      subType: '已签收',
    },
    {
      name: '暂存后仍签收成功判已签收',
      tracks: [pickup, track('2026-08-14 10:00:00', '【ADL DS】包裹确认派送结束, 将按照商家反馈意见[暂存]进行处理。', '', '退件处理'), sign('2026-08-15 10:00:00')],
      scope: '暂无异常',
      subType: '已签收',
    },
    {
      name: '签收后出现退返闭环时以退返为准',
      tracks: [pickup, sign('2026-08-14 10:00:00'), track('2026-08-16 10:00:00', '【ADL DS】退件已退返商家。操作员【ADL OP1】', '', '已退返商家')],
      scope: '暂无异常',
      subType: '已退返商家',
    },
    {
      name: '同一天内按秒级时序判定，签收在后即已签收',
      tracks: [pickup, track('2026-08-15 09:00:00', '商家已反馈NDR处理意见[Abandon]。 操作人【M】', '', '退件处理'), sign('2026-08-15 09:00:01')],
      scope: '暂无异常',
      subType: '已签收',
    },
    {
      name: '妥投措辞同样判已签收',
      tracks: [pickup, track('2026-08-15 10:00:00', '【ADL DS】包裹已妥投，操作员【A】', '', '妥投')],
      scope: '暂无异常',
      subType: '已签收',
    },
    {
      name: '签收后长期无轨迹也不得判库外丢失',
      tracks: [pickup, dispatch('2026-07-01 10:00:00'), sign('2026-07-02 10:00:00')],
      scope: '暂无异常',
      subType: '已签收',
    },
  ]

  for (const item of cases) {
    const facts = deriveTrackFacts(item.tracks, [], { analysisDate: '2026-08-21' })
    const result = classifyOrderFromFacts({ orderNo: item.name, facts })
    assert.equal(result.lossScope, item.scope, item.name)
    assert.equal(result.exceptionCategoryId, item.subType, item.name)
  }
})

test('签收失败等负向措辞不得命中已签收', () => {
  const facts = deriveTrackFacts(
    [
      track('2026-08-10 15:19:30', '【Adelaide Center】已揽收, 操作员【System】。', '', '已揽件'),
      track('2026-08-14 10:00:00', '【ADL DS】包裹正在派送中(派件员: ADL-A,ID: D1,电话: +61 400000000)。操作员【ADL-A】', 'delivery', '派送'),
      track('2026-08-15 10:00:00', '【ADL DS】签收失败，操作员【ADL-A】', '', '签收失败'),
    ],
    [],
    { analysisDate: '2026-08-21' }
  )

  assert.equal(facts.hasDeliveryCompletion, false)
  assert.equal(facts.deliveryCompletionSupersedesMerchantDirection, false)
  assert.notEqual(classifyOrderFromFacts({ orderNo: 'SIGN-FAILED', facts }).exceptionCategoryId, '已签收')
})

test('问题件备注里的英文 delivered 不得误判为已签收（6081426514465）', () => {
  const facts = deriveTrackFacts(
    [
      track('2026-08-14 22:20:30', '已通过[OpenApi]成功下单 原单号 [1ST04052446244]', '', '订单提交'),
      track('2026-08-20 17:25:14', '【Melbourne Center】已揽收, 操作员【System】。', '', '已揽件'),
      track('2026-08-22 11:45:26', '【ADL DS】已到达。操作员【System】 。', '', '派送'),
      track('2026-08-26 08:38:26', '【ADL DS】包裹正在派送中(派件员: ADL-CXH-124-ABHI PATEL,ID: D21022278701,电话: +61 421427061)。操作员【ADL-CXH-124-ABHI PATEL】', 'delivery', '派送派送中'),
      track(
        '2026-08-28 07:54:44',
        '【ADL DS】登记问题件[特殊个人原因无法完成]i delivered this parcel next time. sorry for the inconvenience , 操作员【ADL-CXH-124-ABHI PATEL】。【View Proof】',
        '',
        '派送问题件'
      ),
      track('2026-08-28 08:51:43', '【ADL DS】派件员已回到网点。操作员【ADL-前台】', 'delivery', '派送'),
      track('2026-09-08 11:40:20', '【ADL DS】已盘点，库位编号[01]。操作员【ADL-前台】', 'delivery', '派送'),
      track('2026-09-08 15:15:57', '【ADL DS】派送任务已分配给派件员(派件员：ADL-CXH-378-YU-WUN HU,电话：+61 413872427)，待派件员领取包裹。 操作员【cornerstone】', 'delivery', '派送'),
      track('2026-09-08 17:49:28', '【ADL DS】包裹已取消分配给[ADL-CXH-378-YU-WUN HU]。操作员【scott1】', 'delivery', '派送'),
    ],
    [],
    { analysisDate: '2026-09-09' }
  )

  assert.equal(facts.hasDeliveryCompletion, false)
  assert.equal(facts.deliveryCompletionTime, null)
  assert.equal(facts.deliveryCompletionSupersedesMerchantDirection, false)

  const result = classifyOrderFromFacts({ orderNo: '6081426514465', facts })
  assert.equal(result.lossScope, '暂无异常')
  assert.notEqual(result.exceptionCategoryId, '已签收')
})

test('问题件登记本身不得被当作正常完结（即使备注含中文签收字样）', () => {
  const facts = deriveTrackFacts(
    [
      track('2026-08-18 15:19:30', '【Adelaide Center】已揽收, 操作员【System】。', '', '已揽件'),
      track('2026-08-19 19:52:55', '【ADL DS】包裹正在派送中(派件员: ADL-DPC-19-Deepak,ID: D1,电话: +61 475932880)。操作员【ADL-DPC-19-Deepak】', 'delivery', '派送'),
      track(
        '2026-08-20 13:47:15',
        '【ADL DS】登记问题件[特殊个人原因无法完成]客户说已签收了让我下次再送, 操作员【ADL-DPC-19-Deepak】。【View Proof】',
        '',
        '派送问题件'
      ),
      track('2026-08-20 18:00:00', '【ADL DS】派件员已回到网点。操作员【ADL-前台】', 'delivery', '派送'),
    ],
    [],
    { analysisDate: '2026-08-21' }
  )

  assert.equal(facts.hasDeliveryCompletion, false)
})

// ── 商家处理方向（暂存 / Abandon销毁 / 退返商家）同类状态与时钟冻结 ──
// 三者都表示包裹已脱离正常履约、由商家指令接管，不适用库内/库外超时；
// 唯一的失效条件是包裹回到履约流程（预约派送 / 真出库 / 分配给派件员）。
// 退返额外带一个独立的退返时效时钟（超期会被商家罚款）。

const STORAGE_TRACK = '【ADL DS】包裹确认派送结束, 将按照商家反馈意见[暂存]进行处理。'
const INVENTORY_TRACK = '【ADL DS】已盘点，库位编号[01]。操作员【ADL-前台】'
const ABANDON_TRACK = '商家已反馈退件处理意见[Abandon]，操作员【autoHandle】'
const RETURN_DIRECTION_TRACK = '【ADL DS】商家已反馈NDR处理意见[退返商家]'

function classifyTracks(tracks: TrackEvent[]): OrderAnalyzeResult {
  return classifyOrderFromFacts({ orderNo: 'T-DIR', facts: deriveTrackFacts(tracks) })
}

test('暂存后即使再无盘点也不计库内超时（冻结不靠盘点续命）', () => {
  // 曾经要求「方向指令后有物理扫描」才豁免超时，导致暂存后仓库顺手盘过一次的单判暂无异常、
  // 没盘的同类单判库内丢失；两者业务上等价，结论却相反。
  const withInventory = classifyTracks([
    track(daysAgo(60), STORAGE_TRACK),
    track(daysAgo(59), INVENTORY_TRACK),
  ])
  const withoutInventory = classifyTracks([
    track(daysAgo(61), INVENTORY_TRACK),
    track(daysAgo(60), STORAGE_TRACK),
  ])
  assert.equal(withInventory.lossScope, '暂无异常')
  assert.equal(withInventory.exceptionCategoryId, '暂存')
  assert.equal(withoutInventory.lossScope, '暂无异常')
  assert.equal(withoutInventory.exceptionCategoryId, '暂存')
})

test('Abandon 是终态，无论此前是否暂存、也无论已滞留多久', () => {
  const afterStorage = classifyTracks([
    track(daysAgo(60), STORAGE_TRACK),
    track(daysAgo(59), INVENTORY_TRACK),
    track(daysAgo(2), ABANDON_TRACK),
  ])
  const withoutStorage = classifyTracks([
    track(daysAgo(60), INVENTORY_TRACK),
    track(daysAgo(2), ABANDON_TRACK),
  ])
  for (const result of [afterStorage, withoutStorage]) {
    assert.equal(result.lossScope, '暂无异常')
    assert.equal(result.exceptionCategoryId, 'Abandon销毁')
  }
})

test('Abandon 结论不随分析日期漂移（6080126833322）', () => {
  // 旧 gate 用「责任点距今」反证指令有效性，同一条轨迹会在某一天突然从暂无异常翻成库内丢失。
  const buildTracks = (): TrackEvent[] => [
    track(daysAgo(22), INVENTORY_TRACK),
    track(daysAgo(19), STORAGE_TRACK),
    track(daysAgo(19, '14:25:34'), INVENTORY_TRACK),
    track(daysAgo(16), '【Adelaide Center】已收到退件包裹。操作员【ADL-DC-Shruti】'),
    track(daysAgo(0, '01:00:15'), ABANDON_TRACK),
  ]
  const tracks = buildTracks()
  for (const analysisDate of ['2026-09-16', '2026-10-16', '2027-06-16']) {
    const facts = deriveTrackFacts(tracks, [], { analysisDate })
    const result = classifyOrderFromFacts({ orderNo: '6080126833322', facts })
    assert.equal(result.lossScope, '暂无异常', `分析日 ${analysisDate} 结论漂移`)
    assert.equal(result.exceptionCategoryId, 'Abandon销毁')
  }
})

test('暂存被退返释放后从退返事件起算，未超退返时效判退返商家', () => {
  const result = classifyTracks([
    track(daysAgo(60), STORAGE_TRACK),
    track(daysAgo(59), INVENTORY_TRACK),
    track(daysAgo(1), RETURN_DIRECTION_TRACK),
  ])
  assert.equal(result.lossScope, '暂无异常')
  assert.equal(result.exceptionCategoryId, '退返商家')
})

test('暂存被退返释放后超过退返时效判退返超时，而非扫描员丢失', () => {
  const result = classifyTracks([
    track(daysAgo(60), STORAGE_TRACK),
    track(daysAgo(59), INVENTORY_TRACK),
    track(daysAgo(30), RETURN_DIRECTION_TRACK),
  ])
  assert.equal(result.lossScope, '库内丢失')
  assert.equal(result.exceptionCategoryId, '退返超时')
})

test('非暂存路径的退返不重置起算，仓库已累积的滞留照常追责', () => {
  const result = classifyTracks([
    track(daysAgo(40), INVENTORY_TRACK),
    track(daysAgo(1), RETURN_DIRECTION_TRACK),
  ])
  assert.equal(result.lossScope, '库内丢失')
  assert.equal(result.exceptionCategoryId, '扫描员丢失')
})

test('真出库解除方向冻结，暂存/Abandon 都不再掩盖库外丢失', () => {
  const afterStorage = classifyTracks([
    track(daysAgo(60), STORAGE_TRACK),
    track(daysAgo(55), '【ADL DS】包裹正在派送中'),
  ])
  const afterAbandon = classifyTracks([
    track(daysAgo(60), INVENTORY_TRACK),
    track(daysAgo(58), ABANDON_TRACK),
    track(daysAgo(55), '【ADL DS】包裹正在派送中'),
  ])
  for (const result of [afterStorage, afterAbandon]) {
    assert.equal(result.lossScope, '库外丢失')
    assert.equal(result.exceptionCategoryId, '快递员丢失')
  }
})

test('分配给派件员解除暂存冻结，派件员窃取信号不被吞掉', () => {
  const result = classifyTracks([
    track(daysAgo(60), INVENTORY_TRACK),
    track(daysAgo(59), STORAGE_TRACK),
    track(daysAgo(50), INVENTORY_TRACK),
    track(daysAgo(49), '【ADL DS】派送任务已分配给派件员'),
    track(daysAgo(48), '【ADL DS】取消分配'),
  ])
  assert.equal(result.lossScope, '库内丢失')
  assert.equal(result.exceptionCategoryId, '疑似派件员窃取')
})

test('暂存后预约派送仍然释放冻结并恢复库内超时', () => {
  const result = classifyTracks([
    track(daysAgo(60), INVENTORY_TRACK),
    track(daysAgo(59), STORAGE_TRACK),
    track(daysAgo(40), '【ADL DS】已预约派送'),
  ])
  assert.equal(result.lossScope, '库内丢失')
  assert.equal(result.exceptionCategoryId, '扫描员丢失')
})

async function latestResponsibilityOf(tracks: TrackEvent[]) {
  const { results } = await runOrderAnalyzePipeline({
    targets: [{ orderNo: 'T1', tracks }],
    aiProvider: 'deepseek',
    enableAiExplain: false,
  })
  return results[0].latestResponsibility
}

test('强派：派送中的最新责任人取派件员，而不是代扫的操作员', async () => {
  const latest = await latestResponsibilityOf([
    track('2026-12-27 19:01:25', '【ADL DS】包裹正在派送中(派件员: ADL-Dar-085-Smiti Malik,ID: D21046283801,电话: ***)。操作员【ADL-DS-Mc-02】', 'delivery', '派送'),
    track('2026-12-27 19:01:24', '【ADL DS】派送任务已分配给派件员(派件员：ADL-Dar-085-Smiti Malik,电话：***)，待派件员领取包裹。 操作员【ADL-DS-Mc-02】', '', '派送'),
    track('2026-12-25 10:33:55', '【ADL DS】包裹已取消分配给[ADL-Dar-100-Waylon Chen]。操作员【ADL OP1】', '', '派送'),
  ])

  assert.equal(latest?.person, 'ADL-Dar-085-Smiti Malik')
  assert.equal(latest?.owner, 'out_warehouse')
  assert.equal(latest?.time, '2026-12-27 19:01:25')
  assert.equal(latest?.action, '包裹正在派送中')
})

test('派送中轨迹未带派件员时，最新责任人回退为操作员', async () => {
  const latest = await latestResponsibilityOf([
    track('2026-12-27 19:01:25', '【ADL DS】包裹正在派送中。操作员【ADL-DS-Mc-02】', 'delivery', '派送'),
  ])

  assert.equal(latest?.person, 'ADL-DS-Mc-02')
})

test('强派后包裹回到网点，最新责任人仍取回仓操作员', async () => {
  const latest = await latestResponsibilityOf([
    track('2026-12-27 19:01:25', '【ADL DS】包裹正在派送中(派件员: ADL-Dar-085-Smiti Malik,ID: D21046283801,电话: ***)。操作员【ADL-DS-Mc-02】', 'delivery', '派送'),
    track('2026-12-28 09:00:00', '【ADL DS】派件员已回到网点。操作员【ADL OP1】', '', '派送'),
  ])

  assert.equal(latest?.person, 'ADL OP1')
  assert.equal(latest?.owner, 'in_warehouse')
})

test('强派的分配与派送中落在同一秒时，最新责任人不受轨迹顺序影响', async () => {
  const time = '2026-12-27 19:01:25'
  const assign = track(time, '【ADL DS】派送任务已分配给派件员(派件员：ADL-Dar-085-Smiti Malik,电话：***)，待派件员领取包裹。 操作员【ADL-DS-Mc-02】', '', '派送')
  const dispatch = track(time, '【ADL DS】包裹正在派送中(派件员: ADL-Dar-085-Smiti Malik,ID: D21046283801,电话: ***)。操作员【ADL-DS-Mc-02】', 'delivery', '派送')

  for (const tracks of [[assign, dispatch], [dispatch, assign]]) {
    const latest = await latestResponsibilityOf(tracks)
    assert.equal(latest?.person, 'ADL-Dar-085-Smiti Malik')
    assert.equal(latest?.action, '包裹正在派送中')
  }
})
