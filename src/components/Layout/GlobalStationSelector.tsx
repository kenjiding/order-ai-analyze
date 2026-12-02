import { MapPin } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { useGlobalFilterStore } from '../../stores/globalFilterStore'
import { StationSelect } from './StationSelect'
import { GLOBAL_SELECTED_STATIONS_KEY } from './useGlobalStationBootstrap'

/** 顶栏当前站点：写入全局筛选，并记到 localStorage，下次打开回填 */
export function GlobalStationSelector() {
  const { t } = useTranslation('common')
  const selectedStations = useGlobalFilterStore((s) => s.selectedStations)
  const setSelectedStations = useGlobalFilterStore((s) => s.setSelectedStations)

  const handleChange = (value: string) => {
    const next = value ? [value] : []
    setSelectedStations(next)
    if (next.length > 0) localStorage.setItem(GLOBAL_SELECTED_STATIONS_KEY, JSON.stringify(next))
    else localStorage.removeItem(GLOBAL_SELECTED_STATIONS_KEY)
  }

  return (
    <div className="flex items-center">
      <MapPin className="h-4 w-4 shrink-0 text-slate-400" aria-hidden />
      <StationSelect
        showIcon={false}
        variant="borderless"
        value={selectedStations[0] ?? ''}
        onChange={handleChange}
        placeholder={t('station')}
      />
    </div>
  )
}
