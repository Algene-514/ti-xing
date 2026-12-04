// v1.5.0 图片闭环冒烟：真实 Electron + CDP，不出网。
//
// ⚠️ 必须在 unrestricted 文件权限下跑：受限沙箱里 electron 会卡在 whenReady（日志停在
//    "calling whenReady"，CDP 连不上），与 npm run build 的 EPERM 是同一类限制。
//
// 要证明的四件事（对应交接总结 §3.3）：
//   1. `asset:save` 把字节落盘并返回 `asset://<40hex>.<ext>`
//   2. `protocol.handle('asset')` 真的把图喂给渲染进程（naturalWidth > 0 是唯一铁证）
//   3. 编辑框粘贴图片 → 光标处插 `![](asset://…)` → 保存 → 详情页看到图
//   4. 白名单外 / 路径穿越的文件名被 400 拒掉
//
// 用法：node scripts/smoke-v15.mjs

// 用法：
//   node scripts/smoke-v15.mjs                 ← 测源码产物（out/，需先 npm run build）
//   node scripts/smoke-v15.mjs <打包版 exe>     ← 测打包产物（asar 内的 protocol.handle 要单独验）

import { spawn } from 'node:child_process'
import { mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const isWin = process.platform === 'win32'
const packagedExe = process.argv[2]
const electron = packagedExe
  ? packagedExe
  : join(root, 'node_modules', 'electron', 'dist', isWin ? 'electron.exe' : 'electron')
const work = join(root, 'tmp', 'smoke-v15')
const userData = join(work, 'userdata')
const assetsDir = join(userData, 'assets')
const dbPath = join(work, 'smoke-v15.db')

const PORT = 9346
const LOCK_PORT = 39596
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

console.log(packagedExe ? `测打包产物：${packagedExe}` : '测源码产物（out/）')

/** 手写一张 24 位 BMP（Chromium 的 canvas 不会编码 bmp，只能自己拼头） */
function makeBmp(w, h, rgb) {
  const rowSize = Math.ceil((w * 3) / 4) * 4
  const dataSize = rowSize * h
  const buf = Buffer.alloc(54 + dataSize)
  buf.write('BM', 0)
  buf.writeUInt32LE(54 + dataSize, 2)
  buf.writeUInt32LE(54, 10)
  buf.writeUInt32LE(40, 14)
  buf.writeInt32LE(w, 18)
  buf.writeInt32LE(h, 22)
  buf.writeUInt16LE(1, 26)
  buf.writeUInt16LE(24, 28)
  buf.writeUInt32LE(dataSize, 34)
  buf.writeInt32LE(2835, 38)
  buf.writeInt32LE(2835, 42)
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const o = 54 + y * rowSize + x * 3
      buf[o] = rgb.b
      buf[o + 1] = rgb.g
      buf[o + 2] = rgb.r
    }
  }
  return buf
}

let passed = 0
let failed = 0
function check(cond, m) {
  if (cond) {
    passed++
    console.log(`  ✓ ${m}`)
  } else {
    failed++
    console.error(`  ✗ ${m}`)
  }
}

rmSync(work, { recursive: true, force: true })
mkdirSync(userData, { recursive: true })

// 源码产物要传 '.'（electron 的入口）；打包版 exe 自带入口，只给开关
const spawnArgs = packagedExe
  ? ['--no-sandbox', `--remote-debugging-port=${PORT}`]
  : ['.', '--no-sandbox', `--remote-debugging-port=${PORT}`]
const child = spawn(electron, spawnArgs, {
  cwd: packagedExe ? dirname(packagedExe) : root,
  env: {
    ...process.env,
    TIXING_DB_PATH: dbPath,
    TIXING_LOCK_PORT: String(LOCK_PORT),
    TIXING_LOG: join(work, 'smoke-v15.log'),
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
    ws.send(
      JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } })
    )
  })
}

