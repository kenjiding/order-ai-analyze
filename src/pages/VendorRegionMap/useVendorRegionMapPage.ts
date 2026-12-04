import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import dayjs, { type Dayjs } from 'dayjs'
import { useAppSettings } from '../../context/AppSettingsContext'
import { i18n } from '../../i18n'
import { useGlobalFilterStore } from '../../stores/globalFilterStore'
import { showToast } from '../../utils/toast'
import { vrmT } from './vendorRegionMapI18n'
import { fetchLatestCachedVendorRegionMap, fetchVendorRegionMap } from './vendorRegionMapApi'
import { buildVendorColorMap } from './vendorColors'
import { type MapMetric, type VendorRegionMapResult } from './vendorRegionMapTypes'

export function useVendorRegionMapPage() {
  const { imileToken } = useAppSettings()
  const stationCode = useGlobalFilterStore((state) => state.selectedStations[0] ?? '')
  // 默认当天；进页后会用该站最近缓存日覆盖（有缓存时）
  const [statDate, setStatDate] = useState<Dayjs>(() => dayjs().startOf('day'))
  const [data, setData] = useState<VendorRegionMapResult | null>(null)
  const [loading, setLoading] = useState(false)
  const [exportProgress, setExportProgress] = useState<{ outCount: number; totalCount: number } | null>(null)
  const [error, setError] = useState('')
  const [selectedSupplierKeys, setSelectedSupplierKeys] = useState<string[]>([])
  const [metric, setMetric] = useState<MapMetric>('count')
  const loadGenRef = useRef(0)

  const applyResult = useCallback((result: VendorRegionMapResult, day: string) => {
    setStatDate(dayjs(day).startOf('day'))
    setData(result)
    setSelectedSupplierKeys(result.vendors.map((vendor) => vendor.supplierKey))
    setError('')
  }, [])

  // 打开页 / 切站：用当前站点最近一次到件缓存直接展示，不触发导出
  useEffect(() => {
    if (!stationCode) return
    const gen = ++loadGenRef.current
    setData(null)
    setSelectedSupplierKeys([])
    setError('')
    setLoading(true)
    void fetchLatestCachedVendorRegionMap()
      .then((cached) => {
        if (gen !== loadGenRef.current) return
        if (!cached.dataDate || !cached.result) return
        applyResult(cached.result, cached.dataDate)
      })
      .catch(() => {
        // 自动回填失败保持空态，用户仍可手动查询
      })
      .finally(() => {
        if (gen === loadGenRef.current) setLoading(false)
      })
  }, [stationCode, applyResult])

  const query = useCallback(async () => {
    const token = imileToken.trim()
    if (!token) {
      const msg = String(i18n.t('imileTokenRequired', { ns: 'common' }))
      setError(msg)
      showToast(msg, 'warning')
      return
    }
    const gen = ++loadGenRef.current
    setLoading(true)
    setExportProgress(null)
    setError('')
    try {
      const day = statDate.format('YYYY-MM-DD')
      const result = await fetchVendorRegionMap(
        { imileToken: token, startDate: day, endDate: day },
        setExportProgress,
      )
      if (gen !== loadGenRef.current) return
      applyResult(result, day)
      if (result.meta.matchedPackages === 0) {
        showToast(vrmT('trend.noVendorsMatched'), 'warning')
      }
    } catch (err) {
      if (gen !== loadGenRef.current) return
      const message = err instanceof Error ? err.message : vrmT('trend.queryFailed')
      setError(message)
      setData(null)
      showToast(message, 'error')
    } finally {
      if (gen === loadGenRef.current) {
        setLoading(false)
        setExportProgress(null)
      }
    }
  }, [statDate, imileToken, applyResult])

  const allSupplierKeys = useMemo(
    () => (data?.vendors ?? []).map((vendor) => vendor.supplierKey),
    [data],
  )

  const vendorColorMap = useMemo(() => buildVendorColorMap(allSupplierKeys), [allSupplierKeys])

  const selectAllVendors = useCallback(() => {
    setSelectedSupplierKeys(allSupplierKeys)
  }, [allSupplierKeys])

  const invertVendorSelection = useCallback(() => {
    setSelectedSupplierKeys((current) => {
      const selected = new Set(current)
      return allSupplierKeys.filter((key) => !selected.has(key))
    })
  }, [allSupplierKeys])

  const toggleVendor = useCallback(
    (supplierKey: string, nextChecked: boolean) => {
      setSelectedSupplierKeys((current) => {
        const selected = new Set(current)
        if (nextChecked) selected.add(supplierKey)
        else selected.delete(supplierKey)
        return allSupplierKeys.filter((key) => selected.has(key))
      })
    },
    [allSupplierKeys],
  )

  return {
    statDate,
    setStatDate,
    exportProgress,
    metric,
    setMetric,
    data,
    loading,
    error,
    selectedSupplierKeys,
    selectAllVendors,
    invertVendorSelection,
    toggleVendor,
    query,
    vendorColorMap,
  }
}
