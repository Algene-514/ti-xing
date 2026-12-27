import { app, BrowserWindow, Menu, Tray, dialog, globalShortcut, ipcMain, nativeImage, powerMonitor, protocol, safeStorage, screen } from 'electron'
import { appendFileSync, copyFileSync, existsSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { connect, createServer, type Server } from 'node:net'
import { basename, dirname, extname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { DuplicateQuestionError, Store } from './db'
import { pickCandidates } from './scheduler'
import { countImageRefs, isAssetName, mimeOf, rewriteImages, saveImageBuffer } from './assets'
import { askQuestion, generateQuestions, gradeAnswer, type LlmConfig } from './llm'
import { toView } from '../shared/derive'
import { dndResumeAt, fmtHHMM, inDnd, parseHHMM } from '../shared/dnd'
import { normalizeBaseUrl, normalizeSettings } from '../shared/settings'
import { computeBatchSize } from '../shared/srs'
import { LLM_COUNT_DEFAULT, normalizeQuestions, truncateNote } from '../shared/llmParse'
import { normalizeTags, parseDocument, splitFrontmatter } from '../shared/parse'
import { contentHash } from '../shared/hash'
import { titleTextOf } from '../shared/plain'
import type {
  FilterKey,
  ImportCommitItem,
  ImportCommitResult,
  ImportFile,
  ImportPreview,
  ImportPreviewItem,
  LaunchResult,
  LlmKeyState,
  QuestionInput,
  QuizEmptyReason,
  QuizItem,
  Rating,
  RoundSummary,
  Settings,
  SnoozeState
} from '../shared/types'
import type { Res } from '../shared/api'

/** 启动日志（仅当设置 TIXING_LOG 时写文件；GUI 进程的 console 在 Windows 上不可见） */
const LOG_FILE = process.env.TIXING_LOG
function log(...parts: unknown[]): void {
  if (!LOG_FILE) return
  try {
    appendFileSync(
      LOG_FILE,
      `[${new Date().toISOString()}] ${parts
        .map((p) => (typeof p === 'string' ? p : JSON.stringify(p)))
        .join(' ')}\n`
    )
  } catch {
    /* ignore */
  }
}
log('module loaded')

// v1.5.0：asset:// 必须在 app ready **之前**声明成「标准 + 安全」协议。
// 否则 <img src="asset://..."> 会被 Chromium 当成未知协议直接拒绝（不是 404，是干脆不请求）。
protocol.registerSchemesAsPrivileged([
  { scheme: 'asset', privileges: { standard: true, secure: true, supportFetchAPI: true } }
])

// 启动兼容性（实测结论，见 README「启动兼容性」）：
// 本机（Windows 11 10.0.26200，且 electron.exe 位于含中文的路径）Chromium 的沙箱初始化
// 会在 JS 执行之前就让主进程以 0x80000003 崩溃，所以 app.commandLine.appendSwitch('no-sandbox')
// 根本来不及生效——必须由启动命令传入 --no-sandbox（npm scripts 里已经带上）。
// 本应用不加载任何远程内容（本地 file:// + CSP + contextIsolation），风险评估可接受。
// 能正常启动的机器可以去掉这个参数，或设置 TIXING_KEEP_SANDBOX=1 提醒自己。

// userData 位置：默认 %APPDATA%\ti-xing 在本机的隔离环境里不可用（whenReady 会卡死、进程退出），
// 且把调试缓存写进系统目录也不干净。dev 模式统一放到项目内 .userdata，打包后仍用系统默认。
// 可用 TIXING_USER_DATA 显式覆盖（CI / 隔离环境）。
//
// v1.6 便携模式（绿色版）：exe 同目录放一个 portable.txt，userData 就落到 exe 旁边的 userdata\，
// 数据跟着目录走 —— 卸载 = 删目录，也不会和安装版抢 %APPDATA%\ti-xing。
const userDataOverride = process.env.TIXING_USER_DATA
const portableDir = dirname(process.execPath)
if (userDataOverride) {
  app.setPath('userData', userDataOverride)
} else if (app.isPackaged && existsSync(join(portableDir, 'portable.txt'))) {
  app.setPath('userData', join(portableDir, 'userdata'))
} else if (!app.isPackaged) {
  app.setPath('userData', join(app.getAppPath(), '.userdata'))
}
log('userData =', app.getPath('userData'))

const APP_ID = 'com.tixing.app'
const HIDDEN_START = process.argv.includes('--hidden')
/** 轮询间隔；TIXING_POLL_MS 仅供自动化测试把节奏拉快 */
const POLL_MS = Number(process.env.TIXING_POLL_MS ?? '') || 30_000
/** 提示条存活时长：生产 3 秒；TIXING_PRENUDGE_MS 仅供自动化测试拉长 */
const PRENUDGE_MS = Number(process.env.TIXING_PRENUDGE_MS ?? '') || 3000
log('consts ok, argv', process.argv.join(' '))

let mainWindow: BrowserWindow | null = null
let quizWindow: BrowserWindow | null = null
let tray: Tray | null = null
let store: Store | null = null
let quitting = false
/** 绝对时刻计时：不用 setTimeout(90min)，否则睡眠唤醒后迟到或连环弹 */
let nextFireAt = 0
let pendingBatch: QuizItem[] = []
let tickTimer: NodeJS.Timeout | null = null
let trayHintShown = false
let lockServer: Server | null = null
/** 单实例锁降级（端口不可用 → 允许双开，靠 WAL + busy_timeout 保底） */
let lockDegraded = false
/** v1.1.0 三秒提示条 */
let preNudgeWin: BrowserWindow | null = null
let preNudgeTimer: NodeJS.Timeout | null = null

// ---------- 单实例 ----------
// 实测：本机 Chromium 的 ProcessSingleton（app.requestSingleInstanceLock()）恒返回 false
// （命名 mutex 在该环境下不可用），会让应用在加载后静默 app.quit()。
// 因此改用 localhost TCP 端口探测：第二次启动连不上自己的端口，就通知第一实例并退出。
// 测试时用 TIXING_LOCK_PORT 隔离，避免和已开着的正式实例抢端口
const LOCK_PORT = Number(process.env.TIXING_LOCK_PORT ?? '') || 39571

function claimSingleInstance(): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createServer((socket) => {
      socket.write('show')
      socket.end()
      showMainWindow()
    })
    server.once('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'EADDRINUSE') {
        log('another instance holds the lock port, asking it to show')
        const sock = connect(LOCK_PORT, '127.0.0.1', () => {
          sock.write('show')
          sock.end()
        })
        sock.on('error', () => undefined)
        resolve(false)
      } else {
        // 端口不可用的其他原因（权限 / 绑定失败）：降级为双开，靠 WAL + busy_timeout 保底
        log('WARNING: 单实例锁降级，端口不可用:', err.code)
        lockDegraded = true
        resolve(true)
      }
    })
    server.listen(LOCK_PORT, '127.0.0.1', () => resolve(true))
    lockServer = server
  })
}

log('calling whenReady')
app.whenReady().then(async () => {
  const first = await claimSingleInstance()
  log('single instance claim =', first)
  if (!first) {
    app.quit()
    return
  }
  await bootstrap()
}).catch((e: unknown) => {
  log('bootstrap failed', e instanceof Error ? e.message : String(e))
  dialog.showErrorBox('题醒启动失败', e instanceof Error ? e.message : String(e))
  app.quit()
})

