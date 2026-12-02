/**
 * AI 对话里一次"可视化"的产出：渲染代码由模型生成，真实数据由后端直接注入，模型从未见过全量数据——
 * 跟 codeGenReducer 对计算类任务的做法同构（见 server/src/aiAnalysis/codeGenReducer.ts），
 * 只是执行环境从 Node vm 换成浏览器 iframe 沙箱（见 src/components/AiAnalysisChat/AiVisualizationView.tsx）。
 */
export type AiVisualization = {
  /** 模型生成的渲染函数源码，约定签名 function render(container, data) { ... }，
   *  只能使用全局变量 G2 画图，或原生 DOM/HTML/CSS 排版，不允许网络请求/动态加载脚本 */
  renderCode: string
  /** 真实、已确定性计算好的完整数据，由后端从登记的数据集里原样取出，模型生成 renderCode 时从未见过全量 */
  data: Array<Record<string, string>>
  /** renderCode 执行失败/超时时的兜底展示数据 */
  fallbackRows: Array<Record<string, string>>
}
