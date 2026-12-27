// v1.9 界面冒烟：每轮复习战报（A）+ 掌握度进度条（B，不再种树）
// 用法: node scripts/smoke-v19.mjs
//
// 验证：
//   1. 新题掌握度 0%，列表行与详情都有进度条
//   2. 复习弹窗里答对 / 模糊各一次后关窗
//   3. 主窗口角落出现战报：本轮 2 题 · 答对 1 · 模糊 1 · 不会 0 · 2 道题记得更牢了
//   4. 列表与详情的进度条随 S 增长前进（35% / 29%），不是装饰
import { spawn } from 'node:child_process'
import { mkdirSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const isWin = process.platform === 'win32'
const packagedExe = process.argv[2] ? resolve(process.argv[2]) : undefined
const electron = packagedExe
  ? packagedExe
  : join(root, 'node_modules', 'electron', 'dist', isWin ? 'electron.exe' : 'electron')
const work = join(root, 'tmp', 'smoke-v19')
const userData = join(work, 'userdata')
const dbPath = join(work, 'smoke-v19.db')

const PORT = 9350
const LOCK_PORT = 39600
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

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

const spawnArgs = packagedExe
  ? ['--no-sandbox', `--remote-debugging-port=${PORT}`]
  : ['.', '--no-sandbox', `--remote-debugging-port=${PORT}`]
const child = spawn(electron, spawnArgs, {
  cwd: packagedExe ? dirname(packagedExe) : root,
  env: {
    ...process.env,
    TIXING_DB_PATH: dbPath,
    TIXING_LOCK_PORT: String(LOCK_PORT),
    TIXING_USER_DATA: userData,
    TIXING_LOG: join(work, 'smoke-v19.log'),
    TIXING_POLL_MS: '60000'
  },
  stdio: 'ignore'
})

async function targets() {
  const res = await fetch(`http://127.0.0.1:${PORT}/json/list`)
  return await res.json()
}

async function waitFor(fn, label, tries = 50) {
  for (let i = 0; i < tries; i++) {
    await sleep(300)
    try {
      const v = await fn()
      if (v) return v
    } catch {
      /* retry */
    }
  }
  throw new Error(`超时等待：${label}`)
}

function connect(wsUrl) {
  const ws = new WebSocket(wsUrl)
  let seq = 0
  const pending = new Map()
  const ready = new Promise((resolve, reject) => {
    ws.onopen = resolve
    ws.onerror = () => reject(new Error('CDP 连接失败'))
  })
  ws.onclose = () => {
    for (const [, p] of pending) p.reject(new Error('CDP 已断开'))
    pending.clear()
  }
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data)
    const p = pending.get(m.id)
    if (!p) return
    pending.delete(m.id)
    if (m.error) p.reject(new Error(m.error.message))
    else if (m.result?.exceptionDetails) {
      p.reject(new Error(m.result.exceptionDetails.exception?.description ?? '页面异常'))
    } else p.resolve(m.result?.result?.value)
  }
  return {
    async eval(expression, awaitPromise = false) {
      await ready
      const id = ++seq
      const result = new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject })
        setTimeout(() => {
          if (pending.has(id)) {
            pending.delete(id)
            reject(new Error('CDP 求值超时'))
          }
        }, 15_000)
      })
      ws.send(
        JSON.stringify({
          id,
          method: 'Runtime.evaluate',
          params: { expression, returnByValue: true, awaitPromise }
        })
      )
      return result
    },
    close() {
      ws.close()
    }
  }
}

