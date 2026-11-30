import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { formatPushScheduleText, ScheduleConfigList, scheduleConfigListLabels } from '../../../shared/schedulePush'
import type { WeekdayNum } from '../../ExitAlarm/exitAlarmTypes'
import type { DispatchAlarmSchedule } from '../dispatchAlarmTypes'

type Props = {
  schedules: DispatchAlarmSchedule[]
  loading: boolean
  pushingId: string | null
  togglingIds: ReadonlySet<string>
  onEdit: (schedule: DispatchAlarmSchedule) => void
  onDelete: (id: string) => void
  onToggleEnabled: (schedule: DispatchAlarmSchedule, isEnabled: boolean) => void
  onPushNow: (schedule: DispatchAlarmSchedule) => void
}

export function DispatchAlarmScheduleList(props: Props) {
  const { t } = useTranslation('dispatchAlarm')
  const weekdayLabel = useMemo(() => (day: number) => t(`weekday.${day as WeekdayNum}`), [t])
  const labels = useMemo(() => scheduleConfigListLabels(t), [t])

  return (
    <ScheduleConfigList
      {...props}
      labels={labels}
      describe={(schedule) => ({
        ...formatPushScheduleText(schedule.weekdays, schedule.pushTimes, weekdayLabel, t('notSet'), t('listSeparator')),
        facts: [
          t('list.threshold', { threshold: schedule.alertThresholdPct }),
          t('list.vendorCount', { count: schedule.pushConfigIds.length }),
        ],
      })}
    />
  )
}
