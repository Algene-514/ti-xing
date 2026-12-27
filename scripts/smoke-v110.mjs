// v1.10 界面冒烟：简答题 AI 打分（自动自评 1/2/3）+ 围栏代码块语法高亮
// 用法: node scripts/smoke-v110.mjs [打包版 exe]
//
// 验证：
//   1. 主窗口新建表单有「简答题」勾选；保存后详情有「简答」badge；DB shortAnswer=true
//   2. 详情页 / 弹窗里的 ```python 围栏被切成语法高亮 span（关键字/函数/字符串）
//   3. 弹窗先出现作答框，空答案时「AI 打分」置灰；输入答案后点打分 → 展示分数/命中/遗漏/点评 + 标准答案
//   4. 打分成功后自动写入自评（证据：DB n/S 变化 + review_log rating），普通 1/2/3 按钮隐藏，只剩「下一题」
//   5. 打分失败只显示错误、不写库（n 不变）
//   6. 分数 → 档位映射：8.5 → 答对(3)，3 → 不会(1)；关窗后主窗口战报汇总
import { spawn } from 'node:child_process'
import { mkdirSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const isWin = process.platform === 'win32'
const packagedExe = process.argv[2] ? resolve(process.argv[2]) : undefined
const electron = packagedExe
  ? packagedExe
  : join(root, 'node_modules', 'electron', 'dist', isWin ? 'electron.exe' : 'electron')
const work = join(root, 'tmp', 'smoke-v110')
const userData = join(work, 'userdata')
const dbPath = join(work, 'smoke-v110.db')

const PORT = 9351
const LOCK_PORT = 39601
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

// ---------- mock 模型服务 ----------
let mockMode = 'ok' // ok | bad | low
const lastPrompts = []
const mock = createServer((req, res) => {
  let raw = ''
  req.on('data', (d) => (raw += d))
  req.on('end', () => {
    try {
      const body = JSON.parse(raw)
      lastPrompts.push(String(body?.messages?.[0]?.content ?? ''))
    } catch {
      /* ignore */
    }
    res.statusCode = 200
    res.setHeader('Content-Type', 'application/json')
    let content
    if (mockMode === 'bad') content = '我觉得答得还行，给 8 分吧'
    else if (mockMode === 'low') {
      content = JSON.stringify({
        score: 3,
        hits: ['提到了资源分配'],
        missing: ['线程是调度基本单位'],
        comment: '核心概念没答全'
      })
    } else {
      content = '```json\n' + JSON.stringify({
        score: 8.5,
        hits: ['进程是资源分配基本单位'],
        missing: ['漏了线程调度'],
        comment: '基本正确，补上线程这一半'
      }) + '\n```'
    }
    res.end(JSON.stringify({ choices: [{ message: { content } }] }))
  })
})
await new Promise((r) => mock.listen(0, '127.0.0.1', () => r()))
const mockUrl = `http://127.0.0.1:${mock.address().port}/v1`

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
    TIXING_LOG: join(work, 'smoke-v110.log'),
    TIXING_POLL_MS: '60000'
  },
  stdio: 'ignore'
})

async function targets() {
  const res = await fetch(`http://127.0.0.1:${PORT}/json/list`)
  return await res.json()
}

