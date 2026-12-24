import { useMemo, useState } from 'react'
import { Alert, Button, DatePicker, Popconfirm, Segmented, Select, Tooltip } from 'antd'
import { AlertTriangle, ArrowLeft, Download, RefreshCw, Send, Zap } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { useNavigate, useParams } from 'react-router-dom'
import type { Dayjs } from 'dayjs'
import { PERMISSION_KEYS, usePermission } from '../../hooks/usePermission'
import {
  DEFAULT_DISPATCH_RANKING_WEIGHTS,
  type DispatchRankingMetricKey,
} from '../../../shared/dispatchPerformance/rankingScore'
import { AttributionWaterfall } from './components/AttributionWaterfall'
import { DispatchDataPushModal } from './components/DispatchDataPushModal'
import { DispatchExceptionPanel } from './components/DispatchExceptionPanel'
import { ProfitStabilityPanel } from './components/ProfitStabilityPanel'
import { PerformanceBreakdownTable } from './components/PerformanceBreakdownTable'
import { UnmetParetoChart } from './components/UnmetParetoChart'
import { SettleNowResult } from './components/SettleNowResult'
import { SupplierRankingBoard } from './components/SupplierRankingBoard'
import { useDispatchPerformanceDetailPage } from './useDispatchPerformanceDetailPage'
import { useProfitStabilityTrend } from './useProfitStabilityTrend'
import { exportDispatchPerformanceToXlsx } from './exportDispatchPerformance'
import type { DispatchMetrics, DispatchSettledBatch, WhitelistMode } from './dispatchPerformanceTypes'

const { RangePicker } = DatePicker

function SummaryTile({
  label,
  value,
  hint,
  tone = 'default',
}: {
  label: string
  value: string
  hint?: string
  tone?: 'default' | 'warn'
}) {
  return (
    <div className="min-w-0 px-5 py-3">
      <div className="text-xs text-[#65758b]">{label}</div>
      <div
        className={`mt-1 text-xl font-medium tabular-nums leading-none ${
          tone === 'warn' ? 'text-[#9a6b2f]' : 'text-[#223247]'
        }`}
      >
        {value}
      </div>
      {hint ? <div className="mt-1 truncate text-xs text-slate-400">{hint}</div> : null}
    </div>
  )
}

function formatRate(rate: number | null): string {
  return rate == null ? '—' : `${rate.toFixed(2)}%`
}

function SummaryTiles({
  overall,
  t,
}: {
  overall: DispatchMetrics
  t: (key: string, options?: Record<string, unknown>) => string
}) {
  const { quadrant } = overall
  return (
    <div className="grid grid-cols-2 divide-x divide-y divide-[var(--admin-line)] border-t border-[var(--admin-line)] lg:grid-cols-5 lg:divide-y-0">
      <SummaryTile
        label={t('detail.before11HubExitRate')}
        value={formatRate(overall.before11Rate)}
        hint={t('detail.ordersHint', { met: overall.before11Met, total: overall.total })}
      />
      <SummaryTile
        label={t('detail.signRate24h')}
        value={overall.dispatchSettled ? formatRate(overall.signRate) : t('detail.settling')}
        hint={
          overall.dispatchSettled
            ? t('detail.ordersHint', { met: overall.signMet, total: overall.total })
            : t('detail.signPendingHint')
        }
      />
      <SummaryTile
        label={t('detail.exitMetSignUnmet')}
        value={overall.dispatchSettled ? String(quadrant.exitMetSignUnmet) : '—'}
        hint={t('detail.exitMetSignUnmetHint')}
        tone={overall.dispatchSettled && quadrant.exitMetSignUnmet > 0 ? 'warn' : 'default'}
      />
      <SummaryTile
        label={t('detail.exitUnmetSignUnmet')}
        value={overall.dispatchSettled ? String(quadrant.exitUnmetSignUnmet) : '—'}
        hint={t('detail.exitUnmetSignUnmetHint')}
        tone={overall.dispatchSettled && quadrant.exitUnmetSignUnmet > 0 ? 'warn' : 'default'}
      />
      <SummaryTile
        label={t('detail.lossTotal')}
        value={String(overall.lossInWaybillNos.length + overall.lossOutWaybillNos.length)}
        hint={t('detail.lossHint', {
          in: overall.lossInWaybillNos.length,
          out: overall.lossOutWaybillNos.length,
        })}
        tone={overall.lossInWaybillNos.length + overall.lossOutWaybillNos.length > 0 ? 'warn' : 'default'}
      />
    </div>
  )
}

