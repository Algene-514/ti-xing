// v1.5.0：把一段题干/答案/解析切成「纯文本」与「已落盘的图片」两种 token。
//
// 为什么返回 token 而不是 HTML 字符串：
//   - 渲染层用 React 节点拼，天然免疫 XSS（不需要 dangerouslySetInnerHTML）
//   - 只认 `asset://<40hex>.<ext>`（本机已落盘的图），**外链图片一律当纯文本**，
//     这样"不联网"这条承诺不会被一个 Markdown 引用破掉

export type RichToken =
  | { type: 'text'; text: string }
  | { type: 'image'; alt: string; url: string; name: string }

/** 允许扩展名必须与 main/assets.ts 的白名单一致（png/jpg/jpeg/gif/webp/bmp） */
const EXT = '(?:png|jpg|jpeg|gif|webp|bmp)'
const IMG_ASSET = new RegExp(`!\\[([^\\]]*)\\]\\((asset://[0-9a-f]{40}\\.${EXT})\\)`, 'gi')

/** 这段文本里有没有可渲染的图片（渲染层据此决定要不要走 token 路径） */
export function hasAssetImage(text: string): boolean {
  IMG_ASSET.lastIndex = 0
  return IMG_ASSET.test(String(text ?? ''))
}

/**
 * 切 token。没有任何 `asset://` 图片时返回单个 text token（保持原有的纯文本渲染路径）。
 */
export function tokenizeRich(text: string): RichToken[] {
  const src = String(text ?? '')
  const out: RichToken[] = []
  const re = new RegExp(IMG_ASSET.source, 'gi')
  let last = 0
  let m: RegExpExecArray | null
  while ((m = re.exec(src)) !== null) {
    if (m.index > last) out.push({ type: 'text', text: src.slice(last, m.index) })
    const url = m[2].toLowerCase()
    out.push({ type: 'image', alt: m[1] || '', url, name: url.slice('asset://'.length) })
    last = m.index + m[0].length
    if (m[0].length === 0) re.lastIndex++ // 正则安全阀，正常不会触发
  }
  if (out.length === 0) return [{ type: 'text', text: src }]
  if (last < src.length) out.push({ type: 'text', text: src.slice(last) })
  return out
}
