import type { ReactNode } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'

type Props = {
  content: string
  className?: string
}

/** 报告没有业务理由需要可点击外链，模型被注入文案诱导写出钓鱼链接时也不能真正跳转——
 * 链接文字+完整 URL 照常显示，只是不可点击 */
function PlainTextLink({ href, children }: { href?: string; children?: ReactNode }) {
  return (
    <span>
      {children}
      {href ? ` (${href})` : ''}
    </span>
  )
}

/** 统一的 markdown 渲染组件：标题、加粗、列表、表格、代码块都走这里，不在各处各写一套样式 */
export function MarkdownRenderer({ content, className }: Props) {
  return (
    <div
      className={[
        'prose prose-sm prose-slate max-w-none',
        'prose-table:w-full prose-th:bg-slate-50 prose-th:text-left',
        'prose-headings:mb-2 prose-headings:mt-3 prose-p:my-1.5',
        className,
      ]
        .filter(Boolean)
        .join(' ')}
    >
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={{ a: PlainTextLink }}>
        {content}
      </ReactMarkdown>
    </div>
  )
}
