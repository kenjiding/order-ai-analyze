import assert from 'node:assert/strict'
import { test } from 'node:test'
import { scanVolumeFatigueFactor } from './aggregates'

test('人均总扫描量不修正，扫得越多系数越高，并夹在 ±15%', () => {
  assert.equal(scanVolumeFatigueFactor(4000, 4000), 1)
  assert.equal(scanVolumeFatigueFactor(0, 4000), 1)
  assert.equal(scanVolumeFatigueFactor(4000, 0), 1)

  const light = scanVolumeFatigueFactor(1000, 4000)
  const heavy = scanVolumeFatigueFactor(8000, 4000)
  const extreme = scanVolumeFatigueFactor(40000, 4000)

  assert.ok(light < 1)
  assert.ok(heavy > 1)
  assert.ok(heavy > light)
  assert.ok(extreme <= 1.15)
  assert.ok(light >= 0.85)
  assert.equal(extreme, 1.15)
})
