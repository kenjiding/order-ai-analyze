import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'

type Props = {
  content: string
  className?: string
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
      <ReactMarkdown remarkPlugins={[remarkGfm]}>{content}</ReactMarkdown>
    </div>
  )
}
