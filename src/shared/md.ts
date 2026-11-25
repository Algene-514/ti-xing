// v1.3.0 起 md.ts 只是旧入口的薄封装：真正的分块逻辑在 parse.ts（一处实现，一处修 bug）。
// 保留 parseMarkdown 是因为 v1.0 的导入语法与测试契约都挂在它上面。

import { parseDocument } from './parse.ts'

export type { ParsedQuestion } from './parse.ts'

/**
 * 老语法入口：只关心 题干 / 答案 / 解析 三段。
 * 想拿 frontmatter 派生的 tags / difficulty 请直接用 `parseDocument()`。
 */
export function parseMarkdown(raw: string): ReturnType<typeof parseDocument> {
  return parseDocument(raw)
}