async function bootstrap(): Promise<void> {
  log('bootstrap start, os', process.platform, process.getSystemVersion())
  app.setAppUserModelId(APP_ID)
  Menu.setApplicationMenu(
    app.isPackaged
      ? null
      : Menu.buildFromTemplate([{ label: 'Developer', submenu: [{ role: 'toggleDevTools' }, { role: 'reload' }] }])
  )

  log('creating store at', dbFilePath())
  store = new Store(dbFilePath())
  log('store ready')
  await ensureV2Migration()
  await ensureV3Migration()
  await ensureV4Migration()
  await ensureV5Migration()
  await ensureV6Migration()
  await ensureV7Migration()
  registerAssetProtocol()
  registerIpc()
  log('ipc registered')
  createTray()
  log('tray created')
  if (lockDegraded) {
    // 醒目提示一次：双开是静默的库损坏风险，不能只写日志
    log('单实例已降级：请确认没有同时开两个题醒')
    tray?.displayBalloon({
      title: '题醒',
      content: '单实例锁降级：端口被占用。请确认没有同时开两个题醒，否则可能同时写库'
    })
  }
  applyAutostart(store.getSettings().autostart)
  createMainWindow()
  log('main window created')
  setNextFire(Date.now())
  const fastMs = Number(process.env.TIXING_FAST_MS ?? '')
  if (fastMs > 0) {
    // 仅自动化测试用：把首次到点拉近（生产不设这个变量）
    nextFireAt = Date.now() + fastMs
    log('TIXING_FAST_MS =', fastMs)
  }
  startTicker()
  log('ticker started, nextFire in', Math.round((nextFireAt - Date.now()) / 1000), 's')

  app.on('activate', () => showMainWindow())
  app.on('window-all-closed', () => {
    // 常驻托盘：不退出
  })
  app.on('before-quit', () => {
    quitting = true
    if (tickTimer) clearInterval(tickTimer)
    if (preNudgeTimer) clearTimeout(preNudgeTimer)
    try {
      globalShortcut.unregisterAll() // 退出时绝不留全局热键
    } catch {
      /* ignore */
    }
    store?.close()
  })
}

function dbFilePath(): string {
  if (process.env.TIXING_DB_PATH) return process.env.TIXING_DB_PATH
  return join(app.getPath('userData'), 'ti-xing.db')
}

// ---------- v1.2 §4：user_version 1 → 2（先备份，备份失败则中止迁移） ----------

async function ensureV2Migration(): Promise<void> {
  if (!store) return
  const version = store.getUserVersion()
  if (version >= 2) return
  if (version !== 1) {
    log('unexpected user_version, skip v2 migration:', version)
    return
  }
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')
  const backupPath = join(app.getPath('userData'), `ti-xing-backup-v2-${stamp}.db`)
  try {
    await store.backup(backupPath) // WAL 下必须走 API，裸拷 .db 会漏掉已提交事务
    log('v2 backup ok:', backupPath)
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    log('v2 migration aborted: backup failed', msg)
    void dialog.showMessageBox({
      type: 'error',
      message: '标签库升级未完成',
      detail: `升级前备份失败，已中止迁移（题库与复习记录不受影响，下次启动会重试）。\n\n${msg}`,
      buttons: ['好']
    })
    return
  }
  try {
    store.migrateToV2()
    log('migrated to user_version = 2')
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    log('v2 migration failed', msg)
    void dialog.showMessageBox({
      type: 'error',
      message: '标签库升级失败',
      detail: `建表失败，数据库保持 user_version = 1。\n\n${msg}`,
      buttons: ['好']
    })
  }
}

// ---------- v1.3 §3：user_version 2 → 3（先备份；备份失败中止） ----------

async function ensureV3Migration(): Promise<void> {
  if (!store) return
  const version = store.getUserVersion()
  if (version >= 3) return
  if (version !== 2) {
    log('unexpected user_version, skip v3 migration:', version)
    return
  }
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')
  const backupPath = join(app.getPath('userData'), `ti-xing-backup-v3-${stamp}.db`)
  try {
    await store.backup(backupPath)
    log('v3 backup ok:', backupPath)
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    log('v3 migration aborted: backup failed', msg)
    void dialog.showMessageBox({
      type: 'error',
      message: '导入功能升级未完成',
      detail: `升级前备份失败，已中止迁移（题库与复习记录不受影响，下次启动会重试）。\n\n${msg}`,
      buttons: ['好']
    })
    return
  }
  try {
    const r = store.migrateToV3()
    log('migrated to user_version = 3, unique index =', r.uniqueIndex)
    if (!r.uniqueIndex) log('WARN: 老库存在纯文本重复题，去重索引降级为非唯一（应用层判重）')
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    log('v3 migration failed', msg)
    void dialog.showMessageBox({
      type: 'error',
      message: '导入功能升级失败',
      detail: `加列/回填失败，数据库保持 user_version = 2。\n\n${msg}`,
      buttons: ['好']
    })
  }
}

// ---------- v1.4 §4：user_version 3 → 4（只加 source 列；同样先备份） ----------

async function ensureV4Migration(): Promise<void> {
  if (!store) return
  const version = store.getUserVersion()
  if (version >= 4) return
  if (version !== 3) {
    log('unexpected user_version, skip v4 migration:', version)
    return
  }
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')
  const backupPath = join(app.getPath('userData'), `ti-xing-backup-v4-${stamp}.db`)
  try {
    await store.backup(backupPath)
    log('v4 backup ok:', backupPath)
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    log('v4 migration aborted: backup failed', msg)
    void dialog.showMessageBox({
      type: 'error',
      message: '题库升级未完成',
      detail: `升级前备份失败，已中止迁移（题库与复习记录不受影响，下次启动会重试）。\n\n${msg}`,
      buttons: ['好']
    })
    return
  }
  try {
    store.migrateToV4()
    log('migrated to user_version = 4')
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    log('v4 migration failed', msg)
    void dialog.showMessageBox({
      type: 'error',
      message: '题库升级失败',
      detail: `加列失败，数据库保持 user_version = 3。\n\n${msg}`,
      buttons: ['好']
    })
  }
}

// ---------- v1.7：user_version 4 → 5（只加 leech_reset_at 列；同样先备份） ----------

async function ensureV5Migration(): Promise<void> {
  if (!store) return
  const version = store.getUserVersion()
  if (version >= 5) return
  if (version !== 4) {
    log('unexpected user_version, skip v5 migration:', version)
    return
  }
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')
  const backupPath = join(app.getPath('userData'), `ti-xing-backup-v5-${stamp}.db`)
  try {
    await store.backup(backupPath)
    log('v5 backup ok:', backupPath)
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    log('v5 migration aborted: backup failed', msg)
    // 顽固题是锦上添花的功能，备份失败就不升级，绝不动库
    log('顽固题功能本次不可用（数据库保持 v4），题库与复习不受影响')
    return
  }
  try {
    store.migrateToV5()
    log('migrated to user_version = 5')
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    log('v5 migration failed', msg)
    void dialog.showMessageBox({
      type: 'error',
      message: '顽固题功能升级失败',
      detail: `加列失败，数据库保持 user_version = 4。\n\n${msg}`,
      buttons: ['好']
    })
  }
}

// ---------- v1.8：user_version 5 → 6（只加 archived_at 列；同样先备份） ----------

