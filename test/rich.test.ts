// v1.5.0 富文本切片断言：只认 asset://，外链不渲染（"不联网"的守门测试）
// 运行：node test/rich.test.ts

import assert from 'node:assert/strict'
import { hasAssetImage, tokenizeRich } from '../src/shared/rich.ts'
import { hasInlineFormat, tokenizeInline } from '../src/shared/mdInline.ts'
import { parseBlocks } from '../src/shared/mdBlocks.ts'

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

const SHA = 'a'.repeat(40)

test('纯文本：返回单个 text token，原样保留换行', () => {
  const t = tokenizeRich('第一行\n第二行')
  assert.equal(t.length, 1)
  assert.deepEqual(t[0], { type: 'text', text: '第一行\n第二行' })
})

test('单个图片：切成 text / image / text 三段', () => {
  const t = tokenizeRich(`看图![截图](asset://${SHA}.png)作答`)
  assert.equal(t.length, 3)
  assert.equal(t[0].type, 'text')
  assert.equal(t[1].type, 'image')
  assert.equal(t[1].alt, '截图')
  assert.equal(t[1].url, `asset://${SHA}.png`)
  assert.equal(t[1].name, `${SHA}.png`)
  assert.equal(t[2].type, 'text')
})

test('图片在行首 / 行尾 / 独占一行都能切', () => {
  const a = tokenizeRich(`![x](asset://${SHA}.jpg)后面`)
  assert.equal(a[0].type, 'image')
  const b = tokenizeRich(`前面![x](asset://${SHA}.jpg)`)
  assert.equal(b[b.length - 1].type, 'image')
  const c = tokenizeRich(`![x](asset://${SHA}.gif)`)
  assert.equal(c.length, 1)
  assert.equal(c[0].type, 'image')
})

test('多张图：按出现顺序排列', () => {
  const s = `![a](asset://${SHA}.png) 中间 ![b](asset://${'b'.repeat(40)}.webp)`
  const t = tokenizeRich(s)
  const imgs = t.filter((x) => x.type === 'image')
  assert.equal(imgs.length, 2)
  assert.equal(imgs[0].alt, 'a')
  assert.equal(imgs[1].alt, 'b')
})

test('外链图片不渲染（保持纯文本，绝不联网）', () => {
  const s = '![远程](https://example.com/a.png)'
  const t = tokenizeRich(s)
  assert.equal(t.length, 1)
  assert.equal(t[0].type, 'text')
  assert.equal(t[0].text, s)
})

test('相对路径 / 未落盘的引用不渲染', () => {
  for (const s of ['![a](pic.png)', '![a](asset://not-a-sha1.png)', `![a](asset://${SHA}.exe)`]) {
    const t = tokenizeRich(s)
    assert.equal(t.length, 1, `不该渲染：${s}`)
    assert.equal(t[0].type, 'text')
  }
})

test('空的 alt 也能渲染', () => {
  const t = tokenizeRich(`![](asset://${SHA}.png)`)
  assert.equal(t[0].type, 'image')
  assert.equal(t[0].alt, '')
})

test('大写扩展名/十六进制统一成小写（文件名大小写不敏感）', () => {
  const t = tokenizeRich(`![x](asset://${'A'.repeat(40)}.PNG)`)
  assert.equal(t[0].type, 'image')
  assert.equal(t[0].url, `asset://${SHA}.png`)
})

test('hasAssetImage：快速判断', () => {
  assert.equal(hasAssetImage(`![x](asset://${SHA}.png)`), true)
  assert.equal(hasAssetImage('![x](https://a.com/b.png)'), false)
  assert.equal(hasAssetImage('没有图片'), false)
})

test('恶意文本不会被当成 HTML（token 化后仍是纯文本）', () => {
  const t = tokenizeRich('<img src=x onerror=alert(1)>')
  assert.equal(t.length, 1)
  assert.equal(t[0].type, 'text')
  assert.equal(t[0].text, '<img src=x onerror=alert(1)>')
})

// ---------- v1.6.3：行内 Markdown（**加粗** / `代码`） ----------

test('行内：纯文本原样一个 token', () => {
  assert.deepEqual(tokenizeInline('就是一句话'), [{ type: 'text', text: '就是一句话' }])
})

test('行内：**加粗** 切成 text / bold / text', () => {
  const t = tokenizeInline('狭义软件通常指**程序和数据**，不含文档')
  assert.equal(t.length, 3)
  assert.deepEqual(t[0], { type: 'text', text: '狭义软件通常指' })
  assert.deepEqual(t[1], { type: 'bold', text: '程序和数据' })
  assert.equal(t[2].type, 'text')
})

test('行内：多个加粗 + 行首行尾都能切', () => {
  const t = tokenizeInline('**甲**中间**乙**')
  assert.deepEqual(
    t.map((x) => [x.type, (x as { text?: string }).text ?? '']),
    [
      ['bold', '甲'],
      ['text', '中间'],
      ['bold', '乙']
    ]
  )
})

test('行内：`代码` 渲染成 code，且里面不解析加粗', () => {
  const t = tokenizeInline('用 `**x**` 表示加粗')
  assert.equal(t[1].type, 'code')
  const code = t[1] as { type: 'code'; text: string }
  assert.equal(code.text, '**x**')
})

test('行内：单个 * 不误伤（乘法必须原样）', () => {
  assert.deepEqual(tokenizeInline('2*3=6'), [{ type: 'text', text: '2*3=6' }])
  assert.deepEqual(tokenizeInline('a*b'), [{ type: 'text', text: 'a*b' }])
})

