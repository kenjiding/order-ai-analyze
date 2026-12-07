import assert from 'node:assert/strict'
import test from 'node:test'
import { buildRecentWeekdayTable, computeDayRange } from './dayRange'

test('computeDayRange: 只给 minDays（>=N天）→ start 为空，end 是 N 天前', () => {
  assert.deepEqual(computeDayRange('2026-11-30', 15), { start: '', end: '2026-11-15' })
})

test('computeDayRange: minDays+maxDays（闭区间）→ start 是 maxDays 天前，end 是 minDays 天前', () => {
  assert.deepEqual(computeDayRange('2026-11-30', 3, 6), { start: '2026-11-24', end: '2026-11-27' })
})

test('computeDayRange: minDays=0 → end 就是今天', () => {
  assert.deepEqual(computeDayRange('2026-11-30', 0), { start: '', end: '2026-11-30' })
})

/**
 * 真实线上问题复现：今天 2026-12-06 是周日，用户问"上周星期4"，模型把它心算成了整个
 * 2026-11-26~2026-12-02（一整周），而"上周四"真正对应的那一天是 2026-11-26——这张表要让模型
 * 直接查出"上周四=2026-11-26"这一个日期，而不是自己数"今天周日、往前数三天是周四、再往前推一周"。
 */
test('buildRecentWeekdayTable：今天是周日时，上周四查到的是单独那一天，不是一整周', () => {
  const table = buildRecentWeekdayTable('2026-12-06')
  assert.match(table, /上周：周一2026-11-23、周二2026-11-24、周三2026-11-25、周四2026-11-26、周五2026-11-27、周六2026-11-28、周日2026-11-29/)
  assert.match(table, /本周：周一2026-11-30、周二2026-12-01、周三2026-12-02、周四2026-12-03、周五2026-12-04、周六2026-12-05、周日2026-12-06（今天）/)
})

test('buildRecentWeekdayTable：今天是周三时，本周一在今天之前、本周日在今天之后', () => {
  const table = buildRecentWeekdayTable('2026-11-25')
  assert.match(table, /本周：周一2026-11-23、.*周三2026-11-25（今天）.*周日2026-11-29/)
})