async function ensureV6Migration(): Promise<void> {
  if (!store) return
  const version = store.getUserVersion()
  if (version >= 6) return
  if (version !== 5) {
    log('unexpected user_version, skip v6 migration:', version)
    return
  }
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')
  const backupPath = join(app.getPath('userData'), `ti-xing-backup-v6-${stamp}.db`)
  try {
    await store.backup(backupPath)
    log('v6 backup ok:', backupPath)
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    log('v6 migration aborted: backup failed', msg)
    log('归档功能本次不可用（数据库保持 v5），题库与复习不受影响')
    return
  }
  try {
    store.migrateToV6()
    log('migrated to user_version = 6')
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    log('v6 migration failed', msg)
    void dialog.showMessageBox({
      type: 'error',
      message: '归档功能升级失败',
      detail: `加列失败，数据库保持 user_version = 5。\n\n${msg}`,
      buttons: ['好']
    })
  }
}

// ---------- v1.10：user_version 6 → 7（只加 short_answer 列；同样先备份） ----------

async function ensureV7Migration(): Promise<void> {
  if (!store) return
  const version = store.getUserVersion()
  if (version >= 7) return
  if (version !== 6) {
    log('unexpected user_version, skip v7 migration:', version)
    return
  }
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')
  const backupPath = join(app.getPath('userData'), `ti-xing-backup-v7-${stamp}.db`)
  try {
    await store.backup(backupPath)
    log('v7 backup ok:', backupPath)
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    log('v7 migration aborted: backup failed', msg)
    log('简答题功能本次不可用（数据库保持 v6），题库与复习不受影响')
    return
  }
  try {
    store.migrateToV7()
    log('migrated to user_version = 7')
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    log('v7 migration failed', msg)
    void dialog.showMessageBox({
      type: 'error',
      message: '简答题功能升级失败',
      detail: `加列失败，数据库保持 user_version = 6。\n\n${msg}`,
      buttons: ['好']
    })
  }
}

// ---------- 窗口 ----------

function createMainWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1100,
    height: 720,
    minWidth: 900,
    minHeight: 600,
    show: false,
    backgroundColor: '#0F172A',
    title: '题醒',
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      sandbox: false
    }
  })

  loadRenderer(mainWindow)
  mainWindow.once('ready-to-show', () => {
    if (HIDDEN_START) return
    mainWindow?.show()
  })
  mainWindow.on('close', (e) => {
    if (quitting) return
    e.preventDefault()
    mainWindow?.hide()
    if (!trayHintShown) {
      trayHintShown = true
      tray?.displayBalloon({ title: '题醒还在后台', content: '关闭窗口只是收进托盘，到点会弹窗提醒。' })
    }
  })
  mainWindow.on('show', () => flushRoundSummary())
  mainWindow.on('closed', () => {
    mainWindow = null
  })
}

function showMainWindow(): void {
  if (!mainWindow) {
    createMainWindow()
    return
  }
  mainWindow.show()
  mainWindow.focus()
  flushRoundSummary()
}

function loadRenderer(win: BrowserWindow, query?: Record<string, string>): void {
  const devUrl = process.env['ELECTRON_RENDERER_URL']
  if (devUrl) {
    const qs = query ? `?${new URLSearchParams(query).toString()}` : ''
    void win.loadURL(`${devUrl}/index.html${qs}`)
  } else {
    void win.loadFile(join(__dirname, '../renderer/index.html'), query ? { query } : undefined)
  }
}

/** 全屏复习弹窗：只遮光标所在的一块屏（盖主屏会在副屏工作时静默劫持键盘输入） */
function openQuizWindow(): void {
  const point = screen.getCursorScreenPoint()
  const display = screen.getDisplayNearestPoint(point)
  const { x, y, width, height } = display.bounds

  quizWindow = new BrowserWindow({
    x,
    y,
    width,
    height,
    frame: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    fullscreen: false,
    show: false,
    backgroundColor: '#0F172A',
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      sandbox: false
    }
  })

  quizWindow.setAlwaysOnTop(true, 'screen-saver')
  loadRenderer(quizWindow, { quiz: '1' })
  quizWindow.once('ready-to-show', () => {
    quizWindow?.show()
    quizWindow?.focus() // 全屏窗默认不抢键盘焦点，不 focus 则空格/1/2/3 全部失效
  })
  quizWindow.on('closed', () => {
    quizWindow = null
    emitRoundSummary() // v1.9：Alt+F4 等非正常关窗也给战报（正常关闭已在 closeQuiz 里发过，dedupe）
    setNextFire(Date.now())
    maybeBacklogBalloon() // v1.1.1：关窗后若还积压，提醒一次
  })
}

function closeQuiz(): void {
  const win = quizWindow
  quizWindow = null
  emitRoundSummary() // v1.9：关窗前先把本轮战报发给主窗口
  if (win && !win.isDestroyed()) win.destroy()
  setNextFire(Date.now())
}

// ---------- v1.9：每轮复习战报（A）+ 掌握度进度条（B） ----------

interface RoundStats {
  r1: number
  r2: number
  r3: number
  improved: number
}

let roundStats: RoundStats | null = null
let roundEmitted = false
let pendingRoundSummary: RoundSummary | null = null

function resetRoundStats(batchSize: number): void {
  // batchSize 只在开局时用一下，确认有新的一轮；实际统计按自评题数（跳过/稍后不计）
  void batchSize
  roundStats = { r1: 0, r2: 0, r3: 0, improved: 0 }
  roundEmitted = false
}

function recordRating(rating: Rating, sBefore: number, sAfter: number): void {
  if (!roundStats) return
  if (rating === 1) roundStats.r1++
  else if (rating === 2) roundStats.r2++
  else roundStats.r3++
  if (sAfter > sBefore) roundStats.improved++
}

function buildRoundSummary(): RoundSummary | null {
  if (!roundStats) return null
  const total = roundStats.r1 + roundStats.r2 + roundStats.r3
  if (total <= 0) return null
  const parts = [`本轮 ${total} 题`, `答对 ${roundStats.r3}`, `模糊 ${roundStats.r2}`, `不会 ${roundStats.r1}`]
  if (roundStats.improved > 0) parts.push(`${roundStats.improved} 道题记得更牢了`)
  return { total, r1: roundStats.r1, r2: roundStats.r2, r3: roundStats.r3, improved: roundStats.improved, text: parts.join(' · ') }
}

/** 关窗时把战报发到主窗口；主窗口不在可见状态就先压着，等它显示时再补发 */
function emitRoundSummary(): void {
  if (roundEmitted || !roundStats) return
  roundEmitted = true
  const summary = buildRoundSummary()
  roundStats = null
  if (!summary) return
  log('round summary:', summary.text)
  if (mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible()) {
    mainWindow.webContents.send('quiz:round-summary', summary)
  } else {
    pendingRoundSummary = summary
  }
}

function flushRoundSummary(): void {
  if (!pendingRoundSummary) return
  if (!mainWindow || mainWindow.isDestroyed()) return
  const summary = pendingRoundSummary
  pendingRoundSummary = null
  mainWindow.webContents.send('quiz:round-summary', summary)
}

// ---------- 计时 ----------

function intervalMs(s: Settings): number {
  return s.intervalMin * 60_000
}

function setNextFire(from: number): void {
  if (!store) return
  nextFireAt = from + intervalMs(store.getSettings())
}

function startTicker(): void {
  tickTimer = setInterval(() => {
    maybeFire()
  }, POLL_MS)
  powerMonitor.on('resume', () => {
    maybeFire() // 合盖回来不装死
  })
}

