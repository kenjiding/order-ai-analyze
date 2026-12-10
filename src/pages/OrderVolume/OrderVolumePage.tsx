import { Button, Card, Checkbox, DatePicker, Form, Progress, Radio, Select, Table } from 'antd'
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
  type BackfillJob,
  type Dim,
  type Grain,
  type OrderVolumeConfig,
  type StationOpt,
  type TrendResult,
} from './orderVolumeApi'
import { OrderVolumeChart, type LinePoint } from './OrderVolumeChart'
import { OrderVolumeHealthCard } from './OrderVolumeHealthCard'
import { useBackfillProgress } from './useBackfillProgress'

const DIM_LABEL: Record<Dim, string> = { total: '总量', client: '商家', route: '路由码', zip: '邮编' }
const FMT = 'YYYY-MM-DD'

/** 升序日期合并成连续区间，便于照着去补录 */
function toRanges(dates: string[]): string {
  const ranges: [string, string][] = []
  for (const d of dates) {
    const last = ranges[ranges.length - 1]
    if (last && dayjs(last[1]).add(1, 'day').format(FMT) === d) last[1] = d
    else ranges.push([d, d])
  }
  return ranges.map(([a, b]) => (a === b ? a : `${a} ~ ${b}`)).join('、')
}

/** 缺数据的日期（今天及以后还没法补，不列），以及每个被剔除的周/月是因为缺数据还是被所选范围截断 */
function GapNotice({ trend, grain, start, end }: { trend: TrendResult; grain: Grain; start: string; end: string }) {
  const today = dayjs().format(FMT)
  const missing = trend.missingDates.filter((d) => d < today)
  const excluded = grain === 'day' ? [] : trend.excluded
  if (missing.length === 0 && excluded.length === 0) return null
  const unit = grain === 'week' ? '周' : '月'
  return (
    <div className="mb-2 text-xs text-amber-600">
      {missing.length > 0 && (
        <div>
          缺数据 {missing.length} 天，可补录：{toRanges(missing)}（多站点时任一站点缺即算缺）
        </div>
      )}
      {excluded.map((p) => {
        const last = dayjs(p).endOf(grain === 'week' ? 'day' : 'month').add(grain === 'week' ? 6 : 0, 'day').format(FMT)
        const lack = missing.filter((d) => d >= p && d <= last)
        const reasons = [
          lack.length > 0 && `缺 ${toRanges(lack)}`,
          (p < start || last > end) && '超出所选日期范围',
          last >= today && `本${unit}还没结束`,
        ].filter(Boolean)
        return (
          <div key={p}>
            已剔除 {p} ~ {last} 这一{unit}：{reasons.join('；')}
          </div>
        )
      })}
    </div>
  )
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
  const [overwrite, setOverwrite] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  /** 补数结束后 +1，让健康表和趋势图重新取数 */
  const [dataVersion, setDataVersion] = useState(0)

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

  /** 下拉里的勾选与已保存配置不一致：补数只认已保存的站点，需要先提示 */
  const unsaved = picked.length !== configs.length || picked.some((code) => !configs.some((c) => c.stationCode === code))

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
    if (unsaved) return showToast('站点有改动尚未保存，请先点「保存」再补数', 'warning')
    if (!fillRange) return showToast('请先选择补数日期区间', 'warning')
    const [s, e] = fillRange
    setSubmitting(true)
    const results = await Promise.allSettled(configs.map((c) => backfill(c.stationCode, s.format(FMT), e.format(FMT), overwrite)))
    setSubmitting(false)
    const ok = results.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []))
    const failed = results.filter((r) => r.status === 'rejected')
    const busy = ok.filter((r) => r.reused).length
    if (failed.length) showToast(`${failed.length} 个站点补数入队失败：${(failed[0] as PromiseRejectedResult).reason?.message ?? ''}`, 'error')
    else if (busy) showToast(`${busy} 个站点还有补数任务在执行，本次对它们没有提交，请稍后再试`, 'warning')
    progress.watch(ok.map((r) => r.job.id))
  }

  const onBackfillFinished = (jobs: BackfillJob[]) => {
    const sum = (key: 'done' | 'failed' | 'skipped') => jobs.reduce((n, j) => n + j[key], 0)
    const broken = jobs.find((j) => j.status !== 'succeeded')
    if (broken) showToast(`补数失败：${broken.error ?? broken.status}`, 'error')
    else showToast(`补数完成：成功 ${sum('done')} 天，跳过 ${sum('skipped')} 天，失败 ${sum('failed')} 天`, sum('failed') ? 'warning' : 'success')
    void loadConfigs()
    setDataVersion((v) => v + 1)
  }
  const progress = useBackfillProgress(onBackfillFinished)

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
  }, [query, dataVersion])

  const { lineData, columns, rows } = useMemo(() => {
    if (!trend) return { lineData: [] as LinePoint[], columns: [], rows: [] as Record<string, string | number>[] }
    // 缺数据/不完整的期由后端剔除；剩下的期里没有某序列 = 当期确实 0 单
    const { periods } = trend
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
  }, [trend, grain, metric])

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
            <div className="relative">
              <DatePicker.RangePicker
                value={fillRange}
                disabled={progress.active}
                disabledDate={(d) => !d.isBefore(dayjs(), 'day')}
                onChange={(v) => setFillRange(v as [Dayjs, Dayjs] | null)}
              />
              {progress.active && (
                <div className="absolute inset-0 z-10 flex items-center rounded-md bg-white/80 px-3" title={progress.label}>
                  <Progress className="!m-0" percent={progress.percent} status="active" />
                </div>
              )}
            </div>
          </Form.Item>
          <Form.Item>
            <Checkbox checked={overwrite} onChange={(e) => setOverwrite(e.target.checked)}>
              覆盖已有数据
            </Checkbox>
          </Form.Item>
          <Form.Item>
            <Button onClick={onBackfill} loading={submitting || progress.active} disabled={picked.length === 0 && configs.length === 0}>
              对已配置站点补数
            </Button>
          </Form.Item>
        </Form>
        <div className="mt-2 text-xs text-gray-500">
          {progress.active && <div className="mb-1 text-blue-600">补数进行中 {progress.daysText}：{progress.label}（每批约几分钟，可以离开页面）</div>}
          {unsaved && <span className="mr-2 text-amber-600">站点有改动尚未保存，点「保存」后生效。</span>}
          {configs.length === 0
            ? '尚未配置站点'
            : configs.map((c) => `${c.stationName || c.stationCode}（数据更新到 ${c.latestDate ?? '—'}）`).join('；')}
        </div>
      </Card>

      <OrderVolumeHealthCard stations={stationFilter} refreshKey={dataVersion} />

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
        {trend && <GapNotice trend={trend} grain={grain} start={range[0].format(FMT)} end={range[1].format(FMT)} />}
        <div className="mb-2 text-xs text-gray-500">超过 180 天的数据只保留到商家级，不能再按路由码/邮编拆分。</div>
        <OrderVolumeChart data={lineData} />
        <Table className="mt-3" loading={loading} rowKey="period" columns={columns} dataSource={rows} pagination={false} scroll={{ x: 'max-content' }} />
      </Card>
    </div>
  )
}
