import { Alert, Card, Table, Tag } from 'antd'
import { useEffect, useState } from 'react'
import { showToast } from '../../utils/toast'
import { fetchHealth, type ClientHealth, type HealthResult, type HealthStatus, type LostZip } from './orderVolumeApi'

const STATUS: Record<HealthStatus, { text: string; color?: string }> = {
  alert: { text: '预警', color: 'red' },
  watch: { text: '观察', color: 'orange' },
  ok: { text: '正常', color: 'green' },
  new: { text: '新增', color: 'blue' },
  small: { text: '量小' },
}

const pct = (v: number | null) => (v === null ? '—' : `${v > 0 ? '+' : ''}${(v * 100).toFixed(1)}%`)

export function OrderVolumeHealthCard({ stations, refreshKey }: { stations: string[]; refreshKey: number }) {
  const [data, setData] = useState<HealthResult | null>(null)
  const [loading, setLoading] = useState(false)

  useEffect(() => {
    let stale = false
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setLoading(true)
    fetchHealth(stations)
      .then(
        (r) => !stale && setData(r),
        (e: Error) => showToast(e.message, 'error'),
      )
      .finally(() => !stale && setLoading(false))
    return () => {
      stale = true
    }
  }, [stations, refreshKey])

  return (
    <Card title="商家健康" loading={loading && !data}>
      <div className="mb-3 text-xs text-gray-500">
        近 4 周日均对比 8～12 周前的 4 周（按运单数）。预警：下降 10% 以上，且近 6 周有 4 周以上低于基线。邮编流失：周均降到基线一半及以下。
      </div>
      {!data?.health ? (
        <Alert
          type="info"
          showIcon
          message={
            data?.asOf
              ? `数据不足，暂时无法判断。请把 ${data.needFrom} 至 ${data.asOf} 的数据补齐（单次最多补 31 天）。`
              : '还没有所选站点都拉取成功的日期。'
          }
        />
      ) : (
        <>
          <div className="mb-2">
            数据截至 {data.asOf}；全部商家合计 <b>{pct(data.health.totalChange)}</b>
            <span className="ml-1 text-xs text-gray-500">（单个商家跌幅明显大于合计时，才更可能是该平台自身的问题）</span>
          </div>
          <Table<ClientHealth>
            loading={loading}
            rowKey="clientCode"
            dataSource={data.health.clients}
            pagination={{ pageSize: 20, hideOnSinglePage: true }}
            scroll={{ x: 'max-content' }}
            columns={[
              { title: '商家', render: (_, r) => `${r.clientName || r.clientCode}（${r.clientCode}）` },
              { title: '状态', render: (_, r) => <Tag color={STATUS[r.status].color}>{STATUS[r.status].text}</Tag> },
              { title: '近 4 周日均', dataIndex: 'recentDaily', align: 'right' },
              { title: '基线日均', dataIndex: 'baselineDaily', align: 'right' },
              { title: '变化', align: 'right', render: (_, r) => pct(r.change) },
              { title: '近 6 周偏低', align: 'right', render: (_, r) => `${r.lowWeeks} 周` },
              { title: '连续偏低', align: 'right', render: (_, r) => `${r.consecutiveLow} 周` },
              { title: '流失邮编', align: 'right', render: (_, r) => r.lostZips.length },
            ]}
            expandable={{
              rowExpandable: (r) => r.lostZips.length > 0,
              expandedRowRender: (r) => (
                <Table<LostZip>
                  rowKey="zipCode"
                  dataSource={r.lostZips}
                  pagination={{ pageSize: 10, hideOnSinglePage: true }}
                  columns={[
                    { title: '邮编', render: (_, z) => z.zipCode || '（空）' },
                    { title: '基线周均', dataIndex: 'baselineWeekly', align: 'right' },
                    { title: '近 4 周周均', dataIndex: 'recentWeekly', align: 'right' },
                    { title: '类型', render: (_, z) => (z.recentWeekly === 0 ? <Tag color="red">归零</Tag> : <Tag color="orange">腰斩</Tag>) },
                  ]}
                />
              ),
            }}
          />
        </>
      )}
    </Card>
  )
}
