/** 浮窗几何。拖动和改大小都锚定没被拉动的那条边，避免缩到最小后窗口还在飘。 */

export type Viewport = { width: number; height: number }

export type FloatFrame = { x: number; y: number; w: number; h: number }

export type ResizeEdge = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw'

export const FLOAT_MIN_W = 360
export const FLOAT_MIN_H = 420
export const FLOAT_MARGIN = 16

function limits(viewport: Viewport) {
  const margin = FLOAT_MARGIN
  const innerW = Math.max(160, viewport.width - margin * 2)
  const innerH = Math.max(200, viewport.height - margin * 2)
  return {
    minX: margin,
    minY: margin,
    maxX: viewport.width - margin,
    maxY: viewport.height - margin,
    minW: Math.min(FLOAT_MIN_W, innerW),
    minH: Math.min(FLOAT_MIN_H, innerH),
    maxW: innerW,
    maxH: innerH,
  }
}

export function defaultFloatFrame(viewport: Viewport): FloatFrame {
  const box = limits(viewport)
  const w = Math.min(480, box.maxW)
  const h = Math.min(680, box.maxH)
  return clampFloatFrame({ x: box.maxX - w, y: Math.min(72, box.maxY - h), w, h }, viewport)
}

export function clampFloatFrame(frame: FloatFrame, viewport: Viewport): FloatFrame {
  const box = limits(viewport)
  const w = Math.min(Math.max(frame.w, box.minW), box.maxW)
  const h = Math.min(Math.max(frame.h, box.minH), box.maxH)
  const x = Math.min(Math.max(frame.x, box.minX), Math.max(box.minX, box.maxX - w))
  const y = Math.min(Math.max(frame.y, box.minY), Math.max(box.minY, box.maxY - h))
  return { x: Math.round(x), y: Math.round(y), w: Math.round(w), h: Math.round(h) }
}

export function moveFloatFrame(start: FloatFrame, dx: number, dy: number, viewport: Viewport): FloatFrame {
  return clampFloatFrame({ ...start, x: start.x + dx, y: start.y + dy }, viewport)
}

export function resizeFloatFrame(
  start: FloatFrame,
  dx: number,
  dy: number,
  edge: ResizeEdge,
  viewport: Viewport,
): FloatFrame {
  const box = limits(viewport)
  let left = start.x
  let top = start.y
  let right = start.x + start.w
  let bottom = start.y + start.h

  if (edge.includes('e')) right += dx
  if (edge.includes('w')) left += dx
  if (edge.includes('s')) bottom += dy
  if (edge.includes('n')) top += dy

  if (edge.includes('e')) right = Math.min(Math.max(right, left + box.minW), box.maxX)
  if (edge.includes('w')) left = Math.max(Math.min(left, right - box.minW), box.minX)
  if (edge.includes('s')) bottom = Math.min(Math.max(bottom, top + box.minH), box.maxY)
  if (edge.includes('n')) top = Math.max(Math.min(top, bottom - box.minH), box.minY)

  return {
    x: Math.round(left),
    y: Math.round(top),
    w: Math.round(right - left),
    h: Math.round(bottom - top),
  }
}

function isFrame(value: unknown): value is FloatFrame {
  if (!value || typeof value !== 'object') return false
  const record = value as Record<string, unknown>
  return ['x', 'y', 'w', 'h'].every((key) => typeof record[key] === 'number' && Number.isFinite(record[key]))
}

export function readStoredFloatFrame(raw: string | null, viewport: Viewport): FloatFrame {
  if (!raw) return defaultFloatFrame(viewport)
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!isFrame(parsed)) return defaultFloatFrame(viewport)
    return clampFloatFrame(parsed, viewport)
  } catch {
    return defaultFloatFrame(viewport)
  }
}
