/** 流水线级别的事件日志形状——不属于任何工具，开放式追加，不是预先穷举的几个阶段 */
export type AgentRunEvent = { seq: number; at: string; label: string }

/**
 * worker 侧累积事件数组的小帮手：每次 emit 都把新事件追加进去、整体重新上报
 * （reportProgress 是整体替换，不是合并，所以这里要维护并传出完整数组）。
 */
export function createEventEmitter(
  reportProgress: (progress: { events: AgentRunEvent[] }) => Promise<void>,
): (label: string) => Promise<void> {
  const events: AgentRunEvent[] = []
  return async function emit(label: string): Promise<void> {
    events.push({ seq: events.length, at: new Date().toISOString(), label })
    // 传出一份快照而不是内部可变数组的引用——调用方如果不立即同步序列化（比如先暂存再用），
    // 后续 emit 对内部数组的 push 不该污染它已经拿到的那一份
    await reportProgress({ events: [...events] })
  }
}
