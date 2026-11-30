import { Checkbox } from 'antd'

const PUSH_WEEKDAYS = [1, 2, 3, 4, 5, 6, 7] as const
export type PushWeekday = (typeof PUSH_WEEKDAYS)[number]

type Props = {
  value: readonly PushWeekday[]
  onChange: (days: PushWeekday[]) => void
  disabled?: boolean
  label: string
  dayLabel: (day: PushWeekday) => string
}

export function PushWeekdayPicker({ value, onChange, disabled, label, dayLabel }: Props) {
  return (
    <div>
      <span className="mb-2 block text-xs font-medium text-slate-500">{label}</span>
      <Checkbox.Group
        value={[...value]}
        disabled={disabled}
        onChange={(vals) => onChange(vals as PushWeekday[])}
        className="!flex flex-wrap gap-1.5"
      >
        {PUSH_WEEKDAYS.map((day) => {
          const on = value.includes(day)
          return (
            <Checkbox
              key={day}
              value={day}
              className={`!m-0 inline-flex h-8 w-16 shrink-0 items-center justify-center rounded-md border !px-0 ${
                on ? 'border-[var(--admin-accent)] bg-[var(--admin-accent-soft)]' : 'border-[var(--admin-line)] bg-white'
              } [&_.ant-checkbox]:sr-only`}
            >
              <span className={`text-xs ${on ? 'text-[#1f6f68]' : 'text-[#223247]'}`}>{dayLabel(day)}</span>
            </Checkbox>
          )
        })}
      </Checkbox.Group>
    </div>
  )
}
