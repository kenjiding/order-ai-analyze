import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { formatPushScheduleText, ScheduleConfigList, scheduleConfigListLabels } from '../../../shared/schedulePush'
import type { WeekdayNum, WorkOrderPushSchedule } from '../workOrderPushTypes'

type Props = {
  schedules: WorkOrderPushSchedule[]
  loading: boolean
  pushingId: string | null
  togglingIds: ReadonlySet<string>
  onEdit: (schedule: WorkOrderPushSchedule) => void
  onDelete: (id: string) => void
  onToggleEnabled: (schedule: WorkOrderPushSchedule, isEnabled: boolean) => void
  onPushNow: (schedule: WorkOrderPushSchedule) => void
}

export function WorkOrderPushScheduleList(props: Props) {
  const { t } = useTranslation('workOrderPush')
  const weekdayLabel = useMemo(() => (day: number) => t(`weekday.${day as WeekdayNum}`), [t])
  const labels = useMemo(() => scheduleConfigListLabels(t), [t])

  return (
    <ScheduleConfigList
      {...props}
      labels={labels}
      describe={(schedule) => ({
        ...formatPushScheduleText(schedule.weekdays, schedule.pushTimes, weekdayLabel, t('notSet'), t('listSeparator')),
        facts: [t('list.vendorCount', { count: schedule.pushConfigIds.length })],
      })}
    />
  )
}
