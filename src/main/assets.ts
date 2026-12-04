// v1.3.0 图片资产：把 Markdown 里引用的本地图片复制进 userData/assets/<sha1>.<ext>，
// 并把引用改写成 `asset://<sha1>.<ext>`（v1.3.1 由 protocol.handle('asset') 提供读取）。
//
// 纪律（《V1.3 立项草案》§2.1）：
//   - 单图 > 10MB → 跳过该图并提示，题目照常入库
//   - 复制失败 / 文件不存在 / 扩展名不在白名单 → 跳过该图，保留题目，原引用原样留着
//   - 按内容 sha1 命名：同一张图被多道题引用只存一份

import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { extname, isAbsolute, join, resolve } from 'node:path'

export const MAX_IMAGE_BYTES = 10 * 1024 * 1024
const ALLOWED_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp'])

const MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp'
}

/** v1.5.0：asset:// 响应要带正确的 Content-Type，否则部分格式（webp/bmp）不显示 */
export function mimeOf(ext: string): string {
  return MIME[ext.toLowerCase()] ?? 'application/octet-stream'
}

/**
 * v1.5.0：`asset://` 后面的文件名必须严格是「40 位小写 hex + 白名单扩展名」。
 * 这是路径穿越的唯一防线 —— 别放宽成任意字符串。
 */
export function isAssetName(name: string): boolean {
  return /^[0-9a-f]{40}\.(png|jpg|jpeg|gif|webp|bmp)$/.test(name)
}

/**
 * v1.5.0：把内存里的图片（粘贴 / 拖放拿到的字节）写进 assets 目录。
 * 命名沿用内容 sha1 → 同一张图反复粘贴只存一份。
 */
export function saveImageBuffer(
  bytes: Uint8Array,
  ext: string,
  assetsDir: string
): { url: string; name: string } {
  const e = (ext.startsWith('.') ? ext : '.' + ext).toLowerCase()
  if (!ALLOWED_EXT.has(e)) throw new Error(`不支持的图片格式：${ext || '未知'}`)
  if (!bytes || bytes.byteLength === 0) throw new Error('图片是空的')
  if (bytes.byteLength > MAX_IMAGE_BYTES) {
    const mb = (bytes.byteLength / 1024 / 1024).toFixed(1)
    throw new Error(`图片超过 10MB（${mb}MB）`)
  }
  const sha1 = createHash('sha1').update(bytes).digest('hex')
  const name = sha1 + e
  const dest = join(assetsDir, name)
  if (!existsSync(dest)) {
    mkdirSync(assetsDir, { recursive: true })
    writeFileSync(dest, bytes)
  }
  return { url: `asset://${name}`, name }
}

export interface AssetContext {
  /** userData/assets 绝对路径 */
  assetsDir: string
  /** 当前 Markdown 文件所在目录：相对路径的解析基准 */
  baseDir: string
}

export interface RewriteResult {
  text: string
  /** 本段文本里引用到的图片总数 */
  refs: number
  /** 本次新写入磁盘的文件数（已存在的不算） */
  copied: number
  /** 跳过的引用数（超限 / 找不到 / 扩展名不符） */
  skipped: number
}

/** Obsidian 嵌入：![[xxx.png]] / ![[folder/xxx.png|别名]] */
const EMBED = /!\[\[([^\]]+?)\]\]/g
/** 标准图片：![alt](path) */
const IMG = /!\[([^\]]*)\]\(([^)]+)\)/g

function extOf(name: string): string {
  return extname(name).toLowerCase()
}

function sha1OfFile(file: string): string {
  return createHash('sha1').update(readFileSync(file)).digest('hex')
}

/**
 * 把一次引用换成 asset:// 地址。
 * 返回 null 表示「跳过」：调用方保留原引用。
 * refPath 已经去掉 `|别名` 部分。
 */
function toAssetRef(
  refPath: string,
  ctx: AssetContext,
  stats: { copied: number; skipped: number }
): { url: string; defaultAlt: string } | null {
  const raw = refPath.trim().replace(/^<|>$/g, '')
  if (!raw) return null
  // 外链（http/https/data）不下载，原样保留
  if (/^(?:[a-z]+:)?\/\//i.test(raw) || /^data:/i.test(raw)) return null

  const clean = decodeURIComponent(raw)
  const ext = extOf(clean)
  if (!ALLOWED_EXT.has(ext)) {
    stats.skipped++
    return null
  }

  const src = isAbsolute(clean) ? clean : resolve(ctx.baseDir, clean)
  if (!existsSync(src)) {
    stats.skipped++
    return null
  }
  try {
    if (statSync(src).size > MAX_IMAGE_BYTES) {
      stats.skipped++
      return null
    }
    const sha1 = sha1OfFile(src)
    const fileName = sha1 + ext
    const dest = join(ctx.assetsDir, fileName)
    if (!existsSync(dest)) {
      mkdirSync(ctx.assetsDir, { recursive: true })
      copyFileSync(src, dest)
      stats.copied++
    }
    const defaultAlt = (clean.split('/').pop() ?? '').replace(/\.[^.]+$/, '')
    return { url: `asset://${fileName}`, defaultAlt }
  } catch {
    stats.skipped++
    return null
  }
}

/**
 * 改写一段 Markdown 里的图片引用。
 * 不抛异常：坏引用一律降级为「原样保留」，不能因为一张图让整道题导不进来。
 *
 * 别名 / alt 必须原样带过去 —— shared/plain.ts 的指纹口径是「图片可见文字」，
 * 这里若丢了 alt，改写前后的 content_hash 就会不一致（去重静默失效）。
 */
export function rewriteImages(text: string, ctx: AssetContext): RewriteResult {
  const stats = { copied: 0, skipped: 0 }
  let refs = 0

  // 先处理 Obsidian 嵌入（含 ![[...]] 形式的图片），再处理标准图片语法
  let out = text.replace(EMBED, (whole, inner: string) => {
    const [target, alias] = inner.split('|')
    if (!ALLOWED_EXT.has(extOf(target.trim()))) return whole // 笔记/附件等非图片嵌入：原样不动
    refs++
    const r = toAssetRef(target, ctx, stats)
    if (!r) return whole
    const alt = alias && alias.trim() ? alias.trim() : r.defaultAlt
    return `![${alt}](${r.url})`
  })

  out = out.replace(IMG, (whole, alt: string, path: string) => {
    // 上一步刚改写出来的 ![x](asset://...) 会被这个正则再匹配一次，必须先排除
    if (/^asset:\/\//i.test(path.trim())) return whole
    refs++
    const r = toAssetRef(path, ctx, stats)
    return r ? `![${alt || r.defaultAlt}](${r.url})` : whole
  })

  return { text: out, refs, copied: stats.copied, skipped: stats.skipped }
}

/** 只数引用张数（预览阶段用，不碰磁盘写入） */
export function countImageRefs(text: string): number {
  let n = 0
  for (const m of text.matchAll(EMBED)) {
    if (ALLOWED_EXT.has(extOf(m[1].split('|')[0].trim()))) n++
  }
  for (const m of text.matchAll(IMG)) {
    if (/^asset:\/\//i.test((m[2] ?? '').trim())) continue // 已改写的别重复计数
    n++
  }
  return n
}
