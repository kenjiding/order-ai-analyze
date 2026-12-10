/** 纯日期计算：哪些期是「完整」的。只有完整的期才能互相比较。 */
import type { TrendGrain } from './repository'

const DAY_MS = 86_400_000
const ms = (d: string) => Date.parse(`${d}T00:00:00Z`)
const iso = (t: number) => new Date(t).toISOString().slice(0, 10)

export const addDays = (d: string, n: number) => iso(ms(d) + n * DAY_MS)

export function listDates(start: string, end: string): string[] {
  const out: string[] = []
  for (let t = ms(start); t <= ms(end); t += DAY_MS) out.push(iso(t))
  return out
}

/** 与 SQL date_trunc 一致：周从周一起，月从 1 号起 */
export function periodOf(date: string, grain: TrendGrain): string {
  if (grain === 'day') return date
  if (grain === 'month') return `${date.slice(0, 7)}-01`
  return addDays(date, -((new Date(ms(date)).getUTCDay() + 6) % 7))
}

/**
 * 区间内可展示的期。一期里只要有一天落在区间外、或没有全部站点的数据，整期剔除——
 * 否则半周/缺一天的汇总看起来就像暴跌。
 */
export function completePeriods(grain: TrendGrain, start: string, end: string, complete: Set<string>) {
  const periods: string[] = []
  const excluded: string[] = []
  for (const period of new Set(listDates(start, end).map((d) => periodOf(d, grain)))) {
    let last = period
    if (grain === 'week') last = addDays(period, 6)
    if (grain === 'month') last = iso(Date.UTC(Number(period.slice(0, 4)), Number(period.slice(5, 7)), 0))
    const full = period >= start && last <= end && listDates(period, last).every((d) => complete.has(d))
    ;(full ? periods : excluded).push(period)
  }
  return { periods, excluded, missingDates: listDates(start, end).filter((d) => !complete.has(d)) }
}

/** 升序日期（可不连续）分批：每批的首尾跨度不超过 span 天，一批对应一次导出 */
export function chunkBySpan(dates: string[], span: number): string[][] {
  const out: string[][] = []
  for (const d of dates) {
    const cur = out[out.length - 1]
    if (cur && d <= addDays(cur[0], span - 1)) cur.push(d)
    else out.push([d])
  }
  return out
}
