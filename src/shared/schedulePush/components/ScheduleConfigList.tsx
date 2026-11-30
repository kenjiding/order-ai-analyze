import { Button, Empty, Popconfirm, Spin, Switch } from 'antd'
import { Pencil, Send, Trash2 } from 'lucide-react'
import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { StationDisplayLabel } from '../../../components/Layout/StationDisplayLabel'

export type ScheduleConfigRow = {
  id: string
  stationCode: string
  isEnabled: boolean
  hasImileToken: boolean
}

export type ScheduleConfigListLabels = {
  empty: string
  enabled: string
  disabled: string
  missingImileToken: string
  pushNow: string
  pushNowConfirmTitle: string
  pushNowConfirmDesc: string
  deleteConfirm: string
  switchOn: string
  switchOff: string
}

export function scheduleConfigListLabels(t: (key: string) => string): ScheduleConfigListLabels {
  return {
    empty: t('list.empty'),
    enabled: t('list.enabled'),
    disabled: t('list.disabled'),
    missingImileToken: t('list.missingImileToken'),
    pushNow: t('list.pushNow'),
    pushNowConfirmTitle: t('list.pushNowConfirmTitle'),
    pushNowConfirmDesc: t('list.pushNowConfirmDesc'),
    deleteConfirm: t('list.deleteConfirm'),
    switchOn: t('list.switchOn'),
    switchOff: t('list.switchOff'),
  }
}

export function formatPushScheduleText(
  weekdays: readonly number[],
  pushTimes: readonly { time: string }[],
  weekdayLabel: (day: number) => string,
  notSet: string,
  separator: string,
): { weekdaysText: string; timesText: string } {
  const weekdaysText = weekdays.map((day) => weekdayLabel(day)).join(separator) || notSet
  const timesText =
    [...pushTimes].sort((a, b) => a.time.localeCompare(b.time)).map((slot) => slot.time).join(separator) || notSet
  return { weekdaysText, timesText }
}

function rowTone(row: ScheduleConfigRow): string {
  if (!row.hasImileToken) return 'border-l-[#c4a574] bg-[#fbf6ef]'
  if (row.isEnabled) return 'border-l-[var(--admin-accent)] bg-[var(--admin-accent-soft)]'
  return 'border-l-[#d5e4f2] bg-white'
}

type Props<T extends ScheduleConfigRow> = {
  schedules: T[]
  loading: boolean
  pushingId: string | null
  togglingIds: ReadonlySet<string>
  labels: ScheduleConfigListLabels
  describe: (schedule: T) => { weekdaysText: string; timesText: string; facts?: string[] }
  extra?: (schedule: T) => ReactNode
  onEdit: (schedule: T) => void
  onDelete: (id: string) => void
  onToggleEnabled: (schedule: T, enabled: boolean) => void
  onPushNow: (schedule: T) => void
}

export function ScheduleConfigList<T extends ScheduleConfigRow>({
  schedules,
  loading,
  pushingId,
  togglingIds,
  labels,
  describe,
  extra,
  onEdit,
  onDelete,
  onToggleEnabled,
  onPushNow,
}: Props<T>) {
  const { t: tc } = useTranslation('common')

  if (loading && schedules.length === 0) {
    return (
      <div className="admin-panel flex justify-center px-5 py-10">
        <Spin />
      </div>
    )
  }

  if (!loading && schedules.length === 0) {
    return (
      <div className="admin-panel px-5 py-10">
        <Empty description={labels.empty} />
      </div>
    )
  }

  return (
    <div className="admin-panel divide-y divide-[var(--admin-line)] overflow-hidden">
      {schedules.map((schedule) => {
        const { weekdaysText, timesText, facts = [] } = describe(schedule)
        const isPushing = pushingId === schedule.id
        const live = schedule.isEnabled && schedule.hasImileToken
        return (
          <div
            key={schedule.id}
            className={`flex flex-wrap items-center justify-between gap-4 border-l-4 px-5 py-4 ${rowTone(schedule)}`}
          >
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <StationDisplayLabel stationCode={schedule.stationCode} />
                <span
                  className={`rounded-md px-2 py-0.5 text-xs ${
                    schedule.isEnabled ? 'bg-white text-[#1f6f68]' : 'bg-[var(--admin-sky-soft)] text-[#25526e]'
                  }`}
                >
                  {schedule.isEnabled ? labels.enabled : labels.disabled}
                </span>
                {!schedule.hasImileToken && (
                  <span className="rounded-md bg-[#f3e6d4] px-2 py-0.5 text-xs text-[#8a5a2b]">
                    {labels.missingImileToken}
                  </span>
                )}
              </div>
              <p className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-[#65758b]">
                <span>{weekdaysText}</span>
                <span
                  className={`rounded-md px-2 py-0.5 font-mono text-sm font-medium tabular-nums text-[#25526e] ${
                    live ? 'bg-white' : 'bg-[var(--admin-sky-soft)]'
                  }`}
                >
                  {timesText}
                </span>
                {facts.map((fact) => (
                  <span key={fact}>{fact}</span>
                ))}
              </p>
            </div>
            <div className="flex shrink-0 flex-wrap items-center gap-2">
              <Switch
                checked={schedule.isEnabled}
                loading={togglingIds.has(schedule.id)}
                aria-label={schedule.isEnabled ? labels.switchOn : labels.switchOff}
                onChange={(checked) => onToggleEnabled(schedule, checked)}
              />
              <Popconfirm
                title={labels.pushNowConfirmTitle}
                description={labels.pushNowConfirmDesc}
                onConfirm={() => onPushNow(schedule)}
                okText={labels.pushNow}
                cancelText={tc('cancel')}
              >
                <Button
                  type="primary"
                  icon={<Send className="h-4 w-4" strokeWidth={1.5} />}
                  loading={isPushing}
                  disabled={Boolean(pushingId) && !isPushing}
                >
                  {labels.pushNow}
                </Button>
              </Popconfirm>
              {extra?.(schedule)}
              <Button icon={<Pencil className="h-4 w-4" strokeWidth={1.5} />} onClick={() => onEdit(schedule)}>
                {tc('edit')}
              </Button>
              <Popconfirm
                title={labels.deleteConfirm}
                onConfirm={() => onDelete(schedule.id)}
                okText={tc('delete')}
                cancelText={tc('cancel')}
              >
                <Button type="text" danger icon={<Trash2 className="h-4 w-4" strokeWidth={1.5} />}>
                  {tc('delete')}
                </Button>
              </Popconfirm>
            </div>
          </div>
        )
      })}
    </div>
  )
}