function maybeFire(): void {
  if (!store || quitting) return
  if (quizWindow || preNudgeWin) return
  const s = store.getSettings()
  if (!s.enabled) return
  const now = Date.now()
  if (isDndNow(now)) {
    // 免打扰：不弹、不写日志、不动任何 next_due，只把下一次触发推到区间结束
    nextFireAt = dndResumeAt(new Date(now), s.dndEnd)
    return
  }
  if (now < nextFireAt) return
  fireQuiz(false)
}

/** 此刻是否处于免打扰（v1.1.0 §3.2） */
function isDndNow(now = Date.now()): boolean {
  if (!store) return false
  const s = store.getSettings()
  return s.dndEnabled && inDnd(new Date(now), s.dndStart, s.dndEnd)
}

// ---------- v1.1.0 三秒提示条 ----------

function preNudgeHtml(count: number, ms: number): string {
  const sec = Math.max(1, Math.round(ms / 1000))
  return `<!doctype html><html><head><meta charset="utf-8"><style>
    html,body{margin:0;height:100%;background:transparent;overflow:hidden;
      font-family:'Microsoft YaHei',system-ui,sans-serif;-webkit-user-select:none;user-select:none;cursor:pointer}
    .card{box-sizing:border-box;height:100%;padding:11px 14px;border-radius:12px;background:#1E293B;
      border:1px solid #334155;box-shadow:0 10px 30px rgba(0,0,0,.45);color:#E2E8F0}
    .t{font-size:15px;font-weight:600;color:#F8FAFC}
    .s{margin-top:5px;font-size:12px;color:#94A3B8}
    .bar{margin-top:11px;height:4px;border-radius:2px;background:#0F172A;overflow:hidden}
    .bar i{display:block;height:100%;background:#3B82F6;width:100%;animation:run ${ms}ms linear forwards}
    @keyframes run{from{width:100%}to{width:0}}
  </style></head><body>
    <div class="card" onclick="window.tixing &amp;&amp; window.tixing.prenudgeSkip()">
      <div class="t">题醒 · ${sec} 秒后开始复习</div>
      <div class="s">${count} 道到期题 · 按 Esc 或点这里顺延 10 分钟</div>
      <div class="bar"><i></i></div>
    </div>
  </body></html>`
}

/** 到点先闪 3 秒：不抢焦点、可点击顺延，3 秒后进全屏弹窗 */
function showPreNudge(count: number): void {
  if (preNudgeWin) return
  const area = screen.getPrimaryDisplay().workArea
  const w = 360
  const h = 92
  const gap = 24

  preNudgeWin = new BrowserWindow({
    x: area.x + area.width - w - gap,
    y: area.y + gap,
    width: w,
    height: h,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    alwaysOnTop: true,
    skipTaskbar: true,
    focusable: false, // 绝不抢焦点：投屏/会议时不出全屏
    resizable: false,
    movable: false,
    show: false,
    hasShadow: false,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      sandbox: false
    }
  })
  preNudgeWin.setAlwaysOnTop(true, 'screen-saver')
  void preNudgeWin.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(preNudgeHtml(count, PRENUDGE_MS)))
  preNudgeWin.once('ready-to-show', () => preNudgeWin?.showInactive())
  preNudgeWin.on('closed', () => cleanupPreNudge())

  // 全局 Esc 只活 3 秒；任何分支都必须反注册（finally / closed / before-quit）
  try {
    const ok = globalShortcut.register('Escape', () => skipPreNudge())
    if (!ok) log('globalShortcut Escape 注册失败，降级为只能点提示条或等 3 秒')
  } catch (e) {
    log('globalShortcut 异常', e instanceof Error ? e.message : String(e))
  }

  preNudgeTimer = setTimeout(() => {
    preNudgeTimer = null
    closePreNudge()
    openQuizWindow()
  }, PRENUDGE_MS)
  log('prenudge shown, count =', count)
}

/** 幂等清理：清定时器 + 反注册 Esc（窗口销毁由 closePreNudge 负责） */
function cleanupPreNudge(): void {
  if (preNudgeTimer) {
    clearTimeout(preNudgeTimer)
    preNudgeTimer = null
  }
  try {
    globalShortcut.unregister('Escape')
  } catch {
    /* ignore */
  }
  preNudgeWin = null
}

function closePreNudge(): void {
  const win = preNudgeWin
  cleanupPreNudge()
  if (win && !win.isDestroyed()) win.destroy()
}

/** Esc / 点击提示条 → 顺延 10 分钟，不写日志 */
function skipPreNudge(): void {
  if (!preNudgeWin) return
  closePreNudge()
  nextFireAt = Date.now() + 10 * 60_000
  log('prenudge skipped, next fire in 10 min')
}

function fireQuiz(manual: boolean): LaunchResult {
  if (!store) return { ok: false, reason: 'empty' }
  if (quizWindow) return { ok: true, count: pendingBatch.length }
  if (preNudgeWin) {
    // 提示条还在时点「立即复习」→ 直接进全屏，不再等
    closePreNudge()
    if (pendingBatch.length > 0) openQuizWindow()
    return { ok: true, count: pendingBatch.length }
  }

  const s = store.getSettings()
  const now = Date.now()
  // 积压扩容（v1.1.1 §3.4）：待复习 > 3K 时本批放大到 min(2K, 待复习)；NEW_QUOTA 仍为 2
  const k = s.batchSize
  const kEff = computeBatchSize(store.totals(now).pending, k)
  if (kEff !== k) log('backlog expand: due', store.totals(now).pending, 'k', k, '->', kEff)
  const picked = pickCandidates(store.inner(), now, kEff, store.leechIds())

  if (picked.items.length === 0) {
    if (!manual) setNextFire(now)
    return { ok: false, reason: picked.reason ?? 'empty' }
  }

  const cappedSet = new Set(picked.cappedIds)
  pendingBatch = picked.items.map((q) => {
    const v = toView(q, now)
    return {
      id: q.id,
      content: q.content,
      answer: q.answer,
      analysis: q.analysis,
      status: v.status,
      daysOverdue: v.daysOverdue,
      isNew: q.n === 0,
      overCap: cappedSet.has(q.id),
      shortAnswer: q.short_answer === 1
    }
  })
  const remind: LaunchResult['remind'] =
    pendingBatch.length > 0 && pendingBatch.every((it) => it.overCap) ? 'daily-cap' : undefined

  // v1.9：新的一轮开始，战报从零计
  resetRoundStats(pendingBatch.length)

  if (manual) {
    openQuizWindow()
  } else {
    showPreNudge(pendingBatch.length)
  }
  return { ok: true, count: pendingBatch.length, remind }
}

function feedbackEmpty(reason?: QuizEmptyReason): void {
  const message = reason === 'capped' ? '今日已达上限，明日继续' : '暂无到期题目'
  void dialog.showMessageBox({ type: 'info', message, buttons: ['好'], defaultId: 0 })
}

// ---------- 托盘 ----------

function createTray(): void {
  tray = new Tray(trayImage())
  tray.setToolTip('题醒')
  tray.on('click', () => showMainWindow())
  refreshTrayMenu()
}

function trayImage(): Electron.NativeImage {
  const candidates = [
    join(app.getAppPath(), 'resources', 'tray.png'),
    join(__dirname, '../../resources/tray.png')
  ]
  for (const p of candidates) {
    if (existsSync(p)) {
      const img = nativeImage.createFromPath(p)
      if (!img.isEmpty()) return img
    }
  }
  return nativeImage.createEmpty()
}

