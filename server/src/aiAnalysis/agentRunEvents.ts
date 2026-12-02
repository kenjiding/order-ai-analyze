/**
 * 一次 run 的时间线。
 *
 * 一次性步骤直接追加。同一次长时间操作（一次导出的创建、轮询、下载）用同一个 activityId
 * 反复上报：时间线上始终只有这一条，label / progress 是当前状态，ticks 是历次明细。
 * 这样前端按活动渲染，而不是靠文案相似度把「正在轮询」折叠到一起。
 *
 * rev 在这条事件内容变化时 +1。SSE 不能只按数组下标追加——原地更新不会让数组变长。
 */

export type AgentRunTick = { at: string; label: string }

export type AgentRunEvent = {
  seq: number
  /** 内容每变一次 +1。缺省按 1 处理，兼容这次改动之前已经写进库的进度。 */
  rev: number
  at: string
  label: string
  activityId?: string
  /** 0 到 1。没有可靠总数时不带，前端就不画进度条。 */
  progress?: number
  ticks?: AgentRunTick[]
}

/** 字符串是一次性步骤；对象是某条活动的一次状态更新。 */
export type AgentRunNotice =
  | string
  | {
      activityId: string
      label: string
      progress?: number
    }

function nowIso(): string {
  return new Date().toISOString()
}

function readProgress(value: number | undefined): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  if (value < 0) return 0
  if (value > 1) return 1
  return value
}

function snapshotEvents(events: AgentRunEvent[]): AgentRunEvent[] {
  return events.map((event) => ({
    ...event,
    ...(event.ticks ? { ticks: event.ticks.map((tick) => ({ ...tick })) } : {}),
  }))
}

/**
 * worker 侧累积事件数组的小帮手：每次 emit 都把当前完整数组重新上报
 * （reportProgress 是整体替换，不是合并，所以这里要维护并传出完整数组）。
 * 传出的是快照，后续 emit 不能改到调用方已经拿到的那一份。
 */
export function createEventEmitter(
  reportProgress: (progress: { events: AgentRunEvent[] }) => Promise<void>,
): (notice: AgentRunNotice) => Promise<void> {
  const events: AgentRunEvent[] = []

  return async function emit(notice: AgentRunNotice): Promise<void> {
    if (typeof notice === 'string') {
      events.push({ seq: events.length, rev: 1, at: nowIso(), label: notice })
      await reportProgress({ events: snapshotEvents(events) })
      return
    }

    const at = nowIso()
    const progress = readProgress(notice.progress)
    const index = events.findIndex((event) => event.activityId === notice.activityId)
    if (index === -1) {
      const created: AgentRunEvent = {
        seq: events.length,
        rev: 1,
        at,
        label: notice.label,
        activityId: notice.activityId,
        ticks: [{ at, label: notice.label }],
        ...(progress === undefined ? {} : { progress }),
      }
      events.push(created)
    } else {
      const current = events[index]!
      // 文案和进度都没变就不再记一笔明细，但仍然上报：进度写库兼作任务心跳（见 updateJobProgress）。
      if (current.label !== notice.label || current.progress !== progress) {
        events[index] = {
          seq: current.seq,
          rev: current.rev + 1,
          at,
          label: notice.label,
          activityId: current.activityId,
          ticks: [...(current.ticks ?? []), { at, label: notice.label }],
          ...(progress === undefined ? {} : { progress }),
        }
      }
    }

    await reportProgress({ events: snapshotEvents(events) })
  }
}

/**
 * 这次轮询该下发的事件：新 seq，或同一 seq 的 rev 变了。
 * seenRev 会被推进；调用方拿着它跨多次轮询即可，不用再自己记「已经发到第几条」。
 */
export function takeUnsentEvents(seenRev: Map<number, number>, events: AgentRunEvent[]): AgentRunEvent[] {
  const pending: AgentRunEvent[] = []
  for (const event of events) {
    const rev = event.rev ?? 1
    if ((seenRev.get(event.seq) ?? 0) >= rev) continue
    pending.push(event)
    seenRev.set(event.seq, rev)
  }
  return pending
}
