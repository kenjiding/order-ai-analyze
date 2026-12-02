import { useCallback, useEffect, useLayoutEffect, useRef, useState, type AnimationEvent as ReactAnimationEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { X } from 'lucide-react'
import {
  clampFloatFrame,
  moveFloatFrame,
  readStoredFloatFrame,
  resizeFloatFrame,
  type FloatFrame,
  type ResizeEdge,
  type Viewport,
} from './floatFrame'

const STORAGE_KEY = 'ai-analysis:float-frame'

const HANDLES: { edge: ResizeEdge; cursor: string; className: string }[] = [
  { edge: 'n', cursor: 'ns-resize', className: 'top-0 right-3 left-3 h-2 cursor-ns-resize' },
  { edge: 's', cursor: 'ns-resize', className: 'right-3 bottom-0 left-3 h-2 cursor-ns-resize' },
  { edge: 'e', cursor: 'ew-resize', className: 'top-3 right-0 bottom-3 w-2 cursor-ew-resize' },
  { edge: 'w', cursor: 'ew-resize', className: 'top-3 bottom-3 left-0 w-2 cursor-ew-resize' },
  { edge: 'ne', cursor: 'nesw-resize', className: 'top-0 right-0 z-[3] h-3 w-3 cursor-nesw-resize' },
  { edge: 'nw', cursor: 'nwse-resize', className: 'top-0 left-0 z-[3] h-3 w-3 cursor-nwse-resize' },
  { edge: 'se', cursor: 'nwse-resize', className: 'right-0 bottom-0 z-[3] h-3 w-3 cursor-nwse-resize' },
  { edge: 'sw', cursor: 'nesw-resize', className: 'bottom-0 left-0 z-[3] h-3 w-3 cursor-nesw-resize' },
]

function viewport(): Viewport {
  return { width: window.innerWidth, height: window.innerHeight }
}

function readFrame(): FloatFrame {
  try {
    return readStoredFloatFrame(localStorage.getItem(STORAGE_KEY), viewport())
  } catch {
    return readStoredFloatFrame(null, viewport())
  }
}

function writeFrame(frame: FloatFrame) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(frame))
  } catch {
    // 隐私模式写不进本地存储：本次拖动仍然有效，只是刷新后回到默认位置
  }
}

function applyFrame(el: HTMLElement, frame: FloatFrame) {
  el.style.left = `${frame.x}px`
  el.style.top = `${frame.y}px`
  el.style.width = `${frame.w}px`
  el.style.height = `${frame.h}px`
}

type Props = {
  open: boolean
  onClose: () => void
  headerExtra?: ReactNode
  children: ReactNode
}

/**
 * 非模态浮窗。拖动过程中的位置直接写到 DOM 上，分析流式更新触发的重渲染不会把窗口拽回去。
 * 松手后才写入 state 和 localStorage。
 * z-index 900：高于顶栏和侧栏，页面上的弹层仍盖在窗口上面。
 */
