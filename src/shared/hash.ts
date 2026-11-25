// v1.3.0 去重指纹：唯一口径在 shared/plain.ts，这里只负责哈希。
//
// ⚠️ 只允许主进程 import（依赖 node:crypto）。渲染层不需要它 ——
// 预览的「重复」判定由主进程批量查库后随预览数据下发。

import { createHash } from 'node:crypto'
import { plainTextOf } from './plain.ts'

/** content_hash 长度（小写十六进制字符数） */
export const HASH_LEN = 16

/**
 * 题干 → 去重指纹。
 * 必须对「纯文本」求哈希（不是 Markdown 原文），否则 `**粗体**` 与 `粗体` 会变成两道题。
 * 老库回填（迁移 2→3）与新导入必须调用同一个函数。
 */
export function contentHash(markdown: string): string {
  return createHash('sha256').update(plainTextOf(markdown), 'utf8').digest('hex').slice(0, HASH_LEN)
}
