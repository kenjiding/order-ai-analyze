import { useCallback, useEffect, useRef, useState } from 'react'
import { useAppSettings } from '../../context/AppSettingsContext'
import { fetchVendorVolumeTrend, type ExportProgress } from './vendorRegionMapApi'
import { computeTrendView } from './vendorRegionMapTypes'

/**
 * 当天到件为 0 或低于 300 票的日子不算「正常出勤」，剔除后再摊平均——
 * 直接复用「货量趋势」Tab 已有的按天拉取 + 剔除逻辑（computeTrendView），
 * 只是把脏数据阈值从默认的 1 换成业务认定的 300。
 */
const AVG_VOLUME_DIRTY_THRESHOLD = 300

export type RouteDifficultyAverageVolume = {
  /** 剔除空/低于 300 票的日子后，剩下参与摊平均的自然日数 */
  validDays: number
  /** supplierKey -> 平均单量 */
  supplierAvg: Map<string, number>
  /** `${supplierKey}\0${routeCode}` -> 平均单量 */
  routeAvg: Map<string, number>
}

/** 路由难度的日均单量按所选日往前 14 天（含当天）从到件缓存取，不跟地图的单日查询绑死 */
export function useRouteDifficultyAverageVolume(startDate: string | null, endDate: string | null) {
  const { imileToken } = useAppSettings()
  const [data, setData] = useState<RouteDifficultyAverageVolume | null>(null)
  const [loading, setLoading] = useState(false)
  const [exportProgress, setExportProgress] = useState<ExportProgress | null>(null)
  const [error, setError] = useState('')
  const cancelledRef = useRef(false)

  const load = useCallback(async () => {
    const token = imileToken.trim()
    if (!startDate || !endDate || !token) return
    cancelledRef.current = false
    setLoading(true)
    setExportProgress(null)
    setError('')
    try {
      const raw = await fetchVendorVolumeTrend({ imileToken: token, startDate, endDate }, setExportProgress)
      if (cancelledRef.current) return
      const view = computeTrendView({ raw, dirtyThreshold: AVG_VOLUME_DIRTY_THRESHOLD, granularity: 'day' })
      const supplierAvg = new Map(view.suppliers.map((supplier) => [supplier.supplierKey, supplier.dailyAvg]))

      const routeTotals = new Map<string, number>()
      for (const point of view.routeDaily) {
        const key = `${point.supplierKey}\0${point.routeCode}`
        routeTotals.set(key, (routeTotals.get(key) ?? 0) + point.count)
      }
      const routeAvg = new Map<string, number>()
      for (const [key, total] of routeTotals) {
        routeAvg.set(key, view.dates.length > 0 ? total / view.dates.length : 0)
      }

      setData({ validDays: view.dates.length, supplierAvg, routeAvg })
    } catch (err) {
      if (cancelledRef.current) return
      setError(err instanceof Error ? err.message : '平均单量计算失败')
      setData(null)
    } finally {
      if (!cancelledRef.current) {
        setLoading(false)
        setExportProgress(null)
      }
    }
  }, [startDate, endDate, imileToken])

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load()
    return () => {
      cancelledRef.current = true
    }
  }, [load])

  return { data, loading, error, exportProgress }
}