async function waitFor(fn, label, tries = 60) {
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
  const ready = new Promise((resolveP, reject) => {
    ws.onopen = resolveP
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
      const result = new Promise((resolveP, reject) => {
        pending.set(id, { resolve: resolveP, reject })
        setTimeout(() => {
          if (pending.has(id)) {
            pending.delete(id)
            reject(new Error('CDP 求值超时'))
          }
        }, 20_000)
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

  // ---------- 1. 配好 mock 模型服务 ----------
  const setRes = await ipc(
    `window.tixing.setSettings({ llmBaseUrl: ${JSON.stringify(mockUrl)}, llmModel: 'mock-model' })`
  )
  check(setRes?.ok === true, '接口地址保存成功')
  const keyRes = await ipc(`window.tixing.llmSetKey('sk-smoke-v110-123456')`)
  check(keyRes?.ok === true && keyRes.data.hasKey === true, 'API Key 写入成功')

  // ---------- 2. 主窗口表单：新建简答题（带 ```python 围栏） ----------
  await mainCdp.eval(`(() => {
    const b = [...document.querySelectorAll('.list-actions button')].find(x => (x.textContent || '').includes('新建'))
    b?.click()
    return !!b
  })()`)
  await sleep(400)
  const formDom = JSON.parse(
    await mainCdp.eval(`JSON.stringify({
      check: !!document.querySelector('.form .form-check input'),
      label: document.querySelector('.form .form-check')?.textContent ?? ''
    })`)
  )
  check(formDom.check && formDom.label.includes('简答题'), '新建表单有「简答题」勾选框')

  // 同时带标准 ```python 与 v1.10.1 兼容的 """c 围栏
  const content = [
    '读下面代码，说明 `def` 的作用：',
    '',
    '```python',
    'def add(a, b):',
    '    # 求和',
    '    return a + b',
    '```',
    '',
    '"""c',
    '#include <stdio.h>',
    'int main(void){',
    '    return 0;',
    '}',
    '"""',
    '',
    '‘’‘c',
    'long y = 2;',
    '’‘’'
  ].join(String.fromCharCode(10))
  const answer = '`def` 用来定义函数；add 接收两个参数并返回它们的和。'
  const analysis = '函数是 Python 的基本复用单位。'
  await mainCdp.eval(`(() => {
    const setVal = (el, v) => {
      const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, v)
      el.dispatchEvent(new Event('input', { bubbles: true }))
    }
    const tas = document.querySelectorAll('form.form textarea')
    setVal(tas[0], ${JSON.stringify(content)})
    setVal(tas[1], ${JSON.stringify(answer)})
    setVal(tas[2], ${JSON.stringify(analysis)})
    const cb = document.querySelector('form.form .form-check input')
    cb.click()
    return cb.checked
  })()`)
  await sleep(300)
  await mainCdp.eval(`document.querySelector('form.form button[type=submit]')?.click()`)
  await sleep(800)

  const afterSave = JSON.parse(
    await mainCdp.eval(`JSON.stringify({
      badge: document.querySelector('.detail-head .badge.short')?.textContent ?? '',
      codeLang: document.querySelector('.detail .md-pre')?.getAttribute('data-lang') ?? '',
      codeLangs: [...document.querySelectorAll('.detail .md-pre')].map(e => e.getAttribute('data-lang')),
      preCount: document.querySelectorAll('.detail .md-pre').length,
      kw: [...document.querySelectorAll('.detail .md-pre .tok-keyword')].map(e => e.textContent),
      fn: [...document.querySelectorAll('.detail .md-pre .tok-function')].map(e => e.textContent),
      comment: document.querySelector('.detail .md-pre .tok-comment')?.textContent ?? '',
      text: document.querySelector('.detail .md-pre')?.textContent ?? ''
    })`)
  )
  check(afterSave.badge === '简答', '保存后详情显示「简答」badge')
  check(afterSave.codeLang === 'python', `详情页代码块保留语言标签（${afterSave.codeLang}）`)
  check(afterSave.preCount === 3 && afterSave.codeLangs.join(',') === 'python,c,c', `详情页渲染三个代码块（${afterSave.codeLangs.join(',')}）`)
  check(afterSave.kw.includes('long'), `中文弯引号 ‘’‘c 围栏也渲染并高亮（${afterSave.kw.join(',')}）`)
  check(afterSave.kw.includes('int') && afterSave.kw.includes('return'), `兼容 """c 围栏并高亮 C 关键字（${afterSave.kw.join(',')}）`)
  check(afterSave.kw.includes('def') && afterSave.kw.includes('return'), `Python 关键字高亮（${afterSave.kw.join(',')}）`)
  check(afterSave.fn.includes('add'), `函数名高亮（${afterSave.fn.join(',')}）`)
  check(afterSave.comment === '# 求和', '注释高亮')
  check(afterSave.text.includes('def add(a, b):') && afterSave.text.includes('return a + b'), '代码文本完整保留')

  const list1 = await ipc(`window.tixing.list('all', '', null, false)`)
  const q1 = list1?.data?.find((v) => v.content.includes('读下面代码'))
  check(!!q1 && q1.shortAnswer === true, 'DB 里 shortAnswer = true')

  // 第二道简答题（走 IPC，省时间），以及一道普通题（验证普通题不受影响）
  const q2Res = await ipc(
    `window.tixing.create(${JSON.stringify({ content: '简述线程的作用', answer: '线程是 CPU 调度的基本单位', analysis: '', shortAnswer: true })})`
  )
  check(q2Res?.ok === true, '建第二道简答题')
  const q2Id = q2Res.data
  const q3Res = await ipc(
    `window.tixing.create(${JSON.stringify({ content: '普通题不在本批', answer: '普通答案', analysis: '', tags: ['其他'] })})`
  )
  check(q3Res?.ok === true, '建一道普通题')
  // 只留两道简答题进本批：用 node:sqlite 把普通题改成"已复习过且 30 天后才到期"（避开新题池）
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(dbPath)
  db.exec('PRAGMA busy_timeout = 3000')
  const now = Date.now()
  db.prepare('UPDATE question SET n = 1, s = 2.0, next_due = ? WHERE id = ?').run(now + 30 * 86400000, q3Res.data)
  db.prepare('UPDATE question SET next_due = ? WHERE id IN (?, ?)').run(now - 1000, q1.id, q2Id)
  db.close()

  // ---------- 3. 打开复习弹窗 ----------
  const start = await ipc(`window.tixing.startQuizNow()`)
  check(start?.ok && start?.data?.ok === true, '立即复习拉起弹窗')
  const quizPage = await waitFor(async () => {
    const list = await targets()
    return list.find((t) => t.type === 'page' && t.url.includes('quiz')) ?? null
  }, '复习弹窗 target')
  quizCdp = connect(quizPage.webSocketDebuggerUrl)
  await waitFor(async () => (await quizCdp.eval(`document.querySelector('.q-text') !== null`)) === true, '题干出现')

  const quizInit = JSON.parse(
    await quizCdp.eval(`JSON.stringify({
      shortInput: !!document.querySelector('.short-input'),
      gradeBtnDisabled: document.querySelector('.short-actions button')?.disabled ?? null,
      reveal: !!document.querySelector('.reveal'),
      kw: [...document.querySelectorAll('.q-text .md-pre .tok-keyword')].map(e => e.textContent),
      codeAlign: document.querySelector('.q-text .md-pre') ? getComputedStyle(document.querySelector('.q-text .md-pre')).textAlign : '',
      head: document.querySelector('.quiz-head')?.textContent ?? ''
    })`)
  )
  check(quizInit.shortInput === true, '简答题题面出现作答输入框')
  check(quizInit.gradeBtnDisabled === true, '空答案时「AI 打分」置灰')
  check(quizInit.reveal === true, '仍保留「显示答案」入口')
  check(quizInit.kw.includes('def') && quizInit.kw.includes('int'), `弹窗题面代码块也有高亮（${quizInit.kw.join(',')}）`)
  check(quizInit.codeAlign === 'left', `弹窗题面代码块每行左对齐（${quizInit.codeAlign}）`)

  // 在输入框里按 1 不能触发评分跳题（输入框里的键交给输入框）
  await quizCdp.eval(`(() => {
    const ta = document.querySelector('.short-input')
    ta.focus()
    ta.dispatchEvent(new KeyboardEvent('keydown', { key: '1', code: 'Digit1', bubbles: true, cancelable: true }))
    return true
  })()`)
  await sleep(250)
  const stillHere = await quizCdp.eval(`document.querySelector('.q-text')?.textContent ?? ''`)
  check(stillHere.includes('读下面代码'), '作答框里按 1 不会评分/跳题')

  // 填入答案 → 点 AI 打分
  await quizCdp.eval(`(() => {
    const ta = document.querySelector('.short-input')
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
    setter.call(ta, '进程是资源分配的基本单位')
    ta.dispatchEvent(new Event('input', { bubbles: true }))
    return true
  })()`)
  await sleep(300)
  const btnState = await quizCdp.eval(`document.querySelector('.short-actions button')?.disabled ?? null`)
  check(btnState === false, '输入答案后「AI 打分」可点')
  await quizCdp.eval(`document.querySelector('.short-actions button')?.click()`)
  await waitFor(async () => (await quizCdp.eval(`document.querySelector('.grade-box') !== null`)) === true, '评分结果出现', 80)

  const gradeDom = JSON.parse(
    await quizCdp.eval(`JSON.stringify({
      score: document.querySelector('.grade-score')?.textContent ?? '',
      verdict: document.querySelector('.grade-verdict')?.textContent ?? '',
      hits: [...document.querySelectorAll('.grade-line')].map(e => e.textContent),
      comment: document.querySelector('.grade-comment')?.textContent ?? '',
      answer: document.querySelector('.answer-box')?.textContent ?? '',
      rateButtons: document.querySelectorAll('.q-actions .rate').length,
      nextBtn: document.querySelector('.q-actions .next-btn')?.textContent ?? ''
    })`)
  )
  check(gradeDom.score.trim() === '8.5/10', `评分卡显示 8.5/10（${gradeDom.score}）`)
  check(gradeDom.verdict.includes('答对') && gradeDom.verdict.includes('自动自评 3'), `8.5 分映射为答对/3（${gradeDom.verdict}）`)
  check(gradeDom.hits.some((h) => h.includes('命中') && h.includes('进程是资源分配基本单位')), '命中要点展示')
  check(gradeDom.hits.some((h) => h.includes('遗漏') && h.includes('漏了线程调度')), '遗漏要点展示')
  check(gradeDom.comment === '基本正确，补上线程这一半', '一句话点评展示')
  check(gradeDom.answer.includes('def') && gradeDom.answer.includes('定义函数'), '标准答案照常显示')
  check(gradeDom.rateButtons === 0 && gradeDom.nextBtn.includes('下一题'), '自动自评后隐藏 1/2/3，只剩「下一题」')

  const prompt1 = lastPrompts[lastPrompts.length - 1] ?? ''
  check(prompt1.includes('进程是资源分配的基本单位') && prompt1.includes('定义函数'), '发给模型的是题干+标准答案+学生答案')

  const list2 = await ipc(`window.tixing.list('all', '', null, false)`)
  const q1After = list2?.data?.find((v) => v.id === q1.id)
  check(q1After?.n === 1, `自动自评已写库（n=1，实际 ${q1After?.n}）`)
  const dbCheck = new DatabaseSync(dbPath)
  dbCheck.exec('PRAGMA busy_timeout = 3000')
  const logs1 = dbCheck.prepare('SELECT rating FROM review_log WHERE question_id = ?').all(q1.id)
  check(logs1.length === 1 && logs1[0].rating === 3, `review_log 写入 rating=3（实际 ${JSON.stringify(logs1)}）`)
  dbCheck.close()

  // ---------- 4. 下一题：失败不写库 + 低分映射 ----------
  await quizCdp.eval(`document.querySelector('.q-actions .next-btn')?.click()`)
  await waitFor(async () => (await quizCdp.eval(`document.querySelector('.q-text')?.textContent ?? ''`)).includes('简述线程的作用'), '切到第二题')
  const q2Init = JSON.parse(
    await quizCdp.eval(`JSON.stringify({
      input: !!document.querySelector('.short-input'),
      draft: document.querySelector('.short-input')?.value ?? '',
      gradeBox: !!document.querySelector('.grade-box')
    })`)
  )
  check(q2Init.input === true && q2Init.draft === '' && q2Init.gradeBox === false, '切题后输入框/评分结果已清空')

  // 失败路径：mock 返回胡话 → 只显示错误，不写库
  mockMode = 'bad'
  await quizCdp.eval(`(() => {
    const ta = document.querySelector('.short-input')
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
    setter.call(ta, '线程是 CPU 调度的基本单位')
    ta.dispatchEvent(new Event('input', { bubbles: true }))
    return true
  })()`)
  await sleep(250)
  // 用 Ctrl+Enter 触发打分（顺便验证快捷键）
  await quizCdp.eval(`(() => {
    const ta = document.querySelector('.short-input')
    ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', ctrlKey: true, bubbles: true, cancelable: true }))
    return true
  })()`)
  await waitFor(async () => (await quizCdp.eval(`document.querySelector('.grade-err') !== null`)) === true, '评分失败提示', 80)
  const errText = await quizCdp.eval(`document.querySelector('.grade-err')?.textContent ?? ''`)
  check(errText.includes('没有按格式返回评分结果'), `失败显示可读错误（${errText}）`)
  const dbCheck2 = new DatabaseSync(dbPath)
  dbCheck2.exec('PRAGMA busy_timeout = 3000')
  const n2 = dbCheck2.prepare('SELECT n FROM question WHERE id = ?').get(q2Id).n
  check(n2 === 0, '评分失败不写库（n 仍为 0）')
  dbCheck2.close()
  const noGrade = JSON.parse(
    await quizCdp.eval(`JSON.stringify({ gradeBox: !!document.querySelector('.grade-box'), stillQuestion: !!document.querySelector('.short-input') })`)
  )
  check(noGrade.gradeBox === false && noGrade.stillQuestion === true, '失败后仍停在作答页，可重试')

  // 成功但低分：3 分 → 不会 1
  mockMode = 'low'
  await quizCdp.eval(`document.querySelector('.short-actions button')?.click()`)
  await waitFor(async () => (await quizCdp.eval(`document.querySelector('.grade-box') !== null`)) === true, '低分评分结果出现', 80)
  const lowDom = JSON.parse(
    await quizCdp.eval(`JSON.stringify({
      score: document.querySelector('.grade-score')?.textContent ?? '',
      verdict: document.querySelector('.grade-verdict')?.textContent ?? '',
      gradeClass: document.querySelector('.grade-verdict')?.className ?? '',
      nextBtn: document.querySelector('.q-actions .next-btn')?.textContent ?? ''
    })`)
  )
  check(lowDom.score.trim() === '3/10', `低分显示 3/10（${lowDom.score}）`)
  check(lowDom.verdict.includes('不会') && lowDom.verdict.includes('自动自评 1'), `3 分映射为不会/1（${lowDom.verdict}）`)
  check(lowDom.gradeClass.includes('g1'), '不会档位用红色样式类 g1')
  check(lowDom.nextBtn.includes('完成'), `最后一题按钮变成「完成」（${lowDom.nextBtn}）`)
  const dbCheck3 = new DatabaseSync(dbPath)
  dbCheck3.exec('PRAGMA busy_timeout = 3000')
  const logs2 = dbCheck3.prepare('SELECT rating FROM review_log WHERE question_id = ?').all(q2Id)
  check(logs2.length === 1 && logs2[0].rating === 1, `第二题 review_log rating=1（实际 ${JSON.stringify(logs2)}）`)
  dbCheck3.close()

  // ---------- 5. 完成 → 关窗 → 主窗口战报 ----------
  try {
    await quizCdp.eval(`document.querySelector('.q-actions .next-btn')?.click()`)
  } catch {
    /* 关窗断开 CDP */
  }
  await waitFor(async () => (await mainCdp.eval(`document.querySelector('.round-summary') !== null`)) === true, '主窗口战报出现', 80)
  const summary = await mainCdp.eval(`document.querySelector('.round-summary')?.textContent ?? ''`)
  check(summary === '本轮 2 题 · 答对 1 · 模糊 0 · 不会 1 · 1 道题记得更牢了', `战报汇总正确（${summary}）`)

  // 普通题未被波及
  const normalQ = await ipc(`window.tixing.get(${q3Res.data})`)
  check(normalQ?.ok && normalQ.data.shortAnswer === false, '普通题未受影响且不是简答题')

  console.log(failed === 0 ? `\n全部 ${passed} 条 v1.10 断言通过` : `\n❌ ${failed} 条失败`)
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
  mock.close()
}
