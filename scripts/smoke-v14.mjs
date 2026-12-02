// v1.4.0 AI 出题闭合冒烟：真实 Electron + 本地 mock 模型服务（不出网）。
//
// 覆盖草案 §7 验收的大部分：
//   Key 加密落库（库内存密文）· base_url/model/count 生效 · 生成 → 预览 → 勾选入库
//   · 标签来自 frontmatter · source = ai · 失败路径（未配置 / 服务 500）不留半截数据
//
// 用法：node scripts/smoke-v14.mjs

import { spawn, spawnSync } from 'node:child_process'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const isWin = process.platform === 'win32'
const electron = join(root, 'node_modules', 'electron', 'dist', isWin ? 'electron.exe' : 'electron')
const work = join(root, 'tmp', 'smoke-v14')
const notes = join(work, 'notes')
const userData = join(work, 'userdata')
const dbPath = join(work, 'smoke-v14.db')

const PORT = 9345
const LOCK_PORT = 39595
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

// ---------- 造数据 + mock 模型服务 ----------
rmSync(work, { recursive: true, force: true })
mkdirSync(notes, { recursive: true })
mkdirSync(userData, { recursive: true })

const notePath = join(notes, '极限.md')
writeFileSync(
  notePath,
  ['---', 'tags: [高数, 极限]', '---', '洛必达法则用于处理 0/0 型极限。', '当分子分母都可导且导数存在时，可以分别求导再取极限。'].join('\n')
)

// 探针：直接读库，确认 llm_key_enc 里不是明文 Key
writeFileSync(
  join(work, 'probe-key.cjs'),
  [
    "const Database = require('better-sqlite3')",
    'const db = new Database(process.argv[2], { readonly: true })',
    `const row = db.prepare("SELECT v FROM setting WHERE k = 'llm_key_enc'").get()`,
    "process.stdout.write(row ? String(row.v) : '')",
    'db.close()'
  ].join('\n')
)

// mock：正常返回 3 道题；带 ```json 围栏（验证清洗）；mode=500 时返回 500
let mockMode = 'ok'
const mock = createServer((req, res) => {
  let raw = ''
  req.on('data', (c) => (raw += c))
  req.on('end', () => {
    if (mockMode === '500') {
      res.statusCode = 500
      res.end(JSON.stringify({ error: 'boom' }))
      return
    }
    const questions = [1, 2, 3].map((i) => ({
      content: `洛必达法则适用条件是什么（第 ${i} 问）`,
      answer: '0/0 或 ∞/∞ 型且导数存在',
      analysis: '否则不能直接分别求导'
    }))
    res.statusCode = 200
    res.setHeader('Content-Type', 'application/json')
    res.end(
      JSON.stringify({
        choices: [{ message: { content: '```json\n' + JSON.stringify({ questions }) + '\n```' } }]
      })
    )
  })
})
await new Promise((r) => mock.listen(0, '127.0.0.1', () => r()))
const mockPort = mock.address().port
const mockUrl = `http://127.0.0.1:${mockPort}/v1`

