// 行内 Markdown 解析（v1.6.3 起步，v1.8 扩展为完整行内集）
//
// 原则：
//   - 纯函数、产出 token 数组，渲染侧用 React 节点拼，绝不 dangerouslySetInnerHTML
//   - **不认单星号斜体的粗暴写法** —— 题干里 `2*3`、`a*b` 这种乘法太多，
//     所以 *斜体* 必须满足边界规则（开星号前不能是字母数字，闭星号后不能是字母数字），
//     更稳的 **加粗** / `代码` / 图片 / 链接 / ~~删除线~~ 照常解析
//   - 图片只认本机落盘的 asset://（与 shared/rich.ts 同一守卫），外链一律当纯文本，绝不联网
//   - 链接不渲染可点击 <a>（主窗口没有外网导航需求，也避免误点），只显示文字

export type InlineToken =
  | { type: 'text'; text: string }
  | { type: 'bold'; text: string }
  | { type: 'italic'; text: string }
  | { type: 'code'; text: string }
  | { type: 'strike'; text: string }
  | { type: 'link'; text: string }
  | { type: 'image'; alt: string; url: string; name: string }

const IMG_ASSET = /^!\[([^\]]*)\]\((asset:\/\/[0-9a-f]{40}\.(?:png|jpg|jpeg|gif|webp|bmp))\)/i
const LINK = /^\[([^\]]+)\]\(([^)]+)\)/
const WIKI = /^\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/

function isWordChar(ch: string): boolean {
  return /[A-Za-z0-9]/.test(ch)
}

/** 把一段文本切成行内 token（不闭合的标记按普通文本处理） */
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
    // 图片：只认 asset://（先把整段校验通过才切 token，外链仍是普通文本）
    if (text[i] === '!') {
      const m = IMG_ASSET.exec(text.slice(i))
      if (m) {
        flush()
        const url = m[2].toLowerCase()
        out.push({ type: 'image', alt: m[1] || '', url, name: url.slice('asset://'.length) })
        i += m[0].length
        continue
      }
    }

    // 行内代码优先：`...` 里不再解析任何标记
    if (text[i] === '`') {
      const end = text.indexOf('`', i + 1)
      if (end > i + 1) {
        flush()
        out.push({ type: 'code', text: text.slice(i + 1, end) })
        i = end + 1
        continue
      }
    }

    // **加粗**（必须在单个 * 斜体之前判断）
    if (text.startsWith('**', i)) {
      const end = text.indexOf('**', i + 2)
      if (end > i + 2) {
        flush()
        out.push({ type: 'bold', text: text.slice(i + 2, end) })
        i = end + 2
        continue
      }
    }

    // ~~删除线~~
    if (text.startsWith('~~', i)) {
      const end = text.indexOf('~~', i + 2)
      if (end > i + 2) {
        flush()
        out.push({ type: 'strike', text: text.slice(i + 2, end) })
        i = end + 2
        continue
      }
    }

    // *斜体*：开星号前不能是字母数字（保护 2*3、a*b）；闭星号后不能是字母数字
    if (text[i] === '*' && text[i + 1] !== '*') {
      const prev = i > 0 ? text[i - 1] : ''
      const next = text[i + 1] ?? ''
      if (next && next !== '*' && !/\s/.test(next) && !isWordChar(prev)) {
        let j = i + 1
        let found = -1
        while (j < text.length) {
          if (text[j] === '*' && text[j + 1] !== '*') {
            const after = text[j + 1] ?? ''
            if (!/\s/.test(text[j - 1]) && !isWordChar(after)) {
              found = j
              break
            }
          }
          j++
        }
        if (found > i + 1) {
          flush()
          out.push({ type: 'italic', text: text.slice(i + 1, found) })
          i = found + 1
          continue
        }
      }
    }

    // 链接：[文字](url) / [[笔记|别名]]
    if (text[i] === '[') {
      const wiki = WIKI.exec(text.slice(i))
      if (wiki) {
        flush()
        out.push({ type: 'link', text: wiki[2] || wiki[1] })
        i += wiki[0].length
        continue
      }
      const m = LINK.exec(text.slice(i))
      if (m && m[1].trim()) {
        flush()
        out.push({ type: 'link', text: m[1] })
        i += m[0].length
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
