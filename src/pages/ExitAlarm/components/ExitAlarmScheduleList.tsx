import { Button } from 'antd'
import { FileDown } from 'lucide-react'
import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { formatPushScheduleText, ScheduleConfigList, scheduleConfigListLabels } from '../../../shared/schedulePush'
import { showToast } from '../../../utils/toast'
import type { ExitAlarmPushNowResult } from '../exitAlarmApi'
import { exportUnqualifiedWaybillsExcel } from '../exportUnqualifiedWaybillsExcel'
import type { ExitAlarmSchedule, WeekdayNum } from '../exitAlarmTypes'

type Props = {
  schedules: ExitAlarmSchedule[]
  loading: boolean
  pushingId: string | null
  togglingIds: ReadonlySet<string>
  pushResults: Record<string, ExitAlarmPushNowResult>
  onEdit: (schedule: ExitAlarmSchedule) => void
  onDelete: (id: string) => void
  onToggleEnabled: (schedule: ExitAlarmSchedule, isEnabled: boolean) => void
  onPushNow: (schedule: ExitAlarmSchedule) => void
}

export function ExitAlarmScheduleList({
  schedules,
  loading,
  pushingId,
  togglingIds,
  pushResults,
  onEdit,
  onDelete,
  onToggleEnabled,
  onPushNow,
}: Props) {
  const { t } = useTranslation('exitAlarm')

  const weekdayLabel = useMemo(() => (day: number) => t(`weekday.${day as WeekdayNum}`), [t])
  const labels = useMemo(() => scheduleConfigListLabels(t), [t])

  return (
    <ScheduleConfigList
      schedules={schedules}
      loading={loading}
      pushingId={pushingId}
      togglingIds={togglingIds}
      labels={labels}
      describe={(schedule) => {
        const when = formatPushScheduleText(
          schedule.weekdays,
          schedule.pushTimes,
          weekdayLabel,
          t('notSet'),
          t('listSeparator'),
        )
        const facts = [t('list.vendorCount', { count: schedule.pushConfigIds.length })]
        if (schedule.clearancePrice != null) {
          facts.push(t('list.clearancePrice', { price: schedule.clearancePrice.toFixed(2) }))
        }
        return { ...when, facts }
      }}
      extra={(schedule) => {
        const pushResult = pushResults[schedule.id]
        if (!pushResult) return null
        const unqualifiedTotal = pushResult.unqualifiedByVendor.reduce(
          (sum, vendor) => sum + vendor.waybillNos.length + vendor.whitelistWaybillNos.length,
          0,
        )
        return (
          <Button
            icon={<FileDown className="h-4 w-4" strokeWidth={1.5} />}
            disabled={unqualifiedTotal === 0}
            onClick={() => {
              if (unqualifiedTotal === 0) {
                showToast(t('toast.noWaybillsToExport'), 'info')
                return
              }
              void exportUnqualifiedWaybillsExcel(pushResult)
            }}
          >
            {t('list.exportExcel', { count: unqualifiedTotal })}
          </Button>
        )
      }}
      onEdit={onEdit}
      onDelete={onDelete}
      onToggleEnabled={onToggleEnabled}
      onPushNow={onPushNow}
    />
  )
}
