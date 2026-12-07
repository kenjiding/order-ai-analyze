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

const WEEKDAY_NAMES = ['周一', '周二', '周三', '周四', '周五', '周六', '周日']

/**
 * "本周一~本周日 / 上周一~上周日"每天对应的绝对日期——给大模型当现成的查表用，不是让它自己心算
 * "今天星期几、所以上周四是哪天"。相对日期短语本身要不要理解成"上周四"还是"这周四"仍然要靠语言理解，
 * 但一旦确定了"是上周的周四"，具体那天是哪个日期必须是查表得到的，不能靠模型自己数星期——这类心算" +
 * 跨周边界（比如今天是周日，"本周一"到底是今天还是6天前）最容易出错，出错了却像是"查到了"一样有把握，
 * 比直接说不知道更危险（真实线上问题：用户问"上周星期4"，模型把它当成了"上周"整周 2026-11-26~12-02，
 * 而不是单独那一天）。
 */
export function buildRecentWeekdayTable(todayStr: string): string {
  const [y, m, d] = todayStr.split('-').map(Number)
  const todayMs = Date.UTC(y, m - 1, d)
  const isoWeekday = (new Date(todayMs).getUTCDay() + 6) % 7 // 0=周一...6=周日
  const thisMondayMs = todayMs - isoWeekday * 86_400_000
  const dateAt = (offsetDays: number) => new Date(thisMondayMs + offsetDays * 86_400_000).toISOString().slice(0, 10)
  const row = (weekLabel: string, mondayOffset: number) =>
    `${weekLabel}：` +
    WEEKDAY_NAMES.map((name, i) => {
      const dateStr = dateAt(mondayOffset + i)
      return `${name}${dateStr}${dateStr === todayStr ? '（今天）' : ''}`
    }).join('、')
  return [row('上周', -7), row('本周', 0)].join('\n')
}
