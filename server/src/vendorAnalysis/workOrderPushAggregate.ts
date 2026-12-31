/**
 * 工单推送——把「未处理工单」原始行（普通/客诉/仲裁三类）按责任供应商分组聚合。
 * 只统计责任方 adjudicateResponsibleParty 为 Vendor 的工单，按 responsibleDeptCode 归属供应商；
 * 责任方为空（尚未判责，普通/客诉工单常见）的不推送，这是业务规则，不做其他归属兜底。
 */

const VENDOR_RESPONSIBLE_PARTY = 'Vendor'

export type WorkOrderTicketType = 'normal' | 'complaint' | 'arbitration'

export type WorkOrderPushTicketDetail = {
  type: WorkOrderTicketType
  orderCode: string
  waybillNo: string
  /** 最晚处理时间，原样透传 iMile 返回的字符串（可能为空） */
  expectHandleTime: string
}

export type WorkOrderPushVendorSummary = {
  vendorCode: string
  normalCount: number
  complaintCount: number
  arbitrationCount: number
  totalCount: number
  tickets: WorkOrderPushTicketDetail[]
}

export type WorkOrderPushAggregateResult = {
  byVendor: Map<string, WorkOrderPushVendorSummary>
  /** 责任方不是供应商（含未判责）的工单数，仅用于日志可见性 */
  nonVendorCount: number
  /** 责任方是供应商但缺 responsibleDeptCode 的工单数，仅用于日志可见性 */
  missingVendorCodeCount: number
}

type TicketRow = {
  waybillNo?: unknown
  orderCode?: unknown
  expectHandleTime?: unknown
  adjudicateResponsibleParty?: unknown
  responsibleDeptCode?: unknown
}

function trimmed(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function readTicketDetail(t: TicketRow, type: WorkOrderTicketType): WorkOrderPushTicketDetail {
  const waybillNo = trimmed(t.waybillNo)
  const orderCode = typeof t.orderCode === 'string' ? t.orderCode : String(t.orderCode ?? '')
  const expectHandleTime = typeof t.expectHandleTime === 'string' ? t.expectHandleTime : ''
  return { type, orderCode, waybillNo, expectHandleTime }
}

function getOrCreateSummary(
  byVendor: Map<string, WorkOrderPushVendorSummary>,
  vendorCode: string,
): WorkOrderPushVendorSummary {
  let summary = byVendor.get(vendorCode)
  if (!summary) {
    summary = {
      vendorCode,
      normalCount: 0,
      complaintCount: 0,
      arbitrationCount: 0,
      totalCount: 0,
      tickets: [],
    }
    byVendor.set(vendorCode, summary)
  }
  return summary
}

export function aggregateWorkOrderPush(input: {
  normalTickets: unknown[]
  complaintTickets: unknown[]
  arbitrationTickets: unknown[]
}): WorkOrderPushAggregateResult {
  const byVendor = new Map<string, WorkOrderPushVendorSummary>()
  let nonVendorCount = 0
  let missingVendorCodeCount = 0

  const groups: Array<{ rows: unknown[]; type: WorkOrderTicketType }> = [
    { rows: input.normalTickets, type: 'normal' },
    { rows: input.complaintTickets, type: 'complaint' },
    { rows: input.arbitrationTickets, type: 'arbitration' },
  ]

  for (const { rows, type } of groups) {
    for (const row of rows) {
      const ticket = (row ?? {}) as TicketRow
      if (trimmed(ticket.adjudicateResponsibleParty) !== VENDOR_RESPONSIBLE_PARTY) {
        nonVendorCount += 1
        continue
      }
      const vendorCode = trimmed(ticket.responsibleDeptCode)
      if (!vendorCode) {
        missingVendorCodeCount += 1
        continue
      }
      const summary = getOrCreateSummary(byVendor, vendorCode)
      summary.tickets.push(readTicketDetail(ticket, type))
      summary.totalCount += 1
      if (type === 'normal') summary.normalCount += 1
      else if (type === 'complaint') summary.complaintCount += 1
      else summary.arbitrationCount += 1
    }
  }

  return { byVendor, nonVendorCount, missingVendorCodeCount }
}
