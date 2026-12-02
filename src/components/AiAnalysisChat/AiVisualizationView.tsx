import { useEffect, useRef, useState } from 'react'
import { Table } from 'antd'
import type { AiVisualization } from '../../../shared/aiAnalysis/visualization'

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
<style>html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden}#root{width:100%;height:100%}</style>
</head>
<body>
<div id="root"></div>
<script>${g2Source}</script>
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
  const columns = Object.keys(rows[0] ?? {}).map((key) => ({ title: key, dataIndex: key, key }))
  return (
    <Table
      className="aic-viz-fallback-table"
      size="small"
      columns={columns}
      dataSource={rows.map((row, i) => ({ ...row, key: i }))}
      pagination={false}
    />
  )
}

type Props = { visualization: AiVisualization }

/** assistant 消息里的可视化区块：沙箱 iframe 执行模型生成的渲染代码，失败/超时就降级成一个兜底表格——
 * 不会白屏，也不会让一次渲染失败挡住整条回复（见 AiAnalysisChatWidget.tsx 的使用处）。 */
export function AiVisualizationView({ visualization }: Props) {
  const [g2Source, setG2Source] = useState<string | null>(null)
  const [failed, setFailed] = useState(false)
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

  return (
    <iframe
      ref={iframeRef}
      className="aic-viz-frame"
      sandbox="allow-scripts"
      srcDoc={buildSandboxHtml(g2Source, visualization)}
      title="AI 可视化"
    />
  )
}
