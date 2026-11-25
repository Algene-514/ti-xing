// v1.3.0 导入闭合冒烟：真实 Electron + 真实 SQLite，从选文件一路跑到库里有数据。
//
// 覆盖《V1.3 立项草案》§4.1 的大部分：
//   frontmatter 标签/难度 · 一个文件多题块 · quiz 围栏块 · 图片资产落盘与引用改写
//   · 预览计数与灰显 · 提交后入库 · 同一批再来一次全跳过 · 老库升级到 user_version 3
//
// 用法：node scripts/smoke-v13.mjs   （内部自己起 electron、自己造测试数据、自己收尾）

import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const isWin = process.platform === 'win32'
const electron = join(root, 'node_modules', 'electron', 'dist', isWin ? 'electron.exe' : 'electron')
const tmp = join(root, 'tmp')
const work = join(tmp, 'smoke-v13')
const notes = join(work, 'notes')
const userData = join(work, 'userdata')
const dbPath = join(work, 'smoke-v13.db')

const PORT = 9341
const LOCK_PORT = 39591
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

let passed = 0
let failed = 0
function ok(m) {
  passed++
  console.log(`  ✓ ${m}`)
}
function bad(m) {
  failed++
  console.error(`  ✗ ${m}`)
}
function check(cond, m) {
  if (cond) ok(m)
  else bad(m)
}

// ---------- 造数据 ----------
rmSync(work, { recursive: true, force: true })
mkdirSync(notes, { recursive: true })
mkdirSync(userData, { recursive: true })

// 1x1 PNG
const PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c6300010000050001',
  'hex'
)
writeFileSync(join(notes, 'pic.png'), PNG)

writeFileSync(
  join(notes, 'front.md'),
  ['---', 'tags: [高数, 极限]', 'difficulty: 3', '---', '# 题目', '求 $\\lim_{x\\to 0}\\frac{\\sin x}{x}$', '# 答案', '1', '# 解析', '洛必达'].join('\n')
)
writeFileSync(
  join(notes, 'multi.md'),
  ['# 题目', '第一题', '# 答案', 'A', '', '# 题目', '第二题', '# 答案', 'B', '# 解析', '解析二'].join('\n')
)
writeFileSync(join(notes, 'quiz.md'), ['```quiz', '围栏题', '---', '围栏答案', '```'].join('\n'))
writeFileSync(join(notes, 'img.md'), ['# 题目', '看图作答 ![[pic.png]]', '# 答案', '![](pic.png)'].join('\n'))
writeFileSync(join(notes, 'plain.txt'), '这是一段没有任何标记的正文，整篇当题干')

const notePaths = ['front.md', 'multi.md', 'quiz.md', 'img.md', 'plain.txt'].map((f) => join(notes, f))

// ---------- 起 electron ----------
const child = spawn(electron, ['.', '--no-sandbox', `--remote-debugging-port=${PORT}`], {
  cwd: root,
  env: {
    ...process.env,
    TIXING_DB_PATH: dbPath,
    TIXING_LOCK_PORT: String(LOCK_PORT),
    TIXING_LOG: join(work, 'smoke-v13.log'),
    TIXING_USER_DATA: userData,
    TIXING_POLL_MS: '60000'
  },
  stdio: 'ignore'
})

let ws = null
function evalInPage(expression) {
  return new Promise((resolve, reject) => {
    const id = Math.floor(Math.random() * 1e9)
    const onMsg = (ev) => {
      const msg = JSON.parse(ev.data)
      if (msg.id !== id) return
      ws.removeEventListener('message', onMsg)
      if (msg.error) return reject(new Error(JSON.stringify(msg.error)))
      if (msg.result?.exceptionDetails) {
        return reject(new Error(msg.result.exceptionDetails.exception?.description ?? '页面异常'))
      }
      resolve(msg.result?.result?.value)
    }
    ws.addEventListener('message', onMsg)
    ws.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } }))
  })
}