// ---------- 起 electron ----------
const child = spawn(electron, ['.', '--no-sandbox', `--remote-debugging-port=${PORT}`], {
  cwd: root,
  env: {
    ...process.env,
    TIXING_DB_PATH: dbPath,
    TIXING_LOCK_PORT: String(LOCK_PORT),
    TIXING_LOG: join(work, 'smoke-v14.log'),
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
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()
      const page = list.find((t) => t.type === 'page' && !t.url.startsWith('devtools'))
      if (page?.webSocketDebuggerUrl) {
        ws = new WebSocket(page.webSocketDebuggerUrl)
        await new Promise((res, rej) => {
          ws.addEventListener('open', res, { once: true })
          ws.addEventListener('error', rej, { once: true })
        })
        for (let k = 0; k < 80; k++) {
          if (await evalInPage('typeof window.tixing === "object"').catch(() => false)) return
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
  mock.close()
  console.log(`\n通过 ${passed} 条 · 失败 ${failed} 条`)
  process.exit(failed > 0 ? 1 : 0)
}

try {
  await connect()
  check(true, '主窗口就绪')

  // ---------- 1. 未配置时拒绝出题 ----------
  const noCfg = JSON.parse(
    await evalInPage(`window.tixing.llmGenerate(${JSON.stringify(notePath)}).then(r => JSON.stringify(r))`)
  )
  check(noCfg.ok === false, '未配置 base_url 时直接报错（不发请求）')
  check(String(noCfg.error).includes('接口地址'), `错误信息指向配置（${noCfg.error}）`)

  // ---------- 2. Key 加密状态 ----------
  const st0 = JSON.parse(await evalInPage(`window.tixing.llmKeyState().then(r => JSON.stringify(r))`))
  check(st0.ok && st0.data.hasKey === false, '初始没有 Key')
  check(st0.data.encryptAvailable === true, '本机 safeStorage 可用（Windows DPAPI）')

  const KEY = 'sk-smoke-1234567890abcd'
  const st1 = JSON.parse(
    await evalInPage(`window.tixing.llmSetKey(${JSON.stringify(KEY)}).then(r => JSON.stringify(r))`)
  )
  check(st1.ok && st1.data.hasKey === true, 'Key 写入成功')
  check(st1.data.hint === 'sk-****abcd', `只回传掩码（实际 ${st1.data?.hint}）`)
  const leaked = JSON.stringify(st1).includes(KEY)
  check(!leaked, '回传里不含明文 Key')

  // ---------- 3. 配置接口 ----------
  const setRes = JSON.parse(
    await evalInPage(
      `window.tixing.setSettings({ llmBaseUrl: ${JSON.stringify(mockUrl)}, llmModel: 'mock-model', llmCount: 3 }).then(r => JSON.stringify(r))`
    )
  )
  check(setRes.ok && setRes.data.llmBaseUrl === mockUrl, 'base_url 保存成功')
  check(setRes.data.llmModel === 'mock-model', 'model 保存成功')
  check(setRes.data.llmCount === 3, '题数保存成功')
  check(!Object.prototype.hasOwnProperty.call(setRes.data, 'llmKey'), 'Settings 里没有 Key 字段')

  // ---------- 4. 生成 ----------
  const gen = JSON.parse(
    await evalInPage(`window.tixing.llmGenerate(${JSON.stringify(notePath)}).then(r => JSON.stringify(r))`)
  )
  check(gen.ok === true, 'AI 出题调用成功')
  const p = gen.data
  check(p && p.items.length === 3, `生成 3 道题（实际 ${p?.items?.length}）`)
  check(p.items.every((i) => i.duplicate === false), '首轮全部不重复')
  check(p.items.every((i) => i.tags.includes('高数')), '标签来自笔记 frontmatter')
  check(p.items.every((i) => i.difficulty === 5), '难度固定 5（不猜）')
  check(!!p.notice, `预览带提示（${p.notice}）`)

  // ---------- 5. 提交入库 ----------
  const commit = JSON.parse(
    await evalInPage(
      `window.tixing.importCommit(${JSON.stringify(p.id)}, ${JSON.stringify(p.items.map((i) => i.index))}).then(r => JSON.stringify(r))`
    )
  )
  check(commit.data?.inserted === 3, `入库 3 道（实际 ${commit.data?.inserted}）`)

  const list = JSON.parse(await evalInPage(`window.tixing.list('all', '', null).then(r => JSON.stringify(r))`))
  check(list.data.length === 3, '列表 3 条')
  check(list.data.every((r) => r.content.includes('洛必达法则')), '题干是模型产出的内容')

  // ---------- 6. 服务 500 → 不写库 ----------
  mockMode = '500'
  const fail = JSON.parse(
    await evalInPage(`window.tixing.llmGenerate(${JSON.stringify(notePath)}).then(r => JSON.stringify(r))`)
  )
  check(fail.ok === false, '服务 500 时报错而不是静默成功')
  const after = JSON.parse(await evalInPage(`window.tixing.status().then(r => JSON.stringify(r))`))
  check(after.data.total === 3, `失败不留半截数据（仍是 3 道，实际 ${after.data.total}）`)
  mockMode = 'ok'

  // ---------- 7. 库里的 Key 是密文 ----------
  const probe = spawnSync(electron, [join(work, 'probe-key.cjs'), dbPath], {
    cwd: root,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    encoding: 'utf8'
  })
  const stored = (probe.stdout || '').trim()
  check(probe.status === 0 && stored.length > 0, '能读到 setting 表里的 Key 记录')
  check(!stored.includes(KEY), '库里存的不是明文 Key')

  finish()
} catch (e) {
  console.error('\n冒烟中断：', e instanceof Error ? e.message : String(e))
  failed++
  finish()
}
