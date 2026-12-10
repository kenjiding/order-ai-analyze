import { Button, Card, DatePicker, Form, Radio, Select, Table } from 'antd'
import dayjs, { type Dayjs } from 'dayjs'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useAppSettings } from '../../context/AppSettingsContext'
import { useGlobalFilterStore } from '../../stores/globalFilterStore'
import { showToast } from '../../utils/toast'
import {
  backfill,
  fetchConfigs,
  fetchDcStationOptions,
  fetchTrend,
  saveStations,
  type Dim,
  type Grain,
  type OrderVolumeConfig,
  type StationOpt,
  type TrendResult,
} from './orderVolumeApi'
import { OrderVolumeChart, type LinePoint } from './OrderVolumeChart'

const DIM_LABEL: Record<Dim, string> = { total: '总量', client: '商家', route: '路由码', zip: '邮编' }
const FMT = 'YYYY-MM-DD'

/** 日维度补齐没单的日子为 0（库里只存有单的组合）；周/月只补各序列缺的期 */
function listPeriods(trend: TrendResult, grain: Grain, start: string, end: string): string[] {
  if (grain === 'day') {
    const out: string[] = []
    for (let d = dayjs(start); !d.isAfter(dayjs(end)); d = d.add(1, 'day')) out.push(d.format(FMT))
    return out
  }
  return [...new Set(trend.points.map((p) => p.period))].sort()
}

