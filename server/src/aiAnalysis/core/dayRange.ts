/**
 * 天数区间（相对今天，今天记 0）→ iMile 库存类接口通用的 start/end 日期参数。
 * minDays 必填（"至少多少天"），maxDays 不传表示"大于等于 minDays 天"没有上限（start 留空）；
 * 传了就是一个闭区间，比如 3~6 天。longTailOrders/stagnantWaybill 两个能力共用同一套算法，
 * 不按各自的业务概念各写一份。
 */
export function computeDayRange(todayStr: string, minDays: number, maxDays?: number): { start: string; end: string } {
  const shiftDateStr = (baseDateStr: string, minusDays: number): string => {
    const [y, m, d] = baseDateStr.split('-').map(Number)
    const ms = Date.UTC(y, m - 1, d) - minusDays * 24 * 60 * 60 * 1000
    return new Date(ms).toISOString().slice(0, 10)
  }
  return {
    start: maxDays === undefined ? '' : shiftDateStr(todayStr, maxDays),
    end: shiftDateStr(todayStr, minDays),
  }
}
