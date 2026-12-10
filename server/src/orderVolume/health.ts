/**
 * 商家健康度：区分「被慢慢减量」和周期波动。纯函数。
 * 以最近一个有完整数据的日子往前切 7 天一块（消掉星期几的差异）：
 * 近期 = 第 0~3 周；基线 = 第 8~11 周（故意隔开，避免基线跟着一起下滑）。
 * 阈值是起始值，需要用历史数据校准。
 */
export const HEALTH_WEEKS = 12
const RECENT = [0, 1, 2, 3]
const BASELINE = [8, 9, 10, 11]
/** 近 6 周里有 4 周低于基线才算持续下滑 */
const PERSIST_WINDOW = 6
const PERSIST_MIN = 4
/** 低于基线 10% 以上才算「低」 */
const DROP = 0.1
const MIN_VALID_WEEKS = 2
/** 基线日均不足 5 单的商家波动太大，不报警 */
const MIN_CLIENT_WEEKLY = 35
/** 基线周均 5 单以上的邮编才进流失清单；降到一半及以下算流失 */
const MIN_ZIP_WEEKLY = 5
const ZIP_LOST_RATIO = 0.5

export type HealthInputRow = { clientCode: string; clientName: string; zipCode: string; week: number; waybills: number }
export type HealthStatus = 'alert' | 'watch' | 'ok' | 'new' | 'small'
export type LostZip = { zipCode: string; baselineWeekly: number; recentWeekly: number }
export type ClientHealth = {
  clientCode: string
  clientName: string
  status: HealthStatus
  recentDaily: number
  baselineDaily: number
  /** 近期相对基线的变化率；基线为 0 时为 null */
  change: number | null
  lowWeeks: number
  consecutiveLow: number
  lostZips: LostZip[]
}

const STATUS_ORDER: HealthStatus[] = ['alert', 'watch', 'ok', 'new', 'small']
const sumWeeks = (weeks: number[], idx: number[]) => idx.reduce((n, i) => n + weeks[i], 0)
const round1 = (n: number) => Math.round(n * 10) / 10

/** validWeeks[i]：第 i 周 7 天是否全部站点都有数据。数据不够时返回 null。 */
export function buildHealth(rows: HealthInputRow[], validWeeks: boolean[]) {
  const recentIdx = RECENT.filter((i) => validWeeks[i])
  const baseIdx = BASELINE.filter((i) => validWeeks[i])
  if (recentIdx.length < MIN_VALID_WEEKS || baseIdx.length < MIN_VALID_WEEKS) return null

  const empty = () => new Array<number>(HEALTH_WEEKS).fill(0)
  const clients = new Map<string, { name: string; weeks: number[]; zips: Map<string, number[]> }>()
  for (const r of rows) {
    if (r.week < 0 || r.week >= HEALTH_WEEKS) continue
    let c = clients.get(r.clientCode)
    if (!c) clients.set(r.clientCode, (c = { name: r.clientName, weeks: empty(), zips: new Map() }))
    let z = c.zips.get(r.zipCode)
    if (!z) c.zips.set(r.zipCode, (z = empty()))
    c.weeks[r.week] += r.waybills
    z[r.week] += r.waybills
  }

  const weekly = (weeks: number[], idx: number[]) => sumWeeks(weeks, idx) / idx.length
  let totalRecent = 0
  let totalBase = 0
  const result: ClientHealth[] = []
  for (const [clientCode, c] of clients) {
    const recent = weekly(c.weeks, recentIdx)
    const base = weekly(c.weeks, baseIdx)
    totalRecent += recent
    totalBase += base
    const isLow = (i: number) => validWeeks[i] && c.weeks[i] < base * (1 - DROP)
    let lowWeeks = 0
    for (let i = 0; i < PERSIST_WINDOW; i++) if (isLow(i)) lowWeeks++
    let consecutiveLow = 0
    while (consecutiveLow < HEALTH_WEEKS && isLow(consecutiveLow)) consecutiveLow++
    const change = base > 0 ? recent / base - 1 : null

    let status: HealthStatus = 'ok'
    if (change === null) status = recent > 0 ? 'new' : 'small'
    else if (base < MIN_CLIENT_WEEKLY) status = 'small'
    else if (change <= -DROP && lowWeeks >= PERSIST_MIN) status = 'alert'
    else if (change <= -DROP || isLow(0)) status = 'watch'

    const lostZips = [...c.zips]
      .map(([zipCode, w]) => ({ zipCode, baselineWeekly: round1(weekly(w, baseIdx)), recentWeekly: round1(weekly(w, recentIdx)) }))
      .filter((z) => z.baselineWeekly >= MIN_ZIP_WEEKLY && z.recentWeekly <= z.baselineWeekly * ZIP_LOST_RATIO)
      .sort((a, b) => b.baselineWeekly - b.recentWeekly - (a.baselineWeekly - a.recentWeekly))

    result.push({
      clientCode,
      clientName: c.name,
      status,
      recentDaily: round1(recent / 7),
      baselineDaily: round1(base / 7),
      change,
      lowWeeks,
      consecutiveLow,
      lostZips,
    })
  }
  result.sort(
    (a, b) =>
      STATUS_ORDER.indexOf(a.status) - STATUS_ORDER.indexOf(b.status) ||
      b.baselineDaily - b.recentDaily - (a.baselineDaily - a.recentDaily),
  )
  return { totalChange: totalBase > 0 ? totalRecent / totalBase - 1 : null, clients: result }
}
