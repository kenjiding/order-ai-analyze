import { registerJobHandler } from '../registry'
import { systemNoopHandler } from './systemNoop'
import { orderAnalyzeHandler } from './orderAnalyzeHandler'
import { vendorAnalyzeHandler } from './vendorAnalyzeHandler'
import { dispatchPerformanceSettleHandler } from './dispatchPerformanceSettleHandler'
import { dispatchPerformanceUploadSettleHandler } from './dispatchPerformanceUploadSettleHandler'
import { orderVolumeBackfillHandler } from './orderVolumeBackfillHandler'
import { aiAgentRunHandler } from './aiAgentRunHandler'

export function registerBuiltInJobHandlers(): void {
  registerJobHandler(systemNoopHandler)
  registerJobHandler(orderAnalyzeHandler)
  registerJobHandler(vendorAnalyzeHandler)
  registerJobHandler(dispatchPerformanceSettleHandler)
  registerJobHandler(dispatchPerformanceUploadSettleHandler)
  registerJobHandler(aiAgentRunHandler)
  registerJobHandler(orderVolumeBackfillHandler)
}

export { SYSTEM_NOOP_JOB_TYPE } from './systemNoop'
export { ORDER_ANALYZE_JOB_TYPE } from './orderAnalyzeHandler'
export { VENDOR_ANALYZE_JOB_TYPE } from './vendorAnalyzeHandler'
export { DISPATCH_PERFORMANCE_SETTLE_JOB_TYPE } from './dispatchPerformanceSettleHandler'
export { DISPATCH_PERFORMANCE_UPLOAD_SETTLE_JOB_TYPE } from './dispatchPerformanceUploadSettleHandler'
export { ORDER_VOLUME_BACKFILL_JOB_TYPE } from './orderVolumeBackfillHandler'
export { AI_AGENT_RUN_JOB_TYPE } from './aiAgentRunHandler'