test('行内：不闭合的 ** 当普通文本，不吞内容', () => {
  const t = tokenizeInline('这里 **没闭合')
  assert.equal(t.length, 1)
  assert.equal(t[0].type, 'text')
  assert.equal(t[0].text, '这里 **没闭合')
})

test('hasInlineFormat：判断有没有格式可渲染', () => {
  assert.equal(hasInlineFormat('普通文字'), false)
  assert.equal(hasInlineFormat('**粗**'), true)
  assert.equal(hasInlineFormat('`x`'), true)
})

// ---------- v1.8：完整行内 Markdown 与块级 Markdown ----------

test('行内：*斜体* 在边界规则下生效，2*3=6 / a*b 仍不动', () => {
  const t = tokenizeInline('这是*重点*内容')
  assert.deepEqual(t.map((x) => x.type), ['text', 'italic', 'text'])
  assert.equal((t[1] as { text: string }).text, '重点')
  assert.deepEqual(tokenizeInline('2*3=6'), [{ type: 'text', text: '2*3=6' }])
  assert.deepEqual(tokenizeInline('a*b*c'), [{ type: 'text', text: 'a*b*c' }])
})

test('行内：~~删除线~~ 与链接只显示文字', () => {
  const t = tokenizeInline('~~旧~~ [文档](https://example.com) [[笔记|别名]]')
  const strike = t.find((x) => x.type === 'strike')
  assert.equal(strike && (strike as { text: string }).text, '旧')
  const links = t.filter((x) => x.type === 'link') as { text: string }[]
  assert.deepEqual(links.map((x) => x.text), ['文档', '别名'])
  // 链接 URL 不进入 token，渲染层不会生成可点击外链
  assert.equal(JSON.stringify(t).includes('example.com'), false)
})

test('行内：asset:// 图片切 image token；外链图片仍是文本', () => {
  const t = tokenizeInline(`看图 ![x](asset://${SHA}.PNG) 作答`)
  const img = t.find((x) => x.type === 'image') as { url: string; alt: string }
  assert.equal(img.url, `asset://${SHA}.png`)
  assert.equal(img.alt, 'x')
  const external = tokenizeInline('![远程](https://example.com/a.png)')
  assert.equal(external.some((x) => x.type === 'image'), false, '外链图片绝不渲染')
})

test('块级：标题 / 段落 / 加粗', () => {
  const b = parseBlocks('# 题目\n\n第一行 **加粗**\n第二行')
  assert.equal(b.length, 2)
  assert.equal(b[0].type, 'heading')
  assert.equal((b[0] as { level: number }).level, 1)
  assert.equal((b[0] as { text: string }).text, '题目')
  assert.equal(b[1].type, 'paragraph')
  assert.equal((b[1] as { text: string }).text, '第一行 **加粗**\n第二行')
})

test('块级：无序列表 / 有序列表（保留起始编号）', () => {
  const ul = parseBlocks('- 甲\n- 乙\n- 丙')
  assert.equal(ul.length, 1)
  assert.equal(ul[0].type, 'list')
  assert.equal((ul[0] as { ordered: boolean }).ordered, false)
  assert.deepEqual((ul[0] as { items: string[] }).items, ['甲', '乙', '丙'])
  const ol = parseBlocks('3. 开始\n4. 继续')
  assert.equal((ol[0] as { ordered: boolean }).ordered, true)
  assert.equal((ol[0] as { start: number }).start, 3)
  assert.deepEqual((ol[0] as { items: string[] }).items, ['开始', '继续'])
})

test('块级：围栏代码块原样保留（不解析里面的 ** 和 #）', () => {
  const b = parseBlocks('```python\n# 不是标题\nprint("**x**")\n```')
  assert.equal(b.length, 1)
  assert.equal(b[0].type, 'code')
  assert.equal((b[0] as { lang: string }).lang, 'python')
  assert.equal((b[0] as { text: string }).text, '# 不是标题\nprint("**x**")')
})

test('块级：引用 / 分隔线 / 表格（带对齐）', () => {
  const b = parseBlocks('> 引用一\n> 引用二\n\n---\n\n| 名称 | 值 |\n| :--- | ---: |\n| 甲 | 1 |\n| 乙 | 2 |')
  assert.equal(b[0].type, 'quote')
  assert.equal((b[0] as { text: string }).text, '引用一\n引用二')
  assert.equal(b[1].type, 'hr')
  assert.equal(b[2].type, 'table')
  const t = b[2] as { header: string[]; rows: string[][]; align: (string | null)[] }
  assert.deepEqual(t.header, ['名称', '值'])
  assert.deepEqual(t.rows, [['甲', '1'], ['乙', '2']])
  assert.deepEqual(t.align, ['left', 'right'])
})

test('块级：公式 $...$ / $$...$$ 与 HTML 原样当文本，不被吞掉也不执行', () => {
  const b = parseBlocks('求 $x^2$ 的导数\n\n$$a*b*c$$\n\n<b>不是标签</b>')
  assert.equal(b.length, 3)
  assert.equal((b[0] as { text: string }).text.includes('$x^2$'), true)
  assert.equal((b[1] as { text: string }).text.includes('$$a*b*c$$'), true)
  assert.equal((b[2] as { text: string }).text, '<b>不是标签</b>')
})

console.log(`\n全部 ${passed} 条断言通过`)
