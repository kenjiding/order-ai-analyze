import { envFirst, sleep } from '../imile/shared'
import type { BomDailyForecast } from './types'

// BOM 官方公开的按州预报 XML 产品（api.weather.bom.gov.au 无授权且已 403）。
const BOM_XML_BASE = 'https://reg.bom.gov.au/fwo'
const TIMEOUT_MS = 10000
const MAX_ATTEMPTS = 3
const RETRY_DELAY_MS = 500
const CACHE_TTL_MS = 30 * 60 * 1000 // BOM 每天仅 4–5 次发布，30 分钟足够
const LABEL = '[weather/bom-xml]'
// 预设城市坐标落在该半径内才用 BOM；其它坐标回退 Open-Meteo
const MAX_MATCH_KM = 60

/** 预设城市 → 所在州的 XML 文件 + XML 里的地点名（与前端 weatherLocations.ts 对应） */
const BOM_CITIES = [
  { name: 'Adelaide', tz: 'Australia/Adelaide', file: 'IDS10044', lat: -34.9285, lng: 138.6007 },
  { name: 'Melbourne', tz: 'Australia/Melbourne', file: 'IDV10450', lat: -37.8136, lng: 144.9631 },
  { name: 'Sydney', tz: 'Australia/Sydney', file: 'IDN11060', lat: -33.8688, lng: 151.2093 },
  { name: 'Canberra', tz: 'Australia/Sydney', file: 'IDN11060', lat: -35.2809, lng: 149.13 },
  { name: 'Perth', tz: 'Australia/Perth', file: 'IDW14199', lat: -31.9523, lng: 115.8613 },
  { name: 'Brisbane', tz: 'Australia/Brisbane', file: 'IDQ11295', lat: -27.4698, lng: 153.0251 },
] as const

function distanceKm(aLat: number, aLng: number, bLat: number, bLng: number): number {
  const rad = Math.PI / 180
  const dLat = (bLat - aLat) * rad
  const dLng = (bLng - aLng) * rad
  const h =
    Math.sin(dLat / 2) ** 2 + Math.cos(aLat * rad) * Math.cos(bLat * rad) * Math.sin(dLng / 2) ** 2
  return 12742 * Math.asin(Math.sqrt(h))
}

export function matchBomCity(lat: number, lng: number): (typeof BOM_CITIES)[number] | null {
  let best: (typeof BOM_CITIES)[number] | null = null
  let bestKm = Infinity
  for (const c of BOM_CITIES) {
    const km = distanceKm(lat, lng, c.lat, c.lng)
    if (km < bestKm) {
      best = c
      bestKm = km
    }
  }
  return best && bestKm <= MAX_MATCH_KM ? best : null
}

const attr = (block: string, name: string) => block.match(new RegExp(`${name}="([^"]*)"`))?.[1]
const num = (s: string | undefined) => (s != null && Number.isFinite(Number(s)) ? Number(s) : null)

/**
 * 从州 XML 中取指定地点的各时段预报（按 start-time-local 的日期，不保证 index0 是今天，见 alignToToday）。
 * precis 文本（"Showers. Storm." / "Very windy."）直接作为 icon_descriptor，
 * 下游 assessImpact 的 storm/shower/wind 正则可直接命中。
 */
export function parseBomXml(xml: string, location: string): BomDailyForecast[] | null {
  const areaRe = new RegExp(`<area [^>]*description="${location}"[^>]*type="location"[^>]*>([\\s\\S]*?)</area>`)
  const area = xml.match(areaRe)?.[1]
  if (!area) return null
  const days: BomDailyForecast[] = []
  for (const m of area.matchAll(/<forecast-period ([^>]*)>([\s\S]*?)<\/forecast-period>/g)) {
    const [, head, body] = m
    const localDate = attr(head, 'start-time-local')?.slice(0, 10)
    if (!localDate) continue
    const el = (type: string) => body.match(new RegExp(`<element type="${type}"[^>]*>([^<]*)<`))?.[1]
    const txt = (type: string) => body.match(new RegExp(`<text type="${type}">([^<]*)<`))?.[1]?.trim()
    const range = el('precipitation_range')?.match(/(\d+(?:\.\d+)?) to (\d+(?:\.\d+)?) mm/)
    const precis = txt('precis') ?? ''
    days.push({
      date: `${localDate}T00:00:00Z`, // 仅用于取星期；澳洲各时区同一天
      rain: {
        chance: num(txt('probability_of_precipitation')?.replace('%', '')),
        amount: range ? { min: Number(range[1]), max: Number(range[2]), units: 'mm' } : null,
      },
      icon_descriptor: precis.toLowerCase(),
      short_text: precis,
      temp_min: num(el('air_temperature_minimum')),
      temp_max: num(el('air_temperature_maximum')),
    })
  }
  return days.length ? days : null
}

/**
 * 对齐成下游约定的 [今天, 明天, 后天]（按城市当地日期）。XML 在晚间发布后 index0 可能是已过去的昨天，
 * 不能按下标取。明天/后天缺失返回 null（由调用方回退），今天缺失用空桩占位（下游不读 [0]）。
 */
export function alignToToday(days: BomDailyForecast[], tz: string, now = new Date()): BomDailyForecast[] | null {
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(now) // YYYY-MM-DD
  const dateAt = (offset: number) => new Date(Date.parse(`${today}T00:00:00Z`) + offset * 86400000).toISOString().slice(0, 10)
  const out = [0, 1, 2].map((i) => days.find((d) => d.date.startsWith(dateAt(i))))
  if (!out[1] || !out[2]) return null
  return [out[0] ?? { date: `${dateAt(0)}T00:00:00Z` }, out[1], out[2]]
}

const xmlCache = new Map<string, { xml: string; expireAt: number }>()

async function fetchXml(file: string): Promise<string | null> {
  const cached = xmlCache.get(file)
  if (cached && cached.expireAt > Date.now()) return cached.xml
  const base = (envFirst('BOM_XML_BASE') ?? BOM_XML_BASE).replace(/\/$/, '')
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS)
    try {
      const res = await fetch(`${base}/${file}.xml`, { signal: controller.signal })
      if (res.ok) {
        const xml = await res.text()
        xmlCache.set(file, { xml, expireAt: Date.now() + CACHE_TTL_MS })
        return xml
      }
      console.warn(`${LABEL} 请求失败 status=${res.status} file=${file}`)
      if (res.status < 500) return null
    } catch (err) {
      console.warn(`${LABEL} 请求异常 file=${file}: ${err instanceof Error ? err.name : String(err)}`)
    } finally {
      clearTimeout(timer)
    }
    if (attempt < MAX_ATTEMPTS) await sleep(RETRY_DELAY_MS)
  }
  return null
}

/** 坐标命中预设城市时取 BOM 官方预报；未命中或失败返回 null，由调用方回退 */
export async function fetchBomXmlForecast(lat: number, lng: number): Promise<BomDailyForecast[] | null> {
  const city = matchBomCity(lat, lng)
  if (!city) return null
  const xml = await fetchXml(city.file)
  const parsed = xml ? parseBomXml(xml, city.name) : null
  const days = parsed && alignToToday(parsed, city.tz)
  if (xml && !days) console.warn(`${LABEL} XML 中无 ${city.name} 的明天/后天预报`)
  return days
}