export function AiAnalysisFloatWindow({ open, onClose, headerExtra, children }: Props) {
  const [frame, setFrame] = useState(readFrame)
  const [mounted, setMounted] = useState(open)
  const [motion, setMotion] = useState<'enter' | 'leave' | 'idle'>(open ? 'enter' : 'idle')
  const frameRef = useRef(frame)
  const rootRef = useRef<HTMLDivElement>(null)
  const gestureRef = useRef(false)
  const shownRef = useRef(open)

  const setRoot = useCallback((el: HTMLDivElement | null) => {
    rootRef.current = el
    if (el) applyFrame(el, frameRef.current)
  }, [])

  useLayoutEffect(() => {
    frameRef.current = frame
    if (rootRef.current && !gestureRef.current) applyFrame(rootRef.current, frame)
  }, [frame])

  useEffect(() => {
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    if (open) {
      shownRef.current = true
      setMounted(true)
      setMotion(reduce ? 'idle' : 'enter')
      return
    }
    if (!shownRef.current) return
    if (reduce) {
      setMounted(false)
      setMotion('idle')
      return
    }
    setMotion('leave')
  }, [open])

  useEffect(() => {
    if (motion !== 'leave') return
    const timer = window.setTimeout(() => {
      setMounted(false)
      setMotion('idle')
    }, 420)
    return () => window.clearTimeout(timer)
  }, [motion])

  useEffect(() => {
    const onResize = () => {
      if (gestureRef.current) return
      const next = clampFloatFrame(frameRef.current, viewport())
      if (
        next.x === frameRef.current.x &&
        next.y === frameRef.current.y &&
        next.w === frameRef.current.w &&
        next.h === frameRef.current.h
      ) {
        return
      }
      frameRef.current = next
      setFrame(next)
      writeFrame(next)
    }
    window.addEventListener('resize', onResize)
    return () => {
      window.removeEventListener('resize', onResize)
      document.body.style.cursor = ''
      document.body.style.userSelect = ''
    }
  }, [])

  // ponytail: 只支持指针拖拽和改大小，键盘用户用关闭按钮。升级路径是在窗口上用方向键改宽高。
  function track(
    event: ReactPointerEvent<HTMLElement>,
    cursor: string,
    compute: (start: FloatFrame, dx: number, dy: number) => FloatFrame,
  ) {
    if (event.button !== 0) return
    const target = event.target
    if (target instanceof Element && target.closest('button, a, input, textarea')) return
    setMotion((current) => (current === 'enter' ? 'idle' : current))
    event.preventDefault()
    event.stopPropagation()

    const start = frameRef.current
    const originX = event.clientX
    const originY = event.clientY
    const el = event.currentTarget
    gestureRef.current = true
    rootRef.current?.setAttribute('data-gesture', '')
    document.body.style.cursor = cursor
    document.body.style.userSelect = 'none'
    try {
      el.setPointerCapture(event.pointerId)
    } catch {
      // 指针已经结束时 capture 会抛错，后面的 move/up 监听仍然能完成这次拖动
    }

    const move = (ev: PointerEvent) => {
      const next = compute(start, ev.clientX - originX, ev.clientY - originY)
      frameRef.current = next
      if (rootRef.current) applyFrame(rootRef.current, next)
    }
    const end = () => {
      el.removeEventListener('pointermove', move)
      el.removeEventListener('pointerup', end)
      el.removeEventListener('pointercancel', end)
      gestureRef.current = false
      rootRef.current?.removeAttribute('data-gesture')
      document.body.style.cursor = ''
      document.body.style.userSelect = ''
      const next = frameRef.current
      setFrame(next)
      writeFrame(next)
    }
    el.addEventListener('pointermove', move)
    el.addEventListener('pointerup', end)
    el.addEventListener('pointercancel', end)
  }

  function onMotionEnd(event: ReactAnimationEvent<HTMLDivElement>) {
    if (event.target !== event.currentTarget) return
    if (event.animationName === 'aic-open') setMotion('idle')
    if (event.animationName === 'aic-close') {
      setMounted(false)
      setMotion('idle')
    }
  }

  if (!mounted) return null

  const motionClass = motion === 'enter' ? 'aic-motion-enter' : motion === 'leave' ? 'aic-motion-leave' : ''

  return createPortal(
    <div
      ref={setRoot}
      onAnimationEnd={onMotionEnd}
      className={`group fixed z-[900] flex flex-col overflow-hidden rounded-xl border border-[var(--admin-line)] bg-white text-[var(--admin-text)] shadow-[0_12px_32px_rgba(34,50,71,0.14)] data-[gesture]:border-[#2f8f87] ${motionClass}`}
      role="dialog"
      aria-modal="false"
      aria-labelledby="aic-float-title"
    >
      <div
        className="relative flex h-[52px] shrink-0 cursor-grab touch-none select-none items-center gap-2 border-b border-[var(--admin-line)] bg-[#e1f5f1] pr-2 pl-4 group-data-[gesture]:cursor-grabbing"
        onPointerDown={(event) => track(event, 'grabbing', (start, dx, dy) => moveFloatFrame(start, dx, dy, viewport()))}
      >
        <span className="aic-motion-stub pointer-events-none absolute top-4 left-0 h-5 w-[3px] rounded-r-sm bg-[#2f8f87]" aria-hidden />
        <div id="aic-float-title" className="min-w-0 flex-1 truncate text-[15px] leading-5 font-medium">
          AI 数据分析
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {headerExtra}
          <button
            type="button"
            aria-label="关闭"
            onClick={onClose}
            className="flex h-9 w-9 items-center justify-center rounded-lg border border-[var(--admin-line)] bg-white text-[var(--admin-muted)] transition-colors hover:text-[var(--admin-text)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#1f6f68]"
          >
            <X className="h-4 w-4" aria-hidden />
          </button>
        </div>
      </div>
      <div className="aic-motion-body flex min-h-0 flex-1 flex-col">{children}</div>
      {HANDLES.map((handle) => (
        <div
          key={handle.edge}
          className={`absolute z-[2] touch-none ${handle.className}`}
          aria-hidden
          onPointerDown={(event) =>
            track(event, handle.cursor, (start, dx, dy) => resizeFloatFrame(start, dx, dy, handle.edge, viewport()))
          }
        />
      ))}
      <span className="pointer-events-none absolute right-1 bottom-1 z-[3] h-2 w-2 border-r-2 border-b-2 border-[var(--admin-muted)]" aria-hidden />
    </div>,
    document.body,
  )
}
