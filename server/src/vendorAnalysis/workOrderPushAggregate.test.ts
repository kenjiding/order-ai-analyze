import assert from 'node:assert/strict'
import test from 'node:test'
import { computeWorkOrderPushWindow } from '../feishu/workOrderPushScheduledPush'
import { aggregateWorkOrderPush } from './workOrderPushAggregate'

const ticket = (orderCode: string, party: string | null, code: string | null, waybillNo: string | null = 'W1') => ({
  orderCode,
  waybillNo,
  expectHandleTime: null,
  adjudicateResponsibleParty: party,
  responsibleDeptCode: code,
})

test('只统计责任方为 Vendor 的工单，并按责任供应商编码分组', () => {
  const { byVendor, nonVendorCount, missingVendorCodeCount } = aggregateWorkOrderPush({
    normalTickets: [ticket('N1', null, null), ticket('N2', 'Vendor', 'SRM1')],
    complaintTickets: [ticket('C1', 'Vendor', ' SRM1 ')],
    arbitrationTickets: [
      ticket('A1', 'Vendor', 'SRM2'),
      // 责任方不是供应商时，即使带了供应商编码也不能推送
      ticket('A2', 'Dept_OC', 'SRM2'),
      ticket('A3', 'Vendor', null),
    ],
  })

  assert.deepEqual([...byVendor.keys()].sort(), ['SRM1', 'SRM2'])
  const srm1 = byVendor.get('SRM1')!
  assert.deepEqual(
    [srm1.normalCount, srm1.complaintCount, srm1.arbitrationCount, srm1.totalCount],
    [1, 1, 0, 2],
  )
  assert.deepEqual(byVendor.get('SRM2')!.tickets.map((t) => t.orderCode), ['A1'])
  assert.equal(nonVendorCount, 2)
  assert.equal(missingVendorCodeCount, 1)
})

test('缺运单号的供应商责任工单仍要推送，不能丢', () => {
  const { byVendor } = aggregateWorkOrderPush({
    normalTickets: [],
    complaintTickets: [],
    arbitrationTickets: [ticket('A1', 'Vendor', 'SRM1', null)],
  })
  assert.equal(byVendor.get('SRM1')?.totalCount, 1)
  assert.equal(byVendor.get('SRM1')?.tickets[0].waybillNo, '')
})

test('查询窗口为推送时刻往前 3 天，按墨尔本时间', () => {
  // 2026-12-30T22:00:00Z = 墨尔本夏令时 2026-12-31 09:00:00
  assert.deepEqual(computeWorkOrderPushWindow(Date.parse('2026-12-30T22:00:00Z')), {
    startTime: '2026-12-28 09:00:00',
    endTime: '2026-12-31 09:00:00',
  })
})
