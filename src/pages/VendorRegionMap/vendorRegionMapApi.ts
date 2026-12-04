import { backendFetch } from '../../api/httpClient'
import type { VendorRegionMapResult, VendorVolumeTrendRawResult } from './vendorRegionMapTypes'

const JSON_HEADERS = { 'Content-Type': 'application/json' } as const
const POLL_INTERVAL_MS = 2000
const POLL_MAX_ATTEMPTS = 150

export type ExportProgress = { outCount: number; totalCount: number }

async function readHttpError(res: Response, text: string): Promise<string> {
  try {
    const json = JSON.parse(text) as { error?: string }
    if (json.error) return json.error
  } catch {
    /* ignore */
  }
  return text || `HTTP ${res.status}`
}

async function postJson<T>(path: string, payload: unknown): Promise<T> {
  const res = await backendFetch(path, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify(payload),
  })
  const text = await res.text()
  if (!res.ok) throw new Error(await readHttpError(res, text))
  return JSON.parse(text) as T
}

type ExportJob = {
  jobId: string
  userCode: string
  stationCode: string
  exportStart: string
  exportEnd: string
}

type ExportStatus =
  | { done: true; outFilePath: string }
  | { done: false; outCount: number; totalCount: number }

let exportChain: Promise<unknown> = Promise.resolve()

function enqueueExport<T>(run: () => Promise<T>): Promise<T> {
  const next = exportChain.then(run, run)
  exportChain = next.then(
    () => undefined,
    () => undefined,
  )
  return next
}

async function pollExport(imileToken: string, job: ExportJob, onProgress?: (progress: ExportProgress) => void) {
  let outFilePath = ''
  for (let attempt = 0; attempt < POLL_MAX_ATTEMPTS; attempt += 1) {
    const status = await postJson<ExportStatus>('/api/vendor-region-map/aggregate/status', {
      imileToken,
      jobId: job.jobId,
      userCode: job.userCode,
    })
    if (status.done) {
      outFilePath = status.outFilePath
      break
    }
    onProgress?.({ outCount: status.outCount, totalCount: status.totalCount })
    if (attempt < POLL_MAX_ATTEMPTS - 1) await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS))
  }
  if (!outFilePath) throw new Error('到件扫描导出超时')
  return outFilePath
}

/** 当前站点最近一次到件缓存的地图结果；只读，不触发导出。 */
export async function fetchLatestCachedVendorRegionMap(): Promise<{
  dataDate: string | null
  result: VendorRegionMapResult | null
}> {
  const res = await backendFetch('/api/vendor-region-map/latest-cached')
  const text = await res.text()
  if (!res.ok) throw new Error(await readHttpError(res, text))
  return JSON.parse(text) as { dataDate: string | null; result: VendorRegionMapResult | null }
}

export async function fetchVendorRegionMap(
  payload: { imileToken: string; startDate: string; endDate: string },
  onProgress?: (progress: ExportProgress) => void,
): Promise<VendorRegionMapResult> {
  return enqueueExport(async () => {
    const started = await postJson<
      | { done: true; result: VendorRegionMapResult }
      | ({ done: false; date: string } & ExportJob)
    >('/api/vendor-region-map/aggregate', payload)
    if (started.done) return started.result
    const outFilePath = await pollExport(payload.imileToken, started, onProgress)
    const finished = await postJson<{ done: true; result: VendorRegionMapResult }>(
      '/api/vendor-region-map/aggregate/finish',
      {
        imileToken: payload.imileToken,
        outFilePath,
        stationCode: started.stationCode,
        date: started.date,
        exportStart: started.exportStart,
        exportEnd: started.exportEnd,
      },
    )
    return finished.result
  })
}

export async function fetchVendorVolumeTrend(
  payload: { imileToken: string; startDate: string; endDate: string },
  onProgress?: (progress: ExportProgress) => void,
): Promise<VendorVolumeTrendRawResult> {
  return enqueueExport(async () => {
    const started = await postJson<
      { ready: true; result: VendorVolumeTrendRawResult } | ({ ready: false; startDate: string; endDate: string } & ExportJob)
    >('/api/vendor-region-map/trend', payload)
    if (started.ready) return started.result
    const outFilePath = await pollExport(payload.imileToken, started, onProgress)
    const finished = await postJson<{ ready: true; result: VendorVolumeTrendRawResult }>(
      '/api/vendor-region-map/trend/finish',
      {
        imileToken: payload.imileToken,
        outFilePath,
        stationCode: started.stationCode,
        exportStart: started.exportStart,
        exportEnd: started.exportEnd,
        startDate: started.startDate,
        endDate: started.endDate,
      },
    )
    return finished.result
  })
}
