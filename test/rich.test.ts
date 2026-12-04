// v1.5.0 富文本切片断言：只认 asset://，外链不渲染（"不联网"的守门测试）
// 运行：node test/rich.test.ts

import assert from 'node:assert/strict'
import { hasAssetImage, tokenizeRich } from '../src/shared/rich.ts'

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

console.log(`\n全部 ${passed} 条断言通过`)
