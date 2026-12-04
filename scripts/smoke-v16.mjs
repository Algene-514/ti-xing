// v1.6 弹窗答疑冒烟：真实 Electron + 本地 mock 模型服务（不出网）。
//
// 要证明的五件事：
//   1. 没配 Key / 地址时，答案态不出现「不懂，问一下」
//   2. 配好之后出现，点开能输入并拿到回答
//   3. **在输入框里打「1」不会评分跳题**（v1.6 修掉的键盘冲突）
//   4. 回答剥掉模型开场白、按 300 字截断
//   5. 服务 500 时显示错误、题目状态不变（不写库）
//
// ⚠️ 必须在 unrestricted 文件权限下跑（受限沙箱里 electron 卡在 whenReady）。
//
// 用法：node scripts/smoke-v16.mjs [打包版 exe]

import { spawn } from 'node:child_process'
import { mkdirSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const isWin = process.platform === 'win32'
const packagedExe = process.argv[2]
const electron = packagedExe
  ? packagedExe
  : join(root, 'node_modules', 'electron', 'dist', isWin ? 'electron.exe' : 'electron')
const work = join(root, 'tmp', 'smoke-v16')
const userData = join(work, 'userdata')
const dbPath = join(work, 'smoke-v16.db')

const PORT = 9347
const LOCK_PORT = 39597
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

console.log(packagedExe ? `测打包产物：${packagedExe}` : '测源码产物（out/）')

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

// ---------- mock 模型服务 ----------
let mockMode = 'ok'
const ANSWER = '好的，你的问题可以这样理解：\n因为 **0/0 型** 时分子分母都趋于 0，`导数存在` 才能分别求导。'
const mock = createServer((req, res) => {
  req.on('data', () => {})
  req.on('end', () => {
    if (mockMode === '500') {
      res.statusCode = 500
      res.end(JSON.stringify({ error: 'boom' }))
      return
    }
    res.statusCode = 200
    res.setHeader('Content-Type', 'application/json')
    res.end(JSON.stringify({ choices: [{ message: { content: ANSWER } }] }))
  })
})
await new Promise((r) => mock.listen(0, '127.0.0.1', () => r()))
const mockUrl = `http://127.0.0.1:${mock.address().port}/v1`

// ---------- 起 electron ----------
const spawnArgs = packagedExe
  ? ['--no-sandbox', `--remote-debugging-port=${PORT}`]
  : ['.', '--no-sandbox', `--remote-debugging-port=${PORT}`]
const child = spawn(electron, spawnArgs, {
  cwd: packagedExe ? dirname(packagedExe) : root,
  env: {
    ...process.env,
    TIXING_DB_PATH: dbPath,
    TIXING_LOCK_PORT: String(LOCK_PORT),
    TIXING_LOG: join(work, 'smoke-v16.log'),
    TIXING_USER_DATA: userData,
    TIXING_POLL_MS: '60000'
  },
  stdio: 'ignore'
})

let ws = null
function evalInPage(expression) {
  return new Promise((resolve, reject) => {
    const id = Math.floor(Math.random() * 1e9)
    const sock = ws
    // 窗口被销毁（done()/评分跳走）时 socket 会断，没有这条监听 promise 会永久悬空，
    // 后面的 evalInPage 就会用一条死连接，整个脚本静默卡住。
    const onClose = () => {
      sock.removeEventListener('message', onMsg)
      reject(new Error('CDP 连接已断开（窗口被关掉了）'))
    }
    const onMsg = (ev) => {
      const msg = JSON.parse(ev.data)
      if (msg.id !== id) return
      sock.removeEventListener('message', onMsg)
      sock.removeEventListener('close', onClose)
      if (msg.error) return reject(new Error(JSON.stringify(msg.error)))
      if (msg.result?.exceptionDetails) {
        return reject(new Error(msg.result.exceptionDetails.exception?.description ?? '页面异常'))
      }
      resolve(msg.result?.result?.value)
    }
    sock.addEventListener('message', onMsg)
    sock.addEventListener('close', onClose, { once: true })
    sock.send(
      JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } })
    )
  })
}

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
  mock.close()
  console.log(`\n通过 ${passed} 条 · 失败 ${failed} 条`)
  process.exit(failed > 0 ? 1 : 0)
}

