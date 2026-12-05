import { readLargeDatasetConcurrency } from '../../jobs/config'

/**
 * 限制「同时有几个能力调用在搬大批量原始行」——跟 workerLoop.ts 限制「同时跑几个 job」是两件独立的事，
 * 很多 job 走的是轻量的 kind:'computed' 路径（比如 supplierConfig），不该被这道闸挡住。
 * 并发模式直接照抄 workerLoop.ts 已有的 activeCount/waiters/acquireSlot/releaseSlot，不是新发明一套机制。
 */
export const LARGE_DATASET_CAPABILITY_IDS = new Set([
  'centerWaybillQuery',
  'inboundScanQuery',
  'longTailOrders',
  'stagnantWaybill',
  'stationQuery',
])

export function isLargeDatasetCapability(capabilityId: string): boolean {
  return LARGE_DATASET_CAPABILITY_IDS.has(capabilityId)
}

let activeCount = 0
const waiters: Array<() => void> = []

function notifyNext(): void {
  const next = waiters.shift()
  next?.()
}

export async function acquireLargeDatasetSlot(): Promise<void> {
  const concurrency = readLargeDatasetConcurrency()
  if (activeCount < concurrency) {
    activeCount += 1
    return
  }
  await new Promise<void>((resolve) => waiters.push(resolve))
  activeCount += 1
}

export function releaseLargeDatasetSlot(): void {
  activeCount = Math.max(0, activeCount - 1)
  notifyNext()
}
