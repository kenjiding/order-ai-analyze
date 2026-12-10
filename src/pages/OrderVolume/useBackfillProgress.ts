import { useCallback, useEffect, useRef, useState } from 'react'
import { fetchBackfillStatus, type BackfillJob } from './orderVolumeApi'

const isActive = (j: BackfillJob) => j.status === 'pending' || j.status === 'running'

/**
 * 轮询补数任务进度。挂载时查一次（刷新页面后能接着显示），有任务在跑就每 3 秒查一次，
 * 全部结束时回调一次结果。
 */
export function useBackfillProgress(onFinished: (jobs: BackfillJob[]) => void) {
  const [jobs, setJobs] = useState<BackfillJob[]>([])
  const [round, setRound] = useState(0)
  const idsRef = useRef<string[]>([])
  const onFinishedRef = useRef(onFinished)
  useEffect(() => {
    onFinishedRef.current = onFinished
  })

  useEffect(() => {
    let stopped = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const tick = async () => {
      try {
        const list = await fetchBackfillStatus(idsRef.current)
        if (stopped) return
        const running = list.some(isActive)
        idsRef.current = running ? list.map((j) => j.id) : []
        setJobs(running ? list : [])
        if (running) timer = setTimeout(tick, 3000)
        else if (list.length) onFinishedRef.current(list)
      } catch {
        // 进度查询失败不影响任务本身，稍后再查
        if (!stopped) timer = setTimeout(tick, 10_000)
      }
    }
    void tick()
    return () => {
      stopped = true
      clearTimeout(timer)
    }
  }, [round])

  const watch = useCallback((ids: string[]) => {
    idsRef.current = [...new Set([...idsRef.current, ...ids])]
    setRound((n) => n + 1)
  }, [])

  const total = jobs.reduce((n, j) => n + j.totalSteps, 0)
  const step = jobs.reduce((n, j) => n + j.step, 0)
  // 按任务平均：排队中的任务还不知道自己有多少天
  const percent = jobs.length
    ? Math.floor((jobs.reduce((n, j) => n + (isActive(j) ? (j.totalSteps ? j.step / j.totalSteps : 0) : 1), 0) / jobs.length) * 100)
    : 0
  const current = jobs.find((j) => j.status === 'running')

  return {
    active: jobs.length > 0,
    percent,
    daysText: total ? `${step}/${total} 天` : '',
    label: current ? current.label : '排队中，等待后台执行',
    watch,
  }
}
