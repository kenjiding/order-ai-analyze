import { envFirst, envFirstOr, sleep } from '../imile/shared'
import { encodeGeohash } from './geohash'
import { fetchBomXmlForecast } from './bomXmlForecast'
import type { BomDailyForecast } from './types'

// 优先用 BOM 官方 XML（bomXmlForecast.ts，仅预设城市）；取不到或坐标不在预设城市附近时
// 回退 Open-Meteo（免费、无需 key，模型预报）。BOM 的 api.weather.bom.gov.au 已 403，不再使用。
// 两条路径都映射成 BomDailyForecast 结构，下游不变。
const DEFAULT_BASE = 'https://api.open-meteo.com/v1'
const DEFAULT_TIMEOUT_MS = 8000
const DEFAULT_CACHE_TTL_MS = 30 * 60 * 1000
const MAX_ATTEMPTS = 3
const RETRY_DELAY_MS = 500

type CacheEntry = { data: BomDailyForecast[]; expireAt: number }
const cache = new Map<string, CacheEntry>()

function ttlMs(): number {
  const raw = envFirst('WEATHER_CACHE_TTL_MS')
  const n = raw ? Number(raw) : NaN
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_CACHE_TTL_MS
}

function timeoutMs(): number {
  const raw = envFirst('WEATHER_FETCH_TIMEOUT_MS')
  const n = raw ? Number(raw) : NaN
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_TIMEOUT_MS
}

const LABEL = '[weather/bom]'

type OpenMeteoDaily = {
  time?: string[]
  weather_code?: (number | null)[]
  temperature_2m_max?: (number | null)[]
  temperature_2m_min?: (number | null)[]
  precipitation_probability_max?: (number | null)[]
  precipitation_sum?: (number | null)[]
  wind_gusts_10m_max?: (number | null)[]
}

/** WMO 天气码 → 下游 assessImpact 识别的 icon_descriptor + 展示文案 */
function wmoToIcon(code: number): { icon: string; text: string } {
  if (code <= 1) return { icon: 'sunny', text: 'Sunny' }
  if (code <= 3) return { icon: 'cloudy', text: 'Cloudy' }
  if (code === 45 || code === 48) return { icon: 'fog', text: 'Fog' }
  if (code >= 51 && code <= 57) return { icon: 'shower', text: 'Drizzle' }
  if (code === 65 || code === 67) return { icon: 'heavy_rain', text: 'Heavy rain' }
  if (code >= 61 && code <= 67) return { icon: 'rain', text: 'Rain' }
  if (code >= 71 && code <= 77) return { icon: 'snow', text: 'Snow' }
  if (code === 82) return { icon: 'heavy_shower', text: 'Heavy showers' }
  if (code >= 80 && code <= 82) return { icon: 'shower', text: 'Showers' }
  if (code === 85 || code === 86) return { icon: 'snow', text: 'Snow showers' }
  if (code === 96 || code === 99) return { icon: 'hail', text: 'Thunderstorm with hail' }
  if (code === 95) return { icon: 'storm', text: 'Thunderstorm' }
  return { icon: '', text: '' }
}

// 阵风 ≥ 60km/h 视为大风（仅在天气码无更严重现象时生效，见下）
const WINDY_GUST_KMH = 60

function toBomDaily(d: OpenMeteoDaily): BomDailyForecast[] {
  const times = d.time ?? []
  return times.map((t, i) => {
    let { icon, text } = wmoToIcon(d.weather_code?.[i] ?? 0)
    if ((d.wind_gusts_10m_max?.[i] ?? 0) >= WINDY_GUST_KMH && !/rain|shower|storm|hail|snow|fog/.test(icon)) {
      icon = 'windy'
      text = 'Windy'
    }
    return {
      date: `${t}T00:00:00Z`, // 仅用于取星期；澳洲各时区同一天
      rain: {
        chance: d.precipitation_probability_max?.[i] ?? null,
        amount: { min: 0, max: d.precipitation_sum?.[i] ?? null, units: 'mm' },
      },
      icon_descriptor: icon,
      short_text: text,
      temp_min: d.temperature_2m_min?.[i] ?? null,
      temp_max: d.temperature_2m_max?.[i] ?? null,
    }
  })
}

/** 单次请求：成功返回预报；'retry'=可重试（超时/网络/5xx）；null=不可重试（4xx/坏 JSON） */
async function fetchOnce(url: string, key: string): Promise<BomDailyForecast[] | 'retry' | null> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs())
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    })
    if (!res.ok) {
      // 5xx 可重试；4xx（如坐标非法）重试无益
      console.warn(`${LABEL} 请求失败 status=${res.status} key=${key}`)
      return res.status >= 500 ? 'retry' : null
    }
    const json = (await res.json().catch(() => null)) as { daily?: OpenMeteoDaily } | null
    if (!Array.isArray(json?.daily?.time)) {
      console.warn(`${LABEL} 响应无 daily.time 数组 key=${key}`)
      return null
    }
    return toBomDaily(json.daily)
  } catch (err) {
    const reason = err instanceof Error && err.name === 'AbortError' ? '超时' : String(err)
    console.warn(`${LABEL} 请求异常 key=${key}: ${reason}`)
    return 'retry'
  } finally {
    clearTimeout(timer)
  }
}

/** Open-Meteo 回退路径：对瞬时失败（超时/网络/5xx）自动重试，最终失败返回 null */
async function fetchOpenMeteoForecast(
  lat: number,
  lng: number,
): Promise<BomDailyForecast[] | null> {
  // 缓存键仍按 geohash 6 位（约 1km），同一站点共享
  const geohash = encodeGeohash(lat, lng, 6)

  const cached = cache.get(geohash)
  if (cached && cached.expireAt > Date.now()) return cached.data

  const base = envFirstOr(['WEATHER_API_BASE'], DEFAULT_BASE).replace(/\/$/, '')
  const url =
    `${base}/forecast?latitude=${lat}&longitude=${lng}&timezone=auto&forecast_days=3` +
    '&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max,precipitation_sum,wind_gusts_10m_max'

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    const result = await fetchOnce(url, geohash)
    if (Array.isArray(result)) {
      cache.set(geohash, { data: result, expireAt: Date.now() + ttlMs() })
      return result
    }
    if (result === null) return null // 不可重试
    if (attempt < MAX_ATTEMPTS) {
      console.warn(`${LABEL} 第 ${attempt}/${MAX_ATTEMPTS} 次失败，${RETRY_DELAY_MS}ms 后重试 geohash=${geohash}`)
      await sleep(RETRY_DELAY_MS)
    }
  }
  console.warn(`${LABEL} 重试 ${MAX_ATTEMPTS} 次仍失败 geohash=${geohash}`)
  return null
}

/**
 * 获取指定坐标的每日预报（data[0]=今天，data[1]=明天，data[2]=后天…）。
 * BOM 官方 XML 优先，失败回退 Open-Meteo；天气是增强信息，全部失败返回 null，不得阻断主推送。
 */
export async function fetchBomDailyForecast(
  lat: number,
  lng: number,
): Promise<BomDailyForecast[] | null> {
  const bom = await fetchBomXmlForecast(lat, lng)
  if (bom) return bom
  return fetchOpenMeteoForecast(lat, lng)
}
