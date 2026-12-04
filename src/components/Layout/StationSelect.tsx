import { Select } from 'antd'
import { MapPin } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { useGlobalFilterStore } from '../../stores/globalFilterStore'

type CommonProps = {
  id?: string
  disabled?: boolean
  placeholder?: string
  className?: string
  allowClear?: boolean
  /** 顶栏用无边框，并隐藏下拉箭头 */
  variant?: 'outlined' | 'borderless'
  /** 表单、筛选条自己有标题时关掉左侧图钉 */
  showIcon?: boolean
  maxTagCount?: number | 'responsive'
}

type SingleProps = CommonProps & {
  multiple?: false
  value?: string
  onChange?: (value: string) => void
}

type MultiProps = CommonProps & {
  multiple: true
  value?: string[]
  onChange?: (value: string[]) => void
}

type Props = SingleProps | MultiProps

/** 责任站点列表。rc-select 默认只按 value（站点编码）过滤，名称在 label 上，两个都要能搜到。 */
export function StationSelect(props: Props) {
  const { t } = useTranslation('common')
  const stations = useGlobalFilterStore((s) => s.stations)
  const stationsLoading = useGlobalFilterStore((s) => s.stationsLoading)
  const multiple = props.multiple === true
  const borderless = props.variant === 'borderless'
  const showIcon = props.showIcon !== false
  const className =
    props.className ?? (multiple ? 'min-w-[260px]' : borderless ? undefined : 'min-w-[200px]')

  const select = (
    <Select
      id={props.id}
      mode={multiple ? 'multiple' : undefined}
      showSearch
      optionFilterProp={['label', 'value']}
      value={multiple ? props.value : props.value || undefined}
      onChange={(v) => {
        if (props.multiple) {
          props.onChange?.(Array.isArray(v) ? v : [])
          return
        }
        props.onChange?.(typeof v === 'string' ? v : '')
      }}
      options={stations.map((s) => ({ label: s.label, value: s.value }))}
      loading={stationsLoading}
      disabled={props.disabled}
      allowClear={props.allowClear}
      maxTagCount={multiple ? props.maxTagCount : undefined}
      placeholder={props.placeholder ?? t('selectStation')}
      className={className}
      variant={borderless ? 'borderless' : undefined}
      suffixIcon={borderless ? null : undefined}
      popupMatchSelectWidth={borderless ? false : undefined}
    />
  )

  if (!showIcon) return select

  return (
    <div className="flex items-center gap-1.5">
      <MapPin className="h-3.5 w-3.5 shrink-0 text-slate-400" aria-hidden />
      {select}
    </div>
  )
}