function SettleProgress({
  batches,
  t,
}: {
  batches: DispatchSettledBatch[]
  t: (key: string, options?: Record<string, unknown>) => string
}) {
  if (batches.length === 0) return null
  return (
    <div className="flex flex-wrap items-center gap-2">
      <span className="text-xs text-slate-500">{t('detail.recentSettle')}</span>
      {batches.map((batch) => (
        <Tooltip
          key={batch.arrivalDate}
          title={
            <div className="text-xs">
              <div>{t('detail.arrivalDate', { date: batch.arrivalDate })}</div>
              <div>{t('detail.waybillCount', { count: batch.waybillCount })}</div>
              <div>
                {t('detail.hubExit')}
                {batch.exitSettled ? t('detail.settled') : t('detail.notSettled')}
              </div>
              <div>
                {t('detail.dispatch')}
                {batch.dispatchSettled
                  ? t('detail.settled')
                  : batch.dispatchOverdue
                    ? t('detail.settleOverdue')
                    : t('detail.settling')}
              </div>
            </div>
          }
        >
          <span
            className={`rounded px-1.5 py-0.5 font-mono text-xs ${
              batch.dispatchSettled
                ? 'bg-[var(--admin-accent-soft)] text-[#1f6f68]'
                : batch.dispatchOverdue
                  ? 'bg-[#fbf6ef] text-[#8a5a2b]'
                  : batch.exitSettled
                    ? 'bg-[var(--admin-sky-soft)] text-[#25526e]'
                    : 'border border-[var(--admin-line)] text-slate-500'
            }`}
          >
            {batch.arrivalDate.slice(5)}
          </span>
        </Tooltip>
      ))}
    </div>
  )
}

