import { Sparkles } from 'lucide-react'
import { usePermission, PERMISSION_KEYS } from '../../hooks/usePermission'

type Props = {
  onClick: () => void
}

/** 顶部 header 里的 AI 数据分析入口：点击打开可拖动的对话浮窗 */
export function AiAnalysisHeaderButton({ onClick }: Props) {
  const allowed = usePermission(PERMISSION_KEYS.menuAiAnalysis)
  if (!allowed) return null

  return (
    <button
      type="button"
      aria-label="AI 数据分析"
      onClick={onClick}
      className="inline-flex h-9 shrink-0 items-center gap-1.5 rounded-lg bg-[#1f6f68] px-3 text-[13px] leading-5 font-medium whitespace-nowrap text-white transition-colors hover:bg-[#185e58] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#1f6f68] active:scale-[0.98] motion-reduce:active:scale-100"
    >
      <Sparkles className="h-4 w-4" aria-hidden />
      AI问答
    </button>
  )
}
