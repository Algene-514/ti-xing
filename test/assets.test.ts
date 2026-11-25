// v1.3.0 图片资产断言：改写规则、10MB 上限、指纹不变（可脱原原生模块跑）
// 运行：node test/assets.test.ts

import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { countImageRefs, MAX_IMAGE_BYTES, rewriteImages } from '../src/main/assets.ts'
import { plainTextOf } from '../src/shared/plain.ts'
import { contentHash } from '../src/shared/hash.ts'

let passed = 0
function test(name: string, fn: () => void): void {
  try {
    fn()
    passed++
    console.log(`  ✓ ${name}`)
  } catch (e) {
    console.error(`  ✗ ${name}`)
    console.error(e instanceof Error ? e.message : String(e))
    process.exitCode = 1
  }
}

// 本机隔离环境的 TEMP 不可写，统一落在项目内 tmp/
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', 'tmp', 'assets-test')
mkdirSync(ROOT, { recursive: true })

function sandbox(): { baseDir: string; assetsDir: string } {
  const dir = mkdtempSync(join(ROOT, 'case-'))
  const baseDir = join(dir, 'notes')
  const assetsDir = join(dir, 'assets')
  mkdirSync(baseDir, { recursive: true })
  return { baseDir, assetsDir }
}

const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c6300010000050001',
  'hex'
)

function writePng(baseDir: string, name: string, bytes: Buffer = TINY_PNG): string {
  const p = join(baseDir, name)
  writeFileSync(p, bytes)
  return p
}

test('嵌入 ![[pic.png]] → 改写成 asset:// 且文件落到 assets/', () => {
  const { baseDir, assetsDir } = sandbox()
  writePng(baseDir, 'pic.png')
  const r = rewriteImages('看图 ![[pic.png]] 作答', { assetsDir, baseDir })
  assert.match(r.text, /^看图 !\[pic\]\(asset:\/\/[0-9a-f]{40}\.png\) 作答$/)
  assert.equal(r.refs, 1)
  assert.equal(r.copied, 1)
  assert.equal(r.skipped, 0)
  const files = readdirSync(assetsDir)
  assert.equal(files.length, 1)
  assert.match(files[0], /^[0-9a-f]{40}\.png$/)
})

test('标准语法 ![alt](pic.png) → 保留 alt', () => {
  const { baseDir, assetsDir } = sandbox()
  writePng(baseDir, 'pic.png')
  const r = rewriteImages('![截图](pic.png)', { assetsDir, baseDir })
  assert.match(r.text, /^!\[截图\]\(asset:\/\/[0-9a-f]{40}\.png\)$/)
})

test('同一张图被引用两次 → 只复制一份', () => {
  const { baseDir, assetsDir } = sandbox()
  writePng(baseDir, 'pic.png')
  const r = rewriteImages('![[pic.png]] 和 ![a](pic.png)', { assetsDir, baseDir })
  assert.equal(r.refs, 2)
  assert.equal(r.copied, 1, '同内容 sha1 相同 → 只写一次')
  assert.equal(readdirSync(assetsDir).length, 1)
})

test('文件不存在 → 原样保留，计入 skipped，不抛异常', () => {
  const { baseDir, assetsDir } = sandbox()
  const r = rewriteImages('![[missing.png]]', { assetsDir, baseDir })
  assert.equal(r.text, '![[missing.png]]')
  assert.equal(r.skipped, 1)
  assert.equal(r.copied, 0)
})

test('超过 10MB → 跳过该图并提示，文字保留', () => {
  const { baseDir, assetsDir } = sandbox()
  writePng(baseDir, 'huge.png', Buffer.alloc(MAX_IMAGE_BYTES + 1))
  const r = rewriteImages('![大图](huge.png) 后面还有字', { assetsDir, baseDir })
  assert.equal(r.text, '![大图](huge.png) 后面还有字', '超限的引用原样保留')
  assert.equal(r.skipped, 1)
  assert.equal(existsSync(assetsDir), false, '不该为一张被拒的图建目录')
})

test('扩展名不在白名单 / 非图片嵌入 → 原样保留', () => {
  const { baseDir, assetsDir } = sandbox()
  writeFileSync(join(baseDir, 'a.pdf'), 'x')
  const pdf = rewriteImages('![doc](a.pdf)', { assetsDir, baseDir })
  assert.equal(pdf.text, '![doc](a.pdf)')
  assert.equal(pdf.skipped, 1)
  const note = rewriteImages('![[某笔记]]', { assetsDir, baseDir })
  assert.equal(note.text, '![[某笔记]]', '非图片嵌入不该被当成图片处理')
})

test('外链图片不下载、不改写', () => {
  const { baseDir, assetsDir } = sandbox()
  const r = rewriteImages('![x](https://example.com/a.png)', { assetsDir, baseDir })
  assert.equal(r.text, '![x](https://example.com/a.png)')
  assert.equal(r.copied, 0)
})

test('图片改写前后指纹完全相同（否则重复导入会变两道题）', () => {
  const { baseDir, assetsDir } = sandbox()
  writePng(baseDir, 'pic.png')
  const before = '看图 ![[pic.png]] 再答'
  const r = rewriteImages(before, { assetsDir, baseDir })
  assert.notEqual(r.text, before, '文本确实被改写了')
  assert.equal(contentHash(r.text), contentHash(before), '指纹必须不变')
  assert.equal(plainTextOf(r.text), plainTextOf(before))
})

test('countImageRefs 只数图片引用', () => {
  assert.equal(countImageRefs('![[a.png]] ![b](c.jpg) 没有图'), 2)
  assert.equal(countImageRefs('![[某笔记]] 普通文字'), 0)
})

console.log(`\n全部 ${passed} 条断言通过`)
