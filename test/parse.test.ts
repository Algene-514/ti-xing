// v1.3.0 解析器断言：不依赖 electron / better-sqlite3，可脱离开原生模块单独跑
// 运行：node test/parse.test.ts（Node 22+ 原生擦除类型）；也跑在 npm run test:parse

import assert from 'node:assert/strict'
import { normalizeDifficulty, normalizeTags, parseDocument, scanBody } from '../src/shared/parse.ts'
import { plainLine, plainTextOf, titleTextOf } from '../src/shared/plain.ts'
import { contentHash, HASH_LEN } from '../src/shared/hash.ts'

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

// ---------- plain：纯文本口径 ----------

test('plain：强调/代码/链接标记被剥掉，文字保留', () => {
  assert.equal(plainTextOf('**求** `1+1` 的 [值](http://x)'), '求 1+1 的 值')
})

test('plain：图片引用只保留 alt 文字，链接地址不进指纹', () => {
  assert.equal(plainTextOf('看图 ![截图](a.png) 再答'), '看图 截图 再答')
  assert.equal(plainTextOf('看图 ![截图](b.png) 再答'), plainTextOf('看图 ![截图](a.png) 再答'))
})

test('plain：Obsidian 嵌入的可见文字 = 文件名去扩展名（与改写后一致）', () => {
  assert.equal(plainTextOf('看图 ![[Pasted image.png]] 再答'), '看图 Pasted image 再答')
  assert.equal(plainTextOf('![[folder/Pasted image.png|别名]]'), '别名')
})

test('plain：图片改写前后指纹必须相同（去重的生死线）', () => {
  // v1.3.0 会把左边改写成右边；两者指纹不等 = 同一道题导两次变两道
  assert.equal(contentHash('![[Pasted image.png]]'), contentHash('![Pasted image](asset://abc.png)'))
  assert.equal(contentHash('![截图](a.png)'), contentHash('![截图](asset://deadbeef.png)'))
  assert.equal(contentHash('![[x.png]]\n看图答题'), contentHash('![x](asset://aa.png)\n看图答题'))
  assert.equal(contentHash('看图 ![[Pasted image.png]] 再答'), contentHash('看图 ![Pasted image](asset://x.png) 再答'))
})

test('plain：公式保留内部文字', () => {
  assert.equal(plainTextOf('求 $x^2$ 的导'), '求 x^2 的导')
  assert.equal(plainTextOf('$$E=mc^2$$'), 'E=mc^2')
})

test('plain：块级前缀（标题/引用/列表）去掉', () => {
  assert.equal(plainTextOf('## 题干\n> 引用\n- 第一项\n1. 第二项'), '题干\n引用\n第一项\n第二项')
})

test('plain：snake_case 不被当成下划线强调', () => {
  assert.equal(plainLine('content_hash 与 _强调_'), 'content_hash 与 强调')
})

test('plain：空行被压掉，行内空白归一', () => {
  assert.equal(plainTextOf('第一行\n\n\n第二行   带空格'), '第一行\n第二行 带空格')
})

test('plain：标题取首行且截 30 字', () => {
  assert.equal(titleTextOf('**求** $x^2$ 的导数'), '求 x^2 的导数')
  const long = '一'.repeat(50)
  assert.equal(titleTextOf(long).length, 30)
})

// ---------- hash：去重口径 ----------

test('hash：渲染等价的两种写法指纹相同', () => {
  assert.equal(contentHash('**求** 1+1'), contentHash('求 1+1'))
  assert.equal(contentHash('求 1+1\n'), contentHash('求 1+1'))
})

test('hash：不同题指纹不同，长度固定 16', () => {
  assert.equal(contentHash('求 1+1').length, HASH_LEN)
  assert.notEqual(contentHash('求 1+1'), contentHash('求 1+2'))
})

// ---------- parse：老语法（v1.0 契约，必须继续成立） ----------

test('parse：标准三段切分', () => {
  const [q] = parseDocument('# 题目\n求 1+1\n# 答案\n2\n# 解析\n小学数学')
  assert.equal(q.content, '求 1+1')
  assert.equal(q.answer, '2')
  assert.equal(q.analysis, '小学数学')
})

test('parse：一个文件多块', () => {
  const qs = parseDocument('# 题目\nA\n# 答案\n1\n\n# 题目\nB\n# 答案\n2')
  assert.equal(qs.length, 2)
  assert.equal(qs[1].content, 'B')
  assert.equal(qs[1].analysis, '')
})

