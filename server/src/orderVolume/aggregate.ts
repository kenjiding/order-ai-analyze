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
