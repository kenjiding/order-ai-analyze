import { useState } from 'react'
import { ChevronRight, Check } from 'lucide-react'
import type { AgentRunEvent } from '../../api/aiAnalysisApi'

const rowClass =
  'relative flex items-start gap-2 py-1 before:absolute before:top-5 before:left-[7px] before:h-[calc(100%-8px)] before:w-px before:bg-[var(--admin-line)] last:before:hidden'

function labelClass(active: boolean): string {
  return `min-w-0 break-words text-left text-[12px] leading-4 ${active ? 'text-[var(--admin-text)]' : 'text-[var(--admin-muted)]'}`
}

function progressPercent(progress: number | undefined): number | null {
  if (typeof progress !== 'number' || !Number.isFinite(progress)) return null
  return Math.round(Math.min(1, Math.max(0, progress)) * 100)
}

function StatusDot({ active }: { active: boolean }) {
  return (
    <span
      className={`relative z-[1] flex h-4 w-4 shrink-0 items-center justify-center rounded-full ${active ? 'bg-[#2f8f87] text-white' : 'bg-[#e1f5f1] text-[#1f6f68]'}`}
    >
      {active ? null : <Check className="h-2.5 w-2.5" />}
    </span>
  )
}

function ProgressMeter({ progress }: { progress: number | undefined }) {
  const percent = progressPercent(progress)
  if (percent == null) return null
  return (
    <span className="mt-1 flex items-center gap-2">
      <span
        className="h-1 min-w-0 flex-1 overflow-hidden rounded-full bg-[#e1f5f1]"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent}
        aria-label="当前进度"
      >
        <span
          className="block h-full rounded-full bg-[#2f8f87] transition-[width] duration-300 motion-reduce:transition-none"
          style={{ width: `${percent}%` }}
        />
      </span>
      <span className="shrink-0 text-[12px] leading-4 text-[var(--admin-muted)]">{percent}%</span>
    </span>
  )
}

function RunStep({ event, active }: { event: AgentRunEvent; active: boolean }) {
  const ticks = event.ticks ?? []
  const collapsible = Boolean(event.activityId) && ticks.length > 1
  // 进度推送会重渲染这一行。展开状态留在组件里，刷新文案和百分比时不把用户已经打开的明细折回去。
  const [open, setOpen] = useState(false)

  return (
    <li className={rowClass}>
      <StatusDot active={active} />
      <div className="min-w-0 flex-1">
        {collapsible ? (
          <details
            open={open}
            onToggle={(toggleEvent) => {
              setOpen(toggleEvent.currentTarget.open)
            }}
            className="group"
          >
            <summary className="cursor-pointer list-none rounded-md [&::-webkit-details-marker]:hidden focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#1f6f68]">
              <span className="flex items-start gap-1">
                <ChevronRight
                  aria-hidden
                  className="mt-0.5 h-3 w-3 shrink-0 text-[var(--admin-muted)] transition-transform group-open:rotate-90 motion-reduce:transition-none"
                />
                <span className={`${labelClass(active)} flex-1`}>{event.label}</span>
              </span>
              <ProgressMeter progress={event.progress} />
            </summary>
            <ul className="mt-1 max-h-48 list-none overflow-y-auto border-l border-[var(--admin-line)] p-0 pl-2">
              {ticks.map((tick, index) => (
                <li key={`${tick.at}-${index}`} className="py-0.5 text-[12px] leading-4 text-[var(--admin-muted)]">
                  {tick.label}
                </li>
              ))}
            </ul>
          </details>
        ) : (
          <>
            <span className={`block ${labelClass(active)}`}>{event.label}</span>
            <ProgressMeter progress={event.progress} />
          </>
        )}
      </div>
    </li>
  )
}

/** 思维链。带 activityId 且有多条明细的步骤默认收起，当前文案和进度条是这一条的总体进度。 */
export function AgentRunTimeline({ events }: { events: AgentRunEvent[] }) {
  return (
    <ol className="m-0 flex list-none flex-col p-0">
      {events.map((event, index) => (
        <RunStep key={event.seq} event={event} active={index === events.length - 1} />
      ))}
    </ol>
  )
}