test('parse：没有「题目」行 → 整篇当题干', () => {
  const qs = parseDocument('随便一段话\n没有标记')
  assert.equal(qs.length, 1)
  assert.equal(qs[0].content, '随便一段话\n没有标记')
  assert.equal(qs[0].answer, '')
})

test('parse：CRLF 与首尾空白被归一', () => {
  const [q] = parseDocument('\r\n# 题目\r\nA\r\n\r\n# 答案\r\n1\r\n')
  assert.equal(q.content, 'A')
  assert.equal(q.answer, '1')
})

// ---------- parse：v1.3 关键词兼容 ----------

test('parse：题干/问题/解答/解析与思路 等价', () => {
  const [q] = parseDocument('## 问题\n求 2+2\n## 解答\n4\n## 解析与思路\n加法')
  assert.equal(q.content, '求 2+2')
  assert.equal(q.answer, '4')
  assert.equal(q.analysis, '加法')
})

test('parse：正文里单独一行的「答案」不算段落标题（必须有 #）', () => {
  const [q] = parseDocument('# 题目\n答案是下面这个\n答案\n1+1=2')
  assert.equal(q.answer, '')
  assert.match(q.content, /答案是下面这个/)
})

// ---------- parse：quiz 围栏块 ----------

test('parse：quiz 块按 --- 切成题干/答案', () => {
  const [q] = parseDocument('```quiz\n求 1+1\n---\n2\n```')
  assert.equal(q.content, '求 1+1')
  assert.equal(q.answer, '2')
  assert.equal(q.analysis, '')
})

test('parse：quiz 块三段 → 第三段进解析', () => {
  const [q] = parseDocument('```quiz\n求 1+1\n---\n2\n---\n小学题\n```')
  assert.equal(q.analysis, '小学题')
})

test('parse：多个 quiz 块 + 与老语法混用按出现顺序', () => {
  const raw = '```quiz\n第一道\n---\nA\n```\n\n# 题目\n第二道\n# 答案\nB'
  const qs = parseDocument(raw)
  assert.equal(qs.length, 2)
  assert.equal(qs[0].content, '第一道')
  assert.equal(qs[1].content, '第二道')
})

test('parse：只有 quiz 块时不会把围栏当整篇题干', () => {
  const qs = parseDocument('```quiz\n只有这道\n---\nA\n```')
  assert.equal(qs.length, 1)
  assert.equal(qs[0].content, '只有这道')
})

// ---------- parse：frontmatter ----------

test('parse：frontmatter 数组标签 → 每道题都带', () => {
  const qs = parseDocument('---\ntags: [高数, 极限]\n---\n# 题目\n求极限')
  assert.deepEqual(qs[0].tags, ['高数', '极限'])
  assert.equal(qs[0].content, '求极限')
})

test('parse：frontmatter 逗号标签（中英文都认）', () => {
  const qs = parseDocument('---\ntags: 高数，极限\n---\n# 题目\nA')
  assert.deepEqual(qs[0].tags, ['高数', '极限'])
  assert.deepEqual(parseDocument('---\ntags: a,b\n---\n# 题目\nA')[0].tags, ['a', 'b'])
})

test('parse：标签去重不分大小写', () => {
  assert.deepEqual(normalizeTags(['Calc', 'calc', '  ']), ['Calc'])
})

test('parse：difficulty 缺省 5、越界夹到 1/10、小数取整', () => {
  assert.equal(parseDocument('# 题目\nA')[0].difficulty, 5)
  assert.equal(parseDocument('---\ndifficulty: 3\n---\n# 题目\nA')[0].difficulty, 3)
  assert.equal(parseDocument('---\ndifficulty: 99\n---\n# 题目\nA')[0].difficulty, 10)
  assert.equal(parseDocument('---\ndifficulty: 0\n---\n# 题目\nA')[0].difficulty, 1)
  assert.equal(normalizeDifficulty('3.7'), 4)
  assert.equal(normalizeDifficulty('abc'), 5)
})

test('parse：正文以 --- 开头但 YAML 坏掉 → 当正文处理，不丢题', () => {
  const raw = '---\n这是一段正文\n---\n# 题目\nA'
  const qs = parseDocument(raw)
  assert.ok(qs.length >= 1)
})

test('parse：空文件 → 0 道题', () => {
  assert.equal(parseDocument('').length, 0)
  assert.equal(parseDocument('   \n\n  ').length, 0)
})

test('scanBody 单独可用（老 parseMarkdown 的底层）', () => {
  assert.equal(scanBody('# 题目\nA\n# 答案\n1').length, 1)
})

console.log(`\n全部 ${passed} 条断言通过`)