export default function DispatchPerformanceDetailPage() {
  const { t } = useTranslation(['dispatchPerformance', 'common'])
  const { id } = useParams<{ id: string }>()
  const navigate = useNavigate()
  const v = useDispatchPerformanceDetailPage(id)
  const profitTrend = useProfitStabilityTrend({
    configId: id,
    startDate: v.range[0].format('YYYY-MM-DD'),
    endDate: v.range[1].format('YYYY-MM-DD'),
    whitelistMode: v.whitelistMode,
  })

  const config = v.result?.config
  // 归不到供应商的丢失单是一个 supplierKey 为空的节点：表格和导出要看得见，
  // 排名/推送/帕累托只看有到件的供应商
  const result = useMemo(
    () =>
      v.result && {
        ...v.result,
        suppliers: v.result.suppliers.map((s) =>
          s.supplierKey ? s : { ...s, supplierName: t('breakdown.unattributed', { ns: 'dispatchPerformance' }) },
        ),
      },
    [v.result, t],
  )
  const arrivalSuppliers = useMemo(
    () => (v.result?.suppliers ?? []).filter((s) => s.total > 0),
    [v.result],
  )
  const canPush = usePermission(PERMISSION_KEYS.btnDispatchPerformancePush)

  const [pushModalOpen, setPushModalOpen] = useState(false)
  const [rankingWeights, setRankingWeights] =
    useState<Record<DispatchRankingMetricKey, number>>(DEFAULT_DISPATCH_RANKING_WEIGHTS)
  const [exceptionPanelOpen, setExceptionPanelOpen] = useState(false)
  const [exceptionFilter, setExceptionFilter] = useState<
    { supplierKey?: string; routeCode?: string; courierCode?: string } | undefined
  >(undefined)

  const openExceptionPanel = (
    filter?: { supplierKey?: string; routeCode?: string; courierCode?: string },
  ) => {
    setExceptionFilter(filter)
    setExceptionPanelOpen(true)
  }

  return (
    <div className="admin-page space-y-4">
      <div className="admin-panel overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--admin-line)] bg-[var(--admin-surface-soft)] px-5 py-3">
          <div className="flex min-w-0 items-center gap-2">
            <Button
              type="text"
              icon={<ArrowLeft className="h-4 w-4" />}
              onClick={() => navigate('/dispatch-performance')}
              aria-label={t('detail.backToList', { ns: 'dispatchPerformance' })}
            />
            <h2 className="flex min-w-0 flex-wrap items-baseline gap-2 text-lg font-medium text-[#223247]">
              <span className="truncate">
                {config?.stationName || config?.stationCode || t('detail.fallbackTitle', { ns: 'dispatchPerformance' })}
              </span>
              {config ? (
                <span className="font-mono text-sm font-normal text-slate-400">{config.stationCode}</span>
              ) : null}
              {config && !config.isEnabled ? (
                <span className="rounded bg-white px-1.5 py-0.5 text-xs font-normal text-slate-500">
                  {t('detail.disabled', { ns: 'dispatchPerformance' })}
                </span>
              ) : null}
            </h2>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Popconfirm
              title={t('detail.settleNowConfirmTitle', { ns: 'dispatchPerformance' })}
              description={
                <div className="max-w-[320px] text-xs leading-relaxed">
                  {t('detail.settleNowConfirmDescPrefix', { ns: 'dispatchPerformance' })}
                  <b>{t('detail.settleNowConfirmDescBold', { ns: 'dispatchPerformance' })}</b>
                  {t('detail.settleNowConfirmDescSuffix', { ns: 'dispatchPerformance' })}
                </div>
              }
              okText={t('detail.startSettle', { ns: 'dispatchPerformance' })}
              cancelText={t('cancel', { ns: 'common' })}
              onConfirm={() => void v.settleNow()}
            >
              <Button
                type="primary"
                icon={<Zap className="h-4 w-4" />}
                loading={v.settling}
                disabled={config ? !config.isEnabled : true}
              >
                {t('detail.settleNow', { ns: 'dispatchPerformance' })}
              </Button>
            </Popconfirm>
            <Tooltip title={t('detail.refreshTooltip', { ns: 'dispatchPerformance' })}>
              <Button
                icon={<RefreshCw className="h-4 w-4" />}
                onClick={() => void v.reload()}
                loading={v.loading}
              >
                {t('detail.refresh', { ns: 'dispatchPerformance' })}
              </Button>
            </Tooltip>
            <Button
              icon={<Download className="h-4 w-4" />}
              disabled={!v.result}
              onClick={() =>
                result &&
                exportDispatchPerformanceToXlsx(result, v.whitelistMode, (key, opts) =>
                  t(key, { ns: 'dispatchPerformance', ...opts }),
                )
              }
            >
              {t('detail.exportButton', { ns: 'dispatchPerformance' })}
            </Button>
            <Tooltip title={!canPush ? t('push.noPermission', { ns: 'dispatchPerformance' }) : undefined}>
              <Button
                icon={<Send className="h-4 w-4" />}
                disabled={!canPush || !v.result}
                onClick={() => setPushModalOpen(true)}
              >
                {t('push.toolbarButton', { ns: 'dispatchPerformance' })}
              </Button>
            </Tooltip>
            <Button
              danger
              icon={<AlertTriangle className="h-4 w-4" />}
              disabled={!config}
              onClick={() => openExceptionPanel()}
            >
              {t('exception.toolbarButton', { ns: 'dispatchPerformance' })}
            </Button>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-3 px-5 py-3">
          <RangePicker
            value={v.range}
            onChange={(dates) => {
              if (dates?.[0] && dates?.[1]) v.setRange([dates[0], dates[1]] as [Dayjs, Dayjs])
            }}
            allowClear={false}
          />
          <Select
            mode="multiple"
            allowClear
            placeholder={t('detail.allVendors', { ns: 'dispatchPerformance' })}
            value={v.supplierKeys}
            onChange={v.setSupplierKeys}
            options={(v.result?.supplierOptions ?? []).map((s) => ({
              label: s.supplierName,
              value: s.supplierKey,
            }))}
            className="min-w-[260px]"
            maxTagCount="responsive"
          />
          <Segmented<WhitelistMode>
            value={v.whitelistMode}
            onChange={v.setWhitelistMode}
            options={[
              { label: t('detail.whitelistModeExclude', { ns: 'dispatchPerformance' }), value: 'exclude' },
              { label: t('detail.whitelistModeInclude', { ns: 'dispatchPerformance' }), value: 'include' },
            ]}
          />
          {v.result ? (
            <SettleProgress batches={v.result.recentBatches} t={(key, opts) => t(key, { ns: 'dispatchPerformance', ...opts })} />
          ) : null}
        </div>
        {v.result ? (
          <SummaryTiles
            overall={v.result.overall}
            t={(key, opts) => t(key, { ns: 'dispatchPerformance', ...opts })}
          />
        ) : null}
      </div>

      {v.error ? <Alert type="error" showIcon message={v.error} /> : null}
      {v.result?.skippedArrivalDates.length ? (
        <Alert
          type="warning"
          showIcon
          message={t('detail.skippedDates', {
            ns: 'dispatchPerformance',
            dates: v.result.skippedArrivalDates.join(', '),
          })}
        />
      ) : null}
      {profitTrend.error ? <Alert type="error" showIcon message={profitTrend.error} /> : null}

      {v.settleResult ? (
        <SettleNowResult artifact={v.settleResult} onDismiss={v.dismissSettleResult} />
      ) : null}

      {v.result ? (
        <>
          <SupplierRankingBoard
            suppliers={arrivalSuppliers}
            weights={rankingWeights}
            onWeightsChange={setRankingWeights}
            onResetWeights={() => setRankingWeights(DEFAULT_DISPATCH_RANKING_WEIGHTS)}
          />
          <div className="admin-panel p-4">
            <PerformanceBreakdownTable
              suppliers={result?.suppliers ?? []}
              loading={v.loading}
              dayCount={v.result.arrivalDates.length}
              onViewExceptions={openExceptionPanel}
            />
          </div>
          <UnmetParetoChart
            suppliers={arrivalSuppliers}
            settled={v.result.overall.dispatchSettled}
          />
          <ProfitStabilityPanel
            result={profitTrend.result}
            loading={profitTrend.loading}
            dimension={profitTrend.dimension}
            onDimensionChange={profitTrend.setDimension}
            granularity={profitTrend.granularity}
            onGranularityChange={profitTrend.setGranularity}
            supplierOptions={v.result.supplierOptions}
            supplierKeys={profitTrend.supplierKeys}
            onSupplierKeysChange={profitTrend.setSupplierKeys}
          />
          <section className="admin-panel space-y-4 p-4">
            <div>
              <h3 className="admin-title text-xl">
                {t('attribution.title', { ns: 'dispatchPerformance' })}
              </h3>
              <p className="mt-1 text-sm text-slate-500">
                {t('attribution.subtitle', { ns: 'dispatchPerformance' })}
              </p>
            </div>
            <div className="grid grid-cols-1 gap-6 xl:grid-cols-2">
              <AttributionWaterfall
                title={t('attribution.priorityTitle', { ns: 'dispatchPerformance' })}
                settled={v.result.overall.dispatchSettled}
                input={{
                  total: v.result.overall.priorityTotal,
                  before11Met: v.result.overall.priorityBefore11Met,
                  nextDaySignMet: v.result.overall.priorityNextDaySignMet,
                  crossMet: v.result.overall.priorityExitMetNextDaySignMet,
                }}
              />
              <AttributionWaterfall
                title={t('attribution.overallTitle', { ns: 'dispatchPerformance' })}
                settled={v.result.overall.dispatchSettled}
                input={{
                  total: v.result.overall.total,
                  before11Met: v.result.overall.before11Met,
                  nextDaySignMet: v.result.overall.nextDaySignMet,
                  crossMet: v.result.overall.exitMetNextDaySignMet,
                }}
              />
            </div>
          </section>
        </>
      ) : null}

      {config ? (
        <DispatchExceptionPanel
          open={exceptionPanelOpen}
          onClose={() => setExceptionPanelOpen(false)}
          configId={config.id}
          range={v.range}
          supplierOptions={v.result?.supplierOptions ?? []}
          initialFilter={exceptionFilter}
          onChanged={() => void v.reload()}
        />
      ) : null}

      {config ? (
        <DispatchDataPushModal
          open={pushModalOpen}
          onClose={() => setPushModalOpen(false)}
          configId={config.id}
          stationName={config.stationName}
          startDate={v.range[0].format('YYYY-MM-DD')}
          endDate={v.range[1].format('YYYY-MM-DD')}
          suppliers={arrivalSuppliers}
          dayCount={v.result?.arrivalDates.length ?? 0}
          skippedArrivalDates={v.result?.skippedArrivalDates ?? []}
          rankingWeights={rankingWeights}
        />
      ) : null}
    </div>
  )
}
