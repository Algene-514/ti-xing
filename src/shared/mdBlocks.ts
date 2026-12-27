// v1.8：块级 Markdown 解析（题目 / 答案 / 解析的展示用）
//
// 支持：标题、段落、围栏代码块、无序/有序列表、引用、分隔线、表格。
// 行内格式交给 mdInline.ts（加粗/斜体/行内代码/删除线/链接文字/本机图片）。
// 安全约定：不执行、不解释任何 HTML；没有 dangerouslySetInnerHTML，渲染层全部用 React 节点。
// 公式 $...$ / $$...$$ 暂不渲染（v1.3.1 顺延项），原样当文本显示，不会被误吃掉。

export type MdAlign = 'left' | 'center' | 'right' | null

export type MdBlock =
  | { type: 'heading'; level: number; text: string }
  | { type: 'paragraph'; text: string }
  | { type: 'code'; lang: string; text: string }
  | { type: 'list'; ordered: boolean; start: number; items: string[] }
  | { type: 'quote'; text: string }
  | { type: 'hr' }
  | { type: 'table'; header: string[]; rows: string[][]; align: MdAlign[] }

// v1.10.2：围栏除了标准 ``` 与 ~~~，也兼容「引号」围栏：
// ASCII 双引号 "、中文输入法打出的弯引号 ‘’“”、全角 ＂＇（可混用，如 ‘’‘c）
const FENCE_MARK = '`{3,}|~{3,}|["\'“”‘’＂＇]{3,}'
const FENCE_OPEN = new RegExp(`^\\s*(${FENCE_MARK})\\s*([\\w+#.-]*)\\s*$`)
const FENCE_CLOSE = new RegExp(`^\\s*(${FENCE_MARK})\\s*$`)
function fenceKind(mark: string): string {
  const ch = mark[0]
  if (ch === '`' || ch === '~') return ch
  return 'quote'
}
const HEADING = /^(#{1,6})\s+(.*?)\s*#*\s*$/
const HR = /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/
const QUOTE = /^\s*>\s?(.*)$/
const UL = /^ {0,3}[-*+]\s+(.+)$/
const OL = /^ {0,3}(\d{1,9})[.)]\s+(.+)$/
const TABLE_SEP = /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/

function splitRow(line: string): string[] {
  let s = line.trim()
  if (s.startsWith('|')) s = s.slice(1)
  if (s.endsWith('|')) s = s.slice(0, -1)
  const cells: string[] = []
  let cur = ''
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '\\' && s[i + 1] === '|') {
      cur += '|'
      i++
      continue
    }
    if (s[i] === '|') {
      cells.push(cur.trim())
      cur = ''
    } else {
      cur += s[i]
    }
  }
  cells.push(cur.trim())
  return cells
}

function isTableStart(lines: string[], i: number): boolean {
  if (!lines[i] || !lines[i].includes('|')) return false
  const next = lines[i + 1]
  if (!next || !next.includes('|') || !TABLE_SEP.test(next)) return false
  // 分隔行至少要有横线；行内其他内容（如公式）排除
  return splitRow(next).some((c) => /^:?-{3,}:?$/.test(c.replace(/\s/g, '')))
}

function isBlockStart(lines: string[], i: number): boolean {
  const line = lines[i]
  if (line == null) return true
  if (line.trim() === '') return true
  if (FENCE_OPEN.test(line)) return true
  if (HEADING.test(line)) return true
  if (HR.test(line)) return true
  if (QUOTE.test(line)) return true
  if (UL.test(line) || OL.test(line)) return true
  if (isTableStart(lines, i)) return true
  return false
}

/** 把整段文本切成块（空文本返回 []） */
export function parseBlocks(input: string): MdBlock[] {
  const text = String(input ?? '').replace(/\r\n?/g, '\n')
  if (!text.trim()) return []
  const lines = text.split('\n')
  const blocks: MdBlock[] = []
  let i = 0

  while (i < lines.length) {
    const line = lines[i]
    if (line.trim() === '') {
      i++
      continue
    }

    // 围栏代码块（未闭合就吃到文末，不丢内容）
    const fence = FENCE_OPEN.exec(line)
    if (fence) {
      const kind = fenceKind(fence[1])
      const lang = fence[2] || ''
      const buf: string[] = []
      i++
      while (i < lines.length) {
        const close = FENCE_CLOSE.exec(lines[i])
        if (close && fenceKind(close[1]) === kind) break
        buf.push(lines[i])
        i++
      }
      if (i < lines.length) i++ // 跳过闭合围栏
      blocks.push({ type: 'code', lang, text: buf.join('\n') })
      continue
    }

    // 表格（必须在段落之前判断，避免被吃掉）
    if (isTableStart(lines, i)) {
      const header = splitRow(lines[i])
      const align: MdAlign[] = splitRow(lines[i + 1]).map((c) => {
        const s = c.replace(/\s/g, '')
        if (s.startsWith(':') && s.endsWith(':')) return 'center'
        if (s.endsWith(':')) return 'right'
        if (s.startsWith(':')) return 'left'
        return null
      })
      i += 2
      const rows: string[][] = []
      while (i < lines.length && lines[i].trim() !== '' && lines[i].includes('|')) {
        const row = splitRow(lines[i])
        while (row.length < header.length) row.push('')
        rows.push(row.slice(0, Math.max(header.length, row.length)))
        i++
      }
      blocks.push({ type: 'table', header, rows, align })
      continue
    }

    const h = HEADING.exec(line)
    if (h) {
      blocks.push({ type: 'heading', level: h[1].length, text: h[2] })
      i++
      continue
    }

    if (HR.test(line)) {
      blocks.push({ type: 'hr' })
      i++
      continue
    }

    if (QUOTE.test(line)) {
      const buf: string[] = []
      while (i < lines.length) {
        const m = QUOTE.exec(lines[i])
        if (!m) break
        buf.push(m[1])
        i++
      }
      blocks.push({ type: 'quote', text: buf.join('\n') })
      continue
    }

    const ul = UL.exec(line)
    const ol = OL.exec(line)
    if (ul || ol) {
      const ordered = !!ol
      const start = ol ? Number(ol[1]) : 1
      const items: string[] = []
      while (i < lines.length) {
        const l = lines[i]
        if (l.trim() === '') break
        const mu = ordered ? null : UL.exec(l)
        const mo = ordered ? OL.exec(l) : null
        if (mu || mo) {
          const m = mu || mo
          items.push((ordered ? mo![2] : mu![1]).trim())
          i++
          continue
        }
        // 缩进的续行（或嵌套内容）并入上一项
        if (items.length > 0 && /^\s+/.test(l) && !isBlockStart(lines, i)) {
          items[items.length - 1] += '\n' + l.trim()
          i++
          continue
        }
        break
      }
      blocks.push({ type: 'list', ordered, start, items })
      continue
    }

    // 段落：吃到空行或下一个块开始
    const buf: string[] = [line.trimEnd()]
    i++
    while (i < lines.length && !isBlockStart(lines, i)) {
      buf.push(lines[i].trimEnd())
      i++
    }
    blocks.push({ type: 'paragraph', text: buf.join('\n') })
  }

  return blocks
}
