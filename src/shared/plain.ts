// v1.3.0：题干纯文本化（去重与列表标题的唯一口径，见《V1.3 立项草案》§3）
//
// 目标：让「渲染等价」的两种写法得到同一个字符串 —— 导入去重、老库回填、
// 新建/编辑题目三处必须都走这里，否则同一道题会出现两个 hash，去重静默失效。
//
// 刻意做得保守：只剥标记，不改词序，不纠正标点，不做繁简/全半角归一。

/** 单行去 Markdown 标记（导出仅为可测性） */
export function plainLine(line: string): string {
  let s = line

  // 1. 嵌入与图片：可见文字统一取「文件名去扩展名」。
  //    这是刻意设计的：v1.3.0 会把 ![[Pasted image.png]] 改写成 ![Pasted image](asset://<sha1>.png)，
  //    两种写法的纯文本必须相等，否则导入前后/编辑前后同一道题会有两个指纹，去重静默失效。
  s = s.replace(/!\[\[([^\]]+?)\]\]/g, (_m, inner: string) => {
    const [target, alias] = inner.split('|')
    if (alias && alias.trim()) return ' ' + alias.trim() + ' '
    const base = target.trim().split('/').pop() ?? ''
    return ' ' + base.replace(/\.[^.]+$/, '') + ' '
  })
  s = s.replace(/\$\$([\s\S]*?)\$\$/g, ' $1 ')
  s = s.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')

  // 2. 链接：[[note|alias]] → alias（无 alias 取 note）；[text](url) → text
  s = s.replace(/\[\[([^\]|]*)(?:\|([^\]]*))?\]\]/g, (_m, note: string, alias?: string) =>
    alias && alias.trim() ? alias : note
  )
  s = s.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')

  // 3. 行内公式与代码：保留内部文字
  s = s.replace(/`([^`]*)`/g, '$1')
  s = s.replace(/\$([^$]+)\$/g, ' $1 ')

  // 4. HTML：标签去掉（v1.3.1 也不执行 HTML，见草案 §4.2）
  s = s.replace(/<\/?[^>]+>/g, '')

  // 5. 块级前缀：标题 / 引用 / 列表
  s = s.replace(/^\s*#{1,6}\s+/, '')
  s = s.replace(/^\s*>\s?/, '')
  s = s.replace(/^\s*(?:[-*+]|\d{1,3}\.)\s+/, '')

  // 6. 强调：成对的才剥，落单的保留（用户可能真的在写 * 号）
  s = s.replace(/\*\*\*([^*]+)\*\*\*/g, '$1')
  s = s.replace(/\*\*([^*]+)\*\*/g, '$1')
  s = s.replace(/\*([^*]+)\*/g, '$1')
  s = s.replace(/___([^_]+)___/g, '$1')
  s = s.replace(/__([^_]+)__/g, '$1')
  // 单下划线强调会误伤 snake_case / content_hash，故要求两侧不是单词字符
  s = s.replace(/(?<![\w])_([^_]+)_(?![\w])/g, '$1')
  s = s.replace(/~~([^~]+)~~/g, '$1')

  // 7. 分隔线整行丢弃
  if (/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(s)) return ''

  return s.replace(/\s+/g, ' ').trim()
}

/**
 * 题干 → 纯文本。空行会被压掉（空行不属于「内容」，否则手抖多按一次回车就变成另一道题）。
 */
export function plainTextOf(input: string): string {
  if (!input) return ''
  return input
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map(plainLine)
    .filter((line) => line.length > 0)
    .join('\n')
}

/** 列表标题：纯文本首行，截前 30 字符（草案 §3） */
export function titleTextOf(input: string): string {
  const first = plainTextOf(input).split('\n')[0] ?? ''
  return first.slice(0, 30)
}
