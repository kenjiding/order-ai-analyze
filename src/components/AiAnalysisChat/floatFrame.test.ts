import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  clampFloatFrame,
  defaultFloatFrame,
  moveFloatFrame,
  readStoredFloatFrame,
  resizeFloatFrame,
} from './floatFrame'

const view = { width: 1200, height: 800 }

test('default frame sits inside the viewport', () => {
  const frame = defaultFloatFrame(view)
  assert.equal(frame.w, 480)
  assert.equal(frame.h, 680)
  assert.ok(frame.x >= 16)
  assert.ok(frame.y >= 16)
  assert.ok(frame.x + frame.w <= 1184)
  assert.ok(frame.y + frame.h <= 784)
})

test('east resize stops at the viewport edge and keeps the left edge', () => {
  const next = resizeFloatFrame({ x: 700, y: 80, w: 440, h: 500 }, 200, 0, 'e', view)
  assert.equal(next.x, 700)
  assert.equal(next.x + next.w, 1184)
})

test('west resize keeps the right edge when width hits the minimum', () => {
  const next = resizeFloatFrame({ x: 700, y: 80, w: 440, h: 500 }, 200, 0, 'w', view)
  assert.equal(next.w, 360)
  assert.equal(next.x + next.w, 1140)
})

test('north resize keeps the bottom edge when height hits the minimum', () => {
  const next = resizeFloatFrame({ x: 200, y: 80, w: 440, h: 500 }, 0, 200, 'n', view)
  assert.equal(next.h, 420)
  assert.equal(next.y + next.h, 580)
})

test('southeast resize stops on both viewport edges', () => {
  const next = resizeFloatFrame({ x: 700, y: 200, w: 400, h: 500 }, 500, 500, 'se', view)
  assert.equal(next.x, 700)
  assert.equal(next.y, 200)
  assert.equal(next.x + next.w, 1184)
  assert.equal(next.y + next.h, 784)
})

test('move clamps to the margin', () => {
  const next = moveFloatFrame({ x: 100, y: 100, w: 480, h: 500 }, -500, -500, view)
  assert.equal(next.x, 16)
  assert.equal(next.y, 16)
  assert.equal(next.w, 480)
  assert.equal(next.h, 500)
})

test('a stored frame outside the viewport is pulled back', () => {
  const next = readStoredFloatFrame(JSON.stringify({ x: 4000, y: -200, w: 9000, h: 100 }), view)
  assert.equal(next.w, 1168)
  assert.equal(next.h, 420)
  assert.equal(next.x, 16)
  assert.equal(next.y, 16)
})

test('invalid storage falls back to the default frame', () => {
  assert.deepEqual(readStoredFloatFrame('nope', view), defaultFloatFrame(view))
  assert.deepEqual(readStoredFloatFrame(null, view), defaultFloatFrame(view))
})

test('a short viewport keeps the default frame inside', () => {
  const small = { width: 390, height: 500 }
  const frame = defaultFloatFrame(small)
  assert.ok(frame.x >= 16)
  assert.ok(frame.y >= 16)
  assert.ok(frame.x + frame.w <= 374)
  assert.ok(frame.y + frame.h <= 484)
  assert.ok(frame.w <= 358)
  assert.ok(frame.h <= 468)
})

test('clamp keeps a frame that is already valid', () => {
  const frame = { x: 40, y: 80, w: 480, h: 500 }
  assert.deepEqual(clampFloatFrame(frame, view), frame)
})