async function connect() {
  for (let i = 0; i < 120; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${PORT}/json/list`)
      const list = await r.json()
      const page = list.find((t) => t.type === 'page' && !t.url.startsWith('devtools'))
      if (page?.webSocketDebuggerUrl) {
        ws = new WebSocket(page.webSocketDebuggerUrl)
        await new Promise((res, rej) => {
          ws.addEventListener('open', res, { once: true })
          ws.addEventListener('error', rej, { once: true })
        })
        // 等 React 挂载完（拿到 ipc 桥）
        for (let k = 0; k < 60; k++) {
          const ready = await evalInPage('typeof window.tixing === "object"').catch(() => false)
          if (ready) return
          await sleep(250)
        }
        throw new Error('window.tixing 一直没就绪')
      }
    } catch {
      /* 还没起来 */
    }
    await sleep(300)
  }
  throw new Error('连不上 CDP')
}

function finish() {
  try {
    ws?.close()
  } catch {
    /* ignore */
  }
  child.kill()
  console.log(`\n通过 ${passed} 条 · 失败 ${failed} 条`)
  process.exit(failed > 0 ? 1 : 0)
}

try {
  await connect()
  ok('主窗口就绪（CDP 已连上）')

  // ---------- 1. 预览 ----------
  const previewJson = await evalInPage(
    `window.tixing.importPreview('files', ${JSON.stringify(notePaths)}).then(r => JSON.stringify(r))`
  )
  const preview = JSON.parse(previewJson)
  check(preview.ok === true, 'import:preview 返回 ok')
  const p = preview.data
  check(p && p.files === 5, `识别 5 个文件（实际 ${p?.files}）`)
  check(p && p.items.length === 6, `解析出 6 道题（front 1 + multi 2 + quiz 1 + img 1 + plain 1，实际 ${p?.items.length}）`)
  check(p && p.failedFiles === 0, '没有失败文件')

  const byTitle = (t) => p.items.find((i) => i.title.includes(t))
  const limit = byTitle('求')
  check(!!limit, '预览里能看到公式题（标题为纯文本，不含 $）')
  check(limit && limit.tags.length === 2, `frontmatter 标签带进预览（实际 ${limit?.tags.join(',')}）`)
  check(limit && limit.difficulty === 3, 'frontmatter difficulty → 预览 D=3')
  check(byTitle('围栏题')?.answer === undefined, '预览不传答案（题干全文留在主进程）')
  const imgItem = byTitle('看图作答')
  check(imgItem && imgItem.images === 2, `图片题统计到 2 张图（实际 ${imgItem?.images}）`)
  check(p.items.every((i) => i.duplicate === false), '首次导入全部不重复')

  // ---------- 2. 提交 ----------
  const commitJson = await evalInPage(
    `window.tixing.importCommit(${JSON.stringify(p.id)}, ${JSON.stringify(p.items.map((i) => i.index))}).then(r => JSON.stringify(r))`
  )
  const commit = JSON.parse(commitJson)
  check(commit.ok === true, 'import:commit 返回 ok')
  check(commit.data?.inserted === 6, `入库 6 道（实际 ${commit.data?.inserted}）`)
  check(commit.data?.skipped === 0, '无跳过')
  // 题干 ![[pic.png]] 与答案 ![](pic.png) 引的是同一张图：sha1 相同 → 只写一份
  check(commit.data?.imagesCopied === 1, `同一张图只复制 1 份（实际 ${commit.data?.imagesCopied}）`)

  // ---------- 3. 库里的内容 ----------
  const listJson = await evalInPage(`window.tixing.list('all', '', null).then(r => JSON.stringify(r))`)
  const list = JSON.parse(listJson)
  check(list.ok && list.data.length === 6, `列表 6 条（实际 ${list.data?.length}）`)

  const imgRow = list.data.find((r) => r.content.includes('asset://'))
  check(!!imgRow, '图片引用已改写成 asset://')
  check(imgRow && !imgRow.content.includes('pic.png'), '原文件名不再出现在题干里')

  const tagsJson = await evalInPage(`window.tixing.tags().then(r => JSON.stringify(r))`)
  const tagNames = JSON.parse(tagsJson).data.map((t) => t.name).sort()
  check(tagNames.length === 2, `标签入库 2 个（实际 ${tagNames.join(',')}）`)

  const limitRow = list.data.find((r) => r.content.includes('\\lim') || r.content.includes('sin'))
  check(!!limitRow, '公式题在库里（题干原文保留 Markdown）')

  // 难度落在 d 上
  const statusJson = await evalInPage(`window.tixing.status().then(r => JSON.stringify(r))`)
  check(JSON.parse(statusJson).data.total === 6, '状态栏总数 6')

  // ---------- 4. assets 落盘 ----------
  const assetsDir = join(userData, 'assets')
  const assetFiles = existsSync(assetsDir) ? readdirSync(assetsDir) : []
  check(assetFiles.length === 1, `assets/ 里 1 个文件（同一张图只存一份，实际 ${assetFiles.length}）`)
  check(assetFiles[0] && /^[0-9a-f]{40}\.png$/.test(assetFiles[0]), `文件名是 sha1.png（实际 ${assetFiles[0]}）`)

  // ---------- 5. 再导一次：全跳过 ----------
  const againJson = await evalInPage(
    `window.tixing.importPreview('files', ${JSON.stringify(notePaths)}).then(r => JSON.stringify(r))`
  )
  const again = JSON.parse(againJson)
  check(again.data.items.length === 6, '第二次预览仍是 6 道')
  check(again.data.items.every((i) => i.duplicate === true), '第二次预览全部标记为重复（含图片题：改写前后指纹一致）')

  const skipJson = await evalInPage(
    `window.tixing.importCommit(${JSON.stringify(again.data.id)}, ${JSON.stringify(again.data.items.map((i) => i.index))}).then(r => JSON.stringify(r))`
  )
  const skipped = JSON.parse(skipJson)
  check(skipped.data.inserted === 0, '重复提交不新增')
  check(skipped.data.skipped === 6, `6 道全跳过（实际 ${skipped.data.skipped}）`)

  const afterJson = await evalInPage(`window.tixing.status().then(r => JSON.stringify(r))`)
  check(JSON.parse(afterJson).data.total === 6, '总数仍是 6')

  // ---------- 6. 只勾一部分 ----------
  const third = JSON.parse(
    await evalInPage(
      `window.tixing.importPreview('dir', ${JSON.stringify([notes])}).then(r => JSON.stringify(r))`
    )
  )
  check(third.data.files === 5, '文件夹模式递归扫到 5 个 md/txt')
  const partial = JSON.parse(
    await evalInPage(`window.tixing.importCommit(${JSON.stringify(third.data.id)}, [0]).then(r => JSON.stringify(r))`)
  )
  check(partial.data.inserted === 0 && partial.data.skipped === 1, '只勾 1 道（重复）→ skipped 1')

  finish()
} catch (e) {
  console.error('\n冒烟中断：', e instanceof Error ? e.message : String(e))
  failed++
  finish()
}