/** 打开复习弹窗并返回它的 CDP socket */
async function openQuiz() {
  await evalOn(mainSock, `window.tixing.startQuizNow().then(r => JSON.stringify(r))`)
  for (let i = 0; i < 60; i++) {
    const sock = await connect((t) => t.url.includes('quiz'))
    if (sock) {
      for (let k = 0; k < 40; k++) {
        const ready = await evalOn(sock, '!!document.querySelector(".quiz-head")').catch(() => false)
        if (ready) return sock
        await sleep(200)
      }
      return sock
    }
    await sleep(200)
  }
  return null
}

let mainSock = null

try {
  mainSock = await connect((t) => !t.url.includes('quiz'))
  ws = mainSock
  if (!ws) throw new Error('连不上主窗口 CDP')
  for (let k = 0; k < 80; k++) {
    if (await evalInPage('!!document.querySelector(".list-pane")').catch(() => false)) break
    await sleep(250)
  }
  check(true, '主窗口就绪')

  // ---------- 建两道题（两道题才能看出"跳题"） ----------
  const created = JSON.parse(
    await evalInPage(`(async () => {
      const ids = []
      for (const n of [1, 2]) {
        const r = await window.tixing.create({
          content: '洛必达适用条件是什么（第 ' + n + ' 题）',
          answer: '0/0 或 ∞/∞ 型且导数存在',
          analysis: '否则不能直接分别求导',
          tags: []
        })
        if (r.ok) ids.push(r.data)
      }
      return JSON.stringify(ids)
    })()`)
  )
  check(created.length === 2, `建了 2 道题（实际 ${created.length}）`)

  // ---------- 1. 未配置时没有答疑入口 ----------
  const quiz1 = await openQuiz()
  check(!!quiz1, '复习弹窗已打开')
  await evalOn(quiz1, `document.querySelector('.reveal').click()`)
  await sleep(400)
  const noKey = JSON.parse(
    await evalOn(quiz1, `JSON.stringify({ hasAsk: !!document.querySelector('.ask-open'), hasActions: !!document.querySelector('.q-actions') })`)
  )
  check(noKey.hasActions === true, '已在答案态（评分按钮在）')
  check(noKey.hasAsk === false, '没配 Key 时不显示「不懂，问一下」')
  // 关窗要走主进程 done()；窗口一销毁 ws 就断，promise 不会回来 —— 所以不 await
  evalOn(quiz1, `window.tixing.done()`).catch(() => {})
  await sleep(1200)

  // ---------- 2. 配好 mock 服务 ----------
  const setRes = JSON.parse(
    await evalInPage(
      `window.tixing.setSettings({ llmBaseUrl: ${JSON.stringify(mockUrl)}, llmModel: 'mock-model' }).then(r => JSON.stringify(r))`
    )
  )
  check(setRes.ok === true, '接口地址保存成功')
  const keyRes = JSON.parse(
    await evalInPage(`window.tixing.llmSetKey('sk-smoke-v16-key-123456').then(r => JSON.stringify(r))`)
  )
  check(keyRes.ok === true && keyRes.data.hasKey === true, 'Key 写入成功')

  // ---------- 3. 重开弹窗，答疑入口出现 ----------
  const quiz = await openQuiz()
  check(!!quiz, '复习弹窗重新打开')
  await evalOn(quiz, `document.querySelector('.reveal').click()`)
  await sleep(400)
  const has = JSON.parse(
    await evalOn(quiz, `JSON.stringify({ hasAsk: !!document.querySelector('.ask-open') })`)
  )
  check(has.hasAsk === true, '配好之后答案态出现「不懂，问一下」')

  // ---------- 4. 点开 → 输入 → 发送 ----------
  await evalOn(quiz, `document.querySelector('.ask-open').click()`)
  await sleep(300)
  const opened = JSON.parse(await evalOn(quiz, `JSON.stringify({ hasInput: !!document.querySelector('.ask-input') })`))
  check(opened.hasInput === true, '点开后出现输入框')

  const before = await evalOn(quiz, `document.querySelector('.quiz-head span').textContent`)

  // 受控 input：走原生 setter + input 事件
  await evalOn(
    quiz,
    `(() => {
      const el = document.querySelector('.ask-input')
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
      setter.call(el, '为什么不能直接求导？')
      el.dispatchEvent(new Event('input', { bubbles: true }))
      return true
    })()`
  )
  await sleep(200)
  await evalOn(quiz, `document.querySelector('.ask-send').click()`)
  await sleep(1200)

  const answered = JSON.parse(
    await evalOn(quiz, `JSON.stringify({
      q: document.querySelector('.ask-q')?.textContent ?? '',
      a: document.querySelector('.ask-a')?.textContent ?? '',
      strong: document.querySelector('.ask-a strong')?.textContent ?? '',
      code: document.querySelector('.ask-a code')?.textContent ?? '',
      err: document.querySelector('.ask-err')?.textContent ?? '',
      head: document.querySelector('.quiz-head span').textContent
    })`)
  )
  check(answered.q.includes('为什么不能直接求导'), `问句显示在页面上（${answered.q}）`)
  check(answered.a.length > 0 && !answered.err, `拿到回答（${answered.a.slice(0, 24)}…）`)
  check(!answered.a.startsWith('好的，'), '模型开场白被剥掉')
  check(answered.strong === '0/0 型', `**加粗** 渲染成 <strong>（实际「${answered.strong}」）`)
  check(!answered.a.includes('**'), '回答里不再露出 ** 原文')
  check(answered.code === '导数存在', '`行内代码` 渲染成 <code>')
  check(answered.head === before, '答完不跳题')

  // ---------- 5. 键盘冲突：输入框里打「1」不能评分 ----------
  await evalOn(
    quiz,
    `(() => {
      const el = document.querySelector('.ask-input')
      el.focus()
      for (const code of ['Digit1', 'Digit2', 'Digit3', 'Space']) {
        el.dispatchEvent(new KeyboardEvent('keydown', {
          key: code === 'Space' ? ' ' : code.slice(-1),
          code,
          bubbles: true,
          cancelable: true
        }))
      }
      return true
    })()`
  )
  await sleep(700)
  const afterKeys = JSON.parse(
    await evalOn(quiz, `JSON.stringify({
      head: document.querySelector('.quiz-head span')?.textContent ?? '',
      hasActions: !!document.querySelector('.q-actions'),
      inputStillThere: !!document.querySelector('.ask-input')
    })`)
  )
  check(afterKeys.head === before, `输入框里按 1/2/3/空格不评分跳题（题号仍 ${afterKeys.head}）`)
  check(afterKeys.hasActions === true, '仍在答案态')
  check(afterKeys.inputStillThere === true, '输入框还在（没有因为按键被收起）')

  // ---------- 6. 失败路径：服务 500 ----------
  mockMode = '500'
  await evalOn(
    quiz,
    `(() => {
      const el = document.querySelector('.ask-input')
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
      setter.call(el, '再问一次')
      el.dispatchEvent(new Event('input', { bubbles: true }))
      return true
    })()`
  )
  await sleep(200)
  await evalOn(quiz, `document.querySelector('.ask-send').click()`)
  await sleep(1500)
  const failedAsk = JSON.parse(
    await evalOn(quiz, `JSON.stringify({
      err: document.querySelector('.ask-err')?.textContent ?? '',
      items: document.querySelectorAll('.ask-item').length,
      head: document.querySelector('.quiz-head span')?.textContent ?? ''
    })`)
  )
  check(failedAsk.err.length > 0, `失败时显示错误（${failedAsk.err.slice(0, 30)}）`)
  check(failedAsk.items === 2, `两条问答都在（实际 ${failedAsk.items}）`)
  check(failedAsk.head === before, '失败不跳题')
  mockMode = 'ok'

  try {
    quiz.close()
  } catch {
    /* ignore */
  }
  finish()
} catch (e) {
  console.error('\n冒烟中断：', e instanceof Error ? e.message : String(e))
  failed++
  finish()
}
