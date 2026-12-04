// v1.3.0 打包产物核验：连上打包版（绿色版 / 安装版都行）的 CDP，确认
//   主窗口渲染 · 导入入口在 · window.tixing 带 v1.3 的导入 API · 实际跑一次预览与提交
//
// 用法：先启动产物（需带 --remote-debugging-port=9447，中文路径下还要 --no-sandbox），再
//   node scripts/verify-v13.mjs 9447 [临时库路径]
//
// 或者直接 node scripts/verify-v13.mjs            ← 自己起绿色版、跑完自己关（推荐）

import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const work = join(root, 'tmp', 'verify-v13')
const notes = join(work, 'notes')

/** 找最新一个 dist-v* 里的绿色版（目录名每版都变，别写死） */
function findPackagedExe() {
  const exeName = process.platform === 'win32' ? 'tixing.exe' : 'tixing'
  const found = readdirSync(root)
    .filter((n) => /^dist-v\d+$/.test(n))
    .map((n) => join(root, n, 'win-unpacked', exeName))
    .filter((p) => existsSync(p))
  if (found.length === 0) return null
  found.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)
  return found[0]
}

let ownChild = null
let port = process.argv[2]
if (!port) {
  const exe = findPackagedExe()
  if (!exe) {
    console.error('找不到打包产物（dist-v*/win-unpacked/tixing.exe）\n先跑 npm run build 与 electron-builder')
    process.exit(1)
  }
  console.log(`核验产物：${exe}`)
  rmSync(work, { recursive: true, force: true })
  mkdirSync(notes, { recursive: true })
  writeFileSync(join(notes, 'a.md'), '---\ntags: [核验]\ndifficulty: 4\n---\n# 题目\n打包版核验题\n# 答案\nOK')
  port = '9447'
  ownChild = spawn(exe, ['--no-sandbox', `--remote-debugging-port=${port}`], {
    cwd: root,
    env: {
      ...process.env,
      TIXING_DB_PATH: join(work, 'verify.db'),
      TIXING_USER_DATA: join(work, 'userdata'),
      TIXING_LOCK_PORT: '39607',
      TIXING_LOG: join(work, 'verify.log')
    },
    stdio: 'ignore'
  })
}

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

function finish(code) {
  try {
    ws?.close()
  } catch {
    /* ignore */
  }
  ownChild?.kill()
  console.log(`\n通过 ${passed} 条 · 失败 ${failed} 条`)
  process.exit(code ?? (failed > 0 ? 1 : 0))
}

try {
  let page = null
  for (let i = 0; i < 100; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
      page = list.find((t) => t.url.includes('index.html'))
      if (page?.webSocketDebuggerUrl) break
    } catch {
      /* 还没起来 */
    }
    await sleep(300)
  }
  if (!page) {
    console.error('连不上打包版的 CDP（进程没起来或端口不对）')
    finish(1)
  }
  ws = new WebSocket(page.webSocketDebuggerUrl)
  await new Promise((res, rej) => {
    ws.addEventListener('open', res, { once: true })
    ws.addEventListener('error', rej, { once: true })
  })
  for (let k = 0; k < 60; k++) {
    if (await evalInPage('typeof window.tixing === "object"').catch(() => false)) break
    await sleep(250)
  }

  // preload 就绪 ≠ React 挂载完成：这里等到顶栏真的出现在 DOM 里（最多 20s）
  for (let k = 0; k < 80; k++) {
    const mounted = await evalInPage('document.querySelectorAll(".ctl").length >= 4').catch(() => false)
    if (mounted) break
    await sleep(250)
  }

  const info = JSON.parse(
    await evalInPage(`JSON.stringify({
      title: document.title,
      controls: document.querySelectorAll('.ctl').length,
      hasPreview: typeof window.tixing.importPreview === 'function',
      hasCommit: typeof window.tixing.importCommit === 'function',
      hasLlm: typeof window.tixing.llmGenerate === 'function' && typeof window.tixing.llmKeyState === 'function',
      hasAsset: typeof window.tixing.assetSave === 'function',
      importBtns: [...document.querySelectorAll('.list-actions button')].map(b => b.textContent.trim())
    })`)
  )
  check(info.title === '题醒', `窗口标题正常（${info.title}）`)
  check(info.controls === 4, `顶栏 4 个控件（${info.controls}）`)
  check(info.hasPreview && info.hasCommit, '打包产物带 v1.3 导入 API（importPreview/importCommit）')
  check(info.hasLlm, '打包产物带 v1.4 AI API（llmGenerate/llmKeyState）')
  check(info.hasAsset, '打包产物带 v1.5 图片 API（assetSave）')
  check(info.importBtns.some((t) => t.includes('导入 .md 文件')), '导入入口在')
  check(
    info.importBtns.some((t) => t.includes('AI 出题')) && info.importBtns.some((t) => t.includes('AI 设置')),
    'AI 出题入口与设置入口在'
  )
  if (info.hasLlm) {
    const ks = JSON.parse(await evalInPage(`window.tixing.llmKeyState().then(r => JSON.stringify(r))`))
    check(ks.ok === true, '打包版能读 Key 状态')
    check(ks.data?.encryptAvailable === true, '打包版 safeStorage 可用（能加密存 Key）')
  }

  if (ownChild) {
    // 真正跑一遍导入：证明 gray-matter 被正确打进 asar、better-sqlite3 能读写
    const preview = JSON.parse(
      await evalInPage(
        `window.tixing.importPreview('files', ${JSON.stringify([join(notes, 'a.md')])}).then(r => JSON.stringify(r))`
      )
    )
    check(preview.ok === true && preview.data?.items?.length === 1, '打包版解析出 1 道题')
    check(preview.data?.items?.[0]?.difficulty === 4, 'frontmatter difficulty 生效（D=4）')
    const commit = JSON.parse(
      await evalInPage(
        `window.tixing.importCommit(${JSON.stringify(preview.data.id)}, [0]).then(r => JSON.stringify(r))`
      )
    )
    check(commit.data?.inserted === 1, '打包版入库成功（better-sqlite3 在 asar 外工作正常）')
    const tags = JSON.parse(await evalInPage(`window.tixing.tags().then(r => JSON.stringify(r))`))
    check(tags.data?.length === 1, '标签写入成功')
  }

  finish()
} catch (e) {
  console.error('\n核验中断：', e instanceof Error ? e.message : String(e))
  finish(1)
}