export default function OrderVolumePage() {
  const { imileToken } = useAppSettings()
  const country = useGlobalFilterStore((s) => s.selectedCountry)

  // ── 配置 ──
  const [options, setOptions] = useState<StationOpt[]>([])
  const [configs, setConfigs] = useState<OrderVolumeConfig[]>([])
  const [picked, setPicked] = useState<string[]>([])
  const [saving, setSaving] = useState(false)
  const [fillRange, setFillRange] = useState<[Dayjs, Dayjs] | null>(null)

  const loadConfigs = useCallback(async () => {
    try {
      const list = await fetchConfigs()
      setConfigs(list)
      setPicked(list.map((c) => c.stationCode))
    } catch (e) {
      showToast((e as Error).message, 'error')
    }
  }, [])

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void loadConfigs()
  }, [loadConfigs])

  useEffect(() => {
    if (!imileToken) return
    fetchDcStationOptions(imileToken, country).then(setOptions, (e: Error) => showToast(`站点加载失败: ${e.message}`, 'error'))
  }, [imileToken, country])

  // 已配置但不在当前国家列表里的站点也要能显示名字
  const stationOptions = useMemo(() => {
    const known = new Set(options.map((o) => o.value))
    return [...options, ...configs.filter((c) => !known.has(c.stationCode)).map((c) => ({ value: c.stationCode, label: c.stationName || c.stationCode }))]
  }, [options, configs])

  const onSave = async () => {
    setSaving(true)
    try {
      const nameOf = new Map(stationOptions.map((o) => [o.value, o.label]))
      await saveStations(picked.map((code) => ({ code, name: nameOf.get(code) ?? '' })))
      showToast('已保存，每天 00:10（站点所属州本地时间）自动拉取昨天的下单量', 'success')
      await loadConfigs()
    } catch (e) {
      showToast((e as Error).message, 'error')
    } finally {
      setSaving(false)
    }
  }

  const onBackfill = async () => {
    if (!fillRange) return showToast('请先选择补数日期区间', 'warning')
    const [s, e] = fillRange
    const results = await Promise.allSettled(configs.map((c) => backfill(c.stationCode, s.format(FMT), e.format(FMT))))
    const failed = results.filter((r) => r.status === 'rejected')
    if (failed.length) showToast(`${failed.length} 个站点补数入队失败：${(failed[0] as PromiseRejectedResult).reason?.message ?? ''}`, 'error')
    else showToast('补数任务已提交，由后台逐天执行', 'success')
  }

  // ── 趋势 ──
  const [range, setRange] = useState<[Dayjs, Dayjs]>([dayjs().subtract(30, 'day'), dayjs().subtract(1, 'day')])
  const [grain, setGrain] = useState<Grain>('day')
  const [dim, setDim] = useState<Dim>('client')
  const [metric, setMetric] = useState<'waybills' | 'pieces'>('waybills')
  const [stationFilter, setStationFilter] = useState<string[]>([])
  const [clientCodes, setClientCodes] = useState<string[]>([])
  const [trend, setTrend] = useState<TrendResult | null>(null)
  const [loading, setLoading] = useState(false)
  /** 首次拿到商家列表时自动勾选单量前 10；之后完全由用户控制（清空 = 全部商家） */
  const clientsInitRef = useRef(false)

  const query = useCallback(async () => {
    setLoading(true)
    try {
      const res = await fetchTrend({
          stations: stationFilter,
          startDate: range[0].format(FMT),
          endDate: range[1].format(FMT),
          grain,
          dim,
          clientCodes,
      })
      if (!clientsInitRef.current && res.clients.length > 0) {
        clientsInitRef.current = true
        if (clientCodes.length === 0) setClientCodes(res.clients.slice(0, 10).map((c) => c.clientCode))
      }
      setTrend(res)
    } catch (e) {
      showToast((e as Error).message, 'error')
    } finally {
      setLoading(false)
    }
  }, [stationFilter, range, grain, dim, clientCodes])

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void query()
  }, [query])

  const { lineData, columns, rows } = useMemo(() => {
    if (!trend) return { lineData: [] as LinePoint[], columns: [], rows: [] as Record<string, string | number>[] }
    const periods = listPeriods(trend, grain, range[0].format(FMT), range[1].format(FMT))
    const val = new Map(trend.points.map((p) => [`${p.period}|${p.key}`, p[metric]]))
    const lineData: LinePoint[] = trend.series.flatMap((s) =>
      periods.map((period) => ({ period, label: s.label, value: val.get(`${period}|${s.key}`) ?? 0 })),
    )
    const rows = periods.map((period) => ({
      period,
      ...Object.fromEntries(trend.series.map((s) => [s.key, val.get(`${period}|${s.key}`) ?? 0])),
    }))
    const columns = [
      { title: grain === 'day' ? '日期' : grain === 'week' ? '周（起始）' : '月份', dataIndex: 'period', fixed: 'left' as const },
      ...trend.series.map((s) => ({ title: s.label, dataIndex: s.key, align: 'right' as const })),
    ]
    return { lineData, columns, rows }
  }, [trend, grain, metric, range])

  return (
    <div className="flex flex-col gap-4 p-4">
      <Card title="下单量监控配置">
        <Form layout="inline">
          <Form.Item label="站点">
            <Select
              mode="multiple"
              showSearch
              optionFilterProp="label"
              style={{ minWidth: 420 }}
              value={picked}
              onChange={setPicked}
              options={stationOptions}
              placeholder={imileToken ? '选择需要监控的站点（可多选）' : '请先在系统设置配置 iMile Token'}
            />
          </Form.Item>
          <Form.Item>
            <Button type="primary" loading={saving} onClick={onSave}>
              保存
            </Button>
          </Form.Item>
          <Form.Item label="补数">
            <DatePicker.RangePicker value={fillRange} onChange={(v) => setFillRange(v as [Dayjs, Dayjs] | null)} />
          </Form.Item>
          <Form.Item>
            <Button onClick={onBackfill} disabled={configs.length === 0}>
              对已配置站点补数
            </Button>
          </Form.Item>
        </Form>
        <div className="mt-2 text-xs text-gray-500">
          {configs.length === 0
            ? '尚未配置站点'
            : configs.map((c) => `${c.stationName || c.stationCode}（数据更新到 ${c.latestDate ?? '—'}）`).join('；')}
        </div>
      </Card>

      <Card title="下单量趋势">
        <div className="mb-3 flex flex-wrap items-center gap-3">
          <DatePicker.RangePicker value={range} allowClear={false} onChange={(v) => v && setRange(v as [Dayjs, Dayjs])} />
          <Radio.Group value={grain} onChange={(e) => setGrain(e.target.value)} optionType="button" options={[{ label: '日', value: 'day' }, { label: '周', value: 'week' }, { label: '月', value: 'month' }]} />
          <Radio.Group value={dim} onChange={(e) => setDim(e.target.value)} optionType="button" options={(Object.keys(DIM_LABEL) as Dim[]).map((d) => ({ label: DIM_LABEL[d], value: d }))} />
          <Radio.Group value={metric} onChange={(e) => setMetric(e.target.value)} optionType="button" options={[{ label: '运单数', value: 'waybills' }, { label: '件数', value: 'pieces' }]} />
          <Select
            mode="multiple"
            allowClear
            style={{ minWidth: 220 }}
            placeholder="全部站点"
            value={stationFilter}
            onChange={setStationFilter}
            options={configs.map((c) => ({ value: c.stationCode, label: c.stationName || c.stationCode }))}
          />
          <Select
            mode="multiple"
            allowClear
            showSearch
            maxTagCount="responsive"
            optionFilterProp="label"
            style={{ minWidth: 260 }}
            placeholder="全部商家"
            value={clientCodes}
            onChange={setClientCodes}
            options={(trend?.clients ?? []).map((c) => ({ value: c.clientCode, label: `${c.clientName || c.clientCode}（${c.clientCode}）` }))}
          />
        </div>
        <OrderVolumeChart data={lineData} />
        <Table className="mt-3" loading={loading} rowKey="period" columns={columns} dataSource={rows} pagination={false} scroll={{ x: 'max-content' }} />
      </Card>
    </div>
  )
}