/** 托盘「定时弹窗」三态文案（v1.1.0 §3.2） */
function timerMenuLabel(s: Settings): string {
  if (!s.enabled) return '定时弹窗：已暂停（点击恢复）'
  if (s.dndEnabled && inDnd(new Date(), s.dndStart, s.dndEnd)) {
    return `定时弹窗：免打扰中（${fmtHHMM(s.dndEnd)} 恢复）`
  }
  return '定时弹窗：已开启（点击暂停）'
}

/** v1.1.1 积压气泡：只提示、不扩容、不惩罚 */
function maybeBacklogBalloon(): void {
  if (!store || !tray) return
  const now = Date.now()
  const totals = store.totals(now)
  const k = store.getSettings().batchSize
  if (totals.pending <= k) return
  log('backlog balloon', totals.pending)
  tray.displayBalloon({
    title: '题醒',
    content: `还有 ${totals.pending} 道待复习 · 点此继续`
  })
  tray.once('balloon-click', () => {
    const r = fireQuiz(true)
    if (!r.ok) feedbackEmpty(r.reason)
  })
}

function refreshTrayMenu(): void {
  if (!tray || !store) return
  const s = store.getSettings()
  const menu = Menu.buildFromTemplate([
    { label: '打开主窗口', click: () => showMainWindow() },
    {
      label: '立即复习',
      click: () => {
        const r = fireQuiz(true)
        if (!r.ok) feedbackEmpty(r.reason)
      }
    },
    { type: 'separator' },
    { label: '备份数据…', click: () => void doBackup() },
    { label: '从备份恢复…', click: () => void doRestore() },
    { type: 'separator' },
    {
      label: '开机启动',
      type: 'checkbox',
      checked: s.autostart,
      click: (item) => {
        applyAutostart(item.checked)
        store?.setSetting('autostart', item.checked ? '1' : '0')
        refreshTrayMenu()
      }
    },
    {
      label: timerMenuLabel(s),
      type: 'checkbox',
      checked: s.enabled,
      click: (item) => {
        store?.setSetting('enabled', item.checked ? '1' : '0')
        if (item.checked) setNextFire(Date.now())
        refreshTrayMenu()
      }
    },
    { type: 'separator' },
    {
      label: '退出',
      click: () => {
        quitting = true
        app.quit()
      }
    }
  ])
  tray.setContextMenu(menu)
}

function applyAutostart(on: boolean): void {
  if (!app.isPackaged) return // 开发模式不注册登录项（会注册成 electron.exe）
  app.setLoginItemSettings({ openAtLogin: on, args: on ? ['--hidden'] : [] })
}

// ---------- 备份 / 恢复 ----------

async function doBackup(): Promise<void> {
  if (!store) return
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')
  const { canceled, filePath } = await dialog.showSaveDialog({
    title: '备份数据',
    defaultPath: join(app.getPath('documents'), `题醒备份-${stamp}.db`),
    filters: [{ name: 'SQLite 数据库', extensions: ['db'] }]
  })
  if (canceled || !filePath) return
  try {
    await store.backup(filePath) // WAL 下必须走 API，裸拷 .db 会漏事务
    void dialog.showMessageBox({ type: 'info', message: '备份完成', detail: filePath, buttons: ['好'] })
  } catch (e) {
    void dialog.showMessageBox({ type: 'error', message: '备份失败', detail: e instanceof Error ? e.message : String(e) })
  }
}

async function doRestore(): Promise<void> {
  if (!store) return
  const { canceled, filePaths } = await dialog.showOpenDialog({
    title: '从备份恢复',
    properties: ['openFile'],
    filters: [{ name: 'SQLite 数据库', extensions: ['db'] }]
  })
  if (canceled || !filePaths[0]) return
  const src = filePaths[0]
  const confirm = await dialog.showMessageBox({
    type: 'warning',
    message: '当前题库会被完全替换',
    detail: '恢复后程序需要重启。建议先备份当前数据。',
    buttons: ['取消', '恢复并重启'],
    defaultId: 0,
    cancelId: 0
  })
  if (confirm.response !== 1) return

  const target = store.path
  store.close()
  for (const suffix of ['-wal', '-shm']) {
    const side = target + suffix
    if (existsSync(side)) rmSync(side, { force: true })
  }
  copyFileSync(src, target)
  app.relaunch()
  app.exit(0)
}

// ---------- v1.3.0 导入：选文件 → 预览（解析+判重）→ 勾选 → 提交 ----------
//
// 为什么解析放主进程：图片要拿到真实路径才能复制，且 200 文件 3 秒的预算要求少一次 IPC 往返。
// 渲染层只拿展示字段，提交时回传下标 —— 题干全文与指纹都留在主进程，省流量也防篡改。

interface PendingItem extends ImportCommitItem {
  /** 图片相对路径的解析基准（源文件所在目录） */
  baseDir: string
  /** 来源文件名，仅供预览显示（与 ImportCommitItem.source 的"来源类型"是两回事） */
  fileName: string
}

const pendingPreviews = new Map<string, { createdAt: number; items: PendingItem[] }>()
const PREVIEW_TTL_MS = 10 * 60_000
const MAX_SCAN_FILES = 5000
const IMPORT_EXT = /\.(md|markdown|txt)$/i

function assetsDirPath(): string {
  return join(app.getPath('userData'), 'assets')
}

/**
 * v1.5.0：asset://<sha1>.<ext> 只从 userData/assets 读，文件名必须严格匹配白名单。
 * 这是页面能显示图片的唯一入口，也是路径穿越的唯一防线。
 */
function registerAssetProtocol(): void {
  protocol.handle('asset', (request) => {
    try {
      // asset://<name> 在 standard scheme 下会被解析成 host=<name>、pathname=/
      const u = new URL(request.url)
      const raw = `${u.host}${u.pathname}`.replace(/\/+$/, '')
      const name = decodeURIComponent(raw)
      if (!isAssetName(name)) {
        log('asset 请求被拒（文件名不合规）:', raw.slice(0, 80))
        return new Response('bad asset name', { status: 400 })
      }
      const file = join(assetsDirPath(), name)
      const data = readFileSync(file)
      return new Response(new Uint8Array(data), {
        headers: {
          'Content-Type': mimeOf(extname(name)),
          // 文件名就是内容的 sha1，可以永久缓存
          'Cache-Control': 'public, max-age=31536000, immutable'
        }
      })
    } catch {
      return new Response('asset not found', { status: 404 })
    }
  })
  log('asset protocol registered')
}

function collectMarkdown(root: string, out: string[], depth = 0): void {
  if (depth > 12 || out.length >= MAX_SCAN_FILES) return
  let entries: import('node:fs').Dirent[]
  try {
    entries = readdirSync(root, { withFileTypes: true })
  } catch {
    return
  }
  for (const e of entries) {
    if (out.length >= MAX_SCAN_FILES) return
    if (e.name.startsWith('.')) continue // .obsidian / .trash 不扫
    const full = join(root, e.name)
    if (e.isDirectory()) collectMarkdown(full, out, depth + 1)
    else if (IMPORT_EXT.test(e.name)) out.push(full)
  }
}

