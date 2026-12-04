import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Maximize2, X } from 'lucide-react'
import type { AiVisualization } from '../../../shared/aiAnalysis/visualization'
import { SANDBOX_STYLE_CSS, SANDBOX_LAYOUT_HELPER_JS } from '../../../shared/aiAnalysis/sandboxTheme'

/** 沙箱里的渲染函数既没收到 ai-viz-ready 也没报错（卡死/死循环），判定为失败，不会一直转圈 */
const READY_TIMEOUT_MS = 5000

/** G2 的 UMD 包比较大（~1MB），不直接打进应用主 bundle——只在真的要渲染可视化时按需拉一次，
 * 进程内缓存成 Promise，同一个会话多次可视化只拉一次。拿到的源码直接内联进 iframe 的 srcDoc，
 * 不用 <script src>：沙箱 iframe 没有 allow-same-origin，是个 opaque origin，CSP 的 'self' 概念
 * 对它不适用，内联成文本反而更简单可靠，不用纠结跨源规则。 */
let g2SourcePromise: Promise<string> | null = null
function loadG2Source(): Promise<string> {
  if (!g2SourcePromise) {
    g2SourcePromise = fetch('/vendor/g2.min.js').then((res) => {
      if (!res.ok) throw new Error(`加载 G2 失败：HTTP ${res.status}`)
      return res.text()
    })
    // 失败（比如一次性的网络抖动）不能把这个失败结果永久缓存住——不清空的话，本次会话里
    // 之后所有可视化都会一直复用这个已经失败的 Promise，永远没有机会重新拉取
    g2SourcePromise.catch(() => {
      g2SourcePromise = null
    })
  }
  return g2SourcePromise
}

/** 把 JSON 文本嵌进 <script> 标签前必须转义 "<"——浏览器的 HTML 解析器在 JS 解析之前就会扫描
 * </script>/<!-- 这类字符序列，业务自由文本字段（备注、地址等）完全可能恰好包含 "</script>" 这样
 * 的文本，不转义的话会把这个 <script> 标签提前截断，让紧跟着的文本被当成一段新的真实脚本执行。 */
function escapeForInlineScript(json: string): string {
  return json.replace(/</g, '\\u003c')
}

/**
 * 纯函数：拼出沙箱 iframe 的完整 HTML。模型只贡献 renderCode 这一段函数体，真实数据由这里
 * 直接 JSON.stringify 注入——renderCode 从生成那一刻起就没见过全量数据，这里也不会给它机会改。
 */
