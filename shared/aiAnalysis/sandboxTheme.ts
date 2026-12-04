/**
 * AI 可视化沙箱（渲染 renderCode 的 iframe，见 src/components/AiAnalysisChat/AiVisualizationView.tsx）
 * 和生成 renderCode 的 prompt（见 server/src/aiAnalysis/renderCodeGen.ts）共用同一份样式——复刻
 * src/index.css 的 --admin-* 配色和字体，让模型写的任意表格/卡片默认就跟产品其余界面长得一致，
 * 不用每次自己从零发明一套颜色/间距（这正是"布局样式不协调"的根因：之前完全没给模型任何视觉
 * 规范，每次生成各凑一套）。src/index.css 改配色时要记得同步这里。
 *
 * 内容贴着容器边缘这件事也归到这里统一兜底：容器（#root）本身留 12px 内边距，不依赖模型自己记得
 * 加外层 padding——跟上面同样的道理，呈现层的"留白"是确定性的事，不应该靠模型每次生成时自觉加上。
 */
export const SANDBOX_STYLE_CSS = `:root {
  --admin-bg: #f7fbff;
  --admin-surface: #ffffff;
  --admin-line: #d8e6ee;
  --admin-text: #223247;
  --admin-muted: #65758b;
  --admin-accent: #2f8f87;
  --admin-accent-soft: #e1f5f1;
}
*, *::before, *::after { box-sizing: border-box; }
#root { padding: 12px; }
body {
  font-family: Inter, 'IBM Plex Sans', 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', sans-serif;
  font-size: 13px;
  line-height: 1.5;
  color: var(--admin-text);
}
.aiviz-card { box-sizing: border-box; border: 1px solid var(--admin-line); border-radius: 8px; background: var(--admin-surface); padding: 12px 16px; }
.aiviz-grid { display: flex; flex-wrap: wrap; gap: 12px; }
.aiviz-kpi-label { font-size: 12px; color: var(--admin-muted); }
.aiviz-kpi-value { font-size: 20px; font-weight: 600; color: var(--admin-text); margin-top: 2px; }
.aiviz-table { width: 100%; border-collapse: collapse; text-align: left; font-size: 12px; }
.aiviz-table th, .aiviz-table td { border-bottom: 1px solid var(--admin-line); padding: 6px 8px; }
.aiviz-table th { background: var(--admin-bg); font-weight: 500; }
`

/**
 * 图表+表格这类"同屏纵向堆叠多个区块"的布局反复出现重叠 bug：G2 的 autoFit 画布内部用
 * position:absolute 撑满"离它最近的、有显式高度的祖先"来跟踪尺寸——如果模型自己写一个普通 div
 * 当图表的容器、再在它后面接一个 table 的 div，图表的 div 因为只有一个绝对定位的子元素会折叠成
 * 0 高度（绝对定位的子元素不计入父级的内容高度），表格就会从这个 0 高度的位置起排，跟视觉上越过
 * 自己父级、撑满了再上一层祖先的图表画布完全叠在一起。这是 CSS 盒模型本身的坑，不是"模型没认真写
 * CSS"，单靠 prompt 里反复强调"用 flex/grid"并不能保证模型每次都意识到这层隐藏的交互，所以同一个
 * 问题反复出现（规则 5：这种确定性的布局计算不该留给模型每次临场发挥，应该用代码保证）。
 * 这里提供一个沙箱全局函数，模型只管调用、传进去几个区块各自的 flex 比例，不用自己拼 position/height。
 */
export const SANDBOX_LAYOUT_HELPER_JS = `window.AiVizLayout = {
  stack: function (container, sections) {
    container.style.display = 'flex'
    container.style.flexDirection = 'column'
    container.style.width = '100%'
    container.style.height = '100%'
    container.style.minHeight = '0'
    container.style.gap = '8px'
    return sections.map(function (section) {
      var slot = document.createElement('div')
      slot.style.position = 'relative'
      slot.style.minWidth = '0'
      slot.style.minHeight = '0'
      slot.style.flex = (section && section.flex) || '1 1 0'
      if (section && section.scroll) slot.style.overflow = 'auto'
      container.appendChild(slot)
      return slot
    })
  }
}`
