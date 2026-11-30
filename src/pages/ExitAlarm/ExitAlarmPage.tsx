import { Button } from 'antd'
import { AlarmClock, Plus } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { ExitAlarmScheduleDrawer } from './components/ExitAlarmScheduleDrawer'
import { ExitAlarmScheduleList } from './components/ExitAlarmScheduleList'
import { useExitAlarmPage } from './useExitAlarmPage'

export default function ExitAlarmPage() {
  const { t } = useTranslation('exitAlarm')
  const v = useExitAlarmPage()

  const enabledCount = v.schedules.filter((s) => s.isEnabled).length

  return (
    <div className="admin-page space-y-5">
      <div className="admin-panel overflow-hidden">
        <div
          className="flex flex-wrap items-center justify-between gap-4 px-5 py-4"
          style={{
            background: 'linear-gradient(100deg, var(--admin-sky-soft) 0%, var(--admin-accent-soft) 100%)',
          }}
        >
          <div className="flex items-center gap-3">
            <span className="flex h-9 w-9 items-center justify-center rounded-lg bg-white text-[var(--admin-accent)]">
              <AlarmClock className="h-4 w-4" strokeWidth={1.5} aria-hidden />
            </span>
            <h2 className="text-lg font-medium text-[#223247]">{t('page.title')}</h2>
          </div>
          <div className="flex items-center gap-4">
            <div className="rounded-lg bg-white/80 px-3 py-1 text-right">
              <div className="text-xs text-[#25526e]">{t('page.enabledRatio')}</div>
              <div className="text-xl font-medium tabular-nums text-[var(--admin-accent)]">
                {enabledCount}
                <span className="ml-1 text-sm font-normal text-[#65758b]">/ {v.schedules.length}</span>
              </div>
            </div>
            <Button type="primary" icon={<Plus className="h-4 w-4" strokeWidth={1.5} />} onClick={v.openCreateDrawer}>
              {t('page.add')}
            </Button>
          </div>
        </div>
      </div>

      <ExitAlarmScheduleList
        schedules={v.schedules}
        loading={v.schedulesLoading}
        pushingId={v.pushingId}
        togglingIds={v.togglingIds}
        pushResults={v.pushResults}
        onEdit={v.openEditDrawer}
        onDelete={(id) => void v.removeSchedule(id)}
        onToggleEnabled={(schedule, enabled) => void v.toggleEnabled(schedule, enabled)}
        onPushNow={(schedule) => void v.pushNow(schedule)}
      />

      <ExitAlarmScheduleDrawer
        open={v.drawerOpen}
        onClose={v.closeDrawer}
        editingSchedule={v.editingSchedule}
        catalogConfigs={v.catalog.configs}
        catalogLoading={v.catalog.loading}
        saving={v.saving}
        onSubmit={v.submitDrawer}
      />
    </div>
  )
}
