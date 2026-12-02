// v1.3.0 录题包：Markdown / Obsidian 文档解析（纯函数，无 fs、无 electron）
//
// 语法（README 同步公开）：
//   1. 老语法（v1.0 起）：`# 题目` / `# 答案` / `# 解析` 分块，一个文件可多块
//   2. v1.3 兼容：`# 题干` / `# 问题` / `# 解答` / `# 解析与思路` 等价
//   3. v1.3 可选：```quiz 围栏块，内部按 `---` 切成 题干 / 答案 / 解析
//   4. v1.3 frontmatter：`tags: [高数, 极限]`（或 `高数,极限`）、`difficulty: 3`
//
// 兜底原则：解析失败不阻塞整批 —— 单个文件出错由调用方计数，这里只负责「尽量读出来」。

import matter from 'gray-matter'

export interface ParsedQuestion {
  content: string
  answer: string
  analysis: string
}

/** 一整条可导入的题目（解析产物，含 frontmatter 派生的元信息） */
export interface ParsedItem extends ParsedQuestion {
  /** 来源文件名，仅用于预览显示 */
  source: string
  tags: string[]
  difficulty: number
}

export const DEFAULT_DIFFICULTY = 5
export const DIFFICULTY_MIN = 1
export const DIFFICULTY_MAX = 10

// 关键字独占一行（允许 `#` 后无空格），长的写前面，正则交替项从左到右匹配。
// 必须带至少一个 #：正文里单独一行的「答案」不该被当成段落标题（v1.0 契约）。
const HEAD = /^#{1,3}\s*(解析与思路|解析|思路|答案|解答|题目|题干|问题)\s*[:：]?\s*$/

const FENCE_OPEN = /^\s*```quiz\s*$/i
const FENCE_CLOSE = /^\s*```\s*$/
const RULE = /^\s*-{3,}\s*$/

function kindOf(head: string): 'content' | 'answer' | 'analysis' {
  if (head === '答案' || head === '解答') return 'answer'
  if (head === '解析' || head === '解析与思路' || head === '思路') return 'analysis'
  return 'content'
}

/** frontmatter 的 tags 归一：数组 / 逗号（中英文）/ 分号都认，按小写去重 */
export function normalizeTags(value: unknown): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  const push = (raw: string): void => {
    const name = raw.trim()
    if (!name) return
    const key = name.toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    out.push(name)
  }
  if (Array.isArray(value)) {
    for (const v of value) if (typeof v === 'string') push(v)
  } else if (typeof value === 'string') {
    for (const part of value.split(/[,，;；]/)) push(part)
  }
  return out
}

/** frontmatter 的 difficulty 归一：夹到 1–10，缺省 5（草案 §2.1 / §4.1） */
export function normalizeDifficulty(value: unknown): number {
  const n = typeof value === 'number' ? value : Number.parseFloat(String(value ?? '').trim())
  if (!Number.isFinite(n)) return DEFAULT_DIFFICULTY
  const rounded = Math.round(n)
  return Math.min(DIFFICULTY_MAX, Math.max(DIFFICULTY_MIN, rounded))
}

interface Block {
  line: number
  item: ParsedQuestion
}

/** ```quiz 围栏内容按 `---` 切段：题干 / 答案 / 解析（多余的段并入解析） */
function splitByRule(inner: string): string[] {
  const lines = inner.replace(/\r\n?/g, '\n').split('\n')
  const segs: string[] = []
  let buf: string[] = []
  const flush = (): void => {
    segs.push(buf.join('\n').trim())
    buf = []
  }
  for (const line of lines) {
    if (RULE.test(line)) flush()
    else buf.push(line)
  }
  flush()
  return segs.filter((s) => s.length > 0)
}

/**
 * 扫描正文，按出现顺序返回题块。
 * 老语法与 quiz 围栏块可以同文件混用，按源文本行号排序。
 */
