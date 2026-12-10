/** 导出明细行 → 按 (商家, 路由码, 邮编) 聚合；每行 = 一张运单，件数取 skuQty（缺失/非法按 1 件）。 */
export type OrderVolumeAggRow = {
  clientCode: string
  clientName: string
  routeCode: string
  zipCode: string
  city: string
  province: string
  waybillCount: number
  pieceCount: number
}

function pieces(raw: string | undefined): number {
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 1
}

export function aggregateOrderVolume(rows: Record<string, string>[]): OrderVolumeAggRow[] {
  const map = new Map<string, OrderVolumeAggRow>()
  for (const r of rows) {
    const clientCode = (r.clientCode ?? '').trim()
    const routeCode = (r.consigneeRouteCode ?? '').trim()
    const zipCode = (r.consigneeZipCode ?? '').trim()
    const key = `${clientCode}\u0000${routeCode}\u0000${zipCode}`
    const acc = map.get(key)
    if (acc) {
      acc.waybillCount += 1
      acc.pieceCount += pieces(r.skuQty)
      // 同组合下展示名取首个非空值
      if (!acc.clientName) acc.clientName = (r.clientName ?? '').trim()
      if (!acc.city) acc.city = (r.consigneeCity ?? '').trim()
      if (!acc.province) acc.province = (r.consigneeProvince ?? '').trim()
      continue
    }
    map.set(key, {
      clientCode,
      clientName: (r.clientName ?? '').trim(),
      routeCode,
      zipCode,
      city: (r.consigneeCity ?? '').trim(),
      province: (r.consigneeProvince ?? '').trim(),
      waybillCount: 1,
      pieceCount: pieces(r.skuQty),
    })
  }
  return [...map.values()]
}

/**
 * 多天导出按「创建时间」拆回各下单日。出现区间外/缺失的日期说明口径假设不成立，直接报错而不是丢行。
 */
export function splitByCreateDate(rows: Record<string, string>[], dates: string[]): Map<string, Record<string, string>[]> {
  const out = new Map(dates.map((d) => [d, [] as Record<string, string>[]]))
  for (const r of rows) {
    const bucket = out.get((r.createDate ?? '').trim().slice(0, 10))
    if (!bucket) throw new Error(`导出行的创建时间「${r.createDate ?? ''}」不在 ${dates[0]}~${dates.at(-1)} 内`)
    bucket.push(r)
  }
  return out
}
