import { test } from 'node:test'
import assert from 'node:assert/strict'
import { foldTopN, OTHER_KEY, type TrendPoint } from './repository'

const p = (period: string, key: string, waybills: number): TrendPoint => ({ period, key, label: key, waybills, pieces: waybills })

test('TopN 之外并入「其他」，同期合并；序列按合计降序', () => {
  const r = foldTopN(
    [p('2026-12-01', 'A', 10), p('2026-12-01', 'B', 5), p('2026-12-01', 'C', 1), p('2026-12-02', 'A', 7), p('2026-12-02', 'C', 2), p('2026-12-02', 'D', 3)],
    1,
  )
  assert.deepEqual(r.series.map((s) => [s.key, s.waybills]), [['A', 17], [OTHER_KEY, 11]])
  const other = r.points.filter((x) => x.key === OTHER_KEY)
  assert.deepEqual(other.map((x) => [x.period, x.waybills]), [['2026-12-01', 6], ['2026-12-02', 5]])
})

test('维度数不超过 TopN 时没有「其他」', () => {
  const r = foldTopN([p('2026-12-01', 'A', 1)], 5)
  assert.equal(r.series.length, 1)
})