export function scanBody(body: string): ParsedQuestion[] {
  const lines = body.replace(/\r\n?/g, '\n').split('\n')
  const blocks: Block[] = []
  // 与 lines 一一对齐的占位数组：quiz 块整段换成空行，保证普通块的行号即源行号
  const rest: string[] = []

  for (let i = 0; i < lines.length; i++) {
    if (!FENCE_OPEN.test(lines[i])) {
      rest.push(lines[i])
      continue
    }
    let j = i + 1
    const inner: string[] = []
    while (j < lines.length && !FENCE_CLOSE.test(lines[j])) {
      inner.push(lines[j])
      j++
    }
    const segs = splitByRule(inner.join('\n'))
    if (segs.length > 0) {
      blocks.push({
        line: i,
        item: {
          content: segs[0],
          answer: segs[1] ?? '',
          analysis: segs.slice(2).join('\n\n')
        }
      })
    }
    for (let k = i; k <= Math.min(j, lines.length - 1); k++) rest.push('')
    i = j
  }

  // 普通分块（与 v1.0 的 parseMarkdown 行为一致）
  const hasContentHead = rest.some((line) => {
    const m = HEAD.exec(line)
    return !!m && kindOf(m[1]) === 'content'
  })

  if (!hasContentHead) {
    // 兜底：没有任何「题目」行 → 整篇当题干（但若已有 quiz 块，说明文件是 quiz 风格，不兜底）
    if (blocks.length > 0) return blocks.sort((a, b) => a.line - b.line).map((b) => b.item)
    const whole = rest.join('\n').trim()
    return whole ? [{ content: whole, answer: '', analysis: '' }] : []
  }

  let startLine = -1
  let content: string[] | null = null
  let answer: string[] = []
  let analysis: string[] = []
  let section: 'content' | 'answer' | 'analysis' = 'content'

  const flush = (): void => {
    if (content === null) return
    const c = content.join('\n').trim()
    if (c) blocks.push({ line: startLine, item: { content: c, answer: answer.join('\n').trim(), analysis: analysis.join('\n').trim() } })
    content = null
    answer = []
    analysis = []
    section = 'content'
  }

  for (let i = 0; i < rest.length; i++) {
    const m = HEAD.exec(rest[i])
    if (m) {
      const kind = kindOf(m[1])
      if (kind === 'content') {
        flush()
        startLine = i
        content = []
      } else if (content === null) {
        continue // 第一个「题目」之前的答案/解析行：丢弃
      } else {
        section = kind
      }
      continue
    }
    if (content === null) continue
    if (section === 'content') content.push(rest[i])
    else if (section === 'answer') answer.push(rest[i])
    else analysis.push(rest[i])
  }
  flush()

  return blocks.sort((a, b) => a.line - b.line).map((b) => b.item)
}

/**
 * 拆 frontmatter 与正文。坏 YAML 不阻塞：整篇当正文（导入与 AI 出题共用这一处判断）。
 */
export function splitFrontmatter(raw: string): { data: Record<string, unknown>; body: string } {
  if (!/^\uFEFF?---\r?\n/.test(raw)) return { data: {}, body: raw }
  try {
    const parsed = matter(raw)
    // 极少数情况下 --- 是正文分隔线，YAML 吃掉了内容：正文为空就回退
    if (parsed.content.trim() || !raw.trim()) {
      return { data: (parsed.data ?? {}) as Record<string, unknown>, body: parsed.content }
    }
  } catch {
    /* 坏 frontmatter：保留整篇 */
  }
  return { data: {}, body: raw }
}

/**
 * 一个文件的完整解析：frontmatter → 正文 → 题块。
 * frontmatter 的 tags / difficulty 作用于该文件的每一道题（草案 §2.1）。
 */
export function parseDocument(raw: string, source = ''): ParsedItem[] {
  const { data, body } = splitFrontmatter(raw)
  const tags = normalizeTags(data.tags ?? data.tag)
  const difficulty = normalizeDifficulty(data.difficulty)

  return scanBody(body)
    .map((q) => ({
      content: q.content.trim(),
      answer: q.answer.trim(),
      analysis: q.analysis.trim(),
      source,
      tags,
      difficulty
    }))
    .filter((q) => q.content.length > 0)
}
