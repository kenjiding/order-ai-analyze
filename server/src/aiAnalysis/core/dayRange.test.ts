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
  assert.match(table, /上周：周一\(周1\/星期1\)2026-11-23、.*周四\(周4\/星期4\)2026-11-26、.*周日\(周7\/星期7\/星期天\/周天\)2026-11-29/)
  assert.match(table, /本周：周一\(周1\/星期1\)2026-11-30、周二\(周2\/星期2\)2026-12-01、.*周日\(周7\/星期7\/星期天\/周天\)2026-12-06（今天）/)
})

test('buildRecentWeekdayTable：今天是周三时，本周一在今天之前、本周日在今天之后', () => {
  const table = buildRecentWeekdayTable('2026-11-25')
  assert.match(table, /本周：周一\(周1\/星期1\)2026-11-23、.*周三\(周3\/星期3\)2026-11-25（今天）.*2026-11-29/)
})

// 真实线上问题：「上周1」被模型读成"上周的1号"，填成了 12-01（上周二）。周表必须带数字别名，提示词必须声明数字是星期几
test('周表带数字别名，系统提示声明"周1"是星期几不是几号', async () => {
  const { buildOrchestratorSystemPrompt } = await import('./orchestrator')
  const prompt = buildOrchestratorSystemPrompt([])
  assert.match(prompt, /周一\(周1\/星期1\)\d{4}-\d{2}-\d{2}/)
  assert.match(prompt, /周1=周一.*不是几号/)
})