function buildSandboxHtml(g2Source: string, visualization: AiVisualization): string {
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:;">
<style>html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden}#root{width:100%;height:100%}${SANDBOX_STYLE_CSS}</style>
</head>
<body>
<div id="root"></div>
<script>${g2Source}</script>
<script>${SANDBOX_LAYOUT_HELPER_JS}</script>
<script>
window.addEventListener('error', function (e) {
  parent.postMessage({ type: 'ai-viz-error', message: String((e && e.error && e.error.message) || (e && e.message) || e) }, '*')
})
try {
  var data = ${escapeForInlineScript(JSON.stringify(visualization.data))}
  ;(function () {
${visualization.renderCode}
    render(document.getElementById('root'), data)
  })()
  parent.postMessage({ type: 'ai-viz-ready' }, '*')
} catch (e) {
  parent.postMessage({ type: 'ai-viz-error', message: String((e && e.message) || e) }, '*')
}
</script>
</body>
</html>`
}

function FallbackTable({ rows }: { rows: AiVisualization['fallbackRows'] }) {
  const columns = Object.keys(rows[0] ?? {})
  if (columns.length === 0) return null
  return (
    <div className="mt-2 overflow-x-auto">
      <table className="w-full border-collapse text-left text-[12px] leading-4">
        <thead>
          <tr>
            {columns.map((column) => (
              <th key={column} className="border-b border-[var(--admin-line)] bg-[var(--admin-bg)] px-2 py-2 font-medium text-[var(--admin-text)]">
                {column}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, index) => (
            <tr key={index}>
              {columns.map((column) => (
                <td key={column} className="border-b border-[var(--admin-line)] px-2 py-2 text-[var(--admin-text)] tabular-nums">
                  {row[column]}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

/** 放大查看的浮层：聊天气泡里的小图只有 260px 高，供应商一多、系列一多就挤成一团看不清——
 * 点右上角的放大按钮，用同一份 srcDoc 在一个大得多的浮层里再渲染一遍（沙箱里的渲染是纯函数、
 * 幂等，重新跑一次没有副作用），不需要重新请求数据或重新生成渲染代码。 */
function ExpandedOverlay({ srcDoc, onClose }: { srcDoc: string; onClose: () => void }) {
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [onClose])

  return createPortal(
    <div
      className="fixed inset-0 z-[1000] flex items-center justify-center bg-black/50 p-6"
      role="dialog"
      aria-modal="true"
      aria-label="放大查看图表"
      onClick={onClose}
    >
      <div
        className="flex h-[min(82vh,760px)] w-[min(92vw,1080px)] flex-col overflow-hidden rounded-xl bg-white shadow-[0_12px_32px_rgba(34,50,71,0.24)]"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex h-11 shrink-0 items-center justify-end border-b border-[var(--admin-line)] px-2">
          <button
            type="button"
            aria-label="关闭"
            onClick={onClose}
            className="flex h-8 w-8 items-center justify-center rounded-lg text-[var(--admin-muted)] transition-colors hover:text-[var(--admin-text)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
        <iframe sandbox="allow-scripts" srcDoc={srcDoc} title="AI 可视化（放大）" className="min-h-0 flex-1 bg-white" />
      </div>
    </div>,
    document.body,
  )
}

type Props = { visualization: AiVisualization }

/** assistant 消息里的可视化区块：沙箱 iframe 执行模型生成的渲染代码，失败/超时就降级成一个兜底表格——
 * 不会白屏，也不会让一次渲染失败挡住整条回复（见 AiAnalysisChatWidget.tsx 的使用处）。 */
export function AiVisualizationView({ visualization }: Props) {
  const [g2Source, setG2Source] = useState<string | null>(null)
  const [failed, setFailed] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const iframeRef = useRef<HTMLIFrameElement>(null)

  useEffect(() => {
    loadG2Source()
      .then(setG2Source)
      .catch(() => setFailed(true))
  }, [])

  useEffect(() => {
    if (!g2Source) return
    let ready = false
    function onMessage(e: MessageEvent) {
      if (e.source !== iframeRef.current?.contentWindow) return
      if (e.data?.type === 'ai-viz-ready') ready = true
      if (e.data?.type === 'ai-viz-error') {
        console.warn('[ai-analysis] 可视化渲染失败：', e.data.message)
        setFailed(true)
      }
    }
    window.addEventListener('message', onMessage)
    const timer = setTimeout(() => {
      if (!ready) setFailed(true)
    }, READY_TIMEOUT_MS)
    return () => {
      window.removeEventListener('message', onMessage)
      clearTimeout(timer)
    }
  }, [g2Source])

  if (failed) return <FallbackTable rows={visualization.fallbackRows} />
  if (!g2Source) return null

  const srcDoc = buildSandboxHtml(g2Source, visualization)

  return (
    <div className="relative mt-2">
      <iframe
        ref={iframeRef}
        className="h-[260px] w-full max-w-full rounded-lg border border-[var(--admin-line)] bg-white"
        sandbox="allow-scripts"
        srcDoc={srcDoc}
        title="AI 可视化"
      />
      <button
        type="button"
        aria-label="放大查看图表"
        onClick={() => setExpanded(true)}
        className="absolute top-1.5 right-1.5 flex h-7 w-7 items-center justify-center rounded-md border border-[var(--admin-line)] bg-white/90 text-[var(--admin-muted)] transition-colors hover:text-[var(--admin-text)]"
      >
        <Maximize2 className="h-3.5 w-3.5" />
      </button>
      {expanded && <ExpandedOverlay srcDoc={srcDoc} onClose={() => setExpanded(false)} />}
    </div>
  )
}