let mainCdp = null
let quizCdp = null
try {
  const page = await waitFor(async () => {
    const list = await targets()
    return list.find((t) => t.type === 'page' && !t.url.includes('quiz')) ?? null
  }, '主窗口 target')
  mainCdp = connect(page.webSocketDebuggerUrl)
  await waitFor(async () => (await mainCdp.eval(`(document.querySelector('#root')?.childElementCount ?? 0) > 0`)) === true, '主窗口挂载')

  const ipc = (expr) =>
    mainCdp.eval(`(${expr}).then(r => JSON.stringify(r))`, true).then((s) => (s ? JSON.parse(s) : null))

  // ---------- 1. 造两道新题 ----------
  const q1 = await ipc(
    `window.tixing.create(${JSON.stringify({ content: '第一题 **加粗**', answer: '答案 1', analysis: '', tags: ['测试'] })})`
  )
  const q2 = await ipc(
    `window.tixing.create(${JSON.stringify({ content: '第二题', answer: '答案 2', analysis: '', tags: ['测试'] })})`
  )
  check(q1?.ok && q2?.ok, '建 2 道新题')

  // IPC 建题不推送，点两次筛选 chip 触发主窗口刷新
  await mainCdp.eval(`(() => { [...document.querySelectorAll('.chip')].find((b) => b.textContent === '已逾期')?.click(); return true })()`)
  await sleep(400)
  await mainCdp.eval(`(() => { [...document.querySelectorAll('.chip')].find((b) => b.textContent === '全部')?.click(); return true })()`)
  await sleep(600)

  // ---------- 2. 初始掌握度 0% ----------
  const initDom = JSON.parse(
    await mainCdp.eval(`JSON.stringify({
      rows: document.querySelectorAll('.row-mastery').length,
      pcts: [...document.querySelectorAll('.row-mastery .mastery-pct')].map((e) => e.textContent),
      widths: [...document.querySelectorAll('.row-mastery .mastery-bar i')].map((e) => e.style.width)
    })`)
  )
  check(initDom.rows === 2, `列表每行都有掌握度进度条（${initDom.rows} 条）`)
  check(
    initDom.pcts.every((p) => p === '掌握 0%') && initDom.widths.every((w) => w === '0%'),
    `新题进度条从 0% 开始（${initDom.pcts.join(' / ')}）`
  )

  await mainCdp.eval(`(() => {
    const row = [...document.querySelectorAll('.row')].find((r) => (r.textContent || '').includes('第一题'))
    row?.click()
    return !!row
  })()`)
  await sleep(300)
  const detail0 = JSON.parse(
    await mainCdp.eval(`JSON.stringify({
      card: !!document.querySelector('.mastery-card'),
      head: document.querySelector('.mastery-card-head')?.textContent ?? '',
      bigWidth: document.querySelector('.mastery-card .mastery-bar.big i')?.style.width ?? '',
      hint: document.querySelector('.mastery-hint')?.textContent ?? ''
    })`)
  )
  check(detail0.card && detail0.head.includes('掌握度') && detail0.head.includes('0%'), `详情页显示掌握度 0%（${detail0.head}）`)
  check(detail0.bigWidth === '0%', '详情页大进度条 0%')
  check(detail0.hint.includes('新题还没开始'), `新题有说明文案（${detail0.hint}）`)

  // ---------- 3. 复习：第一题答对 3，第二题模糊 2 ----------
  const start = await ipc(`window.tixing.startQuizNow()`)
  check(start?.ok && start?.data?.ok === true, '立即复习拉起弹窗')
  const quizPage = await waitFor(async () => {
    const list = await targets()
    return list.find((t) => t.type === 'page' && t.url.includes('quiz')) ?? null
  }, '复习弹窗 target')
  quizCdp = connect(quizPage.webSocketDebuggerUrl)
  await waitFor(async () => (await quizCdp.eval(`document.querySelector('.q-text') !== null`)) === true, '题干出现')

  const firstQ = await quizCdp.eval(`document.querySelector('.q-text')?.textContent ?? ''`)
  check(firstQ.includes('第一题') && !firstQ.includes('**'), `弹窗先出第一题且 Markdown 正常（${firstQ.trim().slice(0, 20)}）`)

  // 显示答案 → 答对 3
  await quizCdp.eval(`document.querySelector('.reveal')?.click()`)
  await sleep(250)
  await quizCdp.eval(`document.querySelector('.rate.r3')?.click()`)
  await waitFor(async () => {
    const t = await quizCdp.eval(`document.querySelector('.q-text')?.textContent ?? ''`)
    return t.includes('第二题')
  }, '切到第二题')
  // 显示答案 → 模糊 2（最后一题，评分后主进程会关窗）
  await quizCdp.eval(`document.querySelector('.reveal')?.click()`)
  await sleep(250)
  try {
    await quizCdp.eval(`document.querySelector('.rate.r2')?.click()`)
  } catch {
    /* 关窗可能断开连接 */
  }

  // ---------- 4. 主窗口出现战报 ----------
  await waitFor(async () => (await mainCdp.eval(`document.querySelector('.round-summary') !== null`)) === true, '战报出现')
  const summary = await mainCdp.eval(`document.querySelector('.round-summary')?.textContent ?? ''`)
  check(
    summary === '本轮 2 题 · 答对 1 · 模糊 1 · 不会 0 · 2 道题记得更牢了',
    `战报文案正确（${summary}）`
  )
  check((await mainCdp.eval(`document.querySelector('.toast') === null`)) === true, '战报独立于普通 toast，不抢提示')

  // ---------- 5. 进度条随 S 前进 ----------
  await waitFor(async () => {
    const pcts = JSON.parse(
      await mainCdp.eval(`JSON.stringify([...document.querySelectorAll('.row-mastery .mastery-pct')].map((e) => e.textContent))`)
    )
    return pcts.every((p) => p !== '掌握 0%')
  }, '列表掌握度刷新')

  const afterDom = JSON.parse(
    await mainCdp.eval(`JSON.stringify(
      [...document.querySelectorAll('.row')].map((r) => ({
        title: r.querySelector('.row-title')?.textContent ?? '',
        pct: r.querySelector('.row-mastery .mastery-pct')?.textContent ?? '',
        width: r.querySelector('.row-mastery .mastery-bar i')?.style.width ?? ''
      }))
    )`)
  )
  const row1 = afterDom.find((r) => r.title.includes('第一题'))
  const row2 = afterDom.find((r) => r.title.includes('第二题'))
  check(row1?.pct === '掌握 35%' && row1?.width === '35%', `答对后第一题掌握度 35%（${row1?.pct} / ${row1?.width}）`)
  check(row2?.pct === '掌握 29%' && row2?.width === '29%', `模糊后第二题掌握度 29%（${row2?.pct} / ${row2?.width}）`)
  check(parseInt(row1?.width ?? '0', 10) > 0, '进度条宽度随 S 真的变了')

  await mainCdp.eval(`(() => {
    const row = [...document.querySelectorAll('.row')].find((r) => (r.textContent || '').includes('第一题'))
    row?.click()
    return !!row
  })()`)
  await sleep(350)
  const detail1 = JSON.parse(
    await mainCdp.eval(`JSON.stringify({
      head: document.querySelector('.mastery-card-head')?.textContent ?? '',
      bigWidth: document.querySelector('.mastery-card .mastery-bar.big i')?.style.width ?? '',
      hint: document.querySelector('.mastery-hint')?.textContent ?? ''
    })`)
  )
  check(detail1.head.includes('35%'), `详情页掌握度同步为 35%（${detail1.head}）`)
  check(detail1.bigWidth === '35%', `详情页大进度条同步（${detail1.bigWidth}）`)
  check(detail1.hint.includes('S = 1.8 天'), `详情页给出依据 S（${detail1.hint}）`)

  console.log(failed === 0 ? `\n全部 ${passed} 条 v1.9 断言通过` : `\n❌ ${failed} 条失败`)
  process.exitCode = failed === 0 ? 0 : 1
} catch (e) {
  console.error('❌', e instanceof Error ? e.message : e)
  process.exitCode = 1
} finally {
  try {
    mainCdp?.close()
  } catch {
    /* ignore */
  }
  try {
    quizCdp?.close()
  } catch {
    /* ignore */
  }
  child.kill()
}
