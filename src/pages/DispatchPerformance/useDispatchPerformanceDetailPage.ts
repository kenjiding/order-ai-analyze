import { useCallback, useEffect, useRef, useState } from 'react'
import dayjs, { type Dayjs } from 'dayjs'
import { useTranslation } from 'react-i18next'
import { useLocation } from 'react-router-dom'
import { fetchDispatchPerformanceData } from './dispatchPerformanceApi'
import type { DispatchPerformanceResult, WhitelistMode } from './dispatchPerformanceTypes'
import { useSettleNow } from './useSettleNow'

/** 默认区间 7 天，截止到最近一个派签已结算的到件日；没从列表带来该日期时（直接打开链接、尚无派签结算）截止到昨天 */
const DEFAULT_RANGE_DAYS = 7

/**
 * 单站点详情页：日期范围与供应商筛选都只影响展示，不触发统计——数据由每日到点的
 * 定时任务分两趟产出。唯一的例外是「立刻统计」：入队一个手动结算作业，出仓落库、
 * 派签只试算（原因见后端 dispatchPerformanceSettleHandler 的文件头）。
 */
export function useDispatchPerformanceDetailPage(configId: string | undefined) {
  const { t } = useTranslation('dispatchPerformance')
  const queryError = t('toast.queryError')

  const latestDispatchDate = (useLocation().state as { latestDispatchDate?: string } | null)
    ?.latestDispatchDate
  const [range, setRange] = useState<[Dayjs, Dayjs]>(() => {
    const end = latestDispatchDate ? dayjs(latestDispatchDate) : dayjs().subtract(1, 'day')
    return [end.subtract(DEFAULT_RANGE_DAYS - 1, 'day'), end]
  })
  const [supplierKeys, setSupplierKeys] = useState<string[]>([])
  const [whitelistMode, setWhitelistMode] = useState<WhitelistMode>('include')
  const [result, setResult] = useState<DispatchPerformanceResult | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // 只保留最后一次请求的结果：快速改日期时，先发的慢响应不能覆盖后发的
  const abortRef = useRef<AbortController | null>(null)

  const startDate = range[0].format('YYYY-MM-DD')
  const endDate = range[1].format('YYYY-MM-DD')

  const load = useCallback(async () => {
    if (!configId) return
    abortRef.current?.abort()
    const controller = new AbortController()
    abortRef.current = controller
    setLoading(true)
    setError(null)
    try {
      const data = await fetchDispatchPerformanceData(
        { configId, startDate, endDate, supplierKeys, whitelistMode },
        controller.signal,
      )
      if (!controller.signal.aborted) setResult(data)
    } catch (err) {
      if (controller.signal.aborted || (err instanceof Error && err.name === 'AbortError')) return
      setError(err instanceof Error ? err.message : queryError)
      setResult(null)
    } finally {
      if (!controller.signal.aborted) setLoading(false)
    }
  }, [configId, startDate, endDate, supplierKeys, whitelistMode, queryError])

  useEffect(() => {
    // 筛选条件变化即重查已存的统计结果（不拉 iMile）
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load()
  }, [load])

  useEffect(() => () => abortRef.current?.abort(), [])

  // 触发与轮询由共用 hook 承担；结算完刷新展示数据（出仓趟可能刚落库）
  const settle = useSettleNow({ onSettled: load })

  return {
    range,
    setRange,
    supplierKeys,
    setSupplierKeys,
    whitelistMode,
    setWhitelistMode,
    result,
    // 服务端按结算台账算好的「真的漏跑」的天，不能在前端拿 arrivalDates 反推：
    // 周末没批次、不分拣的工作日 0 格子、供应商筛选，都会让有跑过的天看起来是空的
    missingDates: result?.missingDates ?? [],
    loading,
    error,
    reload: load,
    settling: settle.settling,
    settleResult: settle.artifact,
    settleNow: useCallback(() => configId && settle.settleNow(configId), [configId, settle]),
    dismissSettleResult: settle.dismissArtifact,
  }
}
