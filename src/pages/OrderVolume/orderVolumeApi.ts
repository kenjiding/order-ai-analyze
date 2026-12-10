import { backendFetch } from '../../api/httpClient'

export type StationOpt = { label: string; value: string }
export type OrderVolumeConfig = {
  id: string
  stationCode: string
  stationName: string
  regionCode: string
  isEnabled: boolean
  latestDate: string | null
}
export type Grain = 'day' | 'week' | 'month'
export type Dim = 'total' | 'client' | 'route' | 'zip'
export type TrendPoint = { period: string; key: string; label: string; waybills: number; pieces: number }
export type TrendSeries = { key: string; label: string; waybills: number; pieces: number }
export type TrendResult = {
  series: TrendSeries[]
  points: TrendPoint[]
  clients: { clientCode: string; clientName: string }[]
}

async function json<T>(res: Response): Promise<T> {
  const text = await res.text()
  let body: unknown = null
  try {
    body = JSON.parse(text)
  } catch {
    /* 非 JSON 响应，走下面的错误分支 */
  }
  if (!res.ok) throw new Error((body as { error?: string } | null)?.error || text || `HTTP ${res.status}`)
  return body as T
}

const JSON_HEADERS = { 'Content-Type': 'application/json' }

export async function fetchDcStationOptions(imileToken: string, country: string): Promise<StationOpt[]> {
  const res = await backendFetch(`/api/order-volume/stations?${new URLSearchParams({ country })}`, {
    headers: { ...JSON_HEADERS, Authorization: `Bearer ${imileToken}` },
  })
  const body = await json<{ data?: Record<string, unknown>[] }>(res)
  return (body.data ?? []).map((s) => {
    const value = String(s.value ?? s.stationCode ?? s.code ?? '')
    return { value, label: String(s.label ?? s.stationName ?? s.name ?? value) }
  })
}

export async function fetchConfigs(): Promise<OrderVolumeConfig[]> {
  return (await json<{ configs: OrderVolumeConfig[] }>(await backendFetch('/api/order-volume/configs'))).configs
}

export async function saveStations(stations: { code: string; name: string }[]): Promise<void> {
  await json(
    await backendFetch('/api/order-volume/configs', { method: 'PUT', headers: JSON_HEADERS, body: JSON.stringify({ stations }) }),
  )
}

export async function fetchTrend(q: {
  stations: string[]
  startDate: string
  endDate: string
  grain: Grain
  dim: Dim
  clientCodes?: string[]
}): Promise<TrendResult> {
  const p = new URLSearchParams({ startDate: q.startDate, endDate: q.endDate, grain: q.grain, dim: q.dim, topN: '10' })
  if (q.stations.length) p.set('stations', q.stations.join(','))
  if (q.clientCodes?.length) p.set('clientCodes', q.clientCodes.join(','))
  return json<TrendResult>(await backendFetch(`/api/order-volume/trend?${p}`))
}

export async function backfill(stationCode: string, startDate: string, endDate: string): Promise<void> {
  await json(
    await backendFetch('/api/order-volume/backfill', {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ stationCode, startDate, endDate }),
    }),
  )
}
