import assert from 'node:assert/strict'
import test from 'node:test'
import { alignToToday, matchBomCity, parseBomXml } from './bomXmlForecast'

const XML = `<area aac="X" description="Adelaide" type="location" parent-aac="Y">
  <forecast-period index="0" start-time-local="2026-12-19T21:00:00+10:30"><text type="precis">Clear.</text><text type="probability_of_precipitation">0%</text></forecast-period>
  <forecast-period index="1" start-time-local="2026-12-20T00:00:00+10:30">
    <element type="air_temperature_minimum" units="Celsius">19</element>
    <element type="air_temperature_maximum" units="Celsius">35</element>
    <element type="precipitation_range" start-time-local="a">2 to 25 mm</element>
    <text type="precis">Showers. Storm.</text><text type="probability_of_precipitation">80%</text>
  </forecast-period></area>`

test('parseBomXml 解析温度/雨量/概率/文字', () => {
  const d = parseBomXml(XML, 'Adelaide')!
  assert.equal(d.length, 2)
  assert.equal(d[1].date, '2026-12-20T00:00:00Z')
  assert.equal(d[1].temp_max, 35)
  assert.equal(d[1].rain?.chance, 80)
  assert.deepEqual(d[1].rain?.amount, { min: 2, max: 25, units: 'mm' })
  assert.equal(d[1].icon_descriptor, 'showers. storm.')
  assert.equal(d[0].temp_max, null)
  assert.equal(parseBomXml(XML, 'Perth'), null)
})

test('matchBomCity 只匹配预设城市附近', () => {
  assert.equal(matchBomCity(-34.93, 138.6)?.name, 'Adelaide')
  assert.equal(matchBomCity(-35.28, 149.13)?.name, 'Canberra')
  assert.equal(matchBomCity(-12.46, 130.84), null) // Darwin 无预设 → 回退
})

test('alignToToday 跳过已过去的时段，按当地日期对齐', () => {
  const mk = (d: string) => ({ date: `${d}T00:00:00Z`, short_text: d })
  const days = [mk('2026-12-19'), mk('2026-12-20'), mk('2026-12-21'), mk('2026-12-22')]
  // 2026-12-19T14:00Z = 阿德莱德 12-20 00:30（已跨日）
  const r = alignToToday(days, 'Australia/Adelaide', new Date('2026-12-19T14:00:00Z'))!
  assert.deepEqual(r.map((d) => d.short_text), ['2026-12-20', '2026-12-21', '2026-12-22'])
  // 缺后天 → null 触发回退
  assert.equal(alignToToday(days.slice(0, 2), 'Australia/Adelaide', new Date('2026-12-19T14:00:00Z')), null)
})
