import { Tooltip } from 'antd'
import { Sparkles } from 'lucide-react'
import { usePermission, PERMISSION_KEYS } from '../../hooks/usePermission'
import './aiAnalysisChat.css'

type Props = {
  onClick: () => void
}

/** 顶部 header 里的 AI 数据分析入口：点击打开 AiAnalysisChatWidget 面板 */
export function AiAnalysisHeaderButton({ onClick }: Props) {
  const allowed = usePermission(PERMISSION_KEYS.menuAiAnalysis)
  if (!allowed) return null

  return (
    <Tooltip title="AI 数据分析">
      <button type="button" aria-label="AI 数据分析" onClick={onClick} className="aic-entry-btn">
        <Sparkles className="h-4 w-4" />
        AI问答
      </button>
    </Tooltip>
  )
}
