// v1.8 界面冒烟：Markdown 渲染 / 标签批量归档与删除 / 已归档视图 / 每日上限提醒
// 用法: node scripts/smoke-v18.mjs
//
// 数据层全部走 window.tixing IPC（真实 IPC + 真实 SQLite）；
// 每日上限那一步用 node:sqlite 把 next_due 拨到过去（WAL 下与应用连接并发安全）。
import { spawn } from 'node:child_process'
import { mkdirSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const isWin = process.platform === 'win32'
const electron = process.argv[2]
  ? resolve(process.argv[2])
  : join(root, 'node_modules', 'electron', 'dist', isWin ? 'electron.exe' : 'electron')
const work = join(root, 'tmp', 'smoke-v18')
const userData = join(work, 'userdata')
const dbPath = join(work, 'smoke-v18.db')

const PORT = 9349
const LOCK_PORT = 39599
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

const child = spawn(electron, process.argv[2] ? ['--no-sandbox', `--remote-debugging-port=${PORT}`] : ['.', '--no-sandbox', `--remote-debugging-port=${PORT}`], {
  cwd: process.argv[2] ? dirname(electron) : root,
  env: {
    ...process.env,
    TIXING_DB_PATH: dbPath,
    TIXING_LOCK_PORT: String(LOCK_PORT),
    TIXING_USER_DATA: userData,
    TIXING_LOG: join(work, 'smoke-v18.log'),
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

/** 单连接、多请求的 CDP 求值器 */
function connect(wsUrl) {
  const ws = new WebSocket(wsUrl)
  let seq = 0
  const pending = new Map()
  const ready = new Promise((resolve, reject) => {
    ws.onopen = resolve
    ws.onerror = () => reject(new Error('CDP 连接失败'))
  })
  ws.onclose = () => {
    for (const [, p] of pending) p.reject(new Error('CDP 连接已断开'))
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

  // ---------- 1. 造数据 ----------
  const mk = (content, answer, analysis, tags) =>
    ipc(`window.tixing.create(${JSON.stringify({ content, answer, analysis, tags })})`)
  const qa = await mk(
    '# 求极限\n\n计算 **sinx/x** 的极限\n\n- 第一步\n- 第二步\n\n```\nprint(1)\n```',
    '答案是 **1**\n\n- 洛必达',
    '> 注意 $x^2$\n\n| 方法 | 结果 |\n| --- | --- |\n| 等价无穷小 | 1 |',
    ['高数']
  )
  const qb = await mk('函数 **极限**', 'B', '', ['高数'])
  const qc = await mk('**英语** 题', 'C', '', ['英语'])
  const qd = await mk('临时题 1', 'D', '', ['临时'])
  const qe = await mk('临时题 2', 'E', '', ['临时'])
  check([qa, qb, qc, qd, qe].every((r) => r?.ok), '建 5 道题')
  const idA = qa.data

  // IPC 建题不会通知主窗口，点两次筛选 chip 触发一次真实刷新（同 smoke-v12）
  await mainCdp.eval(`(() => { [...document.querySelectorAll('.chip')].find((b) => b.textContent === '已逾期')?.click(); return true })()`)
  await sleep(400)
  await mainCdp.eval(`(() => { [...document.querySelectorAll('.chip')].find((b) => b.textContent === '全部')?.click(); return true })()`)
  await sleep(600)

  // ---------- 2. 主窗口详情：Markdown 渲染 ----------
  await mainCdp.eval(`(() => {
    const row = [...document.querySelectorAll('.row')].find((r) => (r.textContent || '').includes('求极限'))
    row?.click()
    return !!row
  })()`)
  await sleep(300)
  const md = JSON.parse(
    await mainCdp.eval(`JSON.stringify({
      h1: document.querySelector('.detail .block h1')?.textContent ?? '',
      strongs: [...document.querySelectorAll('.detail .block strong')].map((e) => e.textContent),
      listItems: document.querySelectorAll('.detail .block')[0]?.querySelectorAll('ul li').length ?? 0,
      code: document.querySelector('.detail .block pre.md-pre code')?.textContent ?? '',
      tables: document.querySelectorAll('.detail .block table').length,
      ths: document.querySelectorAll('.detail .block table th').length,
      blocks: [...document.querySelectorAll('.detail .block')].map((e) => e.textContent),
      styles: (() => { const pre = document.querySelector('pre.md-pre'); return pre ? getComputedStyle(pre).fontFamily : 'NO_PRE' })(),
      rawStars: document.querySelector('.detail .block')?.textContent?.includes('**') ?? false
    })`)
  )
  check(md.h1 === '求极限', `详情页标题渲染（${md.h1}）`)
  check(md.strongs.includes('sinx/x') && md.strongs.includes('1'), '加粗渲染成 strong')
  check(md.listItems === 2, `无序列表渲染（${md.listItems} 项）`)
  check(md.code === 'print(1)', '围栏代码块渲染')
  check(md.tables === 1 && md.ths === 2, '表格渲染')
  check(md.blocks.some((b) => b.includes('$x^2$')), '公式原样保留为文本（不吞、不脏渲染）')
  check(!md.rawStars, '详情页不再露出 ** 原始标记')
  check(md.styles.includes('monospace') || /Mono|Consolas/i.test(md.styles), '代码块使用等宽字体')

  // ---------- 3. 标签筛选 + 批量归档 ----------
  await mainCdp.eval(`(() => {
    window.confirm = () => true
    const sel = document.querySelector('.tag-filter')
    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set
    setter.call(sel, '高数')
    sel.dispatchEvent(new Event('change', { bubbles: true }))
    return true
  })()`)
  await sleep(500)
  const bulk = JSON.parse(
    await mainCdp.eval(`JSON.stringify({
      text: document.querySelector('.tag-bulk')?.textContent ?? '',
      btns: [...document.querySelectorAll('.tag-bulk button')].map((b) => b.textContent)
    })`)
  )
  check(bulk.text.includes('2 道'), `标签批量操作条显示题数（${bulk.text.trim()}）`)
  check(bulk.btns.includes('归档此标签') && bulk.btns.includes('删除此标签'), '有归档此标签 / 删除此标签按钮')

  await mainCdp.eval(`(() => {
    const b = [...document.querySelectorAll('.tag-bulk button')].find((x) => (x.textContent || '').includes('归档此标签'))
    b?.click()
    return true
  })()`)
  await sleep(800)
  const afterArchive = await (async () => ({
    normal: await ipc(`window.tixing.list('all', '', null, false)`),
    archived: await ipc(`window.tixing.list('all', '', null, true)`),
    tags: await ipc(`window.tixing.tags(false)`),
    tagsArchived: await ipc(`window.tixing.tags(true)`),
    status: await ipc(`window.tixing.status()`)
  }))()
  check(afterArchive.normal?.data?.length === 3, `批量归档后正常题库剩 3 道（实际 ${afterArchive.normal?.data?.length}）`)
  check(afterArchive.archived?.data?.length === 2, `已归档 2 道（实际 ${afterArchive.archived?.data?.length}）`)
  check(afterArchive.tags?.data?.every((t) => t.name !== '高数'), '正常标签列表不再出现高数')
  check(
    afterArchive.tagsArchived?.data?.some((t) => t.name === '高数' && t.count === 2),
    '归档视图标签统计有高数 2 道'
  )
  check(afterArchive.status?.data?.archived === 2, '状态栏 archived = 2')
  const toggleText = await mainCdp.eval(`document.querySelector('.archive-toggle')?.textContent ?? ''`)
  check(toggleText.includes('2'), `已归档入口带数量（${toggleText.trim()}）`)

  // ---------- 4. 已归档视图 + 取消归档 ----------
  await mainCdp.eval(`document.querySelector('.archive-toggle')?.click()`)
  await sleep(500)
  const archView = JSON.parse(
    await mainCdp.eval(`JSON.stringify({
      title: document.querySelector('.archived-title')?.textContent ?? '',
      rows: [...document.querySelectorAll('.row')].map((r) => r.textContent),
      listActions: document.querySelectorAll('.list-actions').length
    })`)
  )
  check(archView.title === '已归档的题目', '切到已归档视图')
  check(archView.rows.length === 2 && archView.rows.every((r) => r.includes('已归档')), '归档列表显示已归档状态')
  check(archView.listActions === 0, '归档视图不显示导入/新建按钮')

  await mainCdp.eval(`(() => {
    const row = [...document.querySelectorAll('.row')].find((r) => (r.textContent || '').includes('求极限'))
    row?.click()
    return !!row
  })()`)
  await sleep(300)
  const unarchiveBtn = await mainCdp.eval(`(() => {
    const b = [...document.querySelectorAll('.detail-head button')].find((x) => (x.textContent || '').trim() === '取消归档')
    return b ? (b.click(), true) : false
  })()`)
  check(unarchiveBtn === true, '详情页有取消归档按钮')
  await sleep(700)
  const afterUnarchive = await ipc(`window.tixing.list('all', '', null, false)`)
  check(afterUnarchive?.data?.length === 4, `取消归档后正常题库 4 道（实际 ${afterUnarchive?.data?.length}）`)
  const archivedLeft = await ipc(`window.tixing.list('all', '', null, true)`)
  check(archivedLeft?.data?.length === 1, `已归档剩 1 道（实际 ${archivedLeft?.data?.length}）`)

  // ---------- 5. 单题归档 ----------
  await mainCdp.eval(`document.querySelector('.archive-toggle')?.click()`)
  await sleep(400)
  await mainCdp.eval(`(() => {
    const row = [...document.querySelectorAll('.row')].find((r) => (r.textContent || '').includes('英语'))
    row?.click()
    return !!row
  })()`)
  await sleep(300)
  await mainCdp.eval(`(() => {
    const b = [...document.querySelectorAll('.detail-head button')].find((x) => (x.textContent || '').trim() === '归档')
    b?.click()
    return true
  })()`)
  await sleep(700)
  const afterSingle = await ipc(`window.tixing.list('all', '', null, true)`)
  check(afterSingle?.data?.length === 2, `单题归档后已归档 2 道（实际 ${afterSingle?.data?.length}）`)
  const archivedNote = await mainCdp.eval(`document.querySelector('.archived-note') !== null`)
  check(archivedNote === false, '正常视图不再显示已归档题目详情')

  // ---------- 6. 按标签批量删除 ----------
  await mainCdp.eval(`(() => {
    const sel = document.querySelector('.tag-filter')
    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set
    setter.call(sel, '临时')
    sel.dispatchEvent(new Event('change', { bubbles: true }))
    return true
  })()`)
  await sleep(500)
  await mainCdp.eval(`(() => {
    const b = [...document.querySelectorAll('.tag-bulk button')].find((x) => (x.textContent || '').includes('删除此标签'))
    b?.click()
    return true
  })()`)
  await sleep(800)
  const afterDelete = await ipc(`window.tixing.list('all', '', null, false)`)
  check(afterDelete?.data?.length === 1, `批量删除后正常题库只剩 1 道（实际 ${afterDelete?.data?.length}）`)
  const toast = await mainCdp.eval(`document.querySelector('.toast')?.textContent ?? ''`)
  check(toast.includes('已删除 2 道'), `批量删除有结果提示（${toast}）`)

  // ---------- 7. 每日上限：只提醒不拦截 + 弹窗 Markdown ----------
  const restId = afterDelete.data[0].id
  await ipc(`window.tixing.rate(${restId}, 3)`)
  await ipc(`window.tixing.rate(${restId}, 3)`)
  // 用 node:sqlite 把这个题拨到已到期（WAL 并发写，应用连接能看到）
  const probe = new DatabaseSync(dbPath)
  probe.exec('PRAGMA busy_timeout = 3000')
  probe.prepare('UPDATE question SET next_due = ? WHERE id = ?').run(Date.now() - 3_600_000, restId)
  probe.close()

  const start = await ipc(`window.tixing.startQuizNow()`)
  check(start?.ok && start?.data?.ok === true, '到上限的题仍能拉起弹窗（不拦截）')
  check(start?.data?.remind === 'daily-cap', '主进程返回 daily-cap 提醒')
  const quizPage = await waitFor(async () => {
    const list = await targets()
    return list.find((t) => t.type === 'page' && t.url.includes('quiz')) ?? null
  }, '复习弹窗 target')
  quizCdp = connect(quizPage.webSocketDebuggerUrl)
  await waitFor(
    async () => (await quizCdp.eval(`document.querySelector('.cap-note') !== null`)) === true,
    '弹窗里出现上限提醒'
  )
  const quizDom = JSON.parse(
    await quizCdp.eval(`JSON.stringify({
      cap: document.querySelector('.cap-note')?.textContent ?? '',
      strong: document.querySelector('.q-text strong')?.textContent ?? '',
      qtext: document.querySelector('.q-text')?.textContent ?? ''
    })`)
  )
  check(quizDom.cap.includes('建议上限') && quizDom.cap.includes('可以继续'), `弹窗显示上限提醒（${quizDom.cap}）`)
  check(quizDom.strong === 'sinx/x', '弹窗题干也走 Markdown 渲染（strong）')
  check(!quizDom.qtext.includes('**'), '弹窗题干不露出 ** 原始标记')

  try {
    await quizCdp.eval(`window.tixing.done()`)
  } catch {
    /* 关窗会断开 CDP，正常 */
  }

  console.log(failed === 0 ? `\n全部 ${passed} 条 v1.8 断言通过` : `\n❌ ${failed} 条失败`)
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