/** 清掉超时的预览，避免用户反复点导入把主进程内存吃满 */
function sweepPreviews(now: number): void {
  for (const [id, p] of pendingPreviews) {
    if (now - p.createdAt > PREVIEW_TTL_MS) pendingPreviews.delete(id)
  }
}

async function previewImport(kind: 'files' | 'dir', explicitPaths?: string[]): Promise<ImportPreview | null> {
  if (!store) throw new Error('数据库未就绪')
  let filePaths: string[]
  if (explicitPaths && explicitPaths.length > 0) {
    // 自动化冒烟 / 将来的拖拽入口：渲染层已经拿到路径，不必再弹对话框
    filePaths = explicitPaths
  } else {
    const opts = {
      title: kind === 'dir' ? '选择要导入的文件夹' : '选择要导入的 Markdown 文件',
      properties: (kind === 'dir' ? ['openDirectory'] : ['openFile', 'multiSelections']) as (
        | 'openFile'
        | 'multiSelections'
        | 'openDirectory'
      )[],
      filters: kind === 'dir' ? undefined : [{ name: 'Markdown', extensions: ['md', 'markdown', 'txt'] }]
    }
    const picked = mainWindow ? await dialog.showOpenDialog(mainWindow, opts) : await dialog.showOpenDialog(opts)
    if (picked.canceled || picked.filePaths.length === 0) return null
    filePaths = picked.filePaths
  }

  const files: string[] = []
  for (const p of filePaths) {
    try {
      if (statSync(p).isDirectory()) collectMarkdown(p, files)
      else if (IMPORT_EXT.test(p)) files.push(p)
    } catch {
      /* 路径失效：跳过 */
    }
  }
  if (files.length === 0) return null

  const items: PendingItem[] = []
  let failedFiles = 0
  for (const file of files) {
    let text: string
    try {
      text = readFileSync(file, 'utf8')
    } catch {
      failedFiles++
      continue
    }
    let parsed: ReturnType<typeof parseDocument>
    try {
      parsed = parseDocument(text, basename(file))
    } catch {
      failedFiles++
      continue
    }
    if (parsed.length === 0) failedFiles++
    const baseDir = dirname(file)
    const fileName = basename(file)
    for (const p of parsed) {
      const content = p.content.trim()
      if (!content) continue
      items.push({
        content,
        answer: p.answer,
        analysis: p.analysis,
        tags: p.tags,
        difficulty: p.difficulty,
        contentHash: contentHash(content),
        titleText: titleTextOf(content),
        baseDir,
        fileName,
        source: 'import'
      })
    }
  }

  const existing = store.findExistingHashes(items.map((i) => i.contentHash))
  const now = Date.now()
  sweepPreviews(now)
  const id = randomUUID()
  pendingPreviews.set(id, { createdAt: now, items })

  const previewItems: ImportPreviewItem[] = items.map((it, index) => ({
    index,
    title: it.titleText,
    tags: it.tags,
    difficulty: it.difficulty,
    images: countImageRefs(it.content) + countImageRefs(it.answer) + countImageRefs(it.analysis),
    duplicate: existing.has(it.contentHash),
    source: it.fileName
  }))
  return { id, files: files.length, failedFiles, items: previewItems }
}

function commitImport(previewId: string, indices: number[]): ImportCommitResult {
  if (!store) throw new Error('数据库未就绪')
  const pending = pendingPreviews.get(previewId)
  if (!pending) throw new Error('预览已失效，请重新选择文件')
  pendingPreviews.delete(previewId)

  const assetsDir = assetsDirPath()
  const prepared: ImportCommitItem[] = []
  let imagesCopied = 0
  let imagesSkipped = 0

  for (const i of indices ?? []) {
    if (!Number.isInteger(i) || i < 0 || i >= pending.items.length) continue
    const it = pending.items[i]
    const ctx = { assetsDir, baseDir: it.baseDir }
    const c = rewriteImages(it.content, ctx)
    const a = rewriteImages(it.answer, ctx)
    const an = rewriteImages(it.analysis, ctx)
    imagesCopied += c.copied + a.copied + an.copied
    imagesSkipped += c.skipped + a.skipped + an.skipped
    // 改写后必须重算：入库的 content 与 content_hash 必须同源，
    // 否则下次导入同一文件时判重会对不上（shared/plain.ts 的契约保证两者相等）
    const hash = contentHash(c.text)
    if (hash !== it.contentHash) log('WARN: 图片改写改变了题干指纹', it.titleText)
    prepared.push({
      content: c.text,
      answer: a.text,
      analysis: an.text,
      tags: it.tags,
      difficulty: it.difficulty,
      contentHash: hash,
      titleText: titleTextOf(c.text),
      source: it.source
    })
  }

  const r = store.importItems(prepared, Date.now())
  return { ...r, imagesCopied, imagesSkipped }
}

// ---------- v1.4.0 AI 出题：Key 与生成（草案 §4/§5） ----------
//
// Key 的处理原则：明文只在内存里存活一次调用，落库一律 safeStorage 密文，
// 并且**永不回传渲染层**（只给 sk-****abcd 这种掩码）。

const LLM_KEY_SETTING = 'llm_key_enc'

function maskKey(key: string): string {
  if (!key) return ''
  const tail = key.slice(-4)
  const head = key.length > 12 ? key.slice(0, 3) : ''
  return `${head}****${tail}`
}

function readLlmKey(): string {
  if (!store) return ''
  const saved = store.getSetting(LLM_KEY_SETTING)
  if (!saved) return ''
  try {
    return safeStorage.decryptString(Buffer.from(saved, 'base64'))
  } catch {
    log('llm key 解密失败（可能换了机器/系统账户），已按未配置处理')
    return ''
  }
}

function llmKeyState(): LlmKeyState {
  const key = readLlmKey()
  return { hasKey: !!key, hint: maskKey(key), encryptAvailable: safeStorage.isEncryptionAvailable() }
}

function saveLlmKey(raw: string): LlmKeyState {
  if (!store) throw new Error('数据库未就绪')
  const key = String(raw ?? '').trim()
  if (!key) {
    store.setSetting(LLM_KEY_SETTING, '')
    return llmKeyState()
  }
  if (!safeStorage.isEncryptionAvailable()) {
    throw new Error('系统加密不可用，已拒绝保存 Key（不做明文降级）')
  }
  store.setSetting(LLM_KEY_SETTING, safeStorage.encryptString(key).toString('base64'))
  log('llm key 已更新（%s）', maskKey(key))
  return llmKeyState()
}

/** v1.6 答疑：题干/答案/解析按 id 从库里取（不信渲染层传来的上下文），单问单答 */
async function askModel(quizId: number, question: string): Promise<{ answer: string }> {
  if (!store) throw new Error('数据库未就绪')
  const row = store.getRow(Number(quizId))
  if (!row) throw new Error('这道题已经不在库里了')
  const settings = store.getSettings()
  const baseUrl = normalizeBaseUrl(settings.llmBaseUrl)
  if (!baseUrl) throw new Error('还没有配置接口地址（主窗口 → AI 设置）')
  const apiKey = readLlmKey()
  if (!apiKey) throw new Error('还没有填 API Key（主窗口 → AI 设置）')
  const cfg: LlmConfig = { baseUrl, apiKey, model: settings.llmModel || 'deepseek-chat', count: 1 }
  log('llm ask: quiz', quizId, 'q chars =', String(question ?? '').length)
  return askQuestion(cfg, { content: row.content, answer: row.answer, analysis: row.analysis ?? '' }, String(question ?? ''))
}

