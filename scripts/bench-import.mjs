// v1.3.0 验收项：200 个文件 3 秒内出预览（《V1.3 立项草案》§2.1「性能」）
//
// 口径：单文件夹、每个文件 ≤ 50KB。这里把「读文件 → 解析 → 求指纹」全算进去，
// 也就是主进程 previewImport 里最贵的那三步（查重是一次 IN 查询，可忽略）。
//
// 运行：node scripts/bench-import.mjs [文件数] [每文件KB]

import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const COUNT = Number(process.argv[2] ?? 200)
const KB = Number(process.argv[3] ?? 2)
const BUDGET_MS = 3000

const work = join(root, 'tmp', 'bench-import')
rmSync(work, { recursive: true, force: true })
mkdirSync(work, { recursive: true })

// 造数据：每文件 2 道题，题干按序号区分（避免哈希碰撞）
const body = (i) => {
  const pad = '这是一段用来把文件撑到目标体积的正文，覆盖中文与标点。'.repeat(8)
  return [
    `---`,
    `tags: [压测, case-${i}]`,
    `difficulty: ${(i % 10) + 1}`,
    `---`,
    `# 题目`,
    `第 ${i} 组第一题的题干 ${pad}`,
    `# 答案`,
    `答案 A`,
    `# 解析`,
    `解析 ${pad}`,
    ``,
    `# 题目`,
    `第 ${i} 组第二题的题干 $x^2+1$ ${pad}`,
    `# 答案`,
    `答案 B`
  ].join('\n')
}

const targetPad = Math.max(0, KB * 1024 - body(0).length)
const filler = targetPad > 0 ? '\n' + '填充'.repeat(Math.ceil(targetPad / 2)) : ''
for (let i = 0; i < COUNT; i++) writeFileSync(join(work, `note-${String(i).padStart(4, '0')}.md`), body(i) + filler)

const { parseDocument } = await import('../src/shared/parse.ts')
const { contentHash } = await import('../src/shared/hash.ts')

const files = readdirSync(work).filter((f) => f.endsWith('.md'))

// 预热一次，避免把 JIT/首次 require 的冷启动算进预算
const first = readFileSync(join(work, files[0]), 'utf8')
for (const item of parseDocument(first)) contentHash(item.content)

const t0 = performance.now()
let parsed = 0
let skippedFiles = 0
for (const name of files) {
  const text = readFileSync(join(work, name), 'utf8')
  const items = parseDocument(text, name)
  if (items.length === 0) skippedFiles++
  for (const it of items) {
    contentHash(it.content) // 预览阶段就要拿指纹去查重
    parsed++
  }
}
const elapsed = performance.now() - t0

const perFile = elapsed / files.length
console.log(`文件 ${files.length} 个 · 每题 ${KB}KB 目标体积`)
console.log(`解析出 ${parsed} 道题（空文件 ${skippedFiles} 个）`)
console.log(`耗时 ${elapsed.toFixed(0)} ms（${perFile.toFixed(2)} ms/文件）`)
console.log(`预算 ${BUDGET_MS} ms → ${elapsed <= BUDGET_MS ? 'PASS' : 'FAIL'}`)
process.exit(elapsed <= BUDGET_MS ? 0 : 1)
