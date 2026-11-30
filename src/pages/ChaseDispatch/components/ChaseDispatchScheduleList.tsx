import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { formatPushScheduleText, ScheduleConfigList, scheduleConfigListLabels } from '../../../shared/schedulePush'
import {
  STAGNATION_BUCKET_VALUES,
  type ChaseDispatchSchedule,
  type StagnationBucket,
  type WeekdayNum,
} from '../chaseDispatchTypes'

type Props = {
  schedules: ChaseDispatchSchedule[]
  loading: boolean
  pushingId: string | null
  togglingIds: ReadonlySet<string>
  onEdit: (schedule: ChaseDispatchSchedule) => void
  onDelete: (id: string) => void
  onToggleEnabled: (schedule: ChaseDispatchSchedule, isEnabled: boolean) => void
  onPushNow: (schedule: ChaseDispatchSchedule) => void
}

export function ChaseDispatchScheduleList(props: Props) {
  const { t } = useTranslation('chaseDispatch')
  const weekdayLabel = useMemo(() => (day: number) => t(`weekday.${day as WeekdayNum}`), [t])
  const labels = useMemo(() => scheduleConfigListLabels(t), [t])

  return (
    <ScheduleConfigList
      {...props}
      labels={labels}
      describe={(schedule) => {
        const buckets =
          STAGNATION_BUCKET_VALUES.filter((bucket) => schedule.stagnationBuckets.includes(bucket))
            .map((bucket) => t(`stagnationBucket.${bucket as StagnationBucket}`))
            .join(t('listSeparator')) || t('notSet')
        return {
          ...formatPushScheduleText(schedule.weekdays, schedule.pushTimes, weekdayLabel, t('notSet'), t('listSeparator')),
          facts: [t('list.buckets', { buckets }), t('list.vendorCount', { count: schedule.pushConfigIds.length })],
        }
      }}
    />
  )
}