/**
 * v1.10 简答题 AI 评分：题干/标准答案/解析按 id 从库里取（不信渲染层传来的上下文）。
 * 标准答案为空时不评（否则模型只能瞎猜）；任何失败都不写库，自评由渲染层拿到结果后再调 rate。
 */
async function gradeModel(quizId: number, studentAnswer: string): Promise<Awaited<ReturnType<typeof gradeAnswer>>> {
  if (!store) throw new Error('数据库未就绪')
  const row = store.getRow(Number(quizId))
  if (!row) throw new Error('这道题已经不在库里了')
  if (!row.answer || !row.answer.trim()) throw new Error('这道题还没有标准答案，先补上答案再让 AI 打分')
  const settings = store.getSettings()
  const baseUrl = normalizeBaseUrl(settings.llmBaseUrl)
  if (!baseUrl) throw new Error('还没有配置接口地址（主窗口 → AI 设置）')
  const apiKey = readLlmKey()
  if (!apiKey) throw new Error('还没有填 API Key（主窗口 → AI 设置）')
  const cfg: LlmConfig = { baseUrl, apiKey, model: settings.llmModel || 'deepseek-chat', count: 1 }
  log('llm grade: quiz', quizId, 'answer chars =', String(studentAnswer ?? '').length)
  return gradeAnswer(cfg, { content: row.content, answer: row.answer, analysis: row.analysis ?? '' }, String(studentAnswer ?? ''))
}

/** 选一篇笔记 → 调模型 → 清洗 → 存进 pending 缓存，返回与导入完全同构的预览 */
async function generatePreview(filePath: string): Promise<ImportPreview | null> {
  if (!store) throw new Error('数据库未就绪')
  const settings = store.getSettings()
  const baseUrl = normalizeBaseUrl(settings.llmBaseUrl)
  if (!baseUrl) throw new Error('还没有配置接口地址（设置 → AI 出题）')
  const apiKey = readLlmKey()
  if (!apiKey) throw new Error('还没有填 API Key（设置 → AI 出题）')

  let raw: string
  try {
    raw = readFileSync(filePath, 'utf8')
  } catch (e) {
    throw new Error(`读不了这个文件：${(e as Error).message}`)
  }
  const fileName = basename(filePath)
  const { data, body } = splitFrontmatter(raw)

  const config: LlmConfig = {
    baseUrl,
    apiKey,
    model: settings.llmModel || 'deepseek-chat',
    count: settings.llmCount || LLM_COUNT_DEFAULT
  }
  log('llm generate:', fileName, 'body chars =', body.length)
  const gen = await generateQuestions(config, fileName, body)
  // 二次清洗：generateQuestions 已经洗过，这里兜住未来改动
  const questions = normalizeQuestions({ questions: gen.questions }, config.count)

  const noteTags = normalizeTags(data.tags ?? data.tag)
  const fallback = fileName.replace(/\.[^.]+$/, '').slice(0, 12)
  const tags = noteTags.length > 0 ? noteTags : fallback ? [fallback] : []

  const baseDir = dirname(filePath)
  const items: PendingItem[] = questions.map((q) => ({
    content: q.content,
    answer: q.answer,
    analysis: q.analysis,
    tags,
    difficulty: 5, // 笔记难度推不出来，不猜（草案 §3.1）
    contentHash: contentHash(q.content),
    titleText: titleTextOf(q.content),
    baseDir,
    fileName,
    source: 'ai'
  }))

  const existing = store.findExistingHashes(items.map((i) => i.contentHash))
  const now = Date.now()
  sweepPreviews(now)
  const id = randomUUID()
  pendingPreviews.set(id, { createdAt: now, items })

  const { truncated, body: used } = truncateNote(body)
  return {
    id,
    files: 1,
    failedFiles: 0,
    notice: truncated
      ? `笔记较长（${body.length} 字），只用了前 ${used.length} 字出题`
      : `已用「${fileName}」出题，勾选后入库（来源标记为 AI）`,
    items: items.map((it, index) => ({
      index,
      title: it.titleText,
      tags: it.tags,
      difficulty: it.difficulty,
      images: countImageRefs(it.content) + countImageRefs(it.answer) + countImageRefs(it.analysis),
      duplicate: existing.has(it.contentHash),
      source: it.fileName
    }))
  }
}

// ---------- IPC ----------

function wrap<T>(fn: () => T): Res<T> {
  try {
    return { ok: true, data: fn() }
  } catch (e) {
    return { ok: false, error: errorCode(e) }
  }
}

function wrapAsync<T>(fn: () => Promise<T>): Promise<Res<T>> {
  return fn().then(
    (data) => ({ ok: true as const, data }),
    (e: unknown) => ({ ok: false as const, error: errorCode(e) })
  )
}

function errorCode(e: unknown): string {
  if (e instanceof DuplicateQuestionError) return 'DUPLICATE'
  return e instanceof Error ? e.message : String(e)
}

