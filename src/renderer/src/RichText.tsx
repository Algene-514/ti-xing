import { tokenizeRich } from '../../shared/rich'

/**
 * v1.5.0：把题干 / 答案 / 解析里的 `![](asset://<sha1>.png)` 渲染成图片。
 *
 * 用 React 节点拼接而不是 dangerouslySetInnerHTML —— 其余文本原样作为文本节点，
 * 天然不会执行任何 HTML/脚本。外链图片在这里是纯文本（shared/rich.ts 只认 asset://）。
 */
export function RichText({ text }: { text: string }): JSX.Element {
  const tokens = tokenizeRich(text)
  // 没有图片时走最小的路径：不套 span，保持与原来完全一致的 DOM
  if (tokens.length === 1 && tokens[0].type === 'text') return <>{text}</>
  return (
    <>
      {tokens.map((t, i) =>
        t.type === 'image' ? (
          <img key={i} className="rich-img" src={t.url} alt={t.alt} loading="lazy" />
        ) : (
          <span key={i}>{t.text}</span>
        )
      )}
    </>
  )
}
