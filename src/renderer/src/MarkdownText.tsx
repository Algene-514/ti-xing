import { createElement, type ReactNode } from 'react'
import { tokenizeInline, type InlineToken } from '../../shared/mdInline'
import { parseBlocks, type MdBlock, type MdAlign } from '../../shared/mdBlocks'
import { highlightCode } from '../../shared/highlight'

/**
 * v1.6.3 行内 Markdown → v1.8 完整块级 Markdown 渲染。
 * 全部用 React 节点拼，不用 dangerouslySetInnerHTML —— 题目/模型输出都不可信。
 * 图片只认 asset://（本机已落盘），外链图片在 tokenizeInline 里已被当普通文本处理。
 */

function inlineNodes(text: string, keyPrefix: string): ReactNode[] {
  const out: ReactNode[] = []
  const pushText = (t: InlineToken, key: string): void => {
    if (t.type === 'text') {
      const parts = t.text.split('\n')
      parts.forEach((p, i) => {
        if (p) out.push(<span key={`${key}-${i}`}>{p}</span>)
        if (i < parts.length - 1) out.push(<br key={`${key}-br-${i}`} />)
      })
      return
    }
    if (t.type === 'bold') out.push(<strong key={key}>{t.text}</strong>)
    else if (t.type === 'italic') out.push(<em key={key}>{t.text}</em>)
    else if (t.type === 'code') out.push(<code key={key} className="md-code">{t.text}</code>)
    else if (t.type === 'strike') out.push(<del key={key}>{t.text}</del>)
    else if (t.type === 'link') out.push(<span key={key} className="md-link">{t.text}</span>)
    else if (t.type === 'image')
      out.push(<img key={key} className="rich-img" src={t.url} alt={t.alt} loading="lazy" />)
  }
  tokenizeInline(text).forEach((t, i) => pushText(t, `${keyPrefix}-${i}`))
  return out
}

function tableAlign(a: MdAlign): 'left' | 'center' | 'right' | undefined {
  return a ?? undefined
}

function renderBlock(b: MdBlock, i: number): ReactNode {
  if (b.type === 'heading') {
    const level = Math.min(6, Math.max(1, b.level))
    return createElement('h' + level, { key: i }, inlineNodes(b.text, `h${i}`))
  }
  if (b.type === 'paragraph') return <p key={i}>{inlineNodes(b.text, `p${i}`)}</p>
  if (b.type === 'code') {
    const tokens = highlightCode(b.text, b.lang)
    return (
      <pre key={i} className="md-pre" data-lang={b.lang || undefined}>
        <code>
          {tokens.map((t, k) =>
            t.type === 'plain' ? (
              <span key={k}>{t.text}</span>
            ) : (
              <span key={k} className={'tok-' + t.type}>
                {t.text}
              </span>
            )
          )}
        </code>
      </pre>
    )
  }
  if (b.type === 'list') {
    const items = b.items.map((it, k) => <li key={k}>{inlineNodes(it, `li${i}-${k}`)}</li>)
    return b.ordered ? (
      <ol key={i} start={b.start}>
        {items}
      </ol>
    ) : (
      <ul key={i}>{items}</ul>
    )
  }
  if (b.type === 'quote') return <blockquote key={i}>{inlineNodes(b.text, `q${i}`)}</blockquote>
  if (b.type === 'hr') return <hr key={i} />
  // table
  return (
    <div key={i} className="md-table-wrap">
      <table>
        <thead>
          <tr>
            {b.header.map((h, k) => (
              <th key={k} style={{ textAlign: tableAlign(b.align[k]) }}>
                {inlineNodes(h, `th${i}-${k}`)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {b.rows.map((row, r) => (
            <tr key={r}>
              {row.slice(0, b.header.length).map((c, k) => (
                <td key={k} style={{ textAlign: tableAlign(b.align[k]) }}>
                  {inlineNodes(c, `td${i}-${r}-${k}`)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

export function MarkdownText({ text }: { text: string }): JSX.Element {
  const blocks = parseBlocks(text)
  return <div className="md">{blocks.map((b, i) => renderBlock(b, i))}</div>
}