function registerIpc(): void {
  ipcMain.handle('db:list', (_e, filter: FilterKey, q: string, tag?: string | null, archived?: boolean) =>
    wrap(() => store!.list(filter ?? 'all', q ?? '', Date.now(), tag ?? null, archived === true))
  )
  ipcMain.handle('db:get', (_e, id: number) => wrap(() => store!.getView(id, Date.now())))
  ipcMain.handle('db:create', (_e, input: QuestionInput) => wrap(() => store!.create(input, Date.now())))
  ipcMain.handle('db:update', (_e, id: number, input: QuestionInput) =>
    wrap(() => {
      store!.update(id, input, Date.now())
      return null
    })
  )
  ipcMain.handle('db:remove', (_e, id: number) =>
    wrap(() => {
      store!.remove(id)
      return null
    })
  )
  // v1.8 归档 / 按标签批量操作
  ipcMain.handle('db:set-archived', (_e, id: number, archived: boolean) =>
    wrap(() => {
      store!.setArchived(Number(id), archived === true, Date.now())
      log('question archived:', id, archived === true)
      return null
    })
  )
  ipcMain.handle('db:archive-by-tag', (_e, tag: string, archived: boolean) =>
    wrap(() => {
      const n = store!.archiveByTag(String(tag ?? ''), archived !== false, Date.now())
      log('archive by tag:', tag, archived !== false, 'count', n)
      return n
    })
  )
  ipcMain.handle('db:remove-by-tag', (_e, tag: string) =>
    wrap(() => {
      const n = store!.removeByTag(String(tag ?? ''))
      log('remove by tag:', tag, 'count', n)
      return n
    })
  )
  ipcMain.handle('db:import', (_e, files: ImportFile[]) => wrap(() => store!.importFiles(files ?? [], Date.now())))
  // v1.3.0：预览与提交分成两步，中间由主进程持有解析结果（渲染层只回传下标）
  ipcMain.handle('import:preview', (_e, kind: 'files' | 'dir', paths?: string[] | string) =>
    wrapAsync(() => {
      const explicit = Array.isArray(paths) ? paths : typeof paths === 'string' && paths ? [paths] : undefined
      return previewImport(kind === 'dir' ? 'dir' : 'files', explicit)
    })
  )
  ipcMain.handle('import:commit', (_e, previewId: string, indices: number[]) =>
    wrap(() => commitImport(String(previewId ?? ''), Array.isArray(indices) ? indices : []))
  )

  // v1.5.0：粘贴 / 拖放拿到的图片字节 → 落地成 asset://（题目表单用）
  ipcMain.handle('asset:save', (_e, bytes: Uint8Array | ArrayBuffer, ext: string) =>
    wrap(() => {
      const buf = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes as ArrayBuffer)
      return saveImageBuffer(buf, String(ext ?? ''), assetsDirPath())
    })
  )

  // v1.4.0 AI 出题：Key 只进不出；generate 直接复用导入的预览管道
  ipcMain.handle('llm:key-state', () => wrap(() => llmKeyState()))
  ipcMain.handle('llm:set-key', (_e, key: string) => wrap(() => saveLlmKey(String(key ?? ''))))
  ipcMain.handle('llm:generate', (_e, filePath?: string) =>
    wrapAsync(async () => {
      let target = filePath
      if (!target) {
        const opts = {
          title: '选择要用 AI 出题的笔记',
          properties: ['openFile'] as 'openFile'[],
          filters: [{ name: 'Markdown', extensions: ['md', 'markdown', 'txt'] }]
        }
        const picked = mainWindow ? await dialog.showOpenDialog(mainWindow, opts) : await dialog.showOpenDialog(opts)
        if (picked.canceled || picked.filePaths.length === 0) return null
        target = picked.filePaths[0]
      }
      return generatePreview(String(target))
    })
  )
  // v1.6 答疑：单问单答（上下文在 askModel 里按 id 从库里取，不带历史对话）
  ipcMain.handle('llm:ask', (_e, quizId: number, question: string) =>
    wrapAsync(() => askModel(Number(quizId), String(question ?? '')))
  )
  // v1.10 简答题 AI 打分（标准答案同样按 id 从库里取）
  ipcMain.handle('llm:grade', (_e, quizId: number, answer: string) =>
    wrapAsync(() => gradeModel(Number(quizId), String(answer ?? '')))
  )
  // v1.7 顽固题：「重新学习」= 当成新题重来，判定从这一刻重新数
  ipcMain.handle('db:reset-leech', (_e, id: number) =>
    wrap(() => {
      store!.resetLeech(Number(id), Date.now())
      log('leech reset:', id)
      return store!.getView(Number(id), Date.now())
    })
  )
  ipcMain.handle('db:tags', (_e, archived?: boolean) => wrap(() => store!.getTags(archived === true)))

  ipcMain.handle('settings:get', () => wrap(() => store!.getSettings()))
  ipcMain.handle('settings:set', (_e, patch: Partial<Settings>) =>
    wrap(() => {
      const cur = store!.getSettings()
      // v1.2.1：间隔 / 保持率改为范围校验（10–240 分钟、60–99%），越界回退为当前值
      const next = normalizeSettings(patch, cur)
      if (![3, 5, 10].includes(next.batchSize)) next.batchSize = cur.batchSize
      if (parseHHMM(next.dndStart) < 0) next.dndStart = cur.dndStart
      if (parseHHMM(next.dndEnd) < 0) next.dndEnd = cur.dndEnd
      next.prenudgeSeconds = 3 // 写死，key 只为将来可调

      store!.setSetting('enabled', next.enabled ? '1' : '0')
      store!.setSetting('interval_min', String(next.intervalMin))
      store!.setSetting('batch_size', String(next.batchSize))
      store!.setSetting('retention', String(next.retention))
      store!.setSetting('autostart', next.autostart ? '1' : '0')
      store!.setSetting('dnd_enabled', next.dndEnabled ? '1' : '0')
      store!.setSetting('dnd_start', fmtHHMM(next.dndStart))
      store!.setSetting('dnd_end', fmtHHMM(next.dndEnd))
      store!.setSetting('prenudge_seconds', String(next.prenudgeSeconds))
      // v1.4.0：AI 出题三项（key 不走这里，只走 llm:set-key）
      store!.setSetting('llm_base_url', next.llmBaseUrl)
      store!.setSetting('llm_model', next.llmModel)
      store!.setSetting('llm_count', String(next.llmCount))

      if (next.intervalMin !== cur.intervalMin) setNextFire(Date.now()) // 旧截止时刻作废
      if (next.enabled !== cur.enabled) refreshTrayMenu()
      if (next.autostart !== cur.autostart) applyAutostart(next.autostart)
      if (next.dndEnabled !== cur.dndEnabled || next.dndStart !== cur.dndStart || next.dndEnd !== cur.dndEnd) {
        refreshTrayMenu()
        maybeFire() // 改完 DND 立刻按新规则校正下一次触发
      }
      return next
    })
  )

  ipcMain.handle('app:status', () =>
    wrap(() => {
      const now = Date.now()
      const totals = store!.totals(now)
      const s = store!.getSettings()
      const dnd = s.enabled && s.dndEnabled && inDnd(new Date(now), s.dndStart, s.dndEnd)
      return {
        total: totals.total,
        pending: totals.pending,
        // 四舍五入：10 分钟档不该因毫秒差显示成 11 分钟
        nextFireInMin: Math.max(0, Math.round((nextFireAt - now) / 60_000)),
        enabled: s.enabled,
        dnd,
        dndResumeText: dnd ? fmtHHMM(s.dndEnd) : '',
        archived: totals.archived
      }
    })
  )

  ipcMain.handle('quiz:start-now', () =>
    wrap(() => {
      const r = fireQuiz(true)
      return r
    })
  )
  ipcMain.handle('quiz:get-batch', () => wrap(() => pendingBatch))
  ipcMain.handle('quiz:rate', (_e, id: number, rating: Rating) =>
    wrap(() => {
      if (rating !== 1 && rating !== 2 && rating !== 3) throw new Error('非法自评')
      const s = store!.getSettings()
      const before = store!.getRow(Number(id))
      store!.rate(id, rating, s.retention, Date.now())
      const after = store!.getRow(Number(id))
      if (before && after) recordRating(rating, before.s, after.s)
      return null
    })
  )
  ipcMain.handle('quiz:done', () =>
    wrap(() => {
      closeQuiz()
      return null
    })
  )
  ipcMain.handle('quiz:skip', (_e, id: number) =>
    wrap(() => {
      store!.logSkip(id, Date.now())
      closeQuiz()
      return null
    })
  )

  // v1.1.1 稍后 10 分钟：与 Esc 的区别是"推迟"而不是"放弃"
  ipcMain.handle('quiz:snooze-state', () =>
    wrap<SnoozeState>(() => {
      const used = store!.snoozeToday(Date.now())
      return { allowed: used < 3, usedToday: used }
    })
  )
  ipcMain.handle('quiz:snooze', (_e, id: number) =>
    wrap(() => {
      const now = Date.now()
      const used = store!.snoozeToday(now)
      if (used >= 3) throw new Error('今日稍后次数已用完')
      store!.bumpSnooze(now)
      store!.logSnooze(id, now) // rating = −1：记"我现在不方便"，与 Esc 的 0 区分开
      closeQuiz()
      nextFireAt = now + 10 * 60_000
      log('snoozed qid', id, 'used', used + 1, 'next fire in 10 min')
      return null
    })
  )

  // v1.1.0 提示条被点击 / 按 Esc
  ipcMain.handle('prenudge:skip', () => {
    skipPreNudge()
  })

  ipcMain.handle('app:backup', () => wrapAsync(() => doBackup().then(() => null)))
  ipcMain.handle('app:restore', () => wrapAsync(() => doRestore().then(() => true)))
  ipcMain.handle('app:quit', () => {
    quitting = true
    app.quit()
  })
}
