/** 同一 seq 是同一条时间线事件。后来的 rev 覆盖之前那条，旧 rev 丢掉。 */
export function upsertAgentRunEvent<T extends { seq: number; rev?: number }>(prev: T[], event: T): T[] {
  const index = prev.findIndex((item) => item.seq === event.seq)
  if (index === -1) return [...prev, event]
  if ((prev[index].rev ?? 1) > (event.rev ?? 1)) return prev
  const next = prev.slice()
  next[index] = event
  return next
}
