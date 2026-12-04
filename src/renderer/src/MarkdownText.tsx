import { tokenizeInline } from '../../shared/mdInline'

/**
 * v1.6.3：行内 Markdown 渲染（只认 **加粗** 与 `代码`）。
 * 用 React 节点拼，不用 dangerouslySetInnerHTML —— 模型输出不可信。
 */
export function MarkdownText({ text }: { text: string }): JSX.Element {
  const tokens = tokenizeInline(text)
  return (
    <>
      {tokens.map((t, i) => {
        if (t.type === 'bold') return <strong key={i}>{t.text}</strong>
        if (t.type === 'code') return <code key={i} className="md-code">{t.text}</code>
        return <span key={i}>{t.text}</span>
      })}
    </>
  )
}
