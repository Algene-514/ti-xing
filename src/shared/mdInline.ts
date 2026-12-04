// v1.6.3 行内 Markdown：模型输出天生带 **加粗** 和 `代码`，不处理就是满屏星号。
//
// 刻意做得很窄：
//   - 只认 **加粗** 与 `行内代码`
//   - **不认单星号斜体** —— 题干里 `2*3`、`a*b` 这种乘法太多，误伤比收益大
//   - 纯函数、产出 token 数组，渲染侧用 React 节点拼，绝不 dangerouslySetInnerHTML

export type InlineToken =
  | { type: 'text'; text: string }
  | { type: 'bold'; text: string }
  | { type: 'code'; text: string }

/** 把一段文本切成 text / bold / code（不闭合的标记按普通文本处理） */
export function tokenizeInline(input: string): InlineToken[] {
  const text = String(input ?? '')
  const out: InlineToken[] = []
  let buf = ''
  let i = 0

  const flush = (): void => {
    if (buf) {
      out.push({ type: 'text', text: buf })
      buf = ''
    }
  }

  while (i < text.length) {
    // 行内代码优先：`...` 里不再解析加粗
    if (text[i] === '`') {
      const end = text.indexOf('`', i + 1)
      if (end > i + 1) {
        flush()
        out.push({ type: 'code', text: text.slice(i + 1, end) })
        i = end + 1
        continue
      }
    }
    // **加粗**
    if (text.startsWith('**', i)) {
      const end = text.indexOf('**', i + 2)
      if (end > i + 2) {
        flush()
        out.push({ type: 'bold', text: text.slice(i + 2, end) })
        i = end + 2
        continue
      }
    }
    buf += text[i]
    i++
  }
  flush()
  return out
}

/** 有没有可渲染的格式（用于测试与"要不要走富文本"的判断） */
export function hasInlineFormat(text: string): boolean {
  return tokenizeInline(text).some((t) => t.type !== 'text')
}
