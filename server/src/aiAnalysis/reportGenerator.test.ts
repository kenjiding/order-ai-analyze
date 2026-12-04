import assert from 'node:assert/strict'
import test from 'node:test'
import { composeFinalReport } from './reportGenerator'

/**
 * 只测 entries 为空这条早退分支——这条分支在调 LLM 之前就返回，不碰网络、不需要 DEEPSEEK_API_KEY。
 * 真实反馈踩过的坑：export_dataset 不往 collected 塞数据，一次提问如果只做了"导出"这一件事
 * （比如"帮我导出这些数据"，数据集来自更早的对话），entries 确实是空的，但不代表"没查到数据"——
 * 已经导出成功了，不能让这条硬编码兜底文案盖过去。
 */

test('composeFinalReport：entries 为空且没有导出，按原来的兜底文案', async () => {
  const report = await composeFinalReport([], '随便问个问题')
  assert.equal(report, '没有查到任何可用于回答这个问题的数据。')
})

test('composeFinalReport：entries 为空但有导出，必须明确说已经导出成功，不能说没查到数据', async () => {
  const report = await composeFinalReport([], '帮我导出这些数据', false, false, { filename: 'GG137不达标.csv', rowCount: 99 })
  assert.match(report, /导出/)
  assert.match(report, /GG137不达标\.csv/)
  assert.match(report, /99/)
  assert.doesNotMatch(report, /没有查到/)
})

/**
 * 真实反馈踩过的坑：用户要导出，export_dataset 实际失败/没调用成功，entries 又是空的——
 * 这条早退分支必须如实报错，不能说"没有查到数据"，更不能凭空说"已经导出好了"。
 */
test('composeFinalReport：entries 为空且导出失败，必须如实报出失败原因，不能假装导出成功', async () => {
  const report = await composeFinalReport([], '帮我导出这些数据', false, false, undefined, '数据集已过期或不存在，请先重新调用对应的数据源获取数据')
  assert.match(report, /导出失败/)
  assert.match(report, /数据集已过期/)
  assert.doesNotMatch(report, /没有查到/)
  assert.doesNotMatch(report, /已经导出好/)
})
