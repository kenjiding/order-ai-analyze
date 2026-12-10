import { Chart } from '@antv/g2'
import { Empty } from 'antd'
import { useEffect, useRef } from 'react'
import { adminColors } from '../../theme/adminColors'

export type LinePoint = { period: string; label: string; value: number }

export function OrderVolumeChart({ data }: { data: LinePoint[] }) {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const el = ref.current
    if (!el || data.length === 0) return
    const chart = new Chart({ container: el, autoFit: true, height: 340, theme: 'light', paddingLeft: 56 })
    chart.scale('x', { type: 'point' })
    chart.scale('y', { type: 'linear', nice: true, domainMin: 0 })
    chart.axis('x', { title: false, labelAutoRotate: true })
    chart.axis('y', { title: false, grid: true, gridLineDash: [4, 4], gridStroke: adminColors.line })
    chart.legend('color', { position: 'top' })
    chart.interaction('tooltip', { shared: true })
    chart.data(data)
    chart.line().encode('x', 'period').encode('y', 'value').encode('color', 'label')
    chart.point().encode('x', 'period').encode('y', 'value').encode('color', 'label').style({ r: 2 })
    void chart.render()
    return () => chart.destroy()
  }, [data])
  if (data.length === 0) return <Empty description="所选范围内暂无数据" />
  return <div ref={ref} />
}