/** 连主窗口 */
async function connect(filter) {
  for (let i = 0; i < 120; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()
      const page = list.filter((t) => t.type === 'page' && !t.url.startsWith('devtools')).find(filter)
      if (page?.webSocketDebuggerUrl) {
        const sock = new WebSocket(page.webSocketDebuggerUrl)
        await new Promise((res, rej) => {
          sock.addEventListener('open', res, { once: true })
          sock.addEventListener('error', rej, { once: true })
        })
        return sock
      }
    } catch {
      /* 还没起来 */
    }
    await sleep(300)
  }
  return null
}

/** 用任意 socket 执行表达式 */
function evalOn(sock, expression) {
  const prev = ws
  ws = sock
  return evalInPage(expression).finally(() => {
    ws = prev
  })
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
  // 主窗口 target 的 url 形如 file:///.../index.html 或 dev 的 http://localhost:5173
  const mainSock = await connect((t) => !t.url.includes('quiz'))
  ws = mainSock
  if (!ws) throw new Error('连不上主窗口 CDP')
  // 等 React 挂载完（window.tixing 就绪 ≠ 页面渲染完）
  for (let k = 0; k < 80; k++) {
    if (await evalInPage('!!document.querySelector(".list-pane")').catch(() => false)) break
    await sleep(250)
  }
  check(true, '主窗口就绪')

  // ---------- 1. asset:save ----------
  const saved = JSON.parse(
    await evalInPage(`(async () => {
      const c = document.createElement('canvas'); c.width = 4; c.height = 4
      const g = c.getContext('2d'); g.fillStyle = '#cc0000'; g.fillRect(0, 0, 4, 4)
      const bin = atob(c.toDataURL('image/png').split(',')[1])
      const bytes = new Uint8Array(bin.length)
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
      window.__pngBytes = Array.from(bytes)
      const r = await window.tixing.assetSave(bytes, 'png')
      return JSON.stringify({ r, len: bytes.length })
    })()`)
  )
  check(saved.r.ok === true, `assetSave 成功（${saved.r.error ?? 'ok'}）`)
  const url = saved.r.data?.url ?? ''
  check(/^asset:\/\/[0-9a-f]{40}\.png$/.test(url), `返回 asset://<sha1>.png（实际 ${url}）`)

  // 同一个字节重复保存只存一份
  const again = JSON.parse(
    await evalInPage(
      `window.tixing.assetSave(new Uint8Array(window.__pngBytes), 'png').then(r => JSON.stringify(r))`
    )
  )
  check(
    again.ok === true && again.data?.name === saved.r.data?.name,
    `相同内容重复保存 → 同一个文件（实际 ${again.data?.name ?? again.error}）`
  )

  // ---------- 2. 协议真的能读回图片 ----------
  const imgOk = JSON.parse(
    await evalInPage(`new Promise((resolve) => {
      const img = new Image()
      img.onload = () => resolve(JSON.stringify({ w: img.naturalWidth, h: img.naturalHeight }))
      img.onerror = (e) => resolve(JSON.stringify({ w: 0, err: String(e?.type ?? 'error') }))
      img.src = ${JSON.stringify(url)}
    })`)
  )
  check(imgOk.w === 4, `<img> 载入成功且 naturalWidth=4（实际 ${JSON.stringify(imgOk)}）`)

  // ---------- 2b. 其他格式也要能显示（mimeOf 的映射不能只是摆设） ----------
  const bmpB64 = makeBmp(4, 4, { r: 204, g: 0, b: 0 }).toString('base64')
  const fmt = JSON.parse(
    await evalInPage(`(async () => {
      const out = {}
      const dataUrlOf = (type) => {
        const c = document.createElement('canvas'); c.width = 4; c.height = 4
        const g = c.getContext('2d'); g.fillStyle = '#cc0000'; g.fillRect(0, 0, 4, 4)
        return c.toDataURL(type)
      }
      const toBytes = (dataUrl) => {
        const bin = atob(dataUrl.split(',')[1]); const b = new Uint8Array(bin.length)
        for (let i = 0; i < bin.length; i++) b[i] = bin.charCodeAt(i)
        return b
      }
      const load = (url) => new Promise((res) => {
        const img = new Image()
        img.onload = () => res(img.naturalWidth)
        img.onerror = () => res(0)
        img.src = url
      })
      for (const [ext, type] of [['webp', 'image/webp'], ['jpg', 'image/jpeg']]) {
        const r = await window.tixing.assetSave(toBytes(dataUrlOf(type)), ext)
        out[ext] = r.ok ? await load(r.data.url) : 'save-fail:' + r.error
      }
      const bin = atob(${JSON.stringify(bmpB64)})
      const bytes = new Uint8Array(bin.length)
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
      const rb = await window.tixing.assetSave(bytes, 'bmp')
      out.bmp = rb.ok ? await load(rb.data.url) : 'save-fail:' + rb.error
      return JSON.stringify(out)
    })()`)
  )
  check(fmt.webp === 4, `webp 能显示（naturalWidth=${fmt.webp}）`)
  check(fmt.jpg === 4, `jpg 能显示（naturalWidth=${fmt.jpg}）`)
  check(fmt.bmp === 4, `bmp 能显示（naturalWidth=${fmt.bmp}）`)

  // ---------- 3. 白名单 / 路径穿越被拒 ----------
  // CSP 不放行 fetch(asset:)，所以探针用 <img>：onerror 说明读不出来。
  // 但 onerror 分不清 400 和 404，因此再对比主进程日志里「请求被拒」的条数。
  const logPath = join(work, 'smoke-v15.log')
  const rejectedCount = () => {
    try {
      return (readFileSync(logPath, 'utf8').match(/asset 请求被拒/g) ?? []).length
    } catch {
      return 0
    }
  }
  const badName = /^asset:\/\/([0-9a-f]{40})\.png$/.exec(url)[1]
  const loadImg = (src) =>
    evalInPage(`new Promise((resolve) => {
      const img = new Image()
      img.onload = () => resolve('load:' + img.naturalWidth)
      img.onerror = () => resolve('error')
      img.src = ${JSON.stringify(src)}
      setTimeout(() => resolve('timeout'), 3000)
    })`)

  const before = rejectedCount()
  const badCases = [
    ['扩展名不在白名单', `asset://${badName}.exe`],
    ['文件名不是 40 位 hex', 'asset://zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz.png'],
    ['路径穿越', `asset://${badName}.png/../../../etc/passwd`],
    ['不存在的 sha1（应 404）', `asset://${'0'.repeat(40)}.png`]
  ]
  const results = []
  for (const [label, bad] of badCases) {
    results.push([label, await loadImg(bad)])
  }
  check(
    results.every(([, r]) => r === 'error'),
    `四个非法地址都读不到图（${results.map(([l, r]) => `${l}:${r}`).join(' / ')}）`
  )
  await sleep(400)
  check(rejectedCount() - before >= 3, `白名单在主进程侧真的拒了（新增 ${rejectedCount() - before} 条拒绝日志）`)

  // ---------- 4. 编辑框粘贴 → 插入引用 ----------
  const clicked = await evalInPage(
    `(() => { const b = [...document.querySelectorAll('button')].find((x) => x.textContent.includes('新建题目')); if (!b) return false; b.click(); return true })()`
  )
  check(clicked === true, '点开「新建题目」表单')
  await sleep(400)

  const pasted = JSON.parse(
    await evalInPage(`(async () => {
      const ta = document.querySelector('form.form textarea')
      if (!ta) return JSON.stringify({ err: 'no-textarea' })
      const c = document.createElement('canvas'); c.width = 4; c.height = 4
      const g = c.getContext('2d'); g.fillStyle = '#cc0000'; g.fillRect(0, 0, 4, 4)
      const bin = atob(c.toDataURL('image/png').split(',')[1])
      const bytes = new Uint8Array(bin.length)
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
      const file = new File([bytes], 'shot.png', { type: 'image/png' })
      const dt = new DataTransfer(); dt.items.add(file)
      ta.focus()
      ta.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }))
      await new Promise((r) => setTimeout(r, 900))
      return JSON.stringify({ value: document.querySelector('form.form textarea').value })
    })()`)
  )
  check(/!\[\]\(asset:\/\/[0-9a-f]{40}\.png\)/.test(pasted.value ?? ''), `粘贴后在光标处插入引用（${pasted.value}）`)

  // ---------- 5. 补一段题干 → 保存 → 详情页看得到图 ----------
  // 受控 textarea：必须走原生 setter + input 事件，React 才会收到
  await evalInPage(`(() => {
    const ta = document.querySelector('form.form textarea')
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
    setter.call(ta, '这是一道带图的题\\n' + ta.value)
    ta.dispatchEvent(new Event('input', { bubbles: true }))
    return true
  })()`)
  await sleep(300)
  const submitted = await evalInPage(
    `(() => { const b = document.querySelector('form.form button[type=submit]'); if (!b) return false; b.click(); return true })()`
  )
  check(submitted === true, '点保存')
  await sleep(1200)

  const detail = JSON.parse(
    await evalInPage(`(() => {
      const imgs = [...document.querySelectorAll('.detail img.rich-img')]
      return JSON.stringify({
        count: imgs.length,
        widths: imgs.map((i) => i.naturalWidth),
        preText: (document.querySelector('.detail pre.block')?.textContent ?? '').slice(0, 60)
      })
    })()`)
  )
  check(detail.count === 1, `详情页渲染出 1 张图（实际 ${detail.count}）`)
  check(detail.widths[0] === 4, `详情页图片真的解码了（naturalWidth=${detail.widths[0]}）`)
  check(!detail.preText.includes('asset://'), '详情页不再露出 asset:// 原始字符串')

  // 外链图片仍是纯文本：这条由 test/rich.test.ts 在纯函数层覆盖，这里不重复

  // ---------- 6. 复习弹窗也渲染图片 ----------
  const started = JSON.parse(
    await evalInPage(`window.tixing.startQuizNow().then(r => JSON.stringify(r))`)
  )
  check(started.ok === true, `立即复习拉起弹窗（${started.error ?? started.data?.opened ?? ''}）`)
  const quizSock = await connect((t) => t.url.includes('quiz'))
  if (quizSock) {
    let quiz = { count: 0, widths: [] }
    for (let k = 0; k < 40; k++) {
      quiz = JSON.parse(
        (await evalOn(quizSock, `JSON.stringify({
          count: document.querySelectorAll('img.rich-img').length,
          widths: [...document.querySelectorAll('img.rich-img')].map((i) => i.naturalWidth)
        })`)) ?? '{"count":0,"widths":[]}'
      )
      if (quiz.count > 0) break
      await sleep(250)
    }
    check(quiz.count > 0, `复习弹窗里出现图片（${quiz.count} 张）`)
    check(quiz.widths[0] === 4, `复习弹窗图片解码成功（naturalWidth=${quiz.widths[0]}）`)
    try {
      quizSock.close()
    } catch {
      /* ignore */
    }
  } else {
    check(false, '复习弹窗 CDP target 没出现')
  }

  // ---------- 7. 落盘核验 ----------
  // png + webp + jpg + bmp 各一份；同一张 png 反复存过（去重），也只占一个文件
  const files = readdirSync(assetsDir)
  check(files.length === 4, `userData/assets 里 4 个文件（实际 ${files.length}：${files.join(', ')}）`)
  check(files.includes(saved.r.data.name), `png 文件名就是内容 sha1（${saved.r.data.name}）`)

  finish()
} catch (e) {
  console.error('\n冒烟中断：', e instanceof Error ? e.message : String(e))
  failed++
  finish()
}
